import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getLanguageProfile } from './languages/index.js';

const execFileAsync = promisify(execFile);

export const MEDIA_EXT_PRIORITY = ['.m4a', '.opus', '.mp3', '.flac', '.ogg', '.wav', '.mkv', '.mp4', '.webm', '.mov'];

/**
 * Resolves either a standalone media file (`/path/to/talk.mp4`) OR an episode directory
 * (`/path/to/talk/`) into a normalized target descriptor.
 */
export function resolveInputTarget(targetPath) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Input target not found: ${targetPath}`);
  }
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const outputDir = path.dirname(targetPath);
    const ext = path.extname(targetPath);
    const baseName = path.basename(targetPath, ext);
    return {
      isSingleFile: true,
      mediaFile: targetPath,
      episodeDir: outputDir,
      baseName,
    };
  }
  return {
    isSingleFile: false,
    mediaFile: null,
    episodeDir: targetPath,
    baseName: path.basename(targetPath),
  };
}

export function findEpisodeMediaSource(episodeDir, explicitMediaFile = null, baseNameHint = null) {
  if (explicitMediaFile) {
    const isWav16 = path.basename(explicitMediaFile).toLowerCase() === 'audio16k.wav';
    return { path: explicitMediaFile, isPreExtractedWav: isWav16 };
  }

  const entries = fs.readdirSync(episodeDir, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);

  // Prefer exact `<baseNameHint>.<ext>` match when inspecting a single-file output in a shared folder
  if (baseNameHint) {
    const lowerHint = String(baseNameHint).toLowerCase();
    for (const ext of MEDIA_EXT_PRIORITY) {
      const exact = files.find((f) => f.toLowerCase() === `${lowerHint}${ext}`);
      if (exact) {
        return { path: path.join(episodeDir, exact), isPreExtractedWav: false };
      }
    }
  }

  if (files.includes('audio16k.wav')) {
    const p = path.join(episodeDir, 'audio16k.wav');
    if (fs.statSync(p).size > 1024) return { path: p, isPreExtractedWav: true };
  }
  if (files.includes('audio.m4a')) {
    return { path: path.join(episodeDir, 'audio.m4a'), isPreExtractedWav: false };
  }

  for (const ext of MEDIA_EXT_PRIORITY) {
    const match = files.find((f) => f.toLowerCase().endsWith(ext) && f.toLowerCase() !== 'audio16k.wav');
    if (match) {
      return { path: path.join(episodeDir, match), isPreExtractedWav: false };
    }
  }
  return null;
}

export function findOfficialSourceSrt(episodeDir, baseName = null, sourceLang = 'en') {
  const srcTag = getLanguageProfile(sourceLang, 'en').fileTag.toLowerCase();
  const suffix = `.${srcTag}.srt`;
  const asrSuffix = `.asr.${srcTag}.srt`;
  const entries = fs.readdirSync(episodeDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isFile()) continue;
    const lower = e.name.toLowerCase();
    if (!lower.endsWith(suffix) || lower.endsWith(asrSuffix)) continue;
    if (baseName && lower !== `${baseName.toLowerCase()}${suffix}`) {
      continue;
    }
    const full = path.join(episodeDir, e.name);
    if (fs.statSync(full).size > 16) return full;
  }
  return null;
}

export function findOfficialEnglishSrt(episodeDir, baseName = null) {
  return findOfficialSourceSrt(episodeDir, baseName, 'en');
}

export function findCachedAsrJson(baseName, stem, workDir, legacyWorkDir, mediaRoot = null) {
  const hashedCandidates = [path.join(workDir, `${stem}.json`)];
  if (legacyWorkDir) {
    hashedCandidates.push(path.join(legacyWorkDir, `${stem}.json`));
  }
  for (const p of hashedCandidates) {
    if (fs.existsSync(p) && fs.statSync(p).size > 64) return p;
  }

  if (legacyWorkDir) {
    const toLegacy = (s) =>
      s.replace(/[^A-Za-z0-9-]/g, ' ').trim().replace(/\s+/g, '-').slice(0, 40);
    const legacyV1 = toLegacy(baseName);
    const legacyTrimmed = legacyV1.replace(/-+$/g, '');

    if (mediaRoot && fs.existsSync(mediaRoot)) {
      const samePrefixCount = fs
        .readdirSync(mediaRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && toLegacy(d.name) === legacyV1).length;
      if (samePrefixCount > 1) return null;
    }

    for (const cand of [
      path.join(legacyWorkDir, `${legacyV1}.json`),
      path.join(legacyWorkDir, `${legacyTrimmed}.json`),
    ]) {
      if (fs.existsSync(cand) && fs.statSync(cand).size > 64) return cand;
    }
  }

  return null;
}

export async function extractLocalWav16k(episodeDir, workWavPath, explicitMediaFile = null, opts = {}) {
  const src = findEpisodeMediaSource(episodeDir, explicitMediaFile);
  if (!src) {
    throw new Error(`No audio/video media file found in ${episodeDir}`);
  }
  fs.mkdirSync(path.dirname(workWavPath), { recursive: true });

  if (src.isPreExtractedWav) {
    fs.copyFileSync(src.path, workWavPath);
    return workWavPath;
  }

  const ffmpegExe = opts.ffmpegExe || 'ffmpeg';
  const audioFilter = opts.audioFilter !== false ? 'highpass=f=70' : '';
  const ffArgs = ['-y', '-loglevel', 'error', '-i', src.path, '-vn'];
  if (audioFilter) {
    ffArgs.push('-af', audioFilter);
  }
  ffArgs.push('-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', workWavPath);

  try {
    await execFileAsync(
      ffmpegExe,
      ffArgs,
      { windowsHide: true, maxBuffer: 10 * 1024 * 1024, ...(opts.signal ? { signal: opts.signal } : {}) }
    );
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`\`${ffmpegExe}\` executable not found. Install FFmpeg or download it from SubForge Engine Manager.`);
    }
    throw err;
  }
  return workWavPath;
}

