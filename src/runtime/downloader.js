import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWriteFileSync } from '../config.js';
import { throwIfAborted } from '../events.js';

const execFileAsync = promisify(execFile);

/**
 * Zero-dependency HTTP Range multi-segment downloader with pause/resume,
 * HuggingFace mirror switching, streaming SHA-256 verification, and native `tar` extraction.
 */

export function buildHfDownloadUrl(repo, file, cfg = {}) {
  const useMirror = Boolean(cfg.runtime?.hfMirror);
  const base = (useMirror
    ? cfg.runtime?.hfMirrorEndpoint || 'https://hf-mirror.com'
    : cfg.runtime?.hfEndpoint || 'https://huggingface.co'
  ).replace(/\/+$/, '');
  return `${base}/${repo}/resolve/main/${encodeURIComponent(file).replace(/%2F/g, '/')}`;
}

export async function resolveGitHubReleaseAsset(repo, assetRegexStr, cfg = {}, signal = null) {
  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetch(apiUrl, {
    headers: {
      'User-Agent': 'SubForge/0.0.1',
      Accept: 'application/vnd.github+json',
    },
    signal,
  });
  if (!res.ok) {
    throw new Error(`GitHub API error (${res.status}) fetching latest release for ${repo}`);
  }
  const release = await res.json();
  const re = new RegExp(assetRegexStr, 'i');
  const asset = (release.assets || []).find((a) => re.test(a.name));
  if (!asset) {
    throw new Error(`No release asset matching /${assetRegexStr}/ in ${repo} (${release.tag_name})`);
  }
  const prefix = String(cfg.runtime?.githubMirrorPrefix || '').trim();
  const downloadUrl = prefix
    ? `${prefix.replace(/\/+$/, '')}/${asset.browser_download_url}`
    : asset.browser_download_url;

  return {
    tag: release.tag_name,
    name: asset.name,
    sizeBytes: asset.size,
    url: downloadUrl,
  };
}

export async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function extractSha256FromHeaders(headers) {
  const raw = headers.get('x-linked-etag') || headers.get('etag') || '';
  const cleaned = raw.replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim();
  return /^[a-f0-9]{64}$/i.test(cleaned) ? cleaned.toLowerCase() : '';
}

async function probeRemoteFile(url, signal) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal,
    });
    if (res.ok) {
      const len = Number(res.headers.get('content-length') || 0);
      const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
      return {
        finalUrl: res.url || url,
        totalBytes: len,
        acceptRanges,
        remoteSha256: extractSha256FromHeaders(res.headers),
      };
    }
  } catch { /* fallback to range probe */ }

  const res = await fetch(url, {
    method: 'GET',
    headers: { Range: 'bytes=0-0' },
    redirect: 'follow',
    signal,
  });
  if (res.status === 206) {
    const cr = res.headers.get('content-range') || '';
    const m = cr.match(/\/(\d+)$/);
    const totalBytes = m ? Number(m[1]) : 0;
    const remoteSha256 = extractSha256FromHeaders(res.headers);
    await res.body?.cancel().catch(() => {});
    return { finalUrl: res.url || url, totalBytes, acceptRanges: true, remoteSha256 };
  }
  const totalBytes = Number(res.headers.get('content-length') || 0);
  const remoteSha256 = extractSha256FromHeaders(res.headers);
  await res.body?.cancel().catch(() => {});
  return { finalUrl: res.url || url, totalBytes, acceptRanges: false, remoteSha256 };
}

