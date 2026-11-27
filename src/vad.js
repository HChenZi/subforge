import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadJson, atomicWriteFileSync } from './config.js';
import { throwIfAborted } from './events.js';

/**
 * Stage 1.5 Zero-Dependency Silence-Aware Audio Chunker (VAD) & Offset Stitcher.
 *
 * Scans 16kHz 16-bit mono PCM WAV files in 50ms RMS energy frames, splits long
 * recordings (e.g. >9 min lectures/livestreams) at natural silence midpoints into
 * ~5-minute WAV chunks, runs word-aligned ASR per chunk, and shifts all segment
 * and word timestamps seamlessly back onto the global timeline.
 */

export function inspectPcmWav(wavPath) {
  const fd = fs.openSync(wavPath, 'r');
  try {
    const headerBuf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    if (bytesRead < 44) return null;
    if (headerBuf.toString('ascii', 0, 4) !== 'RIFF' || headerBuf.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }

    let offset = 12;
    let fmt = null;
    const fileSize = fs.fstatSync(fd).size;

    while (offset + 8 <= fileSize) {
      let chunkHdr = headerBuf;
      let rel = offset;
      if (offset + 8 > bytesRead) {
        chunkHdr = Buffer.alloc(8);
        if (fs.readSync(fd, chunkHdr, 0, 8, offset) < 8) break;
        rel = 0;
      }
      const chunkId = chunkHdr.toString('ascii', rel, rel + 4);
      const chunkSize = chunkHdr.readUInt32LE(rel + 4);
      const dataStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16) {
        const fmtBuf = Buffer.alloc(16);
        fs.readSync(fd, fmtBuf, 0, 16, dataStart);
        fmt = {
          audioFormat: fmtBuf.readUInt16LE(0),
          channels: fmtBuf.readUInt16LE(2),
          sampleRate: fmtBuf.readUInt32LE(4),
          bitsPerSample: fmtBuf.readUInt16LE(14),
        };
      } else if (chunkId === 'data' && fmt) {
        const actualDataBytes = Math.max(0, Math.min(chunkSize, fileSize - dataStart));
        const bytesPerSample = (fmt.bitsPerSample / 8) * fmt.channels;
        if (fmt.audioFormat !== 1 || fmt.channels !== 1 || fmt.bitsPerSample !== 16 || bytesPerSample !== 2) {
          return null;
        }
        const totalSamples = Math.floor(actualDataBytes / 2);
        return {
          ...fmt,
          dataOffset: dataStart,
          dataBytes: totalSamples * 2,
          totalSamples,
          durationSec: totalSamples / fmt.sampleRate,
        };
      }

      offset = dataStart + chunkSize + (chunkSize % 2);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export async function planSilenceChunks(wavPath, opts = {}) {
  const info = inspectPcmWav(wavPath);
  if (!info) return { info: null, chunks: [] };

  const {
    chunkThresholdSec = 540,
    targetChunkSec = 300,
    minChunkSec = 90,
    maxChunkSec = 420,
    silenceRmsDb = -38,
    minSilenceSec = 0.4,
  } = opts;

  if (info.durationSec <= chunkThresholdSec) {
    return {
      info,
      chunks: [
        {
          index: 0,
          startSample: 0,
          endSample: info.totalSamples,
          startSec: 0,
          endSec: info.durationSec,
          durSec: info.durationSec,
        },
      ],
    };
  }

  const frameSec = 0.05;
  const frameSamples = Math.max(160, Math.floor(info.sampleRate * frameSec));
  const frameBytes = frameSamples * 2;
  const numFrames = Math.floor(info.totalSamples / frameSamples);
  const rmsThreshold = 32768 * Math.pow(10, silenceRmsDb / 20);
  const frameRms = new Float32Array(numFrames);

  const handle = await fsp.open(wavPath, 'r');
  try {
    const batchFrames = 256;
    const buf = Buffer.allocUnsafe(frameBytes * batchFrames);
    let fIdx = 0;

    while (fIdx < numFrames) {
      const wantFrames = Math.min(batchFrames, numFrames - fIdx);
      const wantBytes = wantFrames * frameBytes;
      const pos = info.dataOffset + fIdx * frameBytes;
      const { bytesRead } = await handle.read(buf, 0, wantBytes, pos);
      const gotFrames = Math.floor(bytesRead / frameBytes);
      if (gotFrames <= 0) break;

      for (let g = 0; g < gotFrames; g++) {
        let sumSq = 0;
        const base = g * frameBytes;
        for (let b = 0; b < frameBytes; b += 2) {
          const sample = buf.readInt16LE(base + b);
          sumSq += sample * sample;
        }
        frameRms[fIdx + g] = Math.sqrt(sumSq / frameSamples);
      }
      fIdx += gotFrames;
    }
  } finally {
    await handle.close();
  }

  // Collect contiguous silent regions >= minSilenceSec
  const minSilenceFrames = Math.max(2, Math.round(minSilenceSec / frameSec));
  const silences = [];
  let runStart = -1;
  for (let i = 0; i < numFrames; i++) {
    if (frameRms[i] <= rmsThreshold) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      if (i - runStart >= minSilenceFrames) {
        const sSec = (runStart * frameSamples) / info.sampleRate;
        const eSec = (i * frameSamples) / info.sampleRate;
        silences.push({ startSec: sSec, endSec: eSec, midSec: (sSec + eSec) / 2, durSec: eSec - sSec });
      }
      runStart = -1;
    }
  }
  if (runStart >= 0 && numFrames - runStart >= minSilenceFrames) {
    const sSec = (runStart * frameSamples) / info.sampleRate;
    const eSec = (numFrames * frameSamples) / info.sampleRate;
    silences.push({ startSec: sSec, endSec: eSec, midSec: (sSec + eSec) / 2, durSec: eSec - sSec });
  }

  const splitPointsSamples = [0];
  let curSec = 0;

  const tailGuard = Math.min(15, minChunkSec * 0.25);
  while (info.durationSec - curSec > maxChunkSec) {
    const winMin = curSec + minChunkSec;
    const winMax = Math.max(winMin, Math.min(info.durationSec - tailGuard, curSec + maxChunkSec));
    const ideal = curSec + targetChunkSec;

    const candidates = silences.filter((s) => s.midSec >= winMin && s.midSec <= winMax);
    let chosenSec = -1;

    if (candidates.length > 0) {
      let bestScore = -Infinity;
      for (const c of candidates) {
        const durBonus = Math.min(2.5, c.durSec) * 1.8;
        const distPenalty = Math.abs(c.midSec - ideal) * 0.025;
        const score = durBonus - distPenalty;
        if (score > bestScore) {
          bestScore = score;
          chosenSec = c.midSec;
        }
      }
    } else {
      // Fallback: lowest-energy 50ms frame in the second half of the window
      const fbStartFrame = Math.max(0, Math.floor((Math.max(winMin, ideal - 45) * info.sampleRate) / frameSamples));
      const fbEndFrame = Math.min(numFrames - 1, Math.floor((winMax * info.sampleRate) / frameSamples));
      let minVal = Infinity;
      let minFrame = fbEndFrame;
      for (let f = fbStartFrame; f <= fbEndFrame; f++) {
        if (frameRms[f] < minVal) {
          minVal = frameRms[f];
          minFrame = f;
        }
      }
      chosenSec = ((minFrame + 0.5) * frameSamples) / info.sampleRate;
    }

    const chosenSample = Math.max(
      splitPointsSamples[splitPointsSamples.length - 1] + info.sampleRate,
      Math.min(info.totalSamples - info.sampleRate, Math.round(chosenSec * info.sampleRate))
    );
    splitPointsSamples.push(chosenSample);
    curSec = chosenSample / info.sampleRate;
  }

  splitPointsSamples.push(info.totalSamples);

  const chunks = [];
  for (let i = 0; i < splitPointsSamples.length - 1; i++) {
    const startSample = splitPointsSamples[i];
    const endSample = splitPointsSamples[i + 1];
    const startSec = startSample / info.sampleRate;
    const endSec = endSample / info.sampleRate;
    chunks.push({
      index: i,
      startSample,
      endSample,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      durSec: Number((endSec - startSec).toFixed(3)),
    });
  }

  return { info, chunks };
}

export async function writePcmWavSlice(srcWavPath, wavInfo, startSample, endSample, destWavPath) {
  const sampleCount = Math.max(0, endSample - startSample);
  const dataByteLen = sampleCount * 2;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + dataByteLen, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(wavInfo.sampleRate, 24);
  header.writeUInt32LE(wavInfo.sampleRate * 2, 28); // ByteRate
  header.writeUInt16LE(2, 32); // BlockAlign
  header.writeUInt16LE(16, 34); // BitsPerSample
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(dataByteLen, 40);

  fs.mkdirSync(path.dirname(destWavPath), { recursive: true });
  const inHandle = await fsp.open(srcWavPath, 'r');
  const outHandle = await fsp.open(destWavPath, 'w');
  try {
    await outHandle.write(header, 0, 44, 0);
    const copyBuf = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(4096, dataByteLen)));
    let remaining = dataByteLen;
    let srcPos = wavInfo.dataOffset + startSample * 2;
    let dstPos = 44;

    while (remaining > 0) {
      const toRead = Math.min(copyBuf.length, remaining);
      const { bytesRead } = await inHandle.read(copyBuf, 0, toRead, srcPos);
      if (bytesRead <= 0) break;
      await outHandle.write(copyBuf, 0, bytesRead, dstPos);
      srcPos += bytesRead;
      dstPos += bytesRead;
      remaining -= bytesRead;
    }
  } finally {
    await inHandle.close();
    await outHandle.close();
  }
  return destWavPath;
}

