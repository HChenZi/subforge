import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, atomicWriteFileSync } from '../src/config.js';
import { getUserSettingsPath, getUserGlossaryPath } from '../src/runtime/paths.js';
import { inspectPcmWav, planSilenceChunks, runSilenceChunkedAsr } from '../src/vad.js';
import { isHttpUrl, sanitizeFolderTitle, ingestVideoUrl } from '../src/url-ingest.js';
import { loadEpisodeTopicContext } from '../src/context-translator.js';
import { buildVttFile, buildAssFile } from '../src/srt.js';
import { escapeFfmpegFilterPath, buildSubtitleBurnFilter, burnSubtitlesToVideo } from '../src/burn.js';
import { planSetupBundle } from '../src/runtime/onboarding.js';

function writeSyntheticWav(filePath, sampleRate, segments) {
  // segments: [{ durSec, amplitude }]
  const totalSamples = segments.reduce((s, seg) => s + Math.round(seg.durSec * sampleRate), 0);
  const dataBytes = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  let pos = 44;
  for (const seg of segments) {
    const count = Math.round(seg.durSec * sampleRate);
    for (let i = 0; i < count; i++) {
      const val = seg.amplitude > 0 ? Math.round(Math.sin(i * 0.25) * seg.amplitude) : 0;
      buf.writeInt16LE(val, pos);
      pos += 2;
    }
  }
  fs.writeFileSync(filePath, buf);
}

test('Desktop Mode Path Unification: loadConfig reads user-settings & user-glossary from exact desktop runtime root', () => {
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-desktop-appdata-'));
  const prevDesktop = process.env.SUBFORGE_DESKTOP_MODE;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;

  try {
    process.env.SUBFORGE_DESKTOP_MODE = '1';
    process.env.LOCALAPPDATA = tmpAppData;
    process.env.XDG_DATA_HOME = tmpAppData;

    const initialCfg = loadConfig({ ignoreLocalConfig: true });
    const setPath = getUserSettingsPath(initialCfg);
    const glPath = getUserGlossaryPath(initialCfg);

    atomicWriteFileSync(
      setPath,
      JSON.stringify({ targetLang: 'ja', formatting: { exportAss: true, exportVtt: true } })
    );
    atomicWriteFileSync(
      glPath,
      JSON.stringify({
        allowedAsciiTerms: ['SubForgeCustomTerm'],
        replacements: [{ pattern: '旧词', replace: '新词' }],
      })
    );

    const reloaded = loadConfig();
    assert.equal(reloaded.targetLang, 'ja');
    assert.equal(reloaded.formatting.exportAss, true);
    assert.equal(reloaded.formatting.exportVtt, true);
    assert.ok(reloaded.glossary.allowedAsciiTerms.includes('SubForgeCustomTerm'));
    assert.equal(reloaded.glossary.replacements[0].replace, '新词');
  } finally {
    if (prevDesktop === undefined) delete process.env.SUBFORGE_DESKTOP_MODE;
    else process.env.SUBFORGE_DESKTOP_MODE = prevDesktop;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    fs.rmSync(tmpAppData, { recursive: true, force: true });
  }
});

