/**
 * Syntactic & Acoustic Word-Level Segmenter (V4)
 *
 * 1. Re-stitches intra-token splits caused by CTC Forced Alignment ("U." + "S." -> "U.S.",
 *    "example." + "com." -> "example.com.") by cross-checking segment text adjacency.
 * 2. Protects abbreviations (v., vs., e.g., i.e., Dr., U.S., initials) from false sentence cuts.
 * 3. Penalizes syntactic weak tail words (articles, prepositions, modals, conjunctions) and
 *    tight continuation heads ("v. 5") during single-pass DP splitting of long sentences.
 * 4. Extends high-CPS or short-duration cues into adjacent silence gaps without overlap.
 */

import { getSourceSegmentRules, joinTokensForLanguage } from './languages/segment-rules.js';

const NON_TERMINAL_ABBREV_RE =
  /^(?:e\.g|i\.e|vs|v|etc|mr|mrs|ms|dr|prof|jr|sr|st|no|fig|inc|ltd|co|corp|dept|est|approx|min|max|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|u\.s|u\.s\.a|u\.k|e\.u)\.?$/i;

const SINGLE_INITIAL_RE = /^[A-Z]\.$/;

const DOMAIN_OR_EXT_CONTINUATION_RE =
  /^(?:com|org|net|io|ai|dev|edu|gov|co|uk|us|de|cn|app|sh|js|mjs|cjs|ts|tsx|jsx|py|rs|go|cpp|c|h|hpp|java|json|yaml|yml|toml|md|txt|ps1|bat|exe|dll|so|gguf|onnx|wav|mp3|m4a|mp4|mkv|srt|vtt|html|css|sql|0\d|\d+)[.,!?;:]?$/i;

