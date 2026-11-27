import path from 'node:path';

/**
 * Canonical Language Profile Registry for SubForge v2.0.
 * Maps BCP-47 language codes to script metadata, wrapping widths, QC ratios,
 * ASR codes, and backward-compatible subtitle filename tags.
 */

export const LANGUAGES = Object.freeze({
  'zh-CN': {
    id: 'zh-CN',
    fileTag: 'zh',
    asrCode: 'zh',
    name: 'Simplified Chinese',
    nativeName: '简体中文',
    script: 'han',
    spaceDelimited: false,
    maxLineChars: 20,
    ratioRange: [0.14, 2.2],
  },
  'zh-TW': {
    id: 'zh-TW',
    fileTag: 'zh-TW',
    asrCode: 'zh',
    name: 'Traditional Chinese',
    nativeName: '繁體中文',
    script: 'han',
    spaceDelimited: false,
    maxLineChars: 20,
    ratioRange: [0.14, 2.2],
  },
  en: {
    id: 'en',
    fileTag: 'en',
    asrCode: 'en',
    name: 'English',
    nativeName: 'English',
    script: 'latin',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 4.5],
  },
  ja: {
    id: 'ja',
    fileTag: 'ja',
    asrCode: 'ja',
    name: 'Japanese',
    nativeName: '日本語',
    script: 'jpan',
    spaceDelimited: false,
    maxLineChars: 22,
    ratioRange: [0.2, 2.8],
  },
  ko: {
    id: 'ko',
    fileTag: 'ko',
    asrCode: 'ko',
    name: 'Korean',
    nativeName: '한국어',
    script: 'hangul',
    spaceDelimited: true,
    maxLineChars: 26,
    ratioRange: [0.2, 2.5],
  },
  es: {
    id: 'es',
    fileTag: 'es',
    asrCode: 'es',
    name: 'Spanish',
    nativeName: 'Español',
    script: 'latin',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 2.5],
  },
  fr: {
    id: 'fr',
    fileTag: 'fr',
    asrCode: 'fr',
    name: 'French',
    nativeName: 'Français',
    script: 'latin',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 2.6],
  },
  de: {
    id: 'de',
    fileTag: 'de',
    asrCode: 'de',
    name: 'German',
    nativeName: 'Deutsch',
    script: 'latin',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 2.6],
  },
  pt: {
    id: 'pt',
    fileTag: 'pt',
    asrCode: 'pt',
    name: 'Portuguese',
    nativeName: 'Português',
    script: 'latin',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 2.5],
  },
  ru: {
    id: 'ru',
    fileTag: 'ru',
    asrCode: 'ru',
    name: 'Russian',
    nativeName: 'Русский',
    script: 'cyrillic',
    spaceDelimited: true,
    maxLineChars: 42,
    ratioRange: [0.45, 2.5],
  },
});

const ALIAS_MAP = {
  zh: 'zh-CN',
  'zh-hans': 'zh-CN',
  'zh-cn': 'zh-CN',
  chs: 'zh-CN',
  'zh-hant': 'zh-TW',
  'zh-tw': 'zh-TW',
  'zh-hk': 'zh-TW',
  cht: 'zh-TW',
  eng: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  jp: 'ja',
  jpn: 'ja',
  kr: 'ko',
  kor: 'ko',
  spa: 'es',
  fra: 'fr',
  fre: 'fr',
  deu: 'de',
  ger: 'de',
  por: 'pt',
  'pt-br': 'pt',
  rus: 'ru',
};

export function normalizeLangCode(code, fallback = 'zh-CN') {
  if (!code) return fallback;
  const raw = String(code).trim();
  if (!raw || raw.toLowerCase() === 'auto') return 'auto';
  if (LANGUAGES[raw]) return raw;
  const lower = raw.toLowerCase();
  if (ALIAS_MAP[lower]) return ALIAS_MAP[lower];
  if (LANGUAGES[lower]) return lower;
  return fallback;
}

export function getLanguageProfile(code, fallback = 'zh-CN') {
  const norm = normalizeLangCode(code, fallback);
  if (norm === 'auto') return LANGUAGES[fallback] || LANGUAGES.en;
  return LANGUAGES[norm] || LANGUAGES[fallback] || LANGUAGES['zh-CN'];
}

export function listLanguages() {
  return Object.values(LANGUAGES);
}

/**
 * Generates output subtitle & sidecar paths for any (sourceLang, targetLang) pair.
 * Preserves exact v1 filenames (`.zh.srt`, `.zh-en.srt`, `.asr.en.srt`) when en -> zh-CN.
 */
export function buildSubtitleFilenames(episodeDir, baseName, sourceLang = 'en', targetLang = 'zh-CN', isSingleFile = false) {
  const srcProf = getLanguageProfile(sourceLang, 'en');
  const tgtProf = getLanguageProfile(targetLang, 'zh-CN');
  const srcTag = srcProf.fileTag;
  const tgtTag = tgtProf.fileTag;
  const isDefaultZh = tgtTag === 'zh';

  return {
    srcTag,
    tgtTag,
    targetSrtPath: path.join(episodeDir, `${baseName}.${tgtTag}.srt`),
    bilingualSrtPath: path.join(episodeDir, `${baseName}.${tgtTag}-${srcTag}.srt`),
    bilingualAssPath: path.join(episodeDir, `${baseName}.${tgtTag}-${srcTag}.ass`),
    targetVttPath: path.join(episodeDir, `${baseName}.${tgtTag}.vtt`),
    bilingualVttPath: path.join(episodeDir, `${baseName}.${tgtTag}-${srcTag}.vtt`),
    burnedVideoPath: path.join(episodeDir, `${baseName}.${tgtTag}.burned.mp4`),
    asrSourceSrtPath: path.join(episodeDir, `${baseName}.asr.${srcTag}.srt`),
    sourceJsonPath: isSingleFile
      ? path.join(episodeDir, `${baseName}.${srcTag}.json`)
      : path.join(episodeDir, `${srcTag}.json`),
    qcPath: isDefaultZh
      ? path.join(episodeDir, `${baseName}.qc.json`)
      : path.join(episodeDir, `${baseName}.${tgtTag}.qc.json`),
    metaPath: isDefaultZh
      ? path.join(episodeDir, `${baseName}.pipeline.meta.json`)
      : path.join(episodeDir, `${baseName}.${tgtTag}.pipeline.meta.json`),
    noSpeechPath: path.join(episodeDir, `${baseName}.no-speech.json`),
  };
}
