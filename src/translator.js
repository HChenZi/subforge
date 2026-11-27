/**
 * Lightweight Per-Sentence MT Translator (for small 1.8B/2B dedicated MT models like Hy-MT3-1.8B)
 * + Optional Surgical LLM Fallback
 */

import {
  sanitizeRawTranslation,
  applyGlossaryReplacements,
  evaluateCueTranslation,
} from './qc.js';
import { getLanguageProfile } from './languages/index.js';
import { buildPrimaryMtPrompt } from './languages/prompts.js';
import { throwIfAborted } from './events.js';

const SAFE_SENTENCE_SPLIT_RE =
  /(?<!\be\.g\.)(?<!\bi\.e\.)(?<!\bvs\.)(?<!\bv\.)(?<!\betc\.)(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|Jr|Sr|No|Fig|St|Inc|Ltd|Co)\.)(?<!\bU\.S\.)(?<!\bU\.K\.)(?<!\b[A-Z]\.)(?<!\bNode\.)(?<!\bv\d+(?:\.\d+)*\.)(?<=[.!?])\s+(?=[A-Z0-9"'])/g;

const STOP_SEQUENCES = [
  '\n\n',
  '###',
  '## ',
  '**',
  '---',
  '简化翻译',
  '【翻译】',
  '翻译如下',
  'Note:',
  'Step 1:',
];

export function buildAuthHeaders(apiKey = '') {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function splitCueSentences(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];
  const parts = trimmed.split(SAFE_SENTENCE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : [trimmed];
}

async function postChatCompletion(apiUrl, payload, timeoutMs = 90000, apiKey = '', signal = null) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 160)}`);
    }
    const data = await res.json();
    return {
      content: String(data?.choices?.[0]?.message?.content ?? ''),
      tokPerSec: data?.timings?.predicted_per_second ?? null,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function runWithConcurrency(items, concurrency, workerFn, signal = null) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runner() {
    while (true) {
      throwIfAborted(signal);
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

export async function translateSingleSentencePrimary(sentence, primaryCfg, glossary, opts = {}) {
  const sourceLang = opts.sourceLang || 'en';
  const targetLang = opts.targetLang || 'zh-CN';
  const presetId = opts.promptPreset || 'hy-mt3';
  const maxTokens = Math.max(64, Math.ceil(sentence.length * 1.8));
  const maxRetries = primaryCfg.maxRetries ?? 3;

  let bestCandidate = '';
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    throwIfAborted(opts.signal);
    const prompt = buildPrimaryMtPrompt({ sentence, attempt, sourceLang, targetLang, glossary, presetId });
    const payload = {
      model: primaryCfg.model,
      temperature: attempt === 0 ? 0.1 : 0.25,
      repeat_penalty: 1.08,
      stop: STOP_SEQUENCES,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    };

    try {
      const { content } = await postChatCompletion(
        primaryCfg.api,
        payload,
        primaryCfg.timeoutMs,
        primaryCfg.apiKey,
        opts.signal
      );
      let cleaned = sanitizeRawTranslation(content);
      cleaned = applyGlossaryReplacements(cleaned, sentence, glossary, targetLang);
      if (cleaned) bestCandidate = cleaned;

      const qc = evaluateCueTranslation(cleaned, sentence, glossary, { sourceLang, targetLang });
      if (qc.status === 'valid') {
        return cleaned;
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (attempt === maxRetries - 1 && !bestCandidate) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }

  return bestCandidate;
}

export async function translateCuePrimary(cueText, primaryCfg, glossary, opts = {}) {
  const targetLang = opts.targetLang || 'zh-CN';
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const sentences = splitCueSentences(cueText);
  const translatedParts = [];

  for (const sentence of sentences) {
    const part = await translateSingleSentencePrimary(sentence, primaryCfg, glossary, opts);
    if (part) translatedParts.push(part.trim());
  }

  const combined = tgtProf.spaceDelimited
    ? translatedParts.join(' ').replace(/\s+/g, ' ').trim()
    : translatedParts
        .join('')
        .replace(/([。！？：；])\s+/g, '$1')
        .trim();

  return applyGlossaryReplacements(combined, cueText, glossary, targetLang);
}

export async function translateCueWithFallback(cues, index, fallbackCfg, glossary, opts = {}) {
  const sourceLang = opts.sourceLang || 'en';
  const targetLang = opts.targetLang || 'zh-CN';
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const win = fallbackCfg.contextWindow ?? 2;
  const prevLines = [];
  for (let k = Math.max(0, index - win); k < index; k++) {
    prevLines.push(`- ${cues[k].text}`);
  }
  const nextLines = [];
  for (let k = index + 1; k <= Math.min(cues.length - 1, index + win); k++) {
    nextLines.push(`- ${cues[k].text}`);
  }

  const target = cues[index].text;
  const contextSection = [
    prevLines.length ? `Previous lines (context only, DO NOT translate):\n${prevLines.join('\n')}` : '',
    nextLines.length ? `Following lines (context only, DO NOT translate):\n${nextLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const prompt = [
    'You are a professional technical video subtitle translator.',
    `Translate ONLY the <target> line into natural, concise ${tgtProf.name} (${tgtProf.nativeName}).`,
    'Keep programming keywords, CLI commands, URLs, and product names accurate.',
    `Output ONLY the ${tgtProf.name} translation of <target>, with no quotes, no markdown, and no explanation.`,
    contextSection,
    `<target>${target}</target>`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const payload = {
    model: fallbackCfg.model,
    temperature: 0.2,
    max_tokens: Math.max(96, Math.ceil(target.length * 2.2)),
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'user', content: prompt }],
  };

  const { content } = await postChatCompletion(
    fallbackCfg.api,
    payload,
    fallbackCfg.timeoutMs,
    fallbackCfg.apiKey,
    opts.signal
  );
  let cleaned = sanitizeRawTranslation(content.replace(/<\/?target>/gi, ''));
  cleaned = applyGlossaryReplacements(cleaned, target, glossary, targetLang);
  return cleaned;
}

