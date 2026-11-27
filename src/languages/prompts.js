import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.js';
import { getLanguageProfile } from './index.js';

const PRESETS_PATH = path.join(PROJECT_ROOT, 'config', 'prompts', 'presets.json');

let cachedPresets = null;

export function loadPromptPresets() {
  if (!cachedPresets) {
    const raw = fs.readFileSync(PRESETS_PATH, 'utf8').replace(/^\uFEFF/, '');
    cachedPresets = JSON.parse(raw);
  }
  return cachedPresets;
}

export function getPromptPreset(presetId = 'qwen-window') {
  const presets = loadPromptPresets();
  return presets[presetId] || presets['openai-generic'];
}

/**
 * Extracts glossary terms relevant to the current batch/sentence for Hy-MT3
 * official terminology intervention or LLM system hints.
 */
export function extractMatchedGlossaryHints(sourceText, glossary = {}, targetLang = 'zh-CN') {
  const textLower = String(sourceText || '').toLowerCase();
  const hints = [];
  const seen = new Set();

  for (const rule of glossary.replacements || []) {
    if (rule.targetLang && rule.targetLang !== targetLang) continue;
    if (rule.whenSourceHas && textLower.includes(rule.whenSourceHas.toLowerCase())) {
      const key = `${rule.whenSourceHas}->${rule.replace}`;
      if (!seen.has(key)) {
        seen.add(key);
        hints.push({ src: rule.whenSourceHas, tgt: rule.replace });
      }
    }
  }

  return hints.slice(0, 12);
}

/**
 * Builds system & user messages for sliding-window batch translation
 * for any (sourceLang, targetLang) pair and model family preset.
 */