export function isAbbreviationToken(rawWord) {
  const clean = String(rawWord || '').trim().replace(/^["'([{]+|["')\]}]+$/g, '');
  if (!clean.endsWith('.')) return false;
  if (NON_TERMINAL_ABBREV_RE.test(clean)) return true;
  if (SINGLE_INITIAL_RE.test(clean)) return true;
  if (/^(?:[A-Za-z]\.){2,}$/.test(clean)) return true;
  if (/^(?:v\d+|node|vue|next|nuxt|react|deno|bun)\.$/i.test(clean)) return true;
  return false;
}

export function hasSentenceFinalPunct(wordText, nextWordText = '') {
  const t = String(wordText || '').trim();
  if (!/[.!?;:，。！？；：]["'»〕)\]]?\s*$/.test(t)) return false;
  if (t.endsWith('.') || /\.[)"']$/.test(t)) {
    if (isAbbreviationToken(t)) return false;
    if (nextWordText && DOMAIN_OR_EXT_CONTINUATION_RE.test(String(nextWordText).trim())) {
      return false;
    }
  }
  return true;
}

export function hasSoftPunct(wordText) {
  return /[,，、—–]["'»〕)\]]?\s*$/.test(String(wordText || '').trim());
}

export function isWeakTailWord(wordText, sourceLang = 'en') {
  const rules = getSourceSegmentRules(sourceLang);
  return rules.isWeakTail(wordText) || isAbbreviationToken(wordText);
}

export function isTightContinuationHead(wordText) {
  const clean = String(wordText || '').trim().replace(/^["'([{]+|["')\]}]+$/g, '');
  if (/^(?:v\.|vs\.|v\d+(?:\.\d+)*)$/i.test(clean)) return true;
  if (DOMAIN_OR_EXT_CONTINUATION_RE.test(clean) && clean.startsWith('.')) return true;
  return false;
}

export function extractAlignedWords(alignedAsrJson) {
  const words = [];
  const segments = alignedAsrJson?.transcription || [];

  segments.forEach((seg, segIdx) => {
    const segText = String(seg.text || '').trim();
    let cursor = 0;
    let rawWords = (seg.words || []).filter((w) => String(w?.text || '').trim());

    // Graceful fallback when ASR ran without a ForcedAligner (e.g. CrispASR without -am):
    // synthesize proportional word-level timestamps across the segment's [from, to] span.
    if (rawWords.length === 0 && segText) {
      const segFrom = Number(seg.offsets?.from ?? 0);
      const segTo = Number(seg.offsets?.to ?? segFrom + Math.max(1000, segText.length * 70));
      const span = Math.max(100, segTo - segFrom);
      const tokens = /\s/.test(segText)
        ? segText.split(/\s+/).filter(Boolean)
        : [...segText].filter((ch) => ch.trim());
      const totalChars = Math.max(1, tokens.reduce((s, t) => s + t.length, 0));
      let acc = 0;
      rawWords = tokens.map((tok) => {
        const wFrom = segFrom + Math.round((acc / totalChars) * span);
        acc += tok.length;
        const wTo = segFrom + Math.round((acc / totalChars) * span);
        return { text: tok, offsets: { from: wFrom, to: Math.max(wFrom + 40, wTo) } };
      });
    }

    for (let i = 0; i < rawWords.length; i++) {
      const w = rawWords[i];
      const text = String(w.text).trim();
      const start = (w.offsets?.from ?? 0) / 1000.0;
      const end = (w.offsets?.to ?? 0) / 1000.0;

      let idxInSeg = -1;
      if (segText) {
        const searchWindow = segText.slice(cursor, cursor + text.length + 24);
        const relIdx = searchWindow.indexOf(text);
        if (relIdx >= 0) {
          idxInSeg = cursor + relIdx;
        }
      }

      const prev = words[words.length - 1];
      const gluedInSegText = prev && prev.seg === segIdx && idxInSeg === cursor && cursor > 0;
      const gluedDomainOrInitialism =
        prev &&
        prev.seg === segIdx &&
        end - prev.end < 0.6 &&
        ((prev.text.endsWith('.') &&
          DOMAIN_OR_EXT_CONTINUATION_RE.test(text) &&
          /^[a-z0-9]/i.test(text) &&
          !/^[A-Z][a-z]/.test(text)) ||
          (SINGLE_INITIAL_RE.test(prev.text) && SINGLE_INITIAL_RE.test(text)));

      if (gluedInSegText || gluedDomainOrInitialism) {
        prev.text += text;
        prev.end = Math.max(prev.end, end);
      } else {
        words.push({ text, start, end, seg: segIdx });
      }

      if (idxInSeg >= 0) {
        cursor = idxInSeg + text.length;
      }
    }
  });

  return words;
}

export function splitWordsDP(ws, opts) {
  const { maxChars = 84, minDur = 1.2, maxDur = 6.0, gapStrongMs = 350, sourceLang = 'en' } = opts;
  const rules = getSourceSegmentRules(sourceLang);
  const k = ws.length;
  if (k <= 1) {
    return [{ start: ws[0].start, end: ws[ws.length - 1].end, words: ws, text: joinTokensForLanguage(ws, sourceLang) }];
  }

  const maxM = Math.min(k, 14);
  const INF = 1e9;
  const gapMid = Math.round(gapStrongMs * 0.5);
  const d = Array.from({ length: k + 1 }, () =>
    Array.from({ length: maxM + 1 }, () => ({ c: INF, p: -1 }))
  );
  d[0][0] = { c: 0, p: -1 };

  for (let j = 1; j <= k; j++) {
    for (let p = 1; p <= Math.min(j, maxM); p++) {
      for (let s = p - 1; s <= j - 1; s++) {
        const prevCost = d[s][p - 1].c;
        if (prevCost >= INF) continue;

        let glen = 0;
        for (let x = s; x < j; x++) glen += ws[x].text.length;
        if (rules.spaceDelimited) glen += j - s - 1;
        const gdur = ws[j - 1].end - ws[s].start;

        let c = 0;
        if (glen > maxChars) c += (glen - maxChars) * 4;
        if (gdur > maxDur) c += Math.round((gdur - maxDur) * 10);
        if (gdur < minDur) c += Math.round((minDur - gdur) * 8);

        if (s > 0) {
          const prevWord = ws[s - 1];
          const currWord = ws[s];
          const gap = (currWord.start - prevWord.end) * 1000;
          let b = 0;
          if (hasSentenceFinalPunct(prevWord.text, currWord.text)) b = 3;
          else if (gap >= gapStrongMs) b = 2;
          else if (hasSoftPunct(prevWord.text)) b = 1;
          else if (gap >= gapMid) b = 1;

          c += (3 - b) * 6;
          if (gap < gapMid && b === 0) c += 6;
          if (isWeakTailWord(prevWord.text, sourceLang)) c += 22;
          if (isTightContinuationHead(currWord.text)) c += 36;
        }

        const tot = prevCost + c;
        if (tot < d[j][p].c) {
          d[j][p] = { c: tot, p: s };
        }
      }
    }
  }

  let bestCuts = null;
  let bestCost = Infinity;
  for (let p = 1; p <= maxM; p++) {
    if (d[k][p].c >= INF) continue;
    const tot = d[k][p].c + (p - 1) * 0.5;
    if (tot < bestCost) {
      const cuts = [];
      let jj = k;
      let pp = p;
      while (jj > 0) {
        cuts.push(jj);
        jj = d[jj][pp].p;
        pp--;
      }
      cuts.reverse();
      bestCuts = cuts;
      bestCost = tot;
    }
  }

  if (!bestCuts) {
    return [{ start: ws[0].start, end: ws[ws.length - 1].end, words: ws, text: joinTokensForLanguage(ws, sourceLang) }];
  }

  const groups = [];
  let s = 0;
  for (const cutEnd of bestCuts) {
    const g = ws.slice(s, cutEnd);
    if (g.length > 0) {
      groups.push({
        start: g[0].start,
        end: g[g.length - 1].end,
        words: g,
        text: joinTokensForLanguage(g, sourceLang),
      });
    }
    s = cutEnd;
  }
  return groups;
}

export function segmentAlignedJson(alignedAsrJson, options = {}) {
  const sourceLang = options.sourceLang || 'en';
  const rules = getSourceSegmentRules(sourceLang);
  const opts = {
    sourceLang,
    maxChars: rules.defaultMaxChars,
    minDur: 1.2,
    maxDur: 6.0,
    gapStrongMs: 350,
    maxMergeSilenceSec: 0.8,
    cpsMax: rules.defaultCpsMax,
    leadOutExtendMaxSec: 0.35,
    minNeighborGapSec: 0.06,
    ...options,
  };

  const words = extractAlignedWords(alignedAsrJson);
  const segments = (alignedAsrJson?.transcription || []).map((seg) => ({
    start: Math.round(seg.offsets ? seg.offsets.from : 0) / 1000,
    end: Math.round(seg.offsets ? seg.offsets.to : 0) / 1000,
    text: String(seg.text || '').trim(),
  }));

  if (words.length === 0) {
    return { words: [], atoms: [], cues: [], segments, stats: { naturalBoundaryRate: 0, avgCps: 0, cpsViol: 0 } };
  }

  const bounds = new Array(Math.max(0, words.length - 1)).fill(0);
  for (let i = 0; i < words.length - 1; i++) {
    const gapMs = (words[i + 1].start - words[i].end) * 1000;
    if (hasSentenceFinalPunct(words[i].text, words[i + 1].text)) {
      bounds[i] = 3;
    } else if (words[i].seg !== words[i + 1].seg && gapMs >= 450) {
      bounds[i] = 3;
    } else if (gapMs >= opts.gapStrongMs) {
      bounds[i] = 2;
    } else if (hasSoftPunct(words[i].text) || gapMs >= 250) {
      bounds[i] = 1;
    }
  }

  const atoms = [];
  let cur = [];
  for (let i = 0; i < words.length; i++) {
    cur.push(words[i]);
    if (i === words.length - 1 || bounds[i] >= 3) {
      atoms.push({
        start: cur[0].start,
        end: cur[cur.length - 1].end,
        words: cur,
        text: joinTokensForLanguage(cur, sourceLang),
      });
      cur = [];
    }
  }

  const cues = [];
  let ai = 0;
  const joinCost = rules.spaceDelimited ? 1 : 0;
  const softBreakChars = rules.spaceDelimited ? 42 : 18;
  while (ai < atoms.length) {
    const cueWords = [...atoms[ai].words];
    const cs = atoms[ai].start;
    let ce = atoms[ai].end;
    let chars = atoms[ai].text.length;
    ai++;

    while (ai < atoms.length) {
      const na = atoms[ai];
      if (na.start - ce > opts.maxMergeSilenceSec) break;
      const curDur = ce - cs;
      if (curDur >= 2.2 && chars >= softBreakChars && hasSentenceFinalPunct(cueWords[cueWords.length - 1].text)) {
        break;
      }

      const nChars = chars + joinCost + na.text.length;
      const nDur = na.end - cs;
      const charsOK = nChars <= opts.maxChars;
      const durOK = nDur <= opts.maxDur || curDur < opts.minDur;

      if (charsOK && durOK) {
        cueWords.push(...na.words);
        ce = na.end;
        chars = nChars;
        ai++;
      } else if (!charsOK && curDur < opts.minDur && nDur <= opts.maxDur && nChars <= Math.round(opts.maxChars * 1.15)) {
        cueWords.push(...na.words);
        ce = na.end;
        chars = nChars;
        ai++;
      } else {
        break;
      }
    }

    const dur = ce - cs;
    const text = joinTokensForLanguage(cueWords, sourceLang);
    const parts =
      (chars > opts.maxChars || dur > opts.maxDur) && cueWords.length >= 2
        ? splitWordsDP(cueWords, opts)
        : [{ start: cs, end: ce, text }];

    for (const p of parts) {
      const pd = Math.max(0.05, p.end - p.start);
      cues.push({
        start: Math.round(p.start * 1000) / 1000,
        end: Math.round(p.end * 1000) / 1000,
        dur: Math.round(pd * 1000) / 1000,
        text: p.text,
        cps: Math.round((p.text.length / Math.max(0.1, pd)) * 10) / 10,
      });
    }
  }

  polishCueTimings(cues, opts);
  const stats = computeCueStats(cues, opts);
  return { words, atoms, cues, segments, stats };
}

export function regroupSrtCues(rawCues, options = {}) {
  const opts = {
    maxChars: 84,
    minDur: 1.2,
    maxDur: 6.0,
    maxMergeSilenceSec: 0.6,
    cpsMax: 17,
    leadOutExtendMaxSec: 0.3,
    minNeighborGapSec: 0.06,
    ...options,
  };
  if (!rawCues?.length) return [];

  const merged = [];
  let i = 0;
  while (i < rawCues.length) {
    const cur = { ...rawCues[i] };
    i++;
    while (i < rawCues.length) {
      const nxt = rawCues[i];
      const gap = nxt.start - cur.end;
      const curEndsSentence = hasSentenceFinalPunct(cur.text, nxt.text.split(/\s+/)[0] || '');
      const combinedChars = cur.text.length + 1 + nxt.text.length;
      const combinedDur = nxt.end - cur.start;

      if (
        !curEndsSentence &&
        gap >= -0.05 &&
        gap <= opts.maxMergeSilenceSec &&
        combinedChars <= opts.maxChars &&
        combinedDur <= opts.maxDur
      ) {
        cur.end = Math.max(cur.end, nxt.end);
        cur.text = `${cur.text} ${nxt.text}`.replace(/\s+/g, ' ').trim();
        cur.dur = Math.round((cur.end - cur.start) * 1000) / 1000;
        cur.cps = Math.round((cur.text.length / Math.max(0.1, cur.dur)) * 10) / 10;
        i++;
      } else {
        break;
      }
    }
    merged.push(cur);
  }

  polishCueTimings(merged, opts);
  return merged;
}

export function polishCueTimings(cues, opts = {}) {
  const minGap = opts.minNeighborGapSec ?? 0.06;
  const maxExtend = opts.leadOutExtendMaxSec ?? 0.35;
  const minDur = opts.minDur ?? 1.2;
  const cpsMax = opts.cpsMax ?? 17;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const nextStart = i < cues.length - 1 ? cues[i + 1].start : c.end + maxExtend;
    const hardCeiling = nextStart - minGap;

    if (c.end > hardCeiling && hardCeiling > c.start + 0.1) {
      c.end = hardCeiling;
    } else if (hardCeiling > c.end) {
      const gap = nextStart - c.end;
      const curDur = c.end - c.start;
      const curCps = c.text.length / Math.max(0.1, curDur);
      if (gap < 0.22) {
        c.end = hardCeiling;
      } else if (curDur < minDur || curCps > cpsMax) {
        const neededForDur = Math.max(0, minDur - curDur);
        const neededForCps = Math.max(0, c.text.length / cpsMax - curDur);
        const wantExtend = Math.min(maxExtend, Math.max(neededForDur, neededForCps));
        c.end = Math.min(hardCeiling, c.end + wantExtend);
      }
    }

    c.end = Math.round(c.end * 1000) / 1000;
    c.dur = Math.round(Math.max(0.05, c.end - c.start) * 1000) / 1000;
    c.cps = Math.round((c.text.length / Math.max(0.1, c.dur)) * 10) / 10;
  }
}

export function computeCueStats(cues, opts = {}) {
  if (!cues.length) {
    return { naturalBoundaryRate: 0, avgCps: 0, cpsViol: 0, shortViol: 0, longViol: 0 };
  }
  let natBound = 0;
  let cpsViol = 0;
  let shortViol = 0;
  let longViol = 0;
  let charsTotal = 0;
  let durTotal = 0;

  for (const c of cues) {
    charsTotal += c.text.length;
    durTotal += Math.max(0.1, c.dur);
    if (hasSentenceFinalPunct(c.text)) natBound++;
    if (c.cps > (opts.cpsMax ?? 17)) cpsViol++;
    if (c.dur < (opts.minDur ?? 1.2)) shortViol++;
    if (c.dur > (opts.maxDur ?? 6.0)) longViol++;
  }

  return {
    naturalBoundaryRate: Math.round((natBound / cues.length) * 100),
    avgCps: Number((charsTotal / durTotal).toFixed(1)),
    cpsViol,
    shortViol,
    longViol,
  };
}
