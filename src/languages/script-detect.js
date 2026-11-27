/**
 * Script coverage and untranslated-source detection across target/source scripts.
 */

const SCRIPT_REGEX = {
  han: /\p{Script=Han}/u,
  jpan: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  hangul: /\p{Script=Hangul}/u,
  latin: /\p{Script=Latin}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
};

export function hasTargetScript(text, targetProfile) {
  const t = String(text || '').trim();
  if (!t) return false;
  const script = targetProfile?.script || 'han';
  const re = SCRIPT_REGEX[script] || SCRIPT_REGEX.han;
  if (!re.test(t)) return false;

  // For Japanese targets translated from Chinese, require at least one kana on longer lines
  // so untranslated Chinese lines are not mistakenly accepted as Japanese.
  if (script === 'jpan' && t.length >= 10 && !SCRIPT_REGEX.kana.test(t)) {
    return false;
  }
  return true;
}

function stripAllowedTerms(text, allowedAsciiTerms = []) {
  let out = String(text || '');
  for (const term of allowedAsciiTerms) {
    if (term && term.length >= 2) {
      const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(esc, 'gi'), '');
    }
  }
  return out;
}

/**
 * Detects whether the translation contains excessive untranslated spans from the source language.
 * - Cross-script (e.g., en -> zh-CN / ja / ko / ru): checks for unallowed multi-word source script spans.
 * - Same-script (e.g., en -> es / fr / de): uses normalized token overlap ratio so valid Latin-script
 *   translations are never falsely flagged as "residual English".
 */
export function hasUntranslatedSourceSpan(tgtText, srcText, srcProfile, tgtProfile, allowedAsciiTerms = []) {
  if (!tgtText) return false;
  const srcScript = srcProfile?.script || 'latin';
  const tgtScript = tgtProfile?.script || 'han';

  if (srcProfile?.id === tgtProfile?.id) {
    return false;
  }

  // Case 1: Latin source -> non-Latin target (zh-CN, zh-TW, ja, ko, ru)
  if (srcScript === 'latin' && tgtScript !== 'latin') {
    const stripped = stripAllowedTerms(tgtText, allowedAsciiTerms);
    const srcWords = new Set(
      String(srcText || '')
        .split(/[^A-Za-z0-9.+-]+/)
        .filter((w) => w.length >= 2)
        .map((w) => w.toLowerCase())
    );

    const multiWordSpans = stripped.match(/\b[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){3,}\b/g);
    if (multiWordSpans && multiWordSpans.length > 0) {
      return true;
    }

    const hallucinatedWords = (stripped.match(/[A-Za-z]{3,}/g) || []).filter(
      (w) => !srcWords.has(w.toLowerCase())
    );
    if (hallucinatedWords.length >= 3) {
      return true;
    }
    return false;
  }

  // Case 2: Han/Japanese/Korean/Cyrillic source -> Latin target (e.g., zh -> en, ja -> en)
  if (srcScript !== 'latin' && tgtScript === 'latin') {
    const srcRe = SCRIPT_REGEX[srcScript];
    if (srcRe) {
      const matches = String(tgtText).match(new RegExp(srcRe.source, 'gu')) || [];
      if (matches.length >= 4) return true;
    }
    return false;
  }

  // Case 3: Same-script Latin -> Latin (e.g., en -> es / fr / de / pt)
  if (srcScript === 'latin' && tgtScript === 'latin') {
    const cleanSrc = stripAllowedTerms(srcText, allowedAsciiTerms)
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3);
    const cleanTgt = stripAllowedTerms(tgtText, allowedAsciiTerms)
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3);

    if (cleanSrc.length >= 5 && cleanTgt.length >= 5) {
      const srcSet = new Set(cleanSrc);
      const overlap = cleanTgt.filter((w) => srcSet.has(w)).length;
      const ratio = overlap / Math.max(1, cleanTgt.length);
      if (ratio >= 0.85) return true;
    }
  }

  return false;
}
