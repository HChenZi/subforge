/**
 * Context-Aware Sliding-Window LLM Translator (Multi-Language + Preset-Aware)
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadJson, atomicWriteFileSync } from './config.js';
import {
  sanitizeRawTranslation,
  applyGlossaryReplacements,
  evaluateCueTranslation,
} from './qc.js';
import { buildAuthHeaders } from './translator.js';
import { buildBatchTranslationPrompts, buildSingleCuePrompt } from './languages/prompts.js';
import { throwIfAborted } from './events.js';

export function inferPromptPreset(modelId = '', configuredPreset = 'auto') {
  if (configuredPreset && configuredPreset !== 'auto') return configuredPreset;
  const lower = String(modelId || '').toLowerCase();
  if (lower.includes('hy-mt3') || lower.includes('hunyuan')) return 'hy-mt3';
  if (lower.includes('qwen')) return 'qwen-window';
  return 'openai-generic';
}

export function loadEpisodeTopicContext(episodeDir, fallbackTitle = '') {
  const rawBase = fallbackTitle || (episodeDir ? path.basename(episodeDir) : '');
  let cleanTitle = rawBase.replace(/^\d{4}-\d{2}-\d{2}\s*-\s*/, '').trim();
  let descSnippet = '';

  if (episodeDir && fs.existsSync(episodeDir) && fs.statSync(episodeDir).isDirectory()) {
    const metaFile = path.join(episodeDir, 'meta.json');
    if (fs.existsSync(metaFile)) {
      try {
        const m = loadJson(metaFile);
        if (m.title) cleanTitle = String(m.title).trim();
      } catch { /* ignore */ }
    }

    try {
      const descEntry = fs
        .readdirSync(episodeDir)
        .find((f) => f.toLowerCase().endsWith('.description'));
      if (descEntry) {
        const rawDesc = fs.readFileSync(path.join(episodeDir, descEntry), 'utf8');
        const usefulLines = rawDesc
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(
            (l) =>
              l.length > 0 &&
              !/^https?:\/\//i.test(l) &&
              !/^(?:follow|subscribe|instagram|twitter|linkedin|discord|patreon|buy me a coffee)/i.test(l)
          )
          .slice(0, 3);
        descSnippet = usefulLines.join(' | ').slice(0, 240);
      }
    } catch { /* ignore */ }
  }

  return { title: cleanTitle, description: descSnippet };
}

