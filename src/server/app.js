import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PROJECT_ROOT,
  loadConfig,
  loadJson,
  atomicWriteFileSync,
  deepMerge,
} from '../config.js';
import { createEventBus } from '../events.js';
import { listLanguages, buildSubtitleFilenames } from '../languages/index.js';
import { probeHardware } from '../runtime/hardware.js';
import { discoverLocalEnvironment } from '../runtime/discover.js';
import { evaluateModelCompatibility } from '../runtime/offload-calc.js';
import { planSetupBundle } from '../runtime/onboarding.js';
import {
  getEnginesDir,
  getModelsDir,
  getPlatformKey,
  getUserSettingsPath,
  getUserGlossaryPath,
  loadEngineRegistry,
  loadModelRegistry,
  loadRuntimeState,
  saveRuntimeState,
} from '../runtime/paths.js';
import { findEpisodeMediaSource } from '../media.js';
import {
  buildHfDownloadUrl,
  resolveGitHubReleaseAsset,
  downloadFileWithResume,
  extractArchiveNative,
} from '../runtime/downloader.js';
import { LlamaProcessSupervisor } from '../runtime/process-supervisor.js';
import { VramScheduler } from '../runtime/vram-scheduler.js';
import { JobManager } from './job-manager.js';
import { parseSrt, buildSrtFiles, buildAssFile, buildVttFile } from '../srt.js';
import { burnSubtitlesToVideo } from '../burn.js';
import { evaluateCueTranslation } from '../qc.js';
import {
  resolveActiveLlmEndpoint,
  translateSingleCueWithLlm,
  loadEpisodeTopicContext,
} from '../context-translator.js';

