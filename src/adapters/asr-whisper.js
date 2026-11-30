import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Fallback Word-Aligned ASR adapter for `whisper.cpp` (`whisper-cli`).
 * Normalizes whisper-cli `-ojf` JSON output into the exact `{ transcription: [{ offsets, text, words }] }`
 * schema consumed by SubForge V4 DP Segmenter.
 */

export function normalizeWhisperJsonToAligned(whisperJson) {
  const transcription = [];
  for (const seg of whisperJson?.transcription || []) {
    const words = [];
    const tokens = seg.tokens || [];
    let curWord = null;

    for (const tok of tokens) {
      const raw = String(tok.text || '');
      if (!raw || /^\[_.*\]$/.test(raw.trim())) continue;

      const from = tok.offsets?.from ?? seg.offsets?.from ?? 0;
      const to = tok.offsets?.to ?? seg.offsets?.to ?? from;

      if (raw.startsWith(' ') || !curWord) {
        if (curWord) words.push(curWord);
        curWord = { text: raw.trim(), offsets: { from, to } };
      } else {
        curWord.text += raw.trim();
        curWord.offsets.to = Math.max(curWord.offsets.to, to);
      }
    }
    if (curWord && curWord.text) words.push(curWord);

    transcription.push({
      offsets: seg.offsets || { from: 0, to: 0 },
      text: String(seg.text || '').trim(),
      words,
    });
  }
  return { transcription };
}

export async function runWhisperCppAsr(workWavPath, outJsonPath, asrCfg, _workDir, opts = {}) {
  const outPrefix = outJsonPath.replace(/\.json$/i, '');
  const args = [
    '-m', asrCfg.model,
    '-f', workWavPath,
    '-ojf',
    '-of', outPrefix,
  ];
  if (asrCfg.language && asrCfg.language !== 'auto') {
    args.push('-l', asrCfg.language);
  }

  await execFileAsync(asrCfg.exe, args, {
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });

  if (fs.existsSync(outJsonPath)) {
    const raw = JSON.parse(fs.readFileSync(outJsonPath, 'utf8'));
    const normalized = normalizeWhisperJsonToAligned(raw);
    fs.writeFileSync(outJsonPath, JSON.stringify(normalized, null, 2), 'utf8');
  }
  return outJsonPath;
}