export async function downloadFileWithResume({
  id = 'download',
  url,
  destPath,
  expectedSha256 = '',
  chunkSize = 16 * 1024 * 1024,
  concurrency = 4,
  signal = null,
  onProgress = null,
}) {
  throwIfAborted(signal);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const partPath = `${destPath}.part`;
  const metaPath = `${destPath}.download.json`;

  const probe = await probeRemoteFile(url, signal);
  const totalBytes = probe.totalBytes;
  const finalUrl = probe.finalUrl;

  const t0 = Date.now();
  let downloadedBytes = 0;

  const emitProgress = (status = 'downloading') => {
    if (!onProgress) return;
    const elapsedSec = Math.max(0.1, (Date.now() - t0) / 1000);
    const speedBps = Math.round(downloadedBytes / elapsedSec);
    const remaining = Math.max(0, totalBytes - downloadedBytes);
    const etaSec = speedBps > 0 ? Math.round(remaining / speedBps) : null;
    const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
    onProgress({ id, status, downloadedBytes, totalBytes, percent, speedBps, etaSec });
  };

  if (probe.acceptRanges && totalBytes > chunkSize) {
    const numChunks = Math.ceil(totalBytes / chunkSize);
    let completedSet = new Set();

    if (fs.existsSync(metaPath) && fs.existsSync(partPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (saved.totalBytes === totalBytes && saved.chunkSize === chunkSize && Array.isArray(saved.completed)) {
          completedSet = new Set(saved.completed);
        }
      } catch { /* start fresh */ }
    }

    const handle = await fsp.open(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
    try {
      await handle.truncate(totalBytes);
      for (const idx of completedSet) {
        const start = idx * chunkSize;
        const end = Math.min(totalBytes - 1, start + chunkSize - 1);
        downloadedBytes += end - start + 1;
      }
      emitProgress('downloading');

      const pending = [];
      for (let i = 0; i < numChunks; i++) {
        if (!completedSet.has(i)) pending.push(i);
      }

      let cursor = 0;
      async function worker() {
        while (true) {
          throwIfAborted(signal);
          const pos = cursor++;
          if (pos >= pending.length) break;
          const chunkIdx = pending[pos];
          const start = chunkIdx * chunkSize;
          const end = Math.min(totalBytes - 1, start + chunkSize - 1);

          let attempts = 0;
          while (true) {
            throwIfAborted(signal);
            try {
              const res = await fetch(finalUrl, {
                headers: { Range: `bytes=${start}-${end}` },
                signal,
              });
              if (!res.ok && res.status !== 206) {
                throw new Error(`HTTP ${res.status} on chunk ${chunkIdx}`);
              }
              const buf = Buffer.from(await res.arrayBuffer());
              await handle.write(buf, 0, buf.length, start);
              completedSet.add(chunkIdx);
              downloadedBytes += buf.length;
              atomicWriteFileSync(
                metaPath,
                JSON.stringify({ totalBytes, chunkSize, completed: [...completedSet] })
              );
              emitProgress('downloading');
              break;
            } catch (err) {
              if (err.name === 'AbortError' || signal?.aborted) throw err;
              attempts++;
              if (attempts >= 3) throw err;
              await new Promise((r) => setTimeout(r, 800 * attempts));
            }
          }
        }
      }

      const workers = Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker());
      await Promise.all(workers);
    } finally {
      await handle.close();
    }
  } else {
    // Single-stream download
    const res = await fetch(finalUrl, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${finalUrl}`);
    const out = fs.createWriteStream(partPath);
    try {
      for await (const chunk of res.body) {
        throwIfAborted(signal);
        out.write(chunk);
        downloadedBytes += chunk.length;
        emitProgress('downloading');
      }
      await new Promise((resolve, reject) => {
        out.end(resolve);
        out.on('error', reject);
      });
    } catch (err) {
      out.destroy();
      throw err;
    }
  }

  const shaToVerify = expectedSha256 || probe.remoteSha256 || '';
  if (shaToVerify) {
    emitProgress('verifying');
    const actual = await computeFileSha256(partPath);
    if (actual.toLowerCase() !== shaToVerify.toLowerCase()) {
      try { fs.unlinkSync(partPath); } catch { /* ignore */ }
      try { fs.unlinkSync(metaPath); } catch { /* ignore */ }
      throw new Error(`SHA-256 mismatch: expected ${shaToVerify}, got ${actual}`);
    }
  }

  fs.renameSync(partPath, destPath);
  if (fs.existsSync(metaPath)) {
    try { fs.unlinkSync(metaPath); } catch { /* ignore */ }
  }
  emitProgress('completed');
  return { destPath, totalBytes: fs.statSync(destPath).size };
}

/**
 * Extracts .zip / .tar.gz / .tar.xz archives using the OS built-in `tar`
 * (available natively on Windows 10/11, macOS, and Linux — zero npm deps).
 */
export async function extractArchiveNative(archivePath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  await execFileAsync('tar', ['-xf', archivePath, '-C', targetDir], {
    windowsHide: true,
    timeout: 120000,
  });
  return targetDir;
}
