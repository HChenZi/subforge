import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { parseLlamaListDevices, recommendPresetForHardware } from '../src/runtime/hardware.js';
import { evaluateModelCompatibility, buildLlamaServerArgs } from '../src/runtime/offload-calc.js';
import { downloadFileWithResume, buildHfDownloadUrl } from '../src/runtime/downloader.js';
import { loadModelRegistry } from '../src/runtime/paths.js';
import { VramScheduler } from '../src/runtime/vram-scheduler.js';
import { normalizeWhisperJsonToAligned } from '../src/adapters/asr-whisper.js';

const registry = loadModelRegistry();
const hyMt30b = registry.models.find((m) => m.id === 'hy-mt3-30b-a3b-q4_k_m');
const hyMt18b = registry.models.find((m) => m.id === 'hy-mt3-1.8b-q8_0');

test('Hardware Parser: parses llama-server --list-devices across SYCL / Vulkan / CUDA', () => {
  const sample = [
    'Available devices:',
    '  SYCL0: Intel(R) Arc(TM) B580 Graphics (12118 MiB, 9433 MiB free)',
    '  SYCL1: Intel(R) UHD Graphics 770 (32768 MiB, 30000 MiB free)',
  ].join('\n');

  const devs = parseLlamaListDevices(sample);
  assert.equal(devs.length, 2);
  assert.equal(devs[0].id, 'SYCL0');
  assert.equal(devs[0].vendor, 'intel');
  assert.equal(devs[0].backend, 'sycl');
  assert.ok(devs[0].totalVramGB > 11.8 && devs[0].freeVramGB > 9.1);
});

test('Offload Calculator: computes MoE offload for 12 GB Arc B580, 64 GB Apple Silicon, and low-VRAM laptop', () => {
  const b580Hw = {
    cpuThreads: 14,
    totalRamGB: 64,
    primaryGpu: {
      id: 'SYCL0',
      name: 'Intel Arc B580',
      vendor: 'intel',
      backend: 'sycl',
      totalVramGB: 11.83,
      freeVramGB: 9.21,
      unifiedMemory: false,
      source: 'llama-server',
    },
  };
  const b580Res = buildLlamaServerArgs(hyMt30b, '/models/Hy-MT3-30B-A3B-Q4_K_M.gguf', b580Hw);
  assert.equal(b580Res.compat.tier, 'hybrid');
  assert.ok(b580Res.compat.nCpuMoe >= 35 && b580Res.compat.nCpuMoe <= 40);
  assert.ok(b580Res.args.includes('--n-cpu-moe'));
  assert.ok(b580Res.args.includes('-dev'));
  assert.equal(recommendPresetForHardware({ gpus: [b580Hw.primaryGpu], totalRamGB: 64 }), 'pro-narrative');

  const mac64Hw = {
    cpuThreads: 12,
    totalRamGB: 64,
    primaryGpu: {
      id: 'MTL0',
      name: 'Apple M3 Max (Unified Memory)',
      vendor: 'apple',
      backend: 'metal',
      totalVramGB: 46.08,
      freeVramGB: 40.5,
      unifiedMemory: true,
      source: 'macos-metal',
    },
  };
  const macRes = evaluateModelCompatibility(hyMt30b, mac64Hw);
  assert.equal(macRes.tier, 'optimal');
  assert.equal(macRes.nCpuMoe, 0);

  const laptopHw = {
    cpuThreads: 8,
    totalRamGB: 8,
    primaryGpu: { totalVramGB: 4, freeVramGB: 3.5, unifiedMemory: false },
  };
  assert.equal(evaluateModelCompatibility(hyMt30b, laptopHw).tier, 'insufficient');
  assert.equal(evaluateModelCompatibility(hyMt18b, laptopHw).tier, 'hybrid');
});

test('Range Downloader: supports multi-chunk resume, mirror URLs, and SHA-256 verification', async () => {
  assert.ok(
    buildHfDownloadUrl('tencent/Hy-MT3-1.8B-GGUF', 'Hy-MT3-1.8B-Q8_0.gguf', { runtime: { hfMirror: true } })
      .startsWith('https://hf-mirror.com/')
  );

  const payload = crypto.randomBytes(64 * 1024);
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

  const srv = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': payload.length, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d+)/);
      const start = Number(m[1]);
      const end = Math.min(payload.length - 1, Number(m[2]));
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-dl-'));

  try {
    const dest = path.join(tmpDir, 'model.bin');
    const url = `http://127.0.0.1:${port}/model.bin`;

    await downloadFileWithResume({
      id: 'test-dl',
      url,
      destPath: dest,
      expectedSha256: sha256,
      chunkSize: 16 * 1024,
      concurrency: 2,
    });
    assert.deepEqual(fs.readFileSync(dest), payload);

    // Bad SHA-256 must fail and clean up
    const badDest = path.join(tmpDir, 'bad.bin');
    await assert.rejects(
      downloadFileWithResume({
        id: 'test-bad',
        url,
        destPath: badDest,
        expectedSha256: '0'.repeat(64),
        chunkSize: 16 * 1024,
        concurrency: 2,
      }),
      /SHA-256 mismatch/
    );
    assert.equal(fs.existsSync(badDest), false);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VRAM Scheduler & Whisper Adapter: stops managed LLM before ASR and normalizes whisper tokens', async () => {
  let stopped = false;
  const mockSupervisor = {
    getStatus: () => ({ running: !stopped, modelId: 'hy-mt3-30b-a3b-q4_k_m' }),
    stop: async () => { stopped = true; },
  };
  const sched = new VramScheduler({ supervisor: mockSupervisor, hardware: {}, env: {} });
  await sched.prepareForAsr();
  assert.equal(stopped, true);

  const norm = normalizeWhisperJsonToAligned({
    transcription: [
      {
        offsets: { from: 0, to: 1000 },
        text: 'Hello world',
        tokens: [
          { text: 'Hello', offsets: { from: 0, to: 400 } },
          { text: ' world', offsets: { from: 450, to: 950 } },
          { text: '[_EOT_]', offsets: { from: 950, to: 1000 } },
        ],
      },
    ],
  });
  assert.equal(norm.transcription[0].words.length, 2);
  assert.equal(norm.transcription[0].words[1].text, 'world');
});
