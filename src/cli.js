#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadConfig, loadJson, atomicWriteFileSync } from './config.js';
import { processEpisode } from './pipeline.js';
import { auditMediaLibrary, runBatch, repairFlaggedCues } from './batch.js';
import { polishLibraryWithLlm } from './polish.js';
import { segmentAlignedJson } from './segmenter.js';
import { buildSourceSrt } from './srt.js';
import { burnSubtitlesToVideo } from './burn.js';
import { isHttpUrl } from './url-ingest.js';
import { probeHardware } from './runtime/hardware.js';
import { discoverLocalEnvironment } from './runtime/discover.js';
import { planSetupBundle } from './runtime/onboarding.js';
import {
  getEnginesDir,
  getModelsDir,
  getPlatformKey,
  loadEngineRegistry,
  loadModelRegistry,
  loadRuntimeState,
  saveRuntimeState,
} from './runtime/paths.js';
import {
  buildHfDownloadUrl,
  resolveGitHubReleaseAsset,
  downloadFileWithResume,
  extractArchiveNative,
} from './runtime/downloader.js';
import { evaluateModelCompatibility } from './runtime/offload-calc.js';
import { LlamaProcessSupervisor } from './runtime/process-supervisor.js';
import { VramScheduler } from './runtime/vram-scheduler.js';
import { resolveRuntimePreset } from './runtime/preset-resolver.js';
import { createSubForgeServer } from './server/app.js';

function printHelp() {
  console.log(`
subforge-cli v0.0.1 — Local-First Multilingual Subtitle CLI & Agent Tool

Usage:
  subforge-cli setup [--preset auto|balanced-8g|...] [--mirror] [--json]
  subforge-cli run <video-path|dir|https-url> [--source-lang en] [--target-lang zh-CN] [--ass] [--vtt] [--burn] [--json]
  subforge-cli batch [--media-root <dir>] [--mode missing|dirty|all-pending] [--phase all|asr|translate] [--limit N] [--json]
  subforge-cli burn <video-file> --sub <ass-or-srt-file> [--output <burned.mp4>] [--json]
  subforge-cli doctor [--json]
  subforge-cli models list [--json] | install <model-id> [--mirror] | link <model-id> <file-path>
  subforge-cli audit [--media-root <dir>] [--json]
  subforge-cli polish [--media-root <dir>] [--dry-run] [--limit N] [--episode "<filter>"] [--force]
  subforge-cli repair [--media-root <dir>] [--dry-run] [--enable-fallback]
  subforge-cli gui [--port 3210] [--no-open]

Options:
  --source-lang <code>        Source language (en, zh-CN, ja, ko, es, fr, de, ru, auto)
  --target-lang <code>        Target language (zh-CN, zh-TW, en, ja, ko, es, fr, de, pt, ru)
  --preset <id>               Hardware/quality preset (auto, fast-low-vram, balanced-8g, pro-narrative, pro-tech-cli, external-api)
  --prompt-preset <id>        Prompt template (auto, hy-mt3, qwen-window, openai-generic)
  --ass                       Export styled two-layer bilingual .ass subtitle file
  --vtt                       Export WebVTT (.vtt) subtitle file
  --burn                      Burn styled subtitles into an H.264 .burned.mp4 video via FFmpeg
  --json                      Emit machine-readable JSON on stdout (progress routed to stderr — ideal for AI Agents)
  --mirror                    Use HuggingFace mirror (hf-mirror.com) when downloading models
  --config <file>             Load custom JSON configuration file
  --media-root <dir>          Override root directory for batch/audit/polish/URL operations
  --translator-mode <mode>    batch (default, sliding-window LLM) | hy-mt (per-line lightweight MT)
  --llm-api <url>             OpenAI-compatible /v1/chat/completions endpoint
  --llm-model <name>          Model name/alias for LLM endpoint
  --api-key <key>             Bearer API key (or set SUBFORGE_API_KEY / OPENAI_API_KEY)
  --batch-size <N>            Cues per sliding-window batch (default: 20)
  --phase <phase>             all (default) | asr | translate
  --retranslate               Re-run V4 segmentation + translation from cached ASR JSON
  --force                     Force re-run all stages
  --no-bilingual              Emit target-language subtitles only
  --port <N>                  Port for local GUI server (default: 3210)
  --no-open                   Do not automatically open the browser when launching \`subforge-cli gui\`
  --help, -h                  Show this help message
`.trim());
}

function openBrowserUrl(url) {
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

function makeCliLogger(jsonMode = false) {
  if (!jsonMode) return console;
  return {
    log: (...a) => console.error(...a),
    warn: (...a) => console.error(...a),
    error: (...a) => console.error(...a),
  };
}

function isArchiveAsset(filename = '') {
  return /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|tar)$/i.test(String(filename));
}