export function stageAsciiHotwords(hotwordsSrcPath, workDir) {
  if (!hotwordsSrcPath || !fs.existsSync(hotwordsSrcPath)) return null;
  fs.mkdirSync(workDir, { recursive: true });
  const localHotwords = path.join(workDir, '_hotwords_ascii.txt');
  const content = fs.readFileSync(hotwordsSrcPath, 'utf8').replace(/^\uFEFF/, '');
  fs.writeFileSync(localHotwords, content, 'utf8');
  return localHotwords;
}

export async function runCrispAsr(workWavPath, outJsonPath, asrCfg, workDir, opts = {}) {
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  const outPrefix = outJsonPath.replace(/\.json$/i, '');
  const localHotwords = stageAsciiHotwords(asrCfg.hotwordsFile, workDir);

  const args = [
    '--backend', asrCfg.backend || 'qwen3-1.7b',
    '-m', asrCfg.model,
    '-f', workWavPath,
    '-ojf',
    '-of', outPrefix,
  ];
  if (asrCfg.language && asrCfg.language !== 'auto') {
    args.push('-l', asrCfg.language);
  }
  if (asrCfg.alignerModel) {
    args.push('-am', asrCfg.alignerModel);
  }
  if (localHotwords) {
    args.push('--hotwords-file', localHotwords);
  }
  if (Array.isArray(asrCfg.extraArgs) && asrCfg.extraArgs.length > 0) {
    args.push(...asrCfg.extraArgs.map(String));
  }

  const env = { ...process.env };
  if (asrCfg.vulkanDevice !== undefined && asrCfg.vulkanDevice !== '') {
    env.GGML_VK_VISIBLE_DEVICES = String(asrCfg.vulkanDevice);
  }

  try {
    await execFileAsync(asrCfg.exe, args, {
      env,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (fs.existsSync(outJsonPath) && fs.statSync(outJsonPath).size > 64) {
      return outJsonPath;
    }
    if (err.code === 'ENOENT') {
      throw new Error(`ASR executable not found: "${asrCfg.exe}". Configure \`asr.exe\` in config/local.json.`);
    }
    const hexCode = typeof err.code === 'number' ? ` (exit=${err.code} / 0x${(err.code >>> 0).toString(16)})` : '';
    const stderrTail = err.stderr ? `\n${String(err.stderr).trim().slice(-400)}` : '';
    throw new Error(`ASR failed${hexCode}: ${err.message}${stderrTail}`);
  }

  if (!fs.existsSync(outJsonPath)) {
    fs.writeFileSync(outJsonPath, JSON.stringify({ transcription: [] }, null, 2), 'utf8');
  }
  return outJsonPath;
}