test('VAD Chunker & Offset Stitcher: splits PCM WAV at silence midpoints and shifts word timestamps accurately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-vad-'));
  const wavPath = path.join(tmpDir, 'long.wav');
  const outJson = path.join(tmpDir, 'long.json');

  try {
    // 10s speech + 1.2s silence + 10s speech + 1.2s silence + 8s speech = 30.4s @ 4000Hz (fast test)
    writeSyntheticWav(wavPath, 4000, [
      { durSec: 10, amplitude: 8000 },
      { durSec: 1.2, amplitude: 0 },
      { durSec: 10, amplitude: 8000 },
      { durSec: 1.2, amplitude: 0 },
      { durSec: 8, amplitude: 8000 },
    ]);

    const info = inspectPcmWav(wavPath);
    assert.equal(info.sampleRate, 4000);
    assert.ok(Math.abs(info.durationSec - 30.4) < 0.05);

    const planned = await planSilenceChunks(wavPath, {
      chunkThresholdSec: 15,
      targetChunkSec: 11,
      minChunkSec: 6,
      maxChunkSec: 15,
      minSilenceSec: 0.4,
    });
    assert.equal(planned.chunks.length, 3);
    // First cut should land inside first silence [10.0s, 11.2s]
    assert.ok(planned.chunks[0].endSec >= 10.0 && planned.chunks[0].endSec <= 11.2);
    // Second cut should land inside second silence [21.2s, 22.4s]
    assert.ok(planned.chunks[1].endSec >= 21.2 && planned.chunks[1].endSec <= 22.4);

    let calls = 0;
    await runSilenceChunkedAsr(
      wavPath,
      outJson,
      {
        vadChunkThresholdSec: 15,
        vadTargetChunkSec: 11,
        vadMinChunkSec: 6,
        vadMaxChunkSec: 15,
      },
      tmpDir,
      async (_chunkWav, chunkJsonOut) => {
        const idx = calls++;
        fs.writeFileSync(
          chunkJsonOut,
          JSON.stringify({
            transcription: [
              {
                offsets: { from: 500, to: 1500 },
                text: `Hello chunk ${idx}.`,
                words: [
                  { text: 'Hello', offsets: { from: 500, to: 900 } },
                  { text: `chunk${idx}.`, offsets: { from: 950, to: 1500 } },
                ],
              },
            ],
          })
        );
        return chunkJsonOut;
      },
      { logger: { log() {} } }
    );

    assert.equal(calls, 3);
    const merged = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(merged.transcription.length, 3);
    assert.equal(merged.transcription[0].offsets.from, 500);
    assert.ok(merged.transcription[1].offsets.from >= 10500 && merged.transcription[1].offsets.from <= 11700);
    assert.ok(merged.transcription[2].words[0].offsets.from >= 21700);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('URL Ingestion: stages yt-dlp video, meta.json, and .description for LLM context disambiguation', async () => {
  assert.equal(isHttpUrl('https://www.youtube.com/watch?v=abc123XYZ'), true);
  assert.equal(isHttpUrl('./local/video.mp4'), false);
  assert.equal(
    sanitizeFolderTitle('Linux Kernel: How /etc/fstab Works?*', '20261025', 'abc_123'),
    '2026-10-25 - Linux Kernel How etc fstab Works [abc_123]'
  );

  const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-url-'));
  try {
    const res = await ingestVideoUrl(
      'https://www.youtube.com/watch?v=k8sDemo99',
      { mediaRoot: tmpMedia },
      {
        logger: { log() {} },
        ytDlpRunner: async (_exe, args) => {
          if (args.includes('--dump-single-json')) {
            return {
              stdout: JSON.stringify({
                id: 'k8sDemo99',
                title: 'Kubernetes Pod & Volume Deep Dive',
                upload_date: '20261101',
                uploader: 'CloudNativeTV',
                description: 'Exploring Docker base image layers and persistent volume claims.\nhttps://example.com',
              }),
            };
          }
          const outIdx = args.indexOf('-o');
          const tpl = args[outIdx + 1];
          const mp4Path = tpl.replace('%(ext)s', 'mp4');
          fs.writeFileSync(mp4Path, 'fake-mp4-stream');
          return { stdout: '' };
        },
      }
    );

    assert.equal(res.reused, false);
    assert.ok(fs.existsSync(res.mediaPath));
    const topic = loadEpisodeTopicContext(res.episodeDir);
    assert.equal(topic.title, 'Kubernetes Pod & Volume Deep Dive');
    assert.ok(topic.description.includes('Docker base image layers'));
  } finally {
    fs.rmSync(tmpMedia, { recursive: true, force: true });
  }
});

test('WebVTT, Layered ASS & FFmpeg Burn Filter Escaping', async () => {
  const cues = [{ start: 2.5, end: 5.25, dur: 2.75, text: 'Run free -m in your terminal.' }];
  const vtt = buildVttFile(cues, ['在终端运行 free -m 查看内存。'], {
    bilingual: true,
    sourceLang: 'en',
    targetLang: 'zh-CN',
  });
  assert.ok(vtt.startsWith('WEBVTT\r\n'));
  assert.ok(vtt.includes('00:00:02.500 --> 00:00:05.250'));
  assert.ok(vtt.includes('在终端运行 free -m 查看内存。\r\nRun free -m in your terminal.'));

  const ass = buildAssFile(cues, ['在终端运行 free -m 查看内存。'], {
    bilingual: true,
    sourceLang: 'en',
    targetLang: 'zh-CN',
  });
  assert.ok(ass.includes('Dialogue: 0,0:00:02.50,0:00:05.25,Secondary'));
  assert.ok(ass.includes('Dialogue: 1,0:00:02.50,0:00:05.25,Primary'));

  const escaped = escapeFfmpegFilterPath("C:\\Videos\\ Bob's [Lab]\\talk.zh-en.ass");
  assert.ok(escaped.includes('\\:') && escaped.includes("\\'") && escaped.includes('\\['));
  assert.ok(buildSubtitleBurnFilter('demo.ass').startsWith("ass=filename='"));
  assert.ok(buildSubtitleBurnFilter('demo.srt').startsWith("subtitles=filename='"));

  const tmpBurn = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-burn-'));
  try {
    const vid = path.join(tmpBurn, 'in.mp4');
    const sub = path.join(tmpBurn, 'in.ass');
    const out = path.join(tmpBurn, 'out.burned.mp4');
    fs.writeFileSync(vid, 'v');
    fs.writeFileSync(sub, ass);

    let capturedArgs = null;
    await burnSubtitlesToVideo({
      videoPath: vid,
      subtitlePath: sub,
      outputPath: out,
      execRunner: async (_exe, args) => {
        capturedArgs = args;
        fs.writeFileSync(args[args.length - 1], 'burned-mp4');
      },
    });
    assert.ok(capturedArgs.includes('-vf'));
    assert.ok(fs.existsSync(out));
  } finally {
    fs.rmSync(tmpBurn, { recursive: true, force: true });
  }
});

test('Zero-Config Onboarding Bundle Planner: computes missing engines, models, and ready state', () => {
  const emptyPlan = planSetupBundle({
    cfg: {},
    hardware: { recommendedBackend: 'vulkan', recommendedPreset: 'balanced-8g' },
    env: { engines: {}, installedModels: {}, liveServers: [] },
    presetId: 'balanced-8g',
  });
  assert.equal(emptyPlan.ready, false);
  assert.ok(emptyPlan.missingModels.some((m) => m.id === 'hy-mt3-7b-q4_k_m'));
  assert.ok(emptyPlan.missingModels.some((m) => m.id === 'qwen3-asr-1.7b-q8_0'));
  assert.ok(emptyPlan.estimatedDownloadGB > 6);

  const readyPlan = planSetupBundle({
    cfg: {},
    hardware: { recommendedBackend: 'vulkan', recommendedPreset: 'balanced-8g' },
    env: {
      engines: {
        ffmpeg: '/bin/ffmpeg',
        crispasr: '/bin/crispasr',
        llamaServer: '/bin/llama-server',
        ytDlp: '/bin/yt-dlp',
      },
      installedModels: {
        'qwen3-asr-1.7b-q8_0': { path: '/m/a.gguf' },
        'qwen3-forced-aligner-0.6b-q8_0': { path: '/m/b.gguf' },
        'hy-mt3-7b-q4_k_m': { path: '/m/c.gguf' },
      },
      liveServers: [],
    },
    presetId: 'balanced-8g',
  });
  assert.equal(readyPlan.ready, true);
  assert.equal(readyPlan.missingModels.length, 0);
  assert.equal(readyPlan.missingEngines.length, 0);
});

test('Agent-Native subforge-cli: supports structured --json output for setup --dry-run and models list', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const cliScript = path.resolve('src/cli.js');

  const { stdout: setupOut } = await execFileAsync(process.execPath, [
    cliScript,
    'setup',
    '--preset',
    'balanced-8g',
    '--dry-run',
    '--json',
  ]);
  const setupParsed = JSON.parse(setupOut.trim());
  assert.equal(setupParsed.ok, true);
  assert.equal(setupParsed.dryRun, true);
  assert.equal(setupParsed.plan.presetId, 'balanced-8g');

  const { stdout: modelsOut } = await execFileAsync(process.execPath, [
    cliScript,
    'models',
    'list',
    '--json',
  ]);
  const modelsParsed = JSON.parse(modelsOut.trim());
  assert.equal(modelsParsed.ok, true);
  assert.ok(Array.isArray(modelsParsed.models) && modelsParsed.models.length >= 6);
});