async function withManagedRuntime(cfg, values, fn) {
  const env = await discoverLocalEnvironment(cfg);
  const hw = await probeHardware({ llamaServerExe: env.engines.llamaServer });
  const runCfg = resolveRuntimePreset(
    { ...cfg, _explicitTranslatorMode: Boolean(values['translator-mode']) },
    { hardware: hw, env, presetOverride: values.preset || null }
  );
  const supervisor = new LlamaProcessSupervisor({ idleUnloadSec: 0 });
  const vramScheduler = new VramScheduler({ supervisor, hardware: hw, env });
  try {
    return await fn({ runCfg, vramScheduler, env, hw });
  } finally {
    await vramScheduler.releaseAll();
  }
}

let wantJsonOutput = false;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'media-root': { type: 'string' },
      'source-lang': { type: 'string' },
      'target-lang': { type: 'string' },
      preset: { type: 'string' },
      'prompt-preset': { type: 'string' },
      episode: { type: 'string' },
      input: { type: 'string' },
      sub: { type: 'string' },
      output: { type: 'string' },
      'translator-mode': { type: 'string' },
      'llm-api': { type: 'string' },
      'llm-model': { type: 'string' },
      'api-key': { type: 'string' },
      'batch-size': { type: 'string' },
      mode: { type: 'string', default: 'missing' },
      phase: { type: 'string', default: 'all' },
      retranslate: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'no-bilingual': { type: 'boolean', default: false },
      ass: { type: 'boolean', default: false },
      vtt: { type: 'boolean', default: false },
      burn: { type: 'boolean', default: false },
      limit: { type: 'string', default: '0' },
      'dry-run': { type: 'boolean', default: false },
      'enable-fallback': { type: 'boolean' },
      'primary-api': { type: 'string' },
      'primary-model': { type: 'string' },
      concurrency: { type: 'string' },
      'out-prefix': { type: 'string' },
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      mirror: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  wantJsonOutput = Boolean(values.json);
  const log = makeCliLogger(wantJsonOutput);

  const cmd = positionals[0] || 'help';
  if (values.help || cmd === 'help') {
    printHelp();
    return;
  }

  const cfg = loadConfig({
    configPath: values.config,
    mediaRoot: values['media-root'],
    sourceLang: values['source-lang'],
    targetLang: values['target-lang'],
    preset: values.preset,
    promptPreset: values['prompt-preset'],
    bilingual: values['no-bilingual'] ? false : undefined,
    exportAss: values.ass ? true : undefined,
    exportVtt: values.vtt ? true : undefined,
    burnSubtitles: values.burn ? true : undefined,
    translatorMode: values['translator-mode'],
    llmApi: values['llm-api'],
    llmModel: values['llm-model'],
    apiKey: values['api-key'],
    batchSize: values['batch-size'] ? Number(values['batch-size']) : undefined,
    primaryApi: values['primary-api'],
    primaryModel: values['primary-model'],
    concurrency: values.concurrency ? Number(values.concurrency) : undefined,
    enableFallback: values['enable-fallback'],
  });

  if (cmd === 'gui') {
    const port = values.port ? Number(values.port) : cfg.gui?.port || 3210;
    const srv = await createSubForgeServer({ configOverrides: { configPath: values.config } });
    const info = await srv.listen(port, '127.0.0.1');
    const url = `http://127.0.0.1:${info.port}`;
    console.log(`SubForge v0.0.1 GUI running at ${url}`);
    console.log('Press Ctrl+C to stop.');
    if (!values['no-open']) openBrowserUrl(url);
    return;
  }

  if (cmd === 'sidecar') {
    const port = values.port !== undefined ? Number(values.port) : 0;
    const token = process.env.SUBFORGE_SESSION_TOKEN || undefined;
    const srv = await createSubForgeServer({
      sessionToken: token,
      watchStdinEof: true,
    });
    const info = await srv.listen(port, '127.0.0.1');
    // Structured handshake line parsed by Tauri v2 Rust host
    process.stdout.write(`${JSON.stringify({ ready: true, port: info.port, token: info.token })}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const env = await discoverLocalEnvironment(cfg);
    const hw = await probeHardware({ llamaServerExe: env.engines.llamaServer });
    const setupPlan = planSetupBundle({ cfg, hardware: hw, env, presetId: values.preset || cfg.preset || 'auto' });
    const report = { ok: true, hardware: hw, env, setupPlan };
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log('=== SubForge Hardware & Runtime Doctor ===');
    console.log(`Platform : ${hw.platform}-${hw.arch}`);
    console.log(`CPU      : ${hw.cpuModel} (${hw.cpuThreads} threads)`);
    console.log(`RAM      : ${hw.totalRamGB} GB total (${hw.freeRamGB} GB free)`);
    if (hw.primaryGpu) {
      console.log(
        `GPU      : ${hw.primaryGpu.name} (${hw.primaryGpu.totalVramGB} GB VRAM, ~${hw.primaryGpu.freeVramGB} GB free) [${hw.primaryGpu.source}]`
      );
    } else {
      console.log('GPU      : None detected (CPU mode)');
    }
    console.log(`Recommend: backend=${hw.recommendedBackend} | preset=${hw.recommendedPreset}`);
    console.log('\nDiscovered Engines:');
    for (const [k, v] of Object.entries(env.engines)) {
      console.log(`  - ${k.padEnd(12)}: ${v || '(not installed — run `subforge-cli setup`)'}`);
    }
    console.log(`\nDiscovered Models (${Object.keys(env.installedModels).length}):`);
    for (const [id, info] of Object.entries(env.installedModels)) {
      console.log(`  - ${id}: ${info.path} (${(info.sizeBytes / 1024 ** 3).toFixed(2)} GiB)`);
    }
    if (env.liveServers.length > 0) {
      console.log('\nRunning OpenAI-Compatible Servers:');
      for (const s of env.liveServers) {
        console.log(`  - ${s.api} [${s.models.join(', ')}]`);
      }
    }
    return;
  }

  if (cmd === 'setup') {
    const dlCfg = values.mirror ? { ...cfg, runtime: { ...cfg.runtime, hfMirror: true } } : cfg;
    const env = await discoverLocalEnvironment(dlCfg);
    const hw = await probeHardware({ llamaServerExe: env.engines.llamaServer });
    const plan = planSetupBundle({
      cfg: dlCfg,
      hardware: hw,
      env,
      presetId: values.preset || dlCfg.preset || 'auto',
    });

    if (values['dry-run']) {
      if (values.json) console.log(JSON.stringify({ ok: true, dryRun: true, plan }, null, 2));
      else console.log(JSON.stringify(plan, null, 2));
      return;
    }

    const engReg = loadEngineRegistry();
    const modReg = loadModelRegistry();
    const plat = getPlatformKey();

    for (const missingEng of plan.missingEngines) {
      const engine = engReg.engines.find((e) => e.id === missingEng.id);
      const platSpec = engine?.platforms?.[plat];
      if (!engine || !platSpec) continue;
      log.log(`[setup] Downloading engine: ${engine.displayName}...`);
      const asset = await resolveGitHubReleaseAsset(platSpec.repo || engine.repo, platSpec.assetRegex, dlCfg);
      const targetDir = path.join(getEnginesDir(dlCfg), engine.id);
      fs.mkdirSync(targetDir, { recursive: true });
      if (isArchiveAsset(asset.name)) {
        const archivePath = path.join(targetDir, asset.name);
        await downloadFileWithResume({ id: engine.id, url: asset.url, destPath: archivePath });
        await extractArchiveNative(archivePath, targetDir);
        try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
      } else {
        const binDest = path.join(targetDir, platSpec.executable || asset.name);
        await downloadFileWithResume({ id: engine.id, url: asset.url, destPath: binDest });
        if (process.platform !== 'win32') {
          try { fs.chmodSync(binDest, 0o755); } catch { /* ignore */ }
        }
      }
    }

    for (const missingMod of plan.missingModels) {
      const model = modReg.models.find((m) => m.id === missingMod.id);
      if (!model) continue;
      const url = buildHfDownloadUrl(model.source.hf, model.source.file, dlCfg);
      const destPath = path.join(getModelsDir(dlCfg), model.source.file);
      log.log(`[setup] Downloading model: ${model.displayName}...`);
      await downloadFileWithResume({
        id: model.id,
        url,
        destPath,
        expectedSha256: model.sha256 || '',
      });
    }

    const state = loadRuntimeState(dlCfg);
    state.onboardingCompleted = true;
    for (const lic of plan.licenses) {
      if (lic.licenseId && !state.acceptedLicenses.includes(lic.licenseId)) {
        state.acceptedLicenses.push(lic.licenseId);
      }
    }
    saveRuntimeState(state, dlCfg);

    const updatedEnv = await discoverLocalEnvironment(dlCfg);
    if (values.json) {
      console.log(JSON.stringify({ ok: true, presetId: plan.presetId, env: updatedEnv }, null, 2));
    } else {
      console.log(`Setup complete for preset "${plan.presetId}".`);
    }
    return;
  }

  if (cmd === 'models') {
    const sub = positionals[1] || 'list';
    const reg = loadModelRegistry();
    const env = await discoverLocalEnvironment(cfg);
    const hw = await probeHardware({ llamaServerExe: env.engines.llamaServer });

    if (sub === 'list') {
      const items = reg.models.map((m) => ({
        ...m,
        installed: env.installedModels[m.id] || null,
        compatibility: evaluateModelCompatibility(m, hw),
      }));
      if (values.json) {
        console.log(JSON.stringify({ ok: true, models: items }, null, 2));
        return;
      }
      console.log('=== SubForge Model Catalog ===');
      for (const m of items) {
        const flag = m.installed ? '[INSTALLED]' : `[${m.compatibility.tier.toUpperCase()}]`;
        console.log(
          `${flag.padEnd(14)} ${m.id.padEnd(32)} ${(m.sizeBytes / 1024 ** 3).toFixed(2).padStart(6)} GB  ${m.displayName}`
        );
      }
      return;
    }

    if (sub === 'install') {
      const modelId = positionals[2];
      const model = reg.models.find((m) => m.id === modelId);
      if (!model) throw new Error(`Unknown model id: "${modelId}". Run \`subforge-cli models list\`.`);
      const dlCfg = values.mirror ? { ...cfg, runtime: { ...cfg.runtime, hfMirror: true } } : cfg;
      const url = buildHfDownloadUrl(model.source.hf, model.source.file, dlCfg);
      const destPath = path.join(getModelsDir(cfg), model.source.file);
      log.log(`Downloading ${model.displayName}\n  URL : ${url}\n  Dest: ${destPath}`);
      let lastPct = -1;
      await downloadFileWithResume({
        id: model.id,
        url,
        destPath,
        expectedSha256: model.sha256 || '',
        onProgress: (p) => {
          if (!wantJsonOutput && p.percent !== lastPct) {
            lastPct = p.percent;
            const mbps = (p.speedBps / (1024 * 1024)).toFixed(1);
            process.stdout.write(`\r  ${p.percent}% (${mbps} MB/s)   `);
          }
        },
      });
      if (values.json) {
        console.log(JSON.stringify({ ok: true, id: model.id, path: destPath }, null, 2));
      } else {
        console.log('\nDownload complete!');
      }
      return;
    }

    if (sub === 'link') {
      const modelId = positionals[2];
      const filePath = positionals[3];
      if (!modelId || !filePath || !fs.existsSync(filePath)) {
        throw new Error('Usage: subforge-cli models link <model-id> <existing-file-path>');
      }
      const state = loadRuntimeState(cfg);
      state.linkedModels[modelId] = path.resolve(filePath);
      saveRuntimeState(state, cfg);
      if (values.json) {
        console.log(JSON.stringify({ ok: true, id: modelId, path: path.resolve(filePath) }, null, 2));
      } else {
        console.log(`Linked ${modelId} -> ${path.resolve(filePath)}`);
      }
      return;
    }

    throw new Error(`Unknown models subcommand: "${sub}"`);
  }

  if (cmd === 'audit') {
    const report = auditMediaLibrary(cfg);
    if (values.json) {
      console.log(JSON.stringify({ ok: true, ...report }, null, 2));
      return;
    }
    console.log('=== SubForge Library Audit ===');
    console.log(JSON.stringify(report.summary, null, 2));
    if (report.dirtyEpisodes.length > 0) {
      console.log(`\nDirty episodes needing Stage 3-6 re-translation (${report.dirtyEpisodes.length}):`);
      for (const ep of report.dirtyEpisodes.slice(0, 25)) {
        console.log(`  - ${ep.episode} [cachedASR=${ep.hasCachedAsr}] -> ${ep.issues.join(', ')}`);
      }
    }
    return;
  }

  if (cmd === 'polish') {
    const res = await withManagedRuntime(cfg, values, async ({ runCfg, vramScheduler }) => {
      if (!values['dry-run']) {
        const ep = await vramScheduler.prepareForTranslation({ cfg: runCfg });
        runCfg.translation.llm.api = ep.api;
        runCfg.translation.llm.model = ep.model;
      }
      return polishLibraryWithLlm(runCfg, {
        dryRun: values['dry-run'],
        force: values.force,
        limit: Number(values.limit) || 0,
        episodeFilter: values.episode || '',
        logger: log,
      });
    });
    if (values.json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === 'run' || cmd === 'single') {
    const rawTarget = positionals[1] || values.input || values.episode;
    if (!rawTarget) {
      throw new Error('Target is required: `subforge-cli run <video-or-dir-or-url>` or `--episode <name>`');
    }
    const targetSpec = isHttpUrl(rawTarget)
      ? rawTarget
      : fs.existsSync(rawTarget)
        ? path.resolve(rawTarget)
        : path.join(cfg.mediaRoot, rawTarget);

    const res = await withManagedRuntime(cfg, values, async ({ runCfg, vramScheduler }) =>
      processEpisode(targetSpec, runCfg, {
        force: values.force,
        retranslate: values.retranslate,
        phase: values.phase,
        logger: log,
        vramScheduler,
      })
    );
    if (values.json) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    }
    return;
  }

  if (cmd === 'batch') {
    const res = await withManagedRuntime(cfg, values, async ({ runCfg, vramScheduler }) =>
      runBatch(runCfg, {
        mode: values.mode,
        phase: values.phase,
        limit: Number(values.limit) || 0,
        dryRun: values['dry-run'],
        force: values.force,
        logger: log,
        vramScheduler,
      })
    );
    if (values.json) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    }
    return;
  }

  if (cmd === 'repair') {
    const res = await withManagedRuntime(cfg, values, async ({ runCfg, vramScheduler }) => {
      if (!values['dry-run']) {
        const ep = await vramScheduler.prepareForTranslation({ cfg: runCfg }).catch(() => null);
        if (ep) {
          runCfg.translation.fallback.enabled = true;
          runCfg.translation.fallback.api = ep.api;
          runCfg.translation.fallback.model = ep.model;
        }
      }
      return repairFlaggedCues(runCfg, {
        dryRun: values['dry-run'],
        logger: log,
      });
    });
    if (values.json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === 'burn') {
    const videoFile = positionals[1] || values.input;
    const subFile = values.sub;
    if (!videoFile || !subFile) {
      throw new Error('Usage: subforge-cli burn <video-file> --sub <ass-or-srt-file> [--output <burned.mp4>]');
    }
    const env = await discoverLocalEnvironment(cfg);
    const outFile =
      values.output ||
      path.join(path.dirname(videoFile), `${path.basename(videoFile, path.extname(videoFile))}.burned.mp4`);
    const burned = await burnSubtitlesToVideo({
      videoPath: videoFile,
      subtitlePath: subFile,
      outputPath: outFile,
      ffmpegExe: env.engines.ffmpeg || cfg.runtime?.ffmpegExe || 'ffmpeg',
    });
    if (values.json) {
      console.log(JSON.stringify({ ok: true, outputPath: burned }, null, 2));
    } else {
      console.log(`Burned video written to: ${burned}`);
    }
    return;
  }

  if (cmd === 'segment-file') {
    const inputFile = values.input || positionals[1];
    if (!inputFile) throw new Error('--input <aligned-asr.json> is required');
    const j = loadJson(inputFile);
    const res = segmentAlignedJson(j, { ...cfg.segmentation, sourceLang: cfg.sourceLang });
    if (values['out-prefix']) {
      const pfx = values['out-prefix'];
      atomicWriteFileSync(`${pfx}.cues.json`, JSON.stringify({ stats: res.stats, cues: res.cues }, null, 2));
      atomicWriteFileSync(`${pfx}.${cfg.sourceLang}.srt`, buildSourceSrt(res.cues));
      if (values.json) {
        console.log(
          JSON.stringify(
            { ok: true, stats: res.stats, cuesCount: res.cues.length, cuesFile: `${pfx}.cues.json`, srtFile: `${pfx}.${cfg.sourceLang}.srt` },
            null,
            2
          )
        );
      } else {
        console.log(`written: ${pfx}.cues.json, ${pfx}.${cfg.sourceLang}.srt`);
      }
    } else if (values.json) {
      console.log(JSON.stringify({ ok: true, stats: res.stats, cues: res.cues }, null, 2));
    } else {
      console.log(
        `words=${res.words.length} atoms=${res.atoms.length} cues=${res.cues.length} stats=${JSON.stringify(res.stats)}`
      );
      for (const [i, c] of res.cues.slice(0, 12).entries()) {
        console.log(`[${i}] (${c.start.toFixed(2)}-${c.end.toFixed(2)}s, cps=${c.cps}) ${c.text}`);
      }
    }
    return;
  }

  throw new Error(`Unknown command: "${cmd}". Run \`subforge-cli --help\` for usage.`);
}

main().catch((err) => {
  if (wantJsonOutput) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
  } else {
    console.error(`ERROR: ${err.message}`);
  }
  process.exitCode = 1;
});