function resolveWebRoot() {
  const candidates = [
    path.join(PROJECT_ROOT, 'src', 'web'),
    path.join(PROJECT_ROOT, 'web'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return candidates[0];
}

const WEB_ROOT = resolveWebRoot();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function isArchiveFilename(filename = '') {
  return /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|tar)$/i.test(String(filename));
}

export async function createSubForgeServer(opts = {}) {
  const sessionToken = opts.sessionToken || crypto.randomBytes(24).toString('hex');
  const bus = createEventBus();
  let cfg = loadConfig(opts.configOverrides || {});
  let env = await discoverLocalEnvironment(cfg);
  let hardware = await probeHardware({ llamaServerExe: env.engines.llamaServer });

  const supervisor = new LlamaProcessSupervisor({
    bus,
    idleUnloadSec: cfg.runtime?.idleUnloadSec ?? 300,
  });
  supervisor.installExitHooks({ watchStdinEof: Boolean(opts.watchStdinEof) });

  const vramScheduler = new VramScheduler({ supervisor, hardware, env, bus });
  const jobManager = new JobManager({
    bus,
    getConfig: () => cfg,
    vramScheduler,
  });

  const activeDownloads = new Map();
  const sseClients = new Set();
  let activeBundleSetup = null;

  bus.on('*', (evt) => {
    const line = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  async function refreshSystem() {
    cfg = loadConfig(opts.configOverrides || {});
    env = await discoverLocalEnvironment(cfg);
    hardware = await probeHardware({ llamaServerExe: env.engines.llamaServer });
    vramScheduler.env = env;
    vramScheduler.hardware = hardware;
  }

  async function performSingleDownload({ kind, id, acceptLicense = true, signal }) {
    if (kind === 'model') {
      const modReg = loadModelRegistry();
      const model = modReg.models.find((m) => m.id === id);
      if (!model) throw new Error(`Unknown model: ${id}`);
      const state = loadRuntimeState(cfg);
      if (acceptLicense && model.licenseId && !state.acceptedLicenses.includes(model.licenseId)) {
        state.acceptedLicenses.push(model.licenseId);
        saveRuntimeState(state, cfg);
      }
      const url = buildHfDownloadUrl(model.source.hf, model.source.file, cfg);
      const destPath = path.join(getModelsDir(cfg), model.source.file);
      await downloadFileWithResume({
        id,
        url,
        destPath,
        expectedSha256: model.sha256 || '',
        signal,
        onProgress: (p) => {
          const entry = activeDownloads.get(id);
          if (entry) entry.status = { ...p, kind };
          bus.emitDownload({ ...p, kind });
        },
      });
    } else {
      const engReg = loadEngineRegistry();
      const engine = engReg.engines.find((e) => e.id === id);
      if (!engine) throw new Error(`Unknown engine: ${id}`);
      const platSpec = engine.platforms?.[getPlatformKey()];
      if (!platSpec) throw new Error(`Engine ${id} not available for ${getPlatformKey()}`);
      const asset = await resolveGitHubReleaseAsset(platSpec.repo || engine.repo, platSpec.assetRegex, cfg, signal);
      const targetDir = path.join(getEnginesDir(cfg), engine.id);
      fs.mkdirSync(targetDir, { recursive: true });

      if (isArchiveFilename(asset.name)) {
        const archivePath = path.join(targetDir, asset.name);
        await downloadFileWithResume({
          id,
          url: asset.url,
          destPath: archivePath,
          signal,
          onProgress: (p) => {
            const entry = activeDownloads.get(id);
            if (entry) entry.status = { ...p, kind };
            bus.emitDownload({ ...p, kind });
          },
        });
        bus.emitDownload({ id, kind, status: 'extracting', percent: 99 });
        await extractArchiveNative(archivePath, targetDir);
        try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
      } else {
        const binDest = path.join(targetDir, platSpec.executable || asset.name);
        await downloadFileWithResume({
          id,
          url: asset.url,
          destPath: binDest,
          signal,
          onProgress: (p) => {
            const entry = activeDownloads.get(id);
            if (entry) entry.status = { ...p, kind };
            bus.emitDownload({ ...p, kind });
          },
        });
        if (process.platform !== 'win32') {
          try { fs.chmodSync(binDest, 0o755); } catch { /* ignore */ }
        }
      }
      bus.emitDownload({ id, kind, status: 'completed', percent: 100 });
    }
  }

  function isAuthorized(req, urlObj) {
    const hdr = req.headers['x-subforge-token'] || urlObj.searchParams.get('token');
    return hdr === sessionToken;
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    // Allow Tauri WebView origin or same-origin localhost
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$|^tauri:\/\/localhost$|^https?:\/\/tauri\.localhost$/i.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-SubForge-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Static Web UI (disk first, fallback to Node 22 SEA embedded assets for standalone subforge-cli)
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = (pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')).replace(/\\/g, '/');
        if (rel.includes('..')) {
          res.writeHead(400);
          res.end('Bad Request');
          return;
        }
        const full = path.resolve(WEB_ROOT, rel);
        const onDisk = full.startsWith(WEB_ROOT) && fs.existsSync(full) && !fs.statSync(full).isDirectory();
        const ext = path.extname(rel).toLowerCase();

        if (onDisk) {
          if (ext === '.html') {
            let html = fs.readFileSync(full, 'utf8');
            html = html.replace(
              '</head>',
              `<script>window.__SUBFORGE_TOKEN__=${JSON.stringify(sessionToken)};</script></head>`
            );
            res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-store' });
            res.end(html);
            return;
          }
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(full).pipe(res);
          return;
        }

        // Fallback: Node 22 Single Executable Application (SEA) embedded web/* assets
        try {
          const seaMod = await import('node:sea');
          const sea = seaMod?.default || seaMod;
          if (sea?.isSea?.()) {
            const assetKey = `web/${rel}`;
            if (ext === '.html') {
              let html = sea.getAsset(assetKey, 'utf8');
              html = html.replace(
                '</head>',
                `<script>window.__SUBFORGE_TOKEN__=${JSON.stringify(sessionToken)};</script></head>`
              );
              res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-store' });
              res.end(html);
              return;
            }
            const buf = Buffer.from(sea.getRawAsset(assetKey));
            res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
            res.end(buf);
            return;
          }
        } catch { /* not running as SEA or asset not found */ }

        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      // All /api/* endpoints require valid per-session token
      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid or missing X-SubForge-Token' });
        return;
      }

      // 1. SSE Event Stream
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'hello', timestamp: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // 2. System Status & Hardware Probe
      if (req.method === 'GET' && pathname === '/api/system/status') {
        if (urlObj.searchParams.get('refresh') === '1') {
          await refreshSystem();
        }
        const setupPlan = planSetupBundle({ cfg, hardware, env, presetId: cfg.preset || 'auto' });
        sendJson(res, 200, {
          version: cfg.pipelineVersion,
          hardware,
          env,
          runtime: supervisor.getStatus(),
          languages: listLanguages(),
          gui: cfg.gui,
          setupPlan,
          activeBundleSetup,
        });
        return;
      }

      // 2b. Zero-Config Onboarding Setup Planner & One-Click Installer
      if (req.method === 'GET' && pathname === '/api/setup/plan') {
        const presetId = urlObj.searchParams.get('preset') || cfg.preset || 'auto';
        const includeYtDlp = urlObj.searchParams.get('ytDlp') !== '0';
        const plan = planSetupBundle({ cfg, hardware, env, presetId, includeYtDlp });
        sendJson(res, 200, { plan, activeBundleSetup });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/dismiss') {
        const state = loadRuntimeState(cfg);
        state.onboardingCompleted = true;
        saveRuntimeState(state, cfg);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/bundle') {
        if (activeBundleSetup && activeBundleSetup.status === 'running') {
          sendJson(res, 409, { error: 'One-click setup is already running', activeBundleSetup });
          return;
        }
        const body = await readJsonBody(req);
        const { presetId = 'auto', hfMirror, includeYtDlp = true } = body;

        if (hfMirror !== undefined || (presetId && presetId !== 'auto')) {
          const userSetPath = getUserSettingsPath(cfg);
          const existing = fs.existsSync(userSetPath) ? loadJson(userSetPath) : {};
          const patch = {};
          if (hfMirror !== undefined) patch.runtime = { hfMirror: Boolean(hfMirror) };
          if (presetId) patch.preset = presetId;
          atomicWriteFileSync(userSetPath, JSON.stringify(deepMerge(existing, patch), null, 2));
          await refreshSystem();
        }

        const plan = planSetupBundle({ cfg, hardware, env, presetId, includeYtDlp });
        const tasks = [
          ...plan.missingEngines.map((e) => ({ kind: 'engine', id: e.id, name: e.displayName })),
          ...plan.missingModels.map((m) => ({ kind: 'model', id: m.id, name: m.displayName })),
        ];

        const state = loadRuntimeState(cfg);
        for (const lic of plan.licenses) {
          if (lic.licenseId && !state.acceptedLicenses.includes(lic.licenseId)) {
            state.acceptedLicenses.push(lic.licenseId);
          }
        }
        saveRuntimeState(state, cfg);

        if (tasks.length === 0) {
          state.onboardingCompleted = true;
          saveRuntimeState(state, cfg);
          sendJson(res, 200, { ok: true, alreadyReady: true, plan });
          return;
        }

        const bundleCtrl = new AbortController();
        activeBundleSetup = {
          status: 'running',
          presetId: plan.presetId,
          completed: 0,
          total: tasks.length,
          currentId: tasks[0].id,
          currentName: tasks[0].name,
          percent: 0,
          error: null,
        };
        bus.emitEvent('setup:updated', { setup: activeBundleSetup });

        (async () => {
          try {
            for (let i = 0; i < tasks.length; i++) {
              const item = tasks[i];
              activeBundleSetup.currentId = item.id;
              activeBundleSetup.currentName = item.name;
              activeBundleSetup.completed = i;
              activeBundleSetup.percent = Math.round((i / tasks.length) * 100);
              bus.emitEvent('setup:updated', { setup: activeBundleSetup });

              if (!activeDownloads.has(item.id)) {
                activeDownloads.set(item.id, {
                  controller: bundleCtrl,
                  status: { id: item.id, kind: item.kind, status: 'starting', percent: 0 },
                });
                try {
                  await performSingleDownload({
                    kind: item.kind,
                    id: item.id,
                    acceptLicense: true,
                    signal: bundleCtrl.signal,
                  });
                } finally {
                  activeDownloads.delete(item.id);
                }
              }
            }
            const st = loadRuntimeState(cfg);
            st.onboardingCompleted = true;
            saveRuntimeState(st, cfg);
            await refreshSystem();
            activeBundleSetup = {
              ...activeBundleSetup,
              status: 'completed',
              completed: tasks.length,
              percent: 100,
            };
            bus.emitEvent('setup:updated', { setup: activeBundleSetup });
          } catch (err) {
            activeBundleSetup = {
              ...activeBundleSetup,
              status: bundleCtrl.signal.aborted ? 'cancelled' : 'failed',
              error: err.message,
            };
            bus.emitEvent('setup:updated', { setup: activeBundleSetup });
          }
        })();

        sendJson(res, 202, { ok: true, plan, setup: activeBundleSetup });
        return;
      }

      // 3. Graceful Shutdown (used by Tauri host on app exit)
      if (req.method === 'POST' && pathname === '/api/system/shutdown') {
        await vramScheduler.releaseAll();
        sendJson(res, 200, { ok: true });
        setTimeout(() => server.close(() => process.exit(0)), 80);
        return;
      }

      // 4. Local Filesystem Browser (for pure browser mode file/folder selection)
      if (req.method === 'GET' && pathname === '/api/fs/browse') {
        const reqPath = urlObj.searchParams.get('path') || os.homedir();
        const resolved = path.resolve(reqPath);
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { error: `Path not found: ${resolved}` });
          return;
        }
        const entries = fs
          .readdirSync(resolved, { withFileTypes: true })
          .filter((e) => !e.name.startsWith('.'))
          .map((e) => ({
            name: e.name,
            path: path.join(resolved, e.name),
            isDir: e.isDirectory(),
          }))
          .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
        sendJson(res, 200, {
          current: resolved,
          parent: path.dirname(resolved),
          entries: entries.slice(0, 250),
        });
        return;
      }

      // 5. Catalog (Engines + Models + Presets enriched with install status & VRAM compatibility)
      if (req.method === 'GET' && pathname === '/api/catalog') {
        const engReg = loadEngineRegistry();
        const modReg = loadModelRegistry();
        const state = loadRuntimeState(cfg);
        const plat = getPlatformKey();

        const engines = (engReg.engines || [])
          .filter((e) => e.platforms?.[plat])
          .map((e) => ({
            ...e,
            installedPath:
              e.family === 'llama-cpp'
                ? env.engines.llamaServer
                : e.family === 'crispasr'
                  ? env.engines.crispasr
                  : e.family === 'ffmpeg'
                    ? env.engines.ffmpeg
                    : e.family === 'whisper-cpp'
                      ? env.engines.whisperCpp
                      : e.family === 'yt-dlp'
                        ? env.engines.ytDlp
                        : null,
            recommended:
              (e.family === 'llama-cpp' && e.backend === hardware.recommendedBackend) ||
              e.family === 'crispasr' ||
              e.family === 'ffmpeg',
          }));

        const models = (modReg.models || []).map((m) => ({
          ...m,
          installed: env.installedModels[m.id] || null,
          compatibility: evaluateModelCompatibility(m, hardware),
          licenseAccepted: state.acceptedLicenses.includes(m.licenseId),
        }));

        sendJson(res, 200, {
          platform: plat,
          hfMirror: Boolean(cfg.runtime?.hfMirror),
          engines,
          models,
          presets: modReg.presets || [],
          recommendedPreset: hardware.recommendedPreset,
          activeDownloads: [...activeDownloads.values()].map((d) => d.status),
        });
        return;
      }

      // 6. Start Model or Engine Download
      if (req.method === 'POST' && pathname === '/api/downloads') {
        const body = await readJsonBody(req);
        const { kind = 'model', id, acceptLicense = false } = body;
        if (!id) {
          sendJson(res, 400, { error: 'Missing download id' });
          return;
        }
        if (activeDownloads.has(id)) {
          sendJson(res, 409, { error: `Download already in progress: ${id}` });
          return;
        }

        const ctrl = new AbortController();
        const dlEntry = {
          controller: ctrl,
          status: { id, kind, status: 'starting', percent: 0, downloadedBytes: 0, totalBytes: 0 },
        };
        activeDownloads.set(id, dlEntry);

        (async () => {
          try {
            await performSingleDownload({ kind, id, acceptLicense, signal: ctrl.signal });
            await refreshSystem();
          } catch (err) {
            bus.emitDownload({
              id,
              kind,
              status: ctrl.signal.aborted ? 'cancelled' : 'failed',
              error: err.message,
            });
          } finally {
            activeDownloads.delete(id);
          }
        })();

        sendJson(res, 202, { ok: true, id });
        return;
      }

      // 7. Cancel Active Download
      if (req.method === 'DELETE' && pathname.startsWith('/api/downloads/')) {
        const id = decodeURIComponent(pathname.slice('/api/downloads/'.length));
        const dl = activeDownloads.get(id);
        if (dl) dl.controller.abort();
        sendJson(res, 200, { ok: true });
        return;
      }

      // 8. Link Existing Local Model or Engine Path (avoid re-downloading)
      if (req.method === 'POST' && pathname === '/api/models/link-local') {
        const { kind = 'model', id, filePath } = await readJsonBody(req);
        if (!id || !filePath || !fs.existsSync(filePath)) {
          sendJson(res, 400, { error: 'Valid id and existing filePath are required' });
          return;
        }
        const state = loadRuntimeState(cfg);
        if (kind === 'engine') {
          state.linkedEngines[id] = path.resolve(filePath);
        } else {
          state.linkedModels[id] = path.resolve(filePath);
        }
        saveRuntimeState(state, cfg);
        await refreshSystem();
        sendJson(res, 200, { ok: true, env });
        return;
      }

      // 9. Jobs Queue
      if (req.method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: jobManager.listJobs() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody(req);
        const job = jobManager.enqueue(body);
        sendJson(res, 201, { job });
        return;
      }
      if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/cancel$/.test(pathname)) {
        const id = pathname.split('/')[3];
        const ok = jobManager.cancel(id);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      // 10. Episode QC Inspector, Live VTT Track, Interactive Cue Editor & Burn-in
      if (req.method === 'GET' && pathname === '/api/episodes/inspect') {
        const qcFilePath = urlObj.searchParams.get('qcPath');
        if (!qcFilePath || !fs.existsSync(qcFilePath)) {
          sendJson(res, 404, { error: 'QC report file not found' });
          return;
        }
        const qc = loadJson(qcFilePath);
        const dir = path.dirname(qcFilePath);
        const baseName = qc.episode || path.basename(qcFilePath).replace(/(?:\.[A-Za-z-]+)?\.qc\.json$/i, '');
        const files = buildSubtitleFilenames(
          dir,
          baseName,
          qc.sourceLang || 'en',
          qc.targetLang || 'zh-CN',
          false
        );
        let cues = [];
        if (fs.existsSync(files.asrSourceSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.asrSourceSrtPath, 'utf8'));
        } else if (fs.existsSync(files.targetSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.targetSrtPath, 'utf8'));
        }
        const mediaSrc = findEpisodeMediaSource(dir, null, baseName);
        sendJson(res, 200, {
          qc,
          cues,
          files,
          dir,
          mediaFile: mediaSrc?.path || null,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/episodes/vtt') {
        const qcFilePath = urlObj.searchParams.get('qcPath');
        if (!qcFilePath || !fs.existsSync(qcFilePath)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const qc = loadJson(qcFilePath);
        const dir = path.dirname(qcFilePath);
        const baseName = qc.episode || path.basename(qcFilePath).replace(/(?:\.[A-Za-z-]+)?\.qc\.json$/i, '');
        const sourceLang = qc.sourceLang || 'en';
        const targetLang = qc.targetLang || 'zh-CN';
        const files = buildSubtitleFilenames(dir, baseName, sourceLang, targetLang, false);
        let cues = [];
        if (fs.existsSync(files.asrSourceSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.asrSourceSrtPath, 'utf8'));
        } else if (fs.existsSync(files.targetSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.targetSrtPath, 'utf8'));
        }
        const details = qc.segments_detail || [];
        const tgtList = cues.map((c, i) => details[i]?.tgt ?? details[i]?.zh ?? c.text);
        const rejectedSet = new Set(details.filter((d) => d.status === 'rejected').map((d) => d.index));
        const vtt = buildVttFile(cues, tgtList, {
          bilingual: cfg.bilingual,
          rejectedSet,
          sourceLang,
          targetLang,
        });
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.vtt'], 'Cache-Control': 'no-store' });
        res.end(vtt);
        return;
      }

      if (req.method === 'PATCH' && pathname === '/api/episodes/cues') {
        const { qcPath, updates } = await readJsonBody(req);
        if (!qcPath || !fs.existsSync(qcPath) || !Array.isArray(updates)) {
          sendJson(res, 400, { error: 'qcPath and updates[] are required' });
          return;
        }
        const qc = loadJson(qcPath);
        const dir = path.dirname(qcPath);
        const sourceLang = qc.sourceLang || 'en';
        const targetLang = qc.targetLang || 'zh-CN';
        const baseName = qc.episode || path.basename(qcPath).replace(/(?:\.[A-Za-z-]+)?\.qc\.json$/i, '');
        const files = buildSubtitleFilenames(dir, baseName, sourceLang, targetLang, false);
        const details = qc.segments_detail || [];

        for (const u of updates) {
          const item = details[u.index];
          if (!item) continue;
          const newText = String(u.text ?? '').trim();
          item.tgt = newText;
          item.zh = newText;
          item.status = 'valid';
          item.tier = 'manual-edit';
          item.note = 'edited in SubForge GUI';
        }

        let cues = [];
        if (fs.existsSync(files.asrSourceSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.asrSourceSrtPath, 'utf8'));
        } else if (fs.existsSync(files.targetSrtPath)) {
          cues = parseSrt(fs.readFileSync(files.targetSrtPath, 'utf8'));
        }

        if (cues.length === details.length) {
          const tgtList = details.map((d, i) => (d.status === 'rejected' ? cues[i].text : d.tgt ?? d.zh));
          const rejectedSet = new Set(details.filter((d) => d.status === 'rejected').map((d) => d.index));
          const fmtOpts = {
            maxCharsPerLine: cfg.formatting?.maxCharsPerLine || 0,
            bilingual: cfg.bilingual,
            rejectedSet,
            sourceLang,
            targetLang,
          };
          const { targetSrt, biSrt, fallbackCount } = buildSrtFiles(cues, tgtList, fmtOpts);
          atomicWriteFileSync(files.targetSrtPath, targetSrt);
          if (cfg.bilingual && biSrt !== null) {
            atomicWriteFileSync(files.bilingualSrtPath, biSrt);
          }
          if (cfg.formatting?.exportAss || fs.existsSync(files.bilingualAssPath)) {
            atomicWriteFileSync(files.bilingualAssPath, '\uFEFF' + buildAssFile(cues, tgtList, fmtOpts));
          }
          if (
            cfg.formatting?.exportVtt ||
            fs.existsSync(files.bilingualVttPath) ||
            fs.existsSync(files.targetVttPath)
          ) {
            const vttOut = cfg.bilingual ? files.bilingualVttPath : files.targetVttPath;
            atomicWriteFileSync(vttOut, buildVttFile(cues, tgtList, fmtOpts));
          }
          qc.fallbackCues = fallbackCount;
          qc.enFallbackCues = fallbackCount;
        }

        const counts = { valid: 0, suspect: 0, rejected: 0 };
        for (const d of details) counts[d.status] = (counts[d.status] || 0) + 1;
        qc.qcSummary = Object.entries(counts)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k}=${n}`)
          .join(', ');
        atomicWriteFileSync(qcPath, '\uFEFF' + JSON.stringify(qc, null, 2));
        sendJson(res, 200, { ok: true, qc });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/episodes/burn') {
        const { qcPath } = await readJsonBody(req);
        if (!qcPath || !fs.existsSync(qcPath)) {
          sendJson(res, 404, { error: 'QC file not found' });
          return;
        }
        const qc = loadJson(qcPath);
        const dir = path.dirname(qcPath);
        const sourceLang = qc.sourceLang || 'en';
        const targetLang = qc.targetLang || 'zh-CN';
        const baseName = qc.episode || path.basename(qcPath).replace(/(?:\.[A-Za-z-]+)?\.qc\.json$/i, '');
        const files = buildSubtitleFilenames(dir, baseName, sourceLang, targetLang, false);
        const mediaSrc = findEpisodeMediaSource(dir, null, baseName);
        if (!mediaSrc?.path) {
          sendJson(res, 404, { error: 'No source video found in episode directory for burn-in' });
          return;
        }

        // Ensure styled ASS exists so burned video gets clean two-layer styling
        if (!fs.existsSync(files.bilingualAssPath)) {
          let cues = [];
          if (fs.existsSync(files.asrSourceSrtPath)) {
            cues = parseSrt(fs.readFileSync(files.asrSourceSrtPath, 'utf8'));
          } else if (fs.existsSync(files.targetSrtPath)) {
            cues = parseSrt(fs.readFileSync(files.targetSrtPath, 'utf8'));
          }
          const details = qc.segments_detail || [];
          if (cues.length === details.length && cues.length > 0) {
            const tgtList = details.map((d, i) => (d.status === 'rejected' ? cues[i].text : d.tgt ?? d.zh));
            const rejectedSet = new Set(details.filter((d) => d.status === 'rejected').map((d) => d.index));
            const ass = buildAssFile(cues, tgtList, {
              bilingual: cfg.bilingual,
              rejectedSet,
              sourceLang,
              targetLang,
            });
            atomicWriteFileSync(files.bilingualAssPath, '\uFEFF' + ass);
          }
        }

        const subToBurn = fs.existsSync(files.bilingualAssPath)
          ? files.bilingualAssPath
          : files.targetSrtPath;

        const outVideo = await burnSubtitlesToVideo({
          videoPath: mediaSrc.path,
          subtitlePath: subToBurn,
          outputPath: files.burnedVideoPath,
          ffmpegExe: env.engines.ffmpeg || cfg.runtime?.ffmpegExe || 'ffmpeg',
        });
        sendJson(res, 200, { ok: true, outputPath: outVideo });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/episodes/retranslate-cue') {
        const { qcPath, index } = await readJsonBody(req);
        if (!qcPath || !fs.existsSync(qcPath)) {
          sendJson(res, 404, { error: 'QC file not found' });
          return;
        }
        const qc = loadJson(qcPath);
        const sourceLang = qc.sourceLang || 'en';
        const targetLang = qc.targetLang || 'zh-CN';
        const details = qc.segments_detail || [];
        const cues = details.map((d) => ({ text: d.src || d.en || '' }));
        const endpoint =
          (await resolveActiveLlmEndpoint(cfg.translation.llm)) ||
          (await vramScheduler.prepareForTranslation({ cfg }));
        const topic = loadEpisodeTopicContext(path.dirname(qcPath), qc.episode);
        const translated = await translateSingleCueWithLlm({
          cues,
          index: Number(index),
          topic,
          endpoint,
          llmCfg: cfg.translation.llm,
          glossary: cfg.glossary,
          sourceLang,
          targetLang,
        });
        const check = evaluateCueTranslation(translated, cues[index]?.text || '', cfg.glossary, {
          sourceLang,
          targetLang,
        });
        sendJson(res, 200, { index, translated, check });
        return;
      }

      // 11. Local Media Streaming with HTTP 206 Range Support
      if (req.method === 'GET' && pathname === '/api/media/stream') {
        const mediaPath = urlObj.searchParams.get('path');
        if (!mediaPath || !fs.existsSync(mediaPath)) {
          res.writeHead(404);
          res.end('Media not found');
          return;
        }
        const stat = fs.statSync(mediaPath);
        const mime = MIME_TYPES[path.extname(mediaPath).toLowerCase()] || 'application/octet-stream';
        const range = req.headers.range;
        if (range) {
          const m = range.match(/bytes=(\d+)-(\d*)/);
          const start = m ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': mime,
          });
          fs.createReadStream(mediaPath, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Content-Type': mime,
        });
        fs.createReadStream(mediaPath).pipe(res);
        return;
      }

      // 12. Settings & Glossary
      if (req.method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, {
          sourceLang: cfg.sourceLang,
          targetLang: cfg.targetLang,
          bilingual: cfg.bilingual,
          preset: cfg.preset,
          formatting: cfg.formatting,
          runtime: cfg.runtime,
          translation: cfg.translation,
          gui: cfg.gui,
        });
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/settings') {
        const patch = await readJsonBody(req);
        const userSetPath = getUserSettingsPath(cfg);
        const existing = fs.existsSync(userSetPath) ? loadJson(userSetPath) : {};
        const merged = deepMerge(existing, patch);
        atomicWriteFileSync(userSetPath, JSON.stringify(merged, null, 2));
        await refreshSystem();
        sendJson(res, 200, { ok: true, settings: cfg, savedTo: userSetPath });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/glossary') {
        sendJson(res, 200, cfg.glossary);
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/glossary') {
        const body = await readJsonBody(req);
        const userGlPath = getUserGlossaryPath(cfg);
        atomicWriteFileSync(userGlPath, JSON.stringify(body, null, 2));
        await refreshSystem();
        sendJson(res, 200, { ok: true, savedTo: userGlPath });
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err.message || String(err) });
    }
  });

  return {
    server,
    sessionToken,
    bus,
    vramScheduler,
    async listen(port = 3210, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port, token: sessionToken };
    },
    async close() {
      await vramScheduler.releaseAll();
      for (const res of sseClients) {
        try { res.end(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
