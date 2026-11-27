import { getLanguageProfile } from './index.js';

/**
 * Dual-mode balanced subtitle line wrapper:
 * - CJK/Japanese mode: balanced character-width split avoiding orphan tails,
 *   never splitting ASCII words/numbers, never leaving closing/clause punct at line start.
 * - Space-delimited mode (English, Spanish, French, German, Russian, Korean):
 *   balanced word-boundary split targeting symmetrical 2-line layouts.
 */

export function wrapSubtitleCjk(text, maxWidth = 20) {
  const width = Math.max(8, Number(maxWidth) || 20);
  const clean = String(text || '')
    .replace(/[#*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= width) return clean;

  const lines = [];
  let rest = clean;
  const punctSet = new Set(['，', '。', '、', '；', '？', '！', '：', ',', ';', ' ']);

  while (rest.length > width) {
    const idealTarget = rest.length <= width * 2 ? Math.ceil(rest.length / 2) : width;
    const minCut = Math.max(4, Math.floor(idealTarget * 0.6));
    const maxCut = Math.min(width, rest.length - 2);

    let bestCut = -1;
    let bestDist = Infinity;

    for (let i = minCut; i <= maxCut; i++) {
      const ch = rest[i - 1];
      if (punctSet.has(ch)) {
        const dist = Math.abs(i - idealTarget);
        if (dist < bestDist) {
          bestDist = dist;
          bestCut = i;
        }
      }
    }

    if (bestCut < 0) {
      bestCut = Math.min(idealTarget, maxCut);
      while (
        bestCut < maxCut &&
        /[A-Za-z0-9._-]/.test(rest[bestCut - 1]) &&
        /[A-Za-z0-9._-]/.test(rest[bestCut])
      ) {
        bestCut++;
      }
      if (
        bestCut > minCut &&
        /[A-Za-z0-9._-]/.test(rest[bestCut - 1]) &&
        /[A-Za-z0-9._-]/.test(rest[bestCut])
      ) {
        while (bestCut > minCut && /[A-Za-z0-9._-]/.test(rest[bestCut - 1])) {
          bestCut--;
        }
      }
    }

    if (bestCut <= 0) bestCut = width;

    while (bestCut < rest.length && /^[，。、；？！：,.!?;:）)\]”’»]/.test(rest.slice(bestCut))) {
      bestCut++;
    }

    lines.push(rest.slice(0, bestCut).trim());
    rest = rest.slice(bestCut).trim();
  }
  if (rest) lines.push(rest);
  return lines.join('\r\n');
}

export function wrapSubtitleSpaceDelimited(text, maxWidth = 42) {
  const width = Math.max(16, Number(maxWidth) || 42);
  const clean = String(text || '')
    .replace(/[#*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= width) return clean;

  const words = clean.split(' ');
  if (words.length <= 1) return clean;

  // If it fits neatly in 2 lines, find the most balanced word boundary split
  if (clean.length <= width * 2) {
    let bestIdx = -1;
    let bestScore = Infinity;
    let leftLen = 0;

    for (let i = 0; i < words.length - 1; i++) {
      leftLen += (i > 0 ? 1 : 0) + words[i].length;
      const rightLen = clean.length - leftLen - 1;
      if (leftLen <= width && rightLen <= width) {
        const balance = Math.abs(leftLen - rightLen);
        const punctBonus = /[,.;:!?—–]$/.test(words[i]) ? -6 : 0;
        const score = balance + punctBonus;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
    }

    if (bestIdx >= 0) {
      return `${words.slice(0, bestIdx + 1).join(' ')}\r\n${words.slice(bestIdx + 1).join(' ')}`;
    }
  }

  // Multi-line greedy wrap for longer cues
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.join('\r\n');
}

export function wrapSubtitle(text, targetLang = 'zh-CN', maxWidth = null) {
  const profile = getLanguageProfile(targetLang, 'zh-CN');
  const effectiveWidth = maxWidth || profile.maxLineChars;
  if (profile.spaceDelimited) {
    return wrapSubtitleSpaceDelimited(text, effectiveWidth);
  }
  return wrapSubtitleCjk(text, effectiveWidth);
}
