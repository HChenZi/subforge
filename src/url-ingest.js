import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWriteFileSync } from './config.js';
import { findEpisodeMediaSource } from './media.js';
import { throwIfAborted } from './events.js';

const execFileAsync = promisify(execFile);

/**
 * Online Video URL Ingestion via `yt-dlp` (YouTube, Bilibili, Lecture Portals, etc.).
 *
 * Downloads the video into `<mediaRoot>/<date - sanitized title [id]>/`, writes
 * `meta.json` and `<stem>.description` so SubForge's Context-Window LLM Translator
 * automatically disambiguates domain terms using the video's real title & description.
 */

export function isHttpUrl(input) {
  return /^https?:\/\/\S+$/i.test(String(input || '').trim());
}

export function sanitizeFolderTitle(rawTitle = '', uploadDate = '', videoId = '') {
  const cleanTitle = String(rawTitle || 'Untitled Video')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72)
    .trim();

  let datePrefix = '';
  if (/^\d{8}$/.test(String(uploadDate || ''))) {
    datePrefix = `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)} - `;
  }

  const cleanId = String(videoId || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 16);
  const idSuffix = cleanId ? ` [${cleanId}]` : '';
  return `${datePrefix}${cleanTitle || 'Video'}${idSuffix}`;
}

export async function ingestVideoUrl(url, cfg, opts = {}) {
  throwIfAborted(opts.signal);
  const ytDlpExe = opts.ytDlpExe || cfg.runtime?.ytDlpExe || 'yt-dlp';
  const ffmpegExe = opts.ffmpegExe || cfg.runtime?.ffmpegExe || '';
  const mediaRoot = path.resolve(cfg.mediaRoot || './media');
  const logger = opts.logger || console;
  const runCmd =
    opts.ytDlpRunner ||
    (async (exe, args, execOpts) => {
      try {
        return await execFileAsync(exe, args, {
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
          ...execOpts,
        });
      } catch (err) {
        if (err.code === 'ENOENT') {
          throw new Error(
            `\`${exe}\` not found. Install yt-dlp with one click in SubForge GUI (Models & Engines) or place yt-dlp in PATH.`
          );
        }
        throw err;
      }
    });

  fs.mkdirSync(mediaRoot, { recursive: true });
  logger.log(`[ingest] Probing video metadata via yt-dlp: ${url}`);

  const metaArgs = ['--dump-single-json', '--no-playlist', '--no-warnings', url];
  const { stdout } = await runCmd(ytDlpExe, metaArgs, opts.signal ? { signal: opts.signal } : {});
  const info = JSON.parse(String(stdout || '{}').trim() || '{}');

  const folderName = sanitizeFolderTitle(info.title, info.upload_date, info.id);
  const episodeDir = path.join(mediaRoot, folderName);
  fs.mkdirSync(episodeDir, { recursive: true });

  // Persist structured topic context for Stage 4 Context-Window LLM Disambiguation
  const metaPayload = {
    id: info.id || '',
    title: info.title || folderName,
    uploader: info.uploader || info.channel || '',
    uploadDate: info.upload_date || '',
    duration: info.duration || 0,
    webpageUrl: info.webpage_url || url,
    ingestedAt: new Date().toISOString(),
  };
  atomicWriteFileSync(path.join(episodeDir, 'meta.json'), JSON.stringify(metaPayload, null, 2));

  if (info.description && String(info.description).trim()) {
    atomicWriteFileSync(path.join(episodeDir, 'video.description'), String(info.description));
  }

  // Reuse existing media file when already downloaded unless --force
  const existing = !opts.force ? findEpisodeMediaSource(episodeDir) : null;
  if (existing?.path && fs.existsSync(existing.path)) {
    logger.log(`[ingest] Reusing cached media in ${folderName}`);
    return { episodeDir, folderName, meta: metaPayload, reused: true };
  }

  throwIfAborted(opts.signal);
  logger.log(`[ingest] Downloading media -> ${episodeDir}`);
  const outTemplate = path.join(episodeDir, `${folderName}.%(ext)s`);
  const dlArgs = [
    '--no-playlist',
    '--no-part',
    '-f',
    'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b',
    '--merge-output-format',
    'mp4',
    '-o',
    outTemplate,
  ];

  if (ffmpegExe && ffmpegExe !== 'ffmpeg' && fs.existsSync(ffmpegExe)) {
    dlArgs.push('--ffmpeg-location', ffmpegExe);
  }
  dlArgs.push(url);

  await runCmd(ytDlpExe, dlArgs, opts.signal ? { signal: opts.signal } : {});

  const downloaded = findEpisodeMediaSource(episodeDir);
  if (!downloaded?.path) {
    throw new Error(`yt-dlp completed but no media file was found in ${episodeDir}`);
  }

  return { episodeDir, folderName, mediaPath: downloaded.path, meta: metaPayload, reused: false };
}
