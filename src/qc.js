/**
 * Translation Sanitizer, Deterministic Glossary Normalizer & Multi-Language Subtitle QC Gate
 */
import { getLanguageProfile } from './languages/index.js';
import { hasTargetScript, hasUntranslatedSourceSpan } from './languages/script-detect.js';

const PROMPT_LEAK_RE =
  /(?:可能出现的术语|Glossary\s+terms|Text\s+to\s+translate|Context\s*\(already|上一段译文|Step\s+\d+\s*:|Identify\s+the\s+main\s+components|request\s+a\s+refund|sustainable\s+development\s+model)/i;

const META_PREFIX_RE =
  /^(?:(?:(?:好的|当然)[，,]?\s*(?:我来|我将|我为您|下面|以下|这是)[^:：\n]{0,20}[:：]\s*)|(?:(?:Translation|Simplified\s+Chinese\s+translation|Simplified\s+Chinese|Traditional\s+Chinese|Simplified|Chinese\s+translation|Japanese\s+translation|Korean\s+translation|Spanish\s+translation|French\s+translation|Output|Note|译文|简体中文译文|简体中文|中文翻译|翻译结果|翻译|说明)\s*[:：]\s*))+/i;

const GARBAGE_TAIL_MARKERS_CS = [
  /\s*#{1,6}(?:\s|$).*$/s,
  /\s*\*\*.*$/s,
  /\s*---+\s*.*$/s,
  /\s*(?:简化翻译|【翻译】|【译文】|翻译如下|翻译结果|译文如下|注：|说明：|注意：).*$/s,
  /(?<=[。！？.!?])\s*好的[，,]?\s*(?:我来|我将|我为您|如果您).*$/s,
  /(?:^|\s)N\/A(?:\s|$).*$/s,
  /\s*\bNote\s*:.*$/s,
  /\s*\bExplanation\s*:.*$/s,
  /\s*\bStep\s+1\s*:.*$/s,
];

export function sanitizeRawTranslation(rawOut) {
  if (!rawOut) return '';
  let t = String(rawOut)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\\n/g, '\n');

  const firstLine = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !PROMPT_LEAK_RE.test(l));

  t = firstLine ?? '';
  if (!t) return '';

  for (const markerRe of GARBAGE_TAIL_MARKERS_CS) {
    t = t.replace(markerRe, '');
  }

  t = t.replace(META_PREFIX_RE, '').trim();
  if (/^[“"'].*[”"']$/.test(t) && t.length > 4) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

export function applyGlossaryReplacements(tgtText, srcText, glossary = {}, targetLang = 'zh-CN') {
  if (!tgtText) return '';
  let out = tgtText;
  const srcLower = String(srcText || '').toLowerCase();

  for (const rule of glossary.replacements || []) {
    if (rule.targetLang && rule.targetLang !== targetLang) {
      continue;
    }
    if (rule.whenSourceHas && !srcLower.includes(rule.whenSourceHas.toLowerCase())) {
      continue;
    }
    const re = new RegExp(rule.pattern, rule.flags || 'g');
    out = out.replace(re, rule.replace);
  }
  return out;
}

export function hasNgramRepetition(text, srcLen = 0, targetProfile = null) {
  if (!text) return false;
  const maxRatio = targetProfile?.spaceDelimited ? 2.8 : 1.1;
  if (srcLen > 0 && text.length > Math.max(28, srcLen * maxRatio)) return true;
  if (text.length >= 12) {
    for (let w = 0; w <= text.length - 4; w++) {
      const sub = text.slice(w, w + 4);
      if (sub.trim().length < 3) continue;
      if (/^[A-Za-z0-9\s.-]+$/.test(sub)) continue;
      const occurrences = text.split(sub).length - 1;
      if (occurrences >= 3) return true;
    }
  }
  return false;
}

export function hasExcessiveResidualEnglish(zhText, enText, allowedAsciiTerms = []) {
  return hasUntranslatedSourceSpan(
    zhText,
    enText,
    getLanguageProfile('en'),
    getLanguageProfile('zh-CN'),
    allowedAsciiTerms
  );
}

/**
 * Evaluates a translated cue against script coverage, prompt-leak, repetition,
 * untranslated source spans, and language-pair length ratios.
 *
 * Backward-compatible signature:
 *   evaluateCueTranslation(tgtText, srcText, glossary) -> defaults to en -> zh-CN
 *   evaluateCueTranslation(tgtText, srcText, glossary, { sourceLang, targetLang })
 */
export function evaluateCueTranslation(tgtText, srcText, glossary = {}, langOpts = {}) {
  const tgt = String(tgtText || '').trim();
  const src = String(srcText || '').trim();
  const srcProf = getLanguageProfile(langOpts.sourceLang || 'en', 'en');
  const tgtProf = getLanguageProfile(langOpts.targetLang || 'zh-CN', 'zh-CN');

  if (!tgt) {
    return { status: 'rejected', reason: 'empty translation' };
  }

  if (!hasTargetScript(tgt, tgtProf)) {
    const allowedSet = new Set((glossary.allowedAsciiTerms || []).map((t) => t.toLowerCase()));
    const bareSrc = src.replace(/^[\s.!?,;:()"']+|[\s.!?,;:()"']+$/g, '');
    if (
      bareSrc.length > 0 &&
      bareSrc.length <= 32 &&
      (allowedSet.has(bareSrc.toLowerCase()) ||
        /^[0-9vV.:/\s+-]+$/.test(bareSrc) ||
        /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(bareSrc))
    ) {
      return { status: 'valid', reason: '' };
    }
    return { status: 'rejected', reason: `missing target script (${tgtProf.id})` };
  }

  if (PROMPT_LEAK_RE.test(tgt)) {
    return { status: 'rejected', reason: 'prompt/meta leakage detected' };
  }
  if (/(?:^|\s)#{1,6}\s|---/.test(tgt)) {
    return { status: 'suspect', reason: 'markdown artifact residue' };
  }
  if (hasUntranslatedSourceSpan(tgt, src, srcProf, tgtProf, glossary.allowedAsciiTerms)) {
    return { status: 'rejected', reason: `untranslated or hallucinated ${srcProf.name} span` };
  }
  if (hasNgramRepetition(tgt, src.length, tgtProf)) {
    return { status: 'suspect', reason: 'repetitive or overlong output' };
  }

  const [minRatio, maxRatio] = tgtProf.ratioRange || [0.14, 2.2];
  const ratio = tgt.length / Math.max(1, src.length);
  if (src.length >= 20 && ratio < minRatio) {
    return { status: 'suspect', reason: `suspiciously short ratio (${ratio.toFixed(2)})` };
  }
  if (ratio > maxRatio && tgt.length > 25) {
    return { status: 'suspect', reason: `suspiciously long ratio (${ratio.toFixed(2)})` };
  }

  // Optional target reading speed (CPS) check when cue duration is provided
  const cueDur = Number(langOpts.cueDur || 0);
  if (cueDur >= 1.2) {
    const maxTargetCps = tgtProf.spaceDelimited ? 24 : 12.5;
    const tgtCps = tgt.length / cueDur;
    if (tgtCps > maxTargetCps) {
      return { status: 'suspect', reason: `high target CPS (${tgtCps.toFixed(1)} > ${maxTargetCps})` };
    }
  }

  return { status: 'valid', reason: '' };
}
