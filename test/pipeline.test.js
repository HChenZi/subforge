import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sanitizeRawTranslation,
  applyGlossaryReplacements,
  evaluateCueTranslation,
} from '../src/qc.js';
import {
  extractAlignedWords,
  segmentAlignedJson,
  hasSentenceFinalPunct,
} from '../src/segmenter.js';
import { parseSrt, wrapSubtitleZh, formatSrtTime } from '../src/srt.js';
import { splitCueSentences, buildAuthHeaders } from '../src/translator.js';
import { parseNumberedTranslations } from '../src/context-translator.js';
import { detectCuePolishReasons, groupIndicesIntoBatches } from '../src/polish.js';
import { resolveInputTarget } from '../src/media.js';
import { loadConfig, deepMerge, atomicWriteFileSync } from '../src/config.js';

const cfg = loadConfig({ ignoreLocalConfig: true });

test('Sanitizer: case-sensitive N/A marker never truncates words containing "na" (OpenAI, Luna)', () => {
  assert.equal(
    sanitizeRawTranslation('7月9日，OpenAI 和 xAI 在同一天下午全面公开。'),
    '7月9日，OpenAI 和 xAI 在同一天下午全面公开。'
  );
  assert.equal(
    sanitizeRawTranslation('三个层级分别名为 Sol、Terra 和 Luna。'),
    '三个层级分别名为 Sol、Terra 和 Luna。'
  );
  assert.equal(sanitizeRawTranslation('这是正确的翻译。 N/A'), '这是正确的翻译。');
});

test('Sanitizer: strips Markdown headers, dividers, and meta prefixes while preserving leading tech terms', () => {
  assert.equal(
    sanitizeRawTranslation('三天前，全球两个最大的人工智能实验室发布了各自的旗舰模型## 科技'),
    '三天前，全球两个最大的人工智能实验室发布了各自的旗舰模型'
  );
  assert.equal(sanitizeRawTranslation('这是在线基准测试的结果。---'), '这是在线基准测试的结果。');
  assert.equal(
    sanitizeRawTranslation('Simplified Chinese: Python 和 Docker 是现代后端开发的核心工具。'),
    'Python 和 Docker 是现代后端开发的核心工具。'
  );
  assert.equal(
    sanitizeRawTranslation('可能出现的术语：OpenAI\n7月9日，OpenAI 发布了新模型。'),
    '7月9日，OpenAI 发布了新模型。'
  );
});

test('QC Gate: rejects hallucinated English tails and prompt leaks while allowing technical identifiers', () => {
  assert.equal(
    evaluateCueTranslation(
      '首先，你要做的就是到这里来。I would like to request a refund for the purchase. Could you help me with that?',
      'The first thing that I want you to do is go here,',
      cfg.glossary
    ).status,
    'rejected'
  );
  assert.equal(
    evaluateCueTranslation(
      '会弹出一个窗口，帮助您创建账户。Step 1: Identify the main components of the sentence.',
      'This will pop up a window that will help you create your account.',
      cfg.glossary
    ).status,
    'rejected'
  );
  assert.equal(
    evaluateCueTranslation(
      '在 ChatGPT、API 和 Codex 中同一天上线。',
      'Live the same day across ChatGPT, the API, and the Codex.',
      cfg.glossary
    ).status,
    'valid'
  );
  assert.equal(evaluateCueTranslation('Java', 'Java', cfg.glossary).status, 'valid');
  assert.equal(evaluateCueTranslation('dev@example.com', 'dev@example.com.', cfg.glossary).status, 'valid');
});

test('Sanitizer: preserves conversational "好的，我..." openings while stripping chatty assistant preambles', () => {
  assert.equal(sanitizeRawTranslation('好的，我这边就这些了。'), '好的，我这边就这些了。');
  assert.equal(sanitizeRawTranslation('好的，我们在这里结束这个视频。'), '好的，我们在这里结束这个视频。');
  assert.equal(sanitizeRawTranslation('好的，我来为您翻译：这是译文。'), '这是译文。');
});

test('Glossary: conditional post-replacement only fires when English source contains target term', () => {
  assert.equal(
    applyGlossaryReplacements(
      '美国政府暂停了人类学公司的克劳德代码服务。',
      'U.S. government suspended Anthropic Claude Code.',
      cfg.glossary
    ),
    '美国政府暂停了Anthropic的Claude Code服务。'
  );
  assert.equal(
    applyGlossaryReplacements('这是一门人类学课程。', 'This is an anthropology course.', cfg.glossary),
    '这是一门人类学课程。'
  );
});