export function shiftAlignedAsrJson(asrJson, offsetSec) {
  const shiftMs = Math.round((Number(offsetSec) || 0) * 1000);
  const segs = Array.isArray(asrJson?.transcription) ? asrJson.transcription : [];
  return segs.map((seg) => ({
    ...seg,
    offsets: {
      from: (seg.offsets?.from ?? 0) + shiftMs,
      to: (seg.offsets?.to ?? 0) + shiftMs,
    },
    words: Array.isArray(seg.words)
      ? seg.words.map((w) => ({
          ...w,
          offsets: {
            from: (w.offsets?.from ?? 0) + shiftMs,
            to: (w.offsets?.to ?? 0) + shiftMs,
          },
        }))
      : [],
  }));
}

export async function runSilenceChunkedAsr(
  workWavPath,
  outJsonPath,
  asrCfg,
  workDir,
  singleChunkRunner,
  opts = {}
) {
  throwIfAborted(opts.signal);
  const vadOpts = {
    chunkThresholdSec: asrCfg?.vadChunkThresholdSec ?? 540,
    targetChunkSec: asrCfg?.vadTargetChunkSec ?? 300,
    minChunkSec: asrCfg?.vadMinChunkSec ?? 90,
    maxChunkSec: asrCfg?.vadMaxChunkSec ?? 420,
    silenceRmsDb: asrCfg?.vadSilenceRmsDb ?? -38,
    minSilenceSec: asrCfg?.vadMinSilenceSec ?? 0.4,
  };

  if (asrCfg?.vadEnabled === false) {
    return singleChunkRunner(workWavPath, outJsonPath, asrCfg, workDir, opts);
  }

  const { info, chunks } = await planSilenceChunks(workWavPath, vadOpts);
  if (!info || chunks.length <= 1) {
    return singleChunkRunner(workWavPath, outJsonPath, asrCfg, workDir, opts);
  }

  const logger = opts.logger || console;
  logger.log(
    `[vad] Long audio (${(info.durationSec / 60).toFixed(1)} min) split into ${chunks.length} silence-aligned chunks`
  );

  const mergedTranscription = [];
  const baseStem = path.basename(outJsonPath, '.json');

  for (const chunk of chunks) {
    throwIfAborted(opts.signal);
    const chunkWav = path.join(workDir, `${baseStem}.chunk${chunk.index}.wav`);
    const chunkJson = path.join(workDir, `${baseStem}.chunk${chunk.index}.json`);
    try {
      await writePcmWavSlice(workWavPath, info, chunk.startSample, chunk.endSample, chunkWav);
      opts.onChunkProgress?.({
        chunkIndex: chunk.index,
        totalChunks: chunks.length,
        startSec: chunk.startSec,
        endSec: chunk.endSec,
      });
      await singleChunkRunner(chunkWav, chunkJson, asrCfg, workDir, opts);
      if (fs.existsSync(chunkJson)) {
        const part = loadJson(chunkJson);
        mergedTranscription.push(...shiftAlignedAsrJson(part, chunk.startSec));
      }
    } finally {
      try { if (fs.existsSync(chunkWav)) fs.unlinkSync(chunkWav); } catch { /* ignore */ }
      try { if (fs.existsSync(chunkJson)) fs.unlinkSync(chunkJson); } catch { /* ignore */ }
    }
  }

  atomicWriteFileSync(outJsonPath, JSON.stringify({ transcription: mergedTranscription }, null, 2));
  return outJsonPath;
}
