import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLangCode,
  getLanguageProfile,
  buildSubtitleFilenames,
} from '../src/languages/index.js';
import { wrapSubtitle } from '../src/languages/wrap.js';
import { evaluateCueTranslation } from '../src/qc.js';
import { segmentAlignedJson } from '../src/segmenter.js';
import { buildBatchTranslationPrompts, buildPrimaryMtPrompt } from '../src/languages/prompts.js';
import { loadConfig } from '../src/config.js';

const cfg = loadConfig({ ignoreLocalConfig: true });

test('Language Registry: normalizes aliases and preserves backward-compatible en->zh filenames', () => {
  assert.equal(normalizeLangCode('zh'), 'zh-CN');
  assert.equal(normalizeLangCode('zh-hant'), 'zh-TW');
  assert.equal(normalizeLangCode('jp'), 'ja');
  assert.equal(getLanguageProfile('ja').maxLineChars, 22);
  assert.equal(getLanguageProfile('es').spaceDelimited, true);

  const zhFiles = buildSubtitleFilenames('/tmp/ep', 'demo', 'en', 'zh-CN', true);
  assert.ok(zhFiles.targetSrtPath.endsWith('demo.zh.srt'));
  assert.ok(zhFiles.bilingualSrtPath.endsWith('demo.zh-en.srt'));

  const jaFiles = buildSubtitleFilenames('/tmp/ep', 'demo', 'en', 'ja', true);
  assert.ok(jaFiles.targetSrtPath.endsWith('demo.ja.srt'));
  assert.ok(jaFiles.bilingualSrtPath.endsWith('demo.ja-en.srt'));
});

test('Dual-mode line wrapper: balanced space-delimited wrap for European targets & CJK wrap for JA/ZH', () => {
  const esWrapped = wrapSubtitle(
    'Vamos a configurar el contenedor Docker para ejecutar la aplicación en producción.',
    'es',
    42
  );
  const esLines = esWrapped.split('\r\n');
  assert.equal(esLines.length, 2);
  assert.ok(esLines[0].length <= 42 && esLines[1].length <= 42);
  assert.ok(!esLines[0].endsWith(' ') && !esLines[1].startsWith(' '));

  const jaWrapped = wrapSubtitle('このコマンドを実行すると現在のメモリ使用量を確認することができます。', 'ja', 20);
  const jaLines = jaWrapped.split('\r\n');
  assert.equal(jaLines.length, 2);
  assert.ok(jaLines[0].length <= 21 && jaLines[1].length <= 21);
});

test('Multi-language QC Gate: validates en->es (same Latin script), en->ja, en->ko, ja->en cleanly', () => {
  // Same-script English -> Spanish should pass valid Spanish and reject copy-pasted English
  assert.equal(
    evaluateCueTranslation(
      'Ahora ejecutamos el comando free -m para revisar la memoria disponible.',
      'Now we run the free -m command to check the available memory.',
      cfg.glossary,
      { sourceLang: 'en', targetLang: 'es' }
    ).status,
    'valid'
  );
  assert.equal(
    evaluateCueTranslation(
      'Now we run the command to check the available memory on this server.',
      'Now we run the command to check the available memory on this server.',
      cfg.glossary,
      { sourceLang: 'en', targetLang: 'es' }
    ).status,
    'rejected'
  );

  // English -> Japanese requires Japanese script (and kana on long sentences)
  assert.equal(
    evaluateCueTranslation(
      'それでは Docker コンテナを起動してみましょう。',
      'Now let us start the Docker container.',
      cfg.glossary,
      { sourceLang: 'en', targetLang: 'ja' }
    ).status,
    'valid'
  );
  assert.equal(
    evaluateCueTranslation(
      '現在啟動容器並檢查服務狀態與網路連線設定',
      'Now start the container and check the service status and network settings.',
      cfg.glossary,
      { sourceLang: 'en', targetLang: 'ja' }
    ).status,
    'rejected'
  );

  // English -> Korean
  assert.equal(
    evaluateCueTranslation(
      '이제 Docker 컨테이너를 시작해 보겠습니다.',
      'Now let us start the Docker container.',
      cfg.glossary,
      { sourceLang: 'en', targetLang: 'ko' }
    ).status,
    'valid'
  );

  // Japanese -> English
  assert.equal(
    evaluateCueTranslation(
      'Now let us check the server logs carefully.',
      'それではサーバーのログを詳しく確認しましょう。',
      cfg.glossary,
      { sourceLang: 'ja', targetLang: 'en' }
    ).status,
    'valid'
  );
});

test('Source Segmenter: joins non-spaced Japanese/Chinese tokens cleanly while preserving ASCII word spaces', () => {
  const mockJa = {
    transcription: [
      {
        offsets: { from: 0, to: 3200 },
        text: 'Docker containerを起動します。',
        words: [
          { text: 'Docker', offsets: { from: 0, to: 400 } },
          { text: 'container', offsets: { from: 400, to: 900 } },
          { text: 'を', offsets: { from: 900, to: 1100 } },
          { text: '起動', offsets: { from: 1100, to: 1800 } },
          { text: 'します。', offsets: { from: 1800, to: 2800 } },
        ],
      },
    ],
  };

  const res = segmentAlignedJson(mockJa, { sourceLang: 'ja' });
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].text, 'Docker containerを起動します。');
});

test('Prompt Builder: injects Hy-MT3 terminology intervention block and multi-lang targets', () => {
  const hyPrompt = buildPrimaryMtPrompt({
    sentence: 'Anthropic released Claude Code today.',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    glossary: cfg.glossary,
    presetId: 'hy-mt3',
  });
  assert.ok(hyPrompt.includes('参考下面的翻译：'));
  assert.ok(hyPrompt.includes('Anthropic 翻译成 Anthropic'));

  const batchEnJa = buildBatchTranslationPrompts({
    presetId: 'hy-mt3',
    sourceLang: 'en',
    targetLang: 'ja',
    topic: { title: 'Kubernetes Networking' },
    contextLines: ['[#0] (TRANSLATE) Hello world'],
    sortedTargets: [0],
    sourceSnippet: 'Kubernetes cluster',
    glossary: cfg.glossary,
  });
  assert.ok(batchEnJa.systemPrompt.includes('Japanese'));
  assert.ok(batchEnJa.userPrompt.includes('Kubernetes Networking'));
});