export function buildBatchTranslationPrompts({
  presetId = 'qwen-window',
  sourceLang = 'en',
  targetLang = 'zh-CN',
  topic = { title: '', description: '' },
  contextLines = [],
  sortedTargets = [],
  sourceSnippet = '',
  glossary = {},
}) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const preset = getPromptPreset(presetId);
  const isZhTarget = tgtProf.id === 'zh-CN' || tgtProf.id === 'zh-TW';
  const hints = extractMatchedGlossaryHints(sourceSnippet, glossary, tgtProf.id);

  let systemPrompt;
  if (isZhTarget) {
    const variantLabel = tgtProf.id === 'zh-TW' ? '繁體中文' : '简体中文';
    systemPrompt = [
      `你是资深技术与多媒体视频字幕译者，擅长将${srcProf.nativeName}视频字幕翻译为自然地道的${variantLabel}。`,
      '翻译原则：',
      '1. 严格结合视频标题与上下文消除多义词歧义（如 Linux/云原生/编程语境中的 `free -m`、base image、port、traffic、volume、pool、A record、token 等按技术含义准确处理）。',
      '2. 命令行、代码关键字、路径、协议与专有名词（如 Docker, Kubernetes, Anthropic, OpenAI, sudo, chmod, vi, :wq）保留准确英文或命令格式。',
      '3. 若一句话跨越多条连续字幕，按每条字幕对应的语义片段自然衔接，严禁跨编号合并、错位或遗漏任何 `[#编号]`。',
      `4. 译文口语自然、紧凑易读；仅输出标记了 (待译) 的 \`[#编号] ${variantLabel}译文\` 行，绝对不要输出解释、引号或多余内容。`,
    ].join('\n');
  } else {
    systemPrompt = [
      `You are an expert video subtitle translator translating from ${srcProf.name} into natural, idiomatic ${tgtProf.name} (${tgtProf.nativeName}).`,
      'Translation rules:',
      '1. Use the video title and surrounding read-only context to disambiguate domain-specific and technical terms accurately.',
      '2. Preserve CLI commands, code identifiers, file paths, URLs, and product/brand names accurately.',
      '3. Keep strict 1:1 cue alignment: translate only the semantic portion belonging to each numbered cue without merging, shifting, or omitting any `[#ID]`.',
      `4. Output ONLY lines in the exact format \`[#ID] <${tgtProf.name} translation>\` with no commentary, quotes, or markdown.`,
    ].join('\n');
  }

  let glossaryBlock = '';
  if (preset.supportsTerminologyBlock && hints.length > 0) {
    if (isZhTarget) {
      glossaryBlock = [
        '参考下面的术语翻译：',
        ...hints.map((h) => `${h.src} 翻译成 ${h.tgt}`),
      ].join('\n');
    } else {
      glossaryBlock = [
        'Refer to the following terminology:',
        ...hints.map((h) => `${h.src} -> ${h.tgt}`),
      ].join('\n');
    }
  }

  const topicHeader = isZhTarget
    ? [
        topic.title ? `视频标题: ${topic.title}` : '',
        topic.description ? `视频简介参考: ${topic.description}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : [
        topic.title ? `Video title: ${topic.title}` : '',
        topic.description ? `Video description: ${topic.description}` : '',
      ]
        .filter(Boolean)
        .join('\n');

  const idList = sortedTargets.map((i) => `[#${i}]`).join(', ');
  const instruction = isZhTarget
    ? `请仅翻译以下标记了 \`(待译)\` 的 ${sortedTargets.length} 条字幕（编号必须严格保持为 ${idList}，每条占一行，格式为 \`[#编号] ${tgtProf.nativeName}译文\`）：`
    : `Translate ONLY the ${sortedTargets.length} lines marked \`(TRANSLATE)\` into ${tgtProf.name} (keep exact IDs ${idList}, one per line as \`[#ID] translation\`):`;

  const userPrompt = [topicHeader, glossaryBlock, instruction, '', contextLines.join('\n')]
    .filter(Boolean)
    .join('\n');

  return {
    preset,
    systemPrompt,
    userPrompt,
  };
}

/**
 * Builds single-cue contextual retry prompt.
 */
export function buildSingleCuePrompt({
  presetId = 'qwen-window',
  sourceLang = 'en',
  targetLang = 'zh-CN',
  topic = { title: '' },
  prevLines = [],
  nextLines = [],
  targetText = '',
  conciseHint = false,
}) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const preset = getPromptPreset(presetId);
  const isZhTarget = tgtProf.id === 'zh-CN' || tgtProf.id === 'zh-TW';

  if (isZhTarget) {
    const brevityRule = conciseHint
      ? '注意：该句时间较短，请务必极度精简口语化表达，压缩字数以便观众快速阅读。'
      : '';
    const userPrompt = [
      topic.title ? `视频标题: ${topic.title}` : '',
      prevLines.length ? `上文参考（勿译）:\n${prevLines.map((s) => `- ${s}`).join('\n')}` : '',
      nextLines.length ? `下文参考（勿译）:\n${nextLines.map((s) => `- ${s}`).join('\n')}` : '',
      brevityRule,
      `请只将下面这一句字幕翻译为自然简练的${tgtProf.nativeName}（直接输出译文，不要编号和解释）：\n${targetText}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    return { preset, userPrompt };
  }

  const brevityRule = conciseHint
    ? 'Note: This cue has a short display duration. Keep the translation extra concise and compact for comfortable subtitle reading speed.'
    : '';
  const userPrompt = [
    topic.title ? `Video title: ${topic.title}` : '',
    prevLines.length ? `Previous context (DO NOT translate):\n${prevLines.map((s) => `- ${s}`).join('\n')}` : '',
    nextLines.length ? `Next context (DO NOT translate):\n${nextLines.map((s) => `- ${s}`).join('\n')}` : '',
    brevityRule,
    `Translate ONLY the following ${srcProf.name} subtitle line into concise, natural ${tgtProf.name} (output translation text only, no IDs or explanation):\n${targetText}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { preset, userPrompt };
}

/**
 * Builds lightweight per-sentence MT prompt (Hy-MT3-1.8B / Hy-MT2).
 */
export function buildPrimaryMtPrompt({
  sentence,
  attempt = 0,
  sourceLang = 'en',
  targetLang = 'zh-CN',
  glossary = {},
  presetId = 'hy-mt3',
}) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const preset = getPromptPreset(presetId);
  const isZhTarget = tgtProf.id === 'zh-CN' || tgtProf.id === 'zh-TW';

  const hints = preset.supportsTerminologyBlock
    ? extractMatchedGlossaryHints(sentence, glossary, tgtProf.id)
    : [];

  let hintHeader = '';
  if (hints.length > 0) {
    hintHeader = isZhTarget
      ? `参考下面的翻译：\n${hints.map((h) => `${h.src} 翻译成 ${h.tgt}`).join('\n')}\n\n`
      : `Refer to the following terminology:\n${hints.map((h) => `${h.src} -> ${h.tgt}`).join('\n')}\n\n`;
  }

  if (attempt === 0) {
    if (isZhTarget) {
      return `${hintHeader}将以下文本翻译为${tgtProf.nativeName}，注意只需要输出翻译后的结果，不要额外解释：\n\n${sentence}`;
    }
    return `${hintHeader}Translate the following text into ${tgtProf.name}. Note that you should only output the translated result without any additional explanation:\n\n${sentence}`;
  }

  if (attempt === 1 && isZhTarget) {
    return `${hintHeader}将下面这句${srcProf.nativeName}字幕翻译为自然简练的${tgtProf.nativeName}（专有名词和代码术语保留原文，只输出译文，不要解释）：\n${sentence}`;
  }

  return `${hintHeader}Translate from ${srcProf.name} to ${tgtProf.name} (reply with translation text only):\n${sentence}`;
}
