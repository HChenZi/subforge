/**
 * SRT / WebVTT / ASS parsing, timestamp formatting, and multi-language balanced line wrapping.
 */
import { getLanguageProfile } from './languages/index.js';
import { hasTargetScript } from './languages/script-detect.js';
import { wrapSubtitle, wrapSubtitleCjk } from './languages/wrap.js';

export { wrapSubtitle };

export function wrapSubtitleZh(text, maxWidth = 20) {
  return wrapSubtitleCjk(text, maxWidth);
}

export function formatSrtTime(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(clamped * 1000);
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return (
    String(hours).padStart(2, '0') + ':' +
    String(minutes).padStart(2, '0') + ':' +
    String(seconds).padStart(2, '0') + ',' +
    String(ms).padStart(3, '0')
  );
}

export function formatVttTime(sec) {
  return formatSrtTime(sec).replace(',', '.');
}

/**
 * Parses standard or YouTube-exported SRT content (strips UTF-8 BOM, HTML tags,
 * deduplicates rolling overlap lines).
 */
export function parseSrt(rawContent) {
  if (!rawContent) return [];
  const cleaned = String(rawContent).replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];

  const blocks = cleaned.split(/\r?\n\s*\r?\n/);
  const cues = [];
  const timeRe = /(\d{2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[.,](\d{3})/;

  for (const blk of blocks) {
    const lines = blk
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;

    let tmIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('-->')) {
        tmIdx = i;
        break;
      }
    }
    if (tmIdx < 0 || tmIdx >= lines.length - 1) continue;

    const m = lines[tmIdx].match(timeRe);
    if (!m) continue;

    const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
    const end = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
    if (end <= start) continue;

    const text = lines
      .slice(tmIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;

    const prev = cues[cues.length - 1];
    if (prev && prev.text === text && Math.abs(start - prev.end) < 0.15) {
      prev.end = end;
      prev.dur = Math.round((prev.end - prev.start) * 1000) / 1000;
      prev.cps = Math.round((prev.text.length / Math.max(0.1, prev.dur)) * 10) / 10;
      continue;
    }

    const dur = Math.round((end - start) * 1000) / 1000;
    cues.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      dur,
      text,
      cps: Math.round((text.length / Math.max(0.1, dur)) * 10) / 10,
    });
  }
  return cues;
}

export function buildSrtFiles(
  cues,
  targetTexts,
  {
    maxCharsPerLine = 0,
    bilingual = true,
    rejectedSet = null,
    sourceLang = 'en',
    targetLang = 'zh-CN',
  } = {}
) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const fallbackTag = `[${srcProf.fileTag.toUpperCase()}] `;
  const lineWidth = Number(maxCharsPerLine) > 0 ? Number(maxCharsPerLine) : tgtProf.maxLineChars;

  const targetBlocks = [];
  const biBlocks = [];
  let fallbackCount = 0;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const isRejected = rejectedSet ? rejectedSet.has(i) : !hasTargetScript(targetTexts[i] ?? '', tgtProf);
    let display = isRejected
      ? wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars)
      : wrapSubtitle(targetTexts[i] ?? cue.text, targetLang, lineWidth);

    if (isRejected && !display.startsWith(fallbackTag)) {
      display = `${fallbackTag}${display}`;
      fallbackCount++;
    }

    const timeLine = `${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}`;
    targetBlocks.push(`${i + 1}\r\n${timeLine}\r\n${display}\r\n`);
    if (bilingual) {
      const wrappedSrc = wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars);
      biBlocks.push(`${i + 1}\r\n${timeLine}\r\n${display}\r\n${wrappedSrc}\r\n`);
    }
  }

  const targetSrt = targetBlocks.join('\r\n');
  const biSrt = bilingual ? biBlocks.join('\r\n') : null;

  return {
    targetSrt,
    zhSrt: targetSrt,
    biSrt,
    fallbackCount,
    enFallbackCount: fallbackCount,
  };
}

export function buildVttFile(
  cues,
  targetTexts,
  {
    maxCharsPerLine = 0,
    bilingual = true,
    rejectedSet = null,
    sourceLang = 'en',
    targetLang = 'zh-CN',
  } = {}
) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const lineWidth = Number(maxCharsPerLine) > 0 ? Number(maxCharsPerLine) : tgtProf.maxLineChars;
  const blocks = ['WEBVTT', ''];

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const isRejected = rejectedSet ? rejectedSet.has(i) : !hasTargetScript(targetTexts[i] ?? '', tgtProf);
    const display = isRejected
      ? wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars)
      : wrapSubtitle(targetTexts[i] ?? cue.text, targetLang, lineWidth);

    const timeLine = `${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}`;
    if (bilingual && !isRejected) {
      const wrappedSrc = wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars);
      blocks.push(`${i + 1}\r\n${timeLine}\r\n${display}\r\n${wrappedSrc}`);
    } else {
      blocks.push(`${i + 1}\r\n${timeLine}\r\n${display}`);
    }
  }

  return blocks.join('\r\n\r\n') + '\r\n';
}

export function formatAssTime(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const totalCs = Math.round(clamped * 100);
  const hours = Math.floor(totalCs / 360000);
  const minutes = Math.floor((totalCs % 360000) / 6000);
  const seconds = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * Generates a styled bilingual ASS subtitle file (primary large crisp translation on Layer 1
 * + compact semi-transparent secondary source line on Layer 0, optimized for coding screencasts).
 */
export function buildAssFile(
  cues,
  targetTexts,
  {
    maxCharsPerLine = 0,
    bilingual = true,
    rejectedSet = null,
    sourceLang = 'en',
    targetLang = 'zh-CN',
  } = {}
) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const lineWidth = Number(maxCharsPerLine) > 0 ? Number(maxCharsPerLine) : tgtProf.maxLineChars;
  const escAss = (s) => String(s || '').replace(/\r?\n/g, '\\N');

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1920',
    'PlayResY: 1080',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Primary,Microsoft YaHei,54,&H00FFFFFF,&H0000FFFF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,2.5,0.8,2,40,40,52,1',
    'Style: Secondary,Segoe UI,34,&H00D8DDE6,&H0000FFFF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,1.8,0.5,2,40,40,14,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const start = formatAssTime(cue.start);
    const end = formatAssTime(cue.end);
    const isRejected = rejectedSet ? rejectedSet.has(i) : !hasTargetScript(targetTexts[i] ?? '', tgtProf);
    const display = isRejected
      ? wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars)
      : wrapSubtitle(targetTexts[i] ?? cue.text, targetLang, lineWidth);

    if (bilingual) {
      const wrappedSrc = wrapSubtitle(cue.text, sourceLang, srcProf.maxLineChars);
      events.push(`Dialogue: 0,${start},${end},Secondary,,0,0,0,,${escAss(wrappedSrc)}`);
    }
    events.push(`Dialogue: 1,${start},${end},Primary,,0,0,0,,${escAss(display)}`);
  }

  return [...header, ...events, ''].join('\r\n');
}

export function buildSourceSrt(cues) {
  return cues
    .map((c, i) => `${i + 1}\r\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\r\n${c.text}\r\n`)
    .join('\r\n');
}

export function buildEnSrt(cues) {
  return buildSourceSrt(cues);
}
