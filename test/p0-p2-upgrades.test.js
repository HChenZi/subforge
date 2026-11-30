import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { loadConfig, resolveRuntimeRoot } from '../src/config.js';
import { getRuntimeRoot } from '../src/runtime/paths.js';
import { findEpisodeMediaSource } from '../src/media.js';
import { buildSingleCuePrompt } from '../src/languages/prompts.js';
import { resolveRuntimePreset } from '../src/runtime/preset-resolver.js';
import { evaluateCueTranslation } from '../src/qc.js';
import { buildAssFile, buildSrtFiles } from '../src/srt.js';
import { buildBatchTranslationPrompts } from '../src/languages/prompts.js';
import { downloadFileWithResume } from '../src/runtime/downloader.js';
import { extractAlignedWords } from '../src/segmenter.js';

const baseCfg = loadConfig({ ignoreLocalConfig: true });

test('P0 Preset Resolver: links ASR model, switches translatorMode, and falls back to whisper-cpp', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-preset-'));
  const fakeAsr06 = path.join(tmpDir, 'qwen3-asr-0.6b-q8_0.gguf');
  const fakeWhisperExe = path.join(tmpDir, 'whisper-cli.exe');
  const fakeWhisperModel = path.join(tmpDir, 'ggml-base-q8_0.bin');
  fs.writeFileSync(fakeAsr06, 'x');
  fs.writeFileSync(fakeWhisperExe, 'x');
  fs.writeFileSync(fakeWhisperModel, 'x');

  try {
    // 1. fast-low-vram switches translatorMode to hy-mt & links 0.6B ASR
    const resolvedFast = resolveRuntimePreset(baseCfg, {
      presetOverride: 'fast-low-vram',
      env: {
        engines: { crispasr: fakeWhisperExe, ffmpeg: 'ffmpeg' },
        installedModels: { 'qwen3-asr-0.6b-q8_0': { path: fakeAsr06 } },
      },
    });
    assert.equal(resolvedFast.translation.mode, 'hy-mt');
    assert.equal(resolvedFast.asr.model, fakeAsr06);
    assert.equal(resolvedFast.asr.backend, 'qwen3-0.6b');

    // 2. When crispasr is missing, falls back cleanly to whisper-cpp
    const resolvedFallback = resolveRuntimePreset(baseCfg, {
      presetOverride: 'balanced-8g',
      env: {
        engines: { crispasr: null, whisperCpp: fakeWhisperExe },
        installedModels: { 'whisper-base-q8_0': { path: fakeWhisperModel } },
      },
    });
    assert.equal(resolvedFallback.asr.provider, 'whisper-cpp');
    assert.equal(resolvedFallback.asr.exe, fakeWhisperExe);
    assert.equal(resolvedFallback.asr.model, fakeWhisperModel);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2 Target CPS QC, Universal Glossary Injection, Bilingual Wrapping & ASS Export', () => {
  // High CJK target CPS (> 12.5 chars/sec) flags suspect
  const fastCheck = evaluateCueTranslation(
    '这是一个非常长而且在短短两秒内完全读不完的中文技术字幕句子示例。',
    'This is a very long technical subtitle sentence spoken very quickly.',
    baseCfg.glossary,
    { sourceLang: 'en', targetLang: 'zh-CN', cueDur: 1.5 }
  );
  assert.equal(fastCheck.status, 'suspect');
  assert.ok(fastCheck.reason.includes('high target CPS'));

  // Qwen preset now injects matched glossary hints
  const qwenPrompt = buildBatchTranslationPrompts({
    presetId: 'qwen-window',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    contextLines: ['[#0] (待译) Anthropic released Claude Code.'],
    sortedTargets: [0],
    sourceSnippet: 'Anthropic released Claude Code.',
    glossary: baseCfg.glossary,
  });
  assert.ok(qwenPrompt.userPrompt.includes('Anthropic 翻译成 Anthropic'));

  // Bilingual SRT wraps long English source line & ASS generates Primary + Secondary styles
  const cues = [
    {
      start: 1.0,
      end: 4.5,
      dur: 3.5,
      text: 'This is a deliberately long English source subtitle line exceeding forty two characters for testing.',
    },
  ];
  const { biSrt } = buildSrtFiles(cues, ['这是一条用于测试双语折行效果的字幕。'], {
    bilingual: true,
    sourceLang: 'en',
    targetLang: 'zh-CN',
  });
  assert.ok(biSrt.split('\r\n').length >= 6);

  const ass = buildAssFile(cues, ['这是一条用于测试 ASS 样式的字幕。'], {
    bilingual: true,
    sourceLang: 'en',
    targetLang: 'zh-CN',
  });
  assert.ok(ass.includes('[V4+ Styles]'));
  assert.ok(ass.includes('Dialogue: 1,0:00:01.00,0:00:04.50,Primary'));
  assert.ok(ass.includes('Dialogue: 0,0:00:01.00,0:00:04.50,Secondary'));
});