export async function checkServerReachable(apiUrl, apiKey = '') {
  try {
    const u = new URL(apiUrl);
    const modelsUrl = `${u.origin}/v1/models`;
    const res = await fetch(modelsUrl, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function translateAllCues(cues, translationCfg, glossary, onProgress = null, opts = {}) {
  const primaryCfg = translationCfg.primary;
  const fallbackCfg = translationCfg.fallback;
  const sourceLang = opts.sourceLang || 'en';
  const targetLang = opts.targetLang || 'zh-CN';
  const langOpts = { sourceLang, targetLang, signal: opts.signal, promptPreset: translationCfg.promptPreset };

  let completed = 0;
  const tgtList = await runWithConcurrency(
    cues,
    primaryCfg.concurrency,
    async (cue) => {
      let tgt = '';
      try {
        tgt = await translateCuePrimary(cue.text, primaryCfg, glossary, langOpts);
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        tgt = '';
      }
      completed++;
      if (onProgress && (completed % 10 === 0 || completed === cues.length)) {
        onProgress({ stage: 'primary', completed, total: cues.length });
      }
      return tgt;
    },
    opts.signal
  );

  const qcDetails = cues.map((cue, idx) => {
    const rawTgt = tgtList[idx];
    const check = evaluateCueTranslation(rawTgt, cue.text, glossary, { sourceLang, targetLang });
    const finalTgt = check.status === 'rejected' ? cue.text : rawTgt;
    return {
      index: idx,
      status: check.status,
      note: check.reason ? `${check.reason}${check.status === 'rejected' ? ' -> kept source' : ''}` : '',
      tier: 'primary',
      src: cue.text,
      tgt: finalTgt,
      en: cue.text,
      zh: finalTgt,
    };
  });

  const needRepairIndices = qcDetails
    .filter((d) => d.status === 'rejected' || d.status === 'suspect')
    .map((d) => d.index);

  if (needRepairIndices.length > 0 && fallbackCfg?.enabled && fallbackCfg?.api) {
    const reachable = await checkServerReachable(fallbackCfg.api, fallbackCfg.apiKey);
    if (reachable) {
      await runWithConcurrency(
        needRepairIndices,
        fallbackCfg.concurrency || 1,
        async (cueIdx) => {
          try {
            const repaired = await translateCueWithFallback(cues, cueIdx, fallbackCfg, glossary, langOpts);
            const recheck = evaluateCueTranslation(repaired, cues[cueIdx].text, glossary, { sourceLang, targetLang });
            if (recheck.status === 'valid') {
              tgtList[cueIdx] = repaired;
              qcDetails[cueIdx] = {
                index: cueIdx,
                status: 'valid',
                note: 'repaired by fallback LLM',
                tier: 'fallback',
                src: cues[cueIdx].text,
                tgt: repaired,
                en: cues[cueIdx].text,
                zh: repaired,
              };
            }
          } catch (err) {
            if (err.name === 'AbortError') throw err;
          }
        },
        opts.signal
      );
    }
  }

  for (let i = 0; i < qcDetails.length; i++) {
    tgtList[i] = qcDetails[i].status === 'rejected' ? cues[i].text : qcDetails[i].tgt;
  }

  return { targetList: tgtList, zhList: tgtList, qcDetails };
}