test('Segmenter V4: re-stitches ForcedAligner splits (U.S., example.com) and guards "v. five" compound', () => {
  const mockJson = {
    transcription: [
      {
        offsets: { from: 0, to: 6500 },
        text: "Go to tinkercad.com. That's the day the U.S. government suspended Anthropic Claude v. five under export controls.",
        words: [
          { text: 'Go', offsets: { from: 0, to: 200 } },
          { text: 'to', offsets: { from: 200, to: 350 } },
          { text: 'tinkercad.', offsets: { from: 350, to: 900 } },
          { text: 'com.', offsets: { from: 900, to: 1200 } },
          { text: "That's", offsets: { from: 1500, to: 1750 } },
          { text: 'the', offsets: { from: 1750, to: 1850 } },
          { text: 'day', offsets: { from: 1850, to: 2050 } },
          { text: 'the', offsets: { from: 2050, to: 2150 } },
          { text: 'U.', offsets: { from: 2150, to: 2280 } },
          { text: 'S.', offsets: { from: 2280, to: 2450 } },
          { text: 'government', offsets: { from: 2450, to: 2950 } },
          { text: 'suspended', offsets: { from: 2950, to: 3450 } },
          { text: 'Anthropic', offsets: { from: 3450, to: 3950 } },
          { text: 'Claude', offsets: { from: 3950, to: 4300 } },
          { text: 'v.', offsets: { from: 4300, to: 4500 } },
          { text: 'five', offsets: { from: 4500, to: 4850 } },
          { text: 'under', offsets: { from: 4850, to: 5150 } },
          { text: 'export', offsets: { from: 5150, to: 5600 } },
          { text: 'controls.', offsets: { from: 5600, to: 6200 } },
        ],
      },
    ],
  };

  const words = extractAlignedWords(mockJson);
  assert.ok(words.some((w) => w.text === 'tinkercad.com.'));
  assert.ok(words.some((w) => w.text === 'U.S.'));
  assert.equal(hasSentenceFinalPunct('U.S.', 'government'), false);
  assert.equal(hasSentenceFinalPunct('v.', 'five'), false);

  const res = segmentAlignedJson(mockJson);
  for (let i = 0; i < res.cues.length; i++) {
    const cue = res.cues[i];
    assert.ok(!cue.text.startsWith('com.'));
    assert.ok(!cue.text.endsWith('Claude'));
    assert.ok(!cue.text.endsWith('Claude v.'));
    assert.ok(!cue.text.endsWith('U.S.'));
    if (i < res.cues.length - 1) {
      assert.ok(cue.end <= res.cues[i + 1].start);
    }
  }
});

test('SRT utilities: balanced wrapping, no leading punctuation, rolling dedup', () => {
  const wrapped = wrapSubtitleZh('三天前，全球两个最大的人工智能实验室发布了各自的旗舰模型', 18);
  const lines = wrapped.split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].length >= 8 && lines[1].length >= 8);

  const noLeadingComma = wrapSubtitleZh('我们正在进行促销活动并不是什么大的活动，只是折扣优惠活动而已', 20);
  for (const ln of noLeadingComma.split('\r\n')) {
    assert.ok(!/^[，。、；？！：]/.test(ln));
  }

  const srtSample = `\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\nHello world\r\n\r\n2\r\n00:00:02,550 --> 00:00:04,000\r\nHello world\r\n`;
  const parsed = parseSrt(srtSample);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].end, 4.0);
  assert.equal(formatSrtTime(3661.5), '01:01:01,500');

  const sents = splitCueSentences('We use Node.js v1.2, e.g. on U.S. servers. Then we deploy.');
  assert.equal(sents.length, 2);
});

test('Context Translator & Polisher: numbered output parsing and technical polysemy triggers', () => {
  const rawBatch = `<think>\n</think>\n[#0] 现在我们来执行 free -m 命令。\n[#1] 首先需要指定镜像所基于的基础镜像。\n[2] 端口已关闭，仅此而已。`;
  const parsed = parseNumberedTranslations(rawBatch);
  assert.equal(parsed.get(0), '现在我们来执行 free -m 命令。');
  assert.equal(parsed.get(1), '首先需要指定镜像所基于的基础镜像。');
  assert.equal(parsed.get(2), '端口已关闭，仅此而已。');

  const rFreeCmd = detectCuePolishReasons(
    "and now let's do free- m.",
    '现在让我们来自由地做吧。',
    'valid',
    'How To Create Swap Partition in Linux',
    cfg.glossary
  );
  assert.ok(rFreeCmd.includes('spoken-cli-dash'));
  assert.ok(rFreeCmd.includes('polysemy:free->自由'));

  const rFeelFree = detectCuePolishReasons(
    'So feel free to customize this script for your own needs.',
    '所以你可以根据自己的需求自由修改这个脚本。',
    'valid',
    'How To Create a Backup Script',
    cfg.glossary
  );
  assert.equal(rFeelFree.length, 0);

  const groups = groupIndicesIntoBatches([2, 5, 7, 30, 32], 14, 8);
  assert.deepEqual(groups, [[2, 5, 7], [30, 32]]);
});

test('Config, Auth Headers, Atomic File Writes & Single-File Input Target Resolution', () => {
  const merged = deepMerge({ a: 1, nested: { x: 10, y: 20 } }, { nested: { y: 99 } });
  assert.deepEqual(merged, { a: 1, nested: { x: 10, y: 99 } });

  assert.equal(buildAuthHeaders('sk-test').Authorization, 'Bearer sk-test');
  assert.equal(buildAuthHeaders('').Authorization, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-test-'));
  try {
    const sampleVid = path.join(tmpDir, 'demo-lecture.mp4');
    atomicWriteFileSync(sampleVid, 'dummy');
    const resolvedFile = resolveInputTarget(sampleVid);
    assert.equal(resolvedFile.isSingleFile, true);
    assert.equal(resolvedFile.baseName, 'demo-lecture');
    assert.equal(resolvedFile.episodeDir, tmpDir);

    const resolvedDir = resolveInputTarget(tmpDir);
    assert.equal(resolvedDir.isSingleFile, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
