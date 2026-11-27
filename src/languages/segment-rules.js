import { getLanguageProfile } from './index.js';

/**
 * Source-language segmentation rules for V4 DP Segmenter.
 * Handles both space-delimited scripts (English/European) and non-spaced scripts (Chinese/Japanese).
 */

const EN_WEAK_TAIL_WORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'upon', 'about', 'between',
  'through', 'under', 'over', 'after', 'before', 'without', 'within', 'across', 'against', 'during',
  'and', 'or', 'but', 'nor', 'so', 'yet', 'because', 'although', 'though', 'while', 'if', 'unless', 'whether',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'not', "don't", "doesn't", "didn't", "can't", "couldn't", "won't", "wouldn't", "isn't", "aren't",
  'who', 'whom', 'whose', 'which',
]);

const CJK_WEAK_TAIL_TOKENS = new Set([
  '的', '了', '和', '与', '在', '把', '被', '给', '对', '从', '向', '将', '及', '或', '而', '且',
  'の', 'を', 'に', 'は', 'が', 'で', 'と', 'へ', 'から', 'まで', 'より', 'も',
]);

export function getSourceSegmentRules(sourceLang = 'en') {
  const profile = getLanguageProfile(sourceLang, 'en');
  const isCjk = !profile.spaceDelimited;

  return {
    profile,
    spaceDelimited: profile.spaceDelimited,
    defaultMaxChars: isCjk ? 36 : 84,
    defaultCpsMax: isCjk ? 9 : 17,
    isWeakTail(wordText) {
      const raw = String(wordText || '').trim();
      if (!raw) return false;
      if (isCjk) {
        return CJK_WEAK_TAIL_TOKENS.has(raw);
      }
      const bare = raw.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9'.]+$/g, '');
      return EN_WEAK_TAIL_WORDS.has(bare);
    },
  };
}

/**
 * Joins aligned word tokens cleanly according to source language script.
 * - Space-delimited languages: joins with ' '.
 * - Non-spaced CJK/Japanese: concatenates directly, inserting a space ONLY
 *   between adjacent ASCII/Latin alphanumeric tokens (e.g. "Docker" + "container").
 */
export function joinTokensForLanguage(tokens, sourceLang = 'en') {
  if (!tokens || tokens.length === 0) return '';
  const profile = getLanguageProfile(sourceLang, 'en');
  if (profile.spaceDelimited) {
    return tokens.map((t) => (typeof t === 'string' ? t : t.text)).join(' ');
  }

  let out = '';
  for (const item of tokens) {
    const tok = typeof item === 'string' ? item : item.text;
    if (!tok) continue;
    if (out) {
      const prevEndAscii = /[A-Za-z0-9]$/.test(out);
      const nextStartAscii = /^[A-Za-z0-9]/.test(tok);
      if (prevEndAscii && nextStartAscii) {
        out += ' ';
      }
    }
    out += tok;
  }
  return out;
}
