import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { throwIfAborted } from './events.js';

const execFileAsync = promisify(execFile);

/**
 * FFmpeg Hard-Subtitle Burn-in Utility (`.ass` / `.srt` -> `.mp4`).
 * Safely escapes Windows drive letters (`C\:/...`), backslashes, single quotes,
 * brackets, colons, and commas for FFmpeg libass filtergraphs.
 */

export function escapeFfmpegFilterPath(filePath) {
  const forward = path.resolve(filePath).replace(/\\/g, '/');
  return forward
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

export function buildSubtitleBurnFilter(subtitlePath) {
  const ext = path.extname(subtitlePath).toLowerCase();
  const escaped = escapeFfmpegFilterPath(subtitlePath);
  if (ext === '.ass' || ext === '.ssa') {
    return `ass=filename='${escaped}'`;
  }
  return `subtitles=filename='${escaped}'`;
}

export async function burnSubtitlesToVideo({
  videoPath,
  subtitlePath,
  outputPath,
  ffmpegExe = 'ffmpeg',
  videoCodec = 'libx264',
  preset = 'veryfast',
  crf = 20,
  signal = null,
  execRunner = null,
}) {
  throwIfAborted(signal);
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`Source video not found for burn-in: ${videoPath}`);
  }
  if (!subtitlePath || !fs.existsSync(subtitlePath)) {
    throw new Error(`Subtitle file not found for burn-in: ${subtitlePath}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpOut = `${outputPath}.part.${process.pid}.mp4`;
  const vf = buildSubtitleBurnFilter(subtitlePath);

  const args = [
    '-y',
    '-loglevel', 'error',
    '-i', path.resolve(videoPath),
    '-vf', vf,
    '-c:v', videoCodec,
    '-preset', preset,
    '-crf', String(crf),
    '-c:a', 'copy',
    '-movflags', '+faststart',
    tmpOut,
  ];

  const run =
    execRunner ||
    ((exe, a, o) =>
      execFileAsync(exe, a, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...o }));

  try {
    await run(ffmpegExe, args, signal ? { signal } : {});
    if (fs.existsSync(tmpOut)) {
      fs.renameSync(tmpOut, outputPath);
    }
    return outputPath;
  } catch (err) {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch { /* ignore */ }
    if (err.code === 'ENOENT') {
      throw new Error(`\`${ffmpegExe}\` executable not found. Install FFmpeg via SubForge Models & Engines.`);
    }
    const stderrText = String(err.stderr || '').trim();
    if (/No such filter:\s*'?(?:ass|subtitles)'?/i.test(stderrText)) {
      const hint =
        process.platform === 'darwin'
          ? 'On macOS, Homebrew default `ffmpeg` omits libass; run `brew install ffmpeg-full` (SubForge will auto-detect it).'
          : 'Install an FFmpeg build compiled with `--enable-libass`.';
      throw new Error(`FFmpeg at \`${ffmpegExe}\` does not include the libass subtitle filter. ${hint}`);
    }
    const stderrTail = stderrText ? `\n${stderrText.slice(-600)}` : '';
    if (stderrTail) {
      throw new Error(`${err.message}${stderrTail}`);
    }
    throw err;
  }
}