test('P2 Downloader: auto-verifies HuggingFace x-linked-etag SHA-256 even when models.json sha256 is blank', async () => {
  const payload = crypto.randomBytes(8 * 1024);
  const realSha = crypto.createHash('sha256').update(payload).digest('hex');
  let serveBadEtag = false;

  const srv = http.createServer((req, res) => {
    const etag = serveBadEtag ? 'f'.repeat(64) : realSha;
    res.writeHead(200, {
      'Content-Length': payload.length,
      'x-linked-etag': `"${etag}"`,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(payload);
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-etag-'));

  try {
    const okPath = path.join(tmpDir, 'ok.bin');
    await downloadFileWithResume({ url: `http://127.0.0.1:${port}/f.bin`, destPath: okPath });
    assert.deepEqual(fs.readFileSync(okPath), payload);

    serveBadEtag = true;
    const badPath = path.join(tmpDir, 'bad.bin');
    await assert.rejects(
      downloadFileWithResume({ url: `http://127.0.0.1:${port}/f.bin`, destPath: badPath }),
      /SHA-256 mismatch/
    );
  } finally {
    srv.closeAllConnections?.();
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Polish Fixes: unified desktop runtimeRoot, exact media baseName match & concise CPS retry hint', () => {
  // 1. config.js and paths.js resolve identical runtime root under SUBFORGE_DESKTOP_MODE=1
  const prevDesk = process.env.SUBFORGE_DESKTOP_MODE;
  const prevDir = process.env.SUBFORGE_RUNTIME_DIR;
  try {
    delete process.env.SUBFORGE_RUNTIME_DIR;
    process.env.SUBFORGE_DESKTOP_MODE = '1';
    assert.equal(resolveRuntimeRoot({}), getRuntimeRoot({}));
  } finally {
    if (prevDesk === undefined) delete process.env.SUBFORGE_DESKTOP_MODE;
    else process.env.SUBFORGE_DESKTOP_MODE = prevDesk;
    if (prevDir !== undefined) process.env.SUBFORGE_RUNTIME_DIR = prevDir;
  }

  // 2. Mixed folder media lookup picks exact baseNameHint (`talk2.mp4` instead of `talk1.mp4`)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-mix-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'talk1.mp4'), 'v1');
    fs.writeFileSync(path.join(tmpDir, 'talk2.mp4'), 'v2');
    const matched = findEpisodeMediaSource(tmpDir, null, 'talk2');
    assert.equal(path.basename(matched.path), 'talk2.mp4');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. High-CPS single-cue prompt includes brevity/concise instruction
  const concise = buildSingleCuePrompt({
    sourceLang: 'en',
    targetLang: 'zh-CN',
    targetText: 'Run this command now.',
    conciseHint: true,
  });
  assert.ok(concise.userPrompt.includes('极度精简口语化'));
});

test('Segmenter fallback: synthesizes proportional word timestamps when ASR omits words[] (e.g. CrispASR without aligner)', () => {
  const words = extractAlignedWords({
    transcription: [
      {
        offsets: { from: 1000, to: 5000 },
        text: 'Hello everyone, welcome to SubForge.',
      },
    ],
  });
  assert.equal(words.length, 5);
  assert.equal(words[0].text, 'Hello');
  assert.equal(words[4].text, 'SubForge.');
  assert.ok(words[0].start >= 1.0 && words[4].end <= 5.05);
});
