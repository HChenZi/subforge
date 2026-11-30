import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  getEnginesDir,
  getModelsDir,
  loadRuntimeState,
  loadModelRegistry,
} from './paths.js';

const execFileAsync = promisify(execFile);

/**
 * Discovers existing local binaries (ffmpeg, crispasr, llama-server, whisper-cli),
 * live OpenAI-compatible servers (Ollama, LM Studio, llama-server), and local GGUF models
 * so users never have to re-download weights or engines they already own.
 */

async function whichBinary(name) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(cmd, [name], { windowsHide: true, timeout: 3000 });
    const first = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && fs.existsSync(l));
    return first || null;
  } catch {
    return null;
  }
}

function findFileRecursive(rootDir, targetFileNames, maxDepth = 3) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const targetsLower = new Set(targetFileNames.map((n) => n.toLowerCase()));

  function walk(dir, depth) {
    if (depth > maxDepth) return null;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && targetsLower.has(e.name.toLowerCase())) {
        return full;
      }
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) {
        const found = walk(path.join(dir, e.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(rootDir, 0);
}

async function probeOpenAiEndpoint(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data?.data || []).map((m) => m.id).filter(Boolean);
    return { api: `${baseUrl}/v1/chat/completions`, models };
  } catch {
    return null;
  }
}

export async function discoverLocalEnvironment(cfg = {}) {
  const state = loadRuntimeState(cfg);
  const enginesDir = getEnginesDir(cfg);
  const modelsDir = getModelsDir(cfg);
  const ext = process.platform === 'win32' ? '.exe' : '';

  // 1. Discover binaries
  const macFfmpegFull =
    process.platform === 'darwin'
      ? ['/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg', '/usr/local/opt/ffmpeg-full/bin/ffmpeg'].find((p) =>
          fs.existsSync(p)
        ) || null
      : null;

  const ffmpegExe =
    (cfg.runtime?.ffmpegExe && fs.existsSync(cfg.runtime.ffmpegExe) ? cfg.runtime.ffmpegExe : null) ||
    state.linkedEngines?.ffmpeg ||
    findFileRecursive(path.join(enginesDir, 'ffmpeg-static'), [`ffmpeg${ext}`]) ||
    macFfmpegFull ||
    (await whichBinary(`ffmpeg${ext}`)) ||
    (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : null);

  const crispasrExe =
    (cfg.asr?.exe && fs.existsSync(cfg.asr.exe) ? cfg.asr.exe : null) ||
    state.linkedEngines?.crispasr ||
    findFileRecursive(enginesDir, [`crispasr${ext}`]) ||
    (await whichBinary(`crispasr${ext}`));

  const whisperExe =
    state.linkedEngines?.['whisper-cpp'] ||
    findFileRecursive(path.join(enginesDir, 'whisper-cpp'), [`whisper-cli${ext}`, `main${ext}`]) ||
    (await whichBinary(`whisper-cli${ext}`));

  const llamaServerExe =
    state.linkedEngines?.['llama-server'] ||
    findFileRecursive(enginesDir, [`llama-server${ext}`]) ||
    (await whichBinary(`llama-server${ext}`));

  const ytDlpExe =
    (cfg.runtime?.ytDlpExe && fs.existsSync(cfg.runtime.ytDlpExe) ? cfg.runtime.ytDlpExe : null) ||
    state.linkedEngines?.['yt-dlp'] ||
    findFileRecursive(path.join(enginesDir, 'yt-dlp'), [`yt-dlp${ext}`, 'yt-dlp_macos', 'yt-dlp_linux']) ||
    (await whichBinary(`yt-dlp${ext}`));

  // 2. Discover local GGUF models by scanning managed dir, config paths, linked models, and extraModelDirs
  const scanDirs = new Set([modelsDir]);
  if (cfg.asr?.model && fs.existsSync(path.dirname(cfg.asr.model))) {
    scanDirs.add(path.dirname(cfg.asr.model));
  }
  for (const d of cfg.runtime?.extraModelDirs || []) {
    if (d && fs.existsSync(d)) scanDirs.add(path.resolve(d));
  }

  const ggufIndex = new Map();
  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const lower = e.name.toLowerCase();
        if (e.isFile() && (lower.endsWith('.gguf') || lower.endsWith('.bin'))) {
          const full = path.join(dir, e.name);
          ggufIndex.set(lower, {
            path: full,
            sizeBytes: fs.statSync(full).size,
          });
        }
      }
    } catch { /* ignore */ }
  }

  const registry = loadModelRegistry();
  const installedModels = {};
  for (const m of registry.models || []) {
    const linked = state.linkedModels?.[m.id];
    if (linked && fs.existsSync(linked)) {
      installedModels[m.id] = {
        path: linked,
        sizeBytes: fs.statSync(linked).size,
        source: 'linked',
      };
      continue;
    }
    const byName = ggufIndex.get(String(m.source?.file || '').toLowerCase());
    if (byName) {
      installedModels[m.id] = { ...byName, source: 'discovered' };
    }
  }

  // 3. Probe running OpenAI-compatible endpoints (Ollama, LM Studio, llama-server)
  const candidateOrigins = [
    'http://127.0.0.1:8084',
    'http://127.0.0.1:8083',
    'http://127.0.0.1:8082',
    'http://127.0.0.1:8080',
    'http://127.0.0.1:11434',
    'http://127.0.0.1:1234',
  ];
  const liveServers = (await Promise.all(candidateOrigins.map(probeOpenAiEndpoint))).filter(Boolean);

  return {
    engines: {
      ffmpeg: ffmpegExe,
      crispasr: crispasrExe,
      whisperCpp: whisperExe,
      llamaServer: llamaServerExe,
      ytDlp: ytDlpExe,
    },
    installedModels,
    liveServers,
    scannedDirs: [...scanDirs],
  };
}