export async function resolveActiveLlmEndpoint(llmCfg) {
  const candidates = llmCfg.api
    ? [llmCfg.api]
    : llmCfg.candidateApis || ['http://127.0.0.1:8080/v1/chat/completions'];

  const apiKey = llmCfg.apiKey || '';

  for (const apiUrl of candidates) {
    try {
      const u = new URL(apiUrl);
      const modelsUrl = u.pathname.includes('/v1/')
        ? `${u.origin}${u.pathname.replace(/\/chat\/completions.*$/, '/models')}`
        : `${u.origin}/v1/models`;

      const res = await fetch(modelsUrl, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        if (llmCfg.api && llmCfg.model) {
          return { api: apiUrl, apiKey, model: llmCfg.model, serverModelId: llmCfg.model };
        }
        continue;
      }
      const data = await res.json();
      const serverModelId = data?.data?.[0]?.id;
      const chosenModel = llmCfg.model || serverModelId || 'default';
      return {
        api: apiUrl,
        apiKey,
        model: chosenModel,
        serverModelId: serverModelId || chosenModel,
      };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function callLlmCompletion(apiUrl, payload, timeoutMs = 240000, apiKey = '', signal = null) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const content = String(data?.choices?.[0]?.message?.content ?? '');
    const elapsedSec = Math.max(0.05, (Date.now() - t0) / 1000);
    const predictedPerSec =
      data?.timings?.predicted_per_second ??
      (data?.usage?.completion_tokens ? data.usage.completion_tokens / elapsedSec : null);
    return {
      content,
      tokPerSec: predictedPerSec ? Number(predictedPerSec.toFixed(1)) : null,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export function parseNumberedTranslations(rawOutput) {
  const out = new Map();
  if (!rawOutput) return out;

  const stripped = String(rawOutput).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const lines = stripped.split(/\r?\n/);
  const lineRe = /^\s*\[#?(\d+)\]\s*(.+?)\s*$/;

  for (const rawLine of lines) {
    const m = rawLine.match(lineRe);
    if (!m) continue;
    const id = Number(m[1]);
    const text = sanitizeRawTranslation(m[2]);
    if (text) {
      out.set(id, text);
    }
  }
  return out;
}

export async function translateTargetWindowWithLlm({
  cues,
  targetIndices,
  existingTarget = null,
  existingZh = null,
  topic = { title: '', description: '' },
  endpoint,
  llmCfg,
  glossary,
  sourceLang = 'en',
  targetLang = 'zh-CN',
  promptPreset = 'auto',
  signal = null,
}) {
  if (!targetIndices.length) return { map: new Map(), tokPerSec: null };
  throwIfAborted(signal);

  const prevExisting = existingTarget || existingZh;
  const sortedTargets = [...new Set(targetIndices)].sort((a, b) => a - b);
  const targetSet = new Set(sortedTargets);
  const minIdx = Math.max(0, sortedTargets[0] - (llmCfg.prevContextLines ?? 3));
  const maxIdx = Math.min(cues.length - 1, sortedTargets[sortedTargets.length - 1] + (llmCfg.nextContextLines ?? 2));
  const isZhTarget = targetLang === 'zh-CN' || targetLang === 'zh-TW';

  const contextLines = [];
  const sourceSnippets = [];
  for (let i = minIdx; i <= maxIdx; i++) {
    sourceSnippets.push(cues[i].text);
    if (targetSet.has(i)) {
      contextLines.push(`[#${i}] ${isZhTarget ? '(待译)' : '(TRANSLATE)'} ${cues[i].text}`);
    } else {
      const refTgt = prevExisting?.[i]
        ? isZhTarget
          ? ` -> 参考译文: ${prevExisting[i]}`
          : ` -> Ref translation: ${prevExisting[i]}`
        : '';
      contextLines.push(
        isZhTarget
          ? `(上下文 #${i}, 勿输出) ${cues[i].text}${refTgt}`
          : `(Context #${i}, DO NOT output) ${cues[i].text}${refTgt}`
      );
    }
  }

  const resolvedPresetId = inferPromptPreset(endpoint?.serverModelId || endpoint?.model, promptPreset);
  const { preset, systemPrompt, userPrompt } = buildBatchTranslationPrompts({
    presetId: resolvedPresetId,
    sourceLang,
    targetLang,
    topic,
    contextLines,
    sortedTargets,
    sourceSnippet: sourceSnippets.join(' '),
    glossary,
  });

  const approxOutTokens = sortedTargets.reduce(
    (sum, idx) => sum + Math.max(40, Math.ceil(cues[idx].text.length * 1.8)),
    80
  );

  const payload = {
    model: endpoint.model,
    temperature: preset.sampling?.temperature ?? llmCfg.temperature ?? 0.15,
    max_tokens: Math.min(4096, approxOutTokens),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
  if (preset.sampling?.top_p !== undefined) payload.top_p = preset.sampling.top_p;
  if (preset.sampling?.top_k !== undefined) payload.top_k = preset.sampling.top_k;
  if (preset.sampling?.repeat_penalty !== undefined) payload.repeat_penalty = preset.sampling.repeat_penalty;
  if (preset.sendDisableThinking && llmCfg.disableThinking !== false) {
    payload.chat_template_kwargs = { enable_thinking: false };
  }

  const { content: raw, tokPerSec } = await callLlmCompletion(
    endpoint.api,
    payload,
    llmCfg.timeoutMs ?? 240000,
    endpoint.apiKey,
    signal
  );
  const parsed = parseNumberedTranslations(raw);
  const validMap = new Map();
  const suspectFallbackMap = new Map();
  const highCpsSet = new Set();

  for (const idx of sortedTargets) {
    let tgt = parsed.get(idx) || '';
    tgt = applyGlossaryReplacements(tgt, cues[idx].text, glossary, targetLang);
    const check = evaluateCueTranslation(tgt, cues[idx].text, glossary, {
      sourceLang,
      targetLang,
      cueDur: cues[idx].dur,
    });
    if (check.status === 'valid') {
      validMap.set(idx, tgt);
    } else {
      if (check.status === 'suspect') {
        suspectFallbackMap.set(idx, tgt);
      }
      if (check.reason?.startsWith('high target CPS')) {
        highCpsSet.add(idx);
      }
    }
  }

  for (const idx of sortedTargets) {
    if (validMap.has(idx)) continue;
    throwIfAborted(signal);
    const prevSuspect = suspectFallbackMap.get(idx) || '';
    try {
      const singleTgt = await translateSingleCueWithLlm({
        cues,
        index: idx,
        topic,
        endpoint,
        llmCfg,
        glossary,
        sourceLang,
        targetLang,
        promptPreset: resolvedPresetId,
        conciseHint: highCpsSet.has(idx),
        signal,
      });
      const check = evaluateCueTranslation(singleTgt, cues[idx].text, glossary, {
        sourceLang,
        targetLang,
        cueDur: cues[idx].dur,
      });
      if (check.status === 'valid') {
        validMap.set(idx, singleTgt);
      } else if (check.status === 'suspect') {
        if (prevSuspect && prevSuspect.length < singleTgt.length) {
          validMap.set(idx, prevSuspect);
        } else {
          validMap.set(idx, singleTgt);
        }
      } else if (prevSuspect) {
        validMap.set(idx, prevSuspect);
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (prevSuspect) validMap.set(idx, prevSuspect);
    }
  }

  // Keep Map return compatibility while attaching tokPerSec metadata
  validMap.tokPerSec = tokPerSec;
  return validMap;
}

export async function translateSingleCueWithLlm({
  cues,
  index,
  topic = { title: '', description: '' },
  endpoint,
  llmCfg,
  glossary,
  sourceLang = 'en',
  targetLang = 'zh-CN',
  promptPreset = 'auto',
  conciseHint = false,
  signal = null,
}) {
  throwIfAborted(signal);
  const prev = [];
  for (let i = Math.max(0, index - 2); i < index; i++) prev.push(cues[i].text);
  const next = [];
  for (let i = index + 1; i <= Math.min(cues.length - 1, index + 2); i++) next.push(cues[i].text);

  const resolvedPresetId = inferPromptPreset(endpoint?.serverModelId || endpoint?.model, promptPreset);
  const { preset, userPrompt } = buildSingleCuePrompt({
    presetId: resolvedPresetId,
    sourceLang,
    targetLang,
    topic,
    prevLines: prev,
    nextLines: next,
    targetText: cues[index].text,
    conciseHint,
  });

  const { systemPrompt } = buildBatchTranslationPrompts({
    presetId: resolvedPresetId,
    sourceLang,
    targetLang,
    topic,
  });

  const payload = {
    model: endpoint.model,
    temperature: preset.sampling?.temperature ?? 0.15,
    max_tokens: Math.max(96, Math.ceil(cues[index].text.length * 2.4)),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
  if (preset.sendDisableThinking && llmCfg.disableThinking !== false) {
    payload.chat_template_kwargs = { enable_thinking: false };
  }

  const { content: raw } = await callLlmCompletion(
    endpoint.api,
    payload,
    llmCfg.timeoutMs ?? 180000,
    endpoint.apiKey,
    signal
  );
  let cleaned = sanitizeRawTranslation(raw.replace(/^\s*\[#?\d+\]\s*/, ''));
  cleaned = applyGlossaryReplacements(cleaned, cues[index].text, glossary, targetLang);
  return cleaned;
}

export async function translateEpisodeBatchMode(cues, episodeDir, baseName, cfg, onProgress = null, opts = {}) {
  const llmCfg = cfg.translation.llm;
  const sourceLang = opts.sourceLang || cfg.sourceLang || 'en';
  const targetLang = opts.targetLang || cfg.targetLang || 'zh-CN';
  const endpoint = opts.endpoint || (await resolveActiveLlmEndpoint(llmCfg));
  if (!endpoint) {
    const tried = (llmCfg.api ? [llmCfg.api] : llmCfg.candidateApis || []).join(', ');
    throw new Error(
      `No OpenAI-compatible LLM server reachable at [${tried}]. Start your local LLM server (llama-server / Ollama / vLLM) or pass --llm-api <url>.`
    );
  }

  const topic = loadEpisodeTopicContext(episodeDir, baseName);
  const batchSize = llmCfg.batchSize || 20;
  const tgtList = new Array(cues.length).fill('');
  const checkpointPath = opts.checkpointPath || null;

  // Resume from incremental window checkpoint when available
  if (checkpointPath && !opts.force && fs.existsSync(checkpointPath)) {
    try {
      const saved = loadJson(checkpointPath);
      if (
        saved.cuesCount === cues.length &&
        saved.targetLang === targetLang &&
        Array.isArray(saved.translations)
      ) {
        for (let i = 0; i < cues.length; i++) {
          if (saved.translations[i]) tgtList[i] = saved.translations[i];
        }
      }
    } catch { /* ignore corrupt checkpoint */ }
  }

  for (let start = 0; start < cues.length; start += batchSize) {
    throwIfAborted(opts.signal);
    const end = Math.min(cues.length, start + batchSize);
    const indices = [];
    for (let i = start; i < end; i++) {
      if (!tgtList[i]) indices.push(i);
    }

    let tokPerSec = null;
    if (indices.length > 0) {
      const batchMap = await translateTargetWindowWithLlm({
        cues,
        targetIndices: indices,
        existingTarget: tgtList,
        topic,
        endpoint,
        llmCfg,
        glossary: cfg.glossary,
        sourceLang,
        targetLang,
        promptPreset: cfg.translation.promptPreset || 'auto',
        signal: opts.signal,
      });

      tokPerSec = batchMap.tokPerSec ?? null;
      for (const idx of indices) {
        tgtList[idx] = batchMap.get(idx) || '';
      }

      if (checkpointPath) {
        atomicWriteFileSync(
          checkpointPath,
          JSON.stringify({
            cuesCount: cues.length,
            sourceLang,
            targetLang,
            updatedAt: new Date().toISOString(),
            translations: tgtList,
          })
        );
      }
    }

    if (onProgress) {
      onProgress({
        stage: 'batch-llm',
        completed: end,
        total: cues.length,
        tokPerSec,
      });
    }
  }

  const qcDetails = cues.map((cue, idx) => {
    const rawTgt = tgtList[idx];
    const check = evaluateCueTranslation(rawTgt, cue.text, cfg.glossary, {
      sourceLang,
      targetLang,
      cueDur: cue.dur,
    });
    const finalTgt = check.status === 'rejected' ? cue.text : rawTgt;
    tgtList[idx] = finalTgt;
    return {
      index: idx,
      status: check.status,
      note: check.reason ? `${check.reason}${check.status === 'rejected' ? ' -> kept source' : ''}` : '',
      tier: 'llm-batch',
      src: cue.text,
      tgt: finalTgt,
      en: cue.text,
      zh: finalTgt,
    };
  });

  if (checkpointPath && fs.existsSync(checkpointPath)) {
    try { fs.unlinkSync(checkpointPath); } catch { /* ignore */ }
  }

  return { targetList: tgtList, zhList: tgtList, qcDetails, endpoint };
}
