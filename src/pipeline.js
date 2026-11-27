import fs from 'node:fs';
import path from 'node:path';
import { buildEpisodeStem, loadJson, atomicWriteFileSync } from './config.js';
import {
  resolveInputTarget,
  findEpisodeMediaSource,
  findOfficialSourceSrt,
  findCachedAsrJson,
  extractLocalWav16k,
  runCrispAsr,
} from './media.js';
import { runWhisperCppAsr } from './adapters/asr-whisper.js';
import { runSilenceChunkedAsr } from './vad.js';
import { isHttpUrl, ingestVideoUrl } from './url-ingest.js';
import { burnSubtitlesToVideo } from './burn.js';
import { segmentAlignedJson, regroupSrtCues } from './segmenter.js';
import { parseSrt, buildSrtFiles, buildSourceSrt, buildAssFile, buildVttFile } from './srt.js';
import { translateAllCues, checkServerReachable } from './translator.js';
import { translateEpisodeBatchMode } from './context-translator.js';
import { buildSubtitleFilenames } from './languages/index.js';
import { throwIfAborted } from './events.js';

/**
 * Runs the multi-language subtitle pipeline on a video URL, an episode directory, OR a standalone media file.
 * Emits structured stage & progress events when `opts.bus` is provided, and honors `opts.signal`.
 */
export async function processEpisode(targetInputPath, cfg, opts = {}) {
  const {
    force = false,
    retranslate = false,
    phase = 'all',
    logger = console,
    bus = null,
    jobId = null,
    signal = null,
    vramScheduler = null,
    asrRunner = null,
    ytDlpRunner = null,
  } = opts;

  throwIfAborted(signal);
  const t0 = Date.now();

  let effectiveInputPath = targetInputPath;
  if (isHttpUrl(targetInputPath)) {
    bus?.emitStage(jobId, 'download-url', {
      episode: targetInputPath,
      percent: 2,
      message: 'Downloading online video & metadata via yt-dlp',
    });
    const ingested = await ingestVideoUrl(targetInputPath, cfg, {
      force,
      logger,
      signal,
      ytDlpRunner,
    });
    effectiveInputPath = ingested.episodeDir;
  }

  const target = resolveInputTarget(effectiveInputPath);
  const { isSingleFile, mediaFile, episodeDir, baseName } = target;
  const stem = buildEpisodeStem(baseName);

  const sourceLang = cfg.sourceLang || 'en';
  const targetLang = cfg.targetLang || 'zh-CN';
  const files = buildSubtitleFilenames(episodeDir, baseName, sourceLang, targetLang, isSingleFile);

  fs.mkdirSync(cfg.workDir, { recursive: true });
  const workWavPath = path.join(cfg.workDir, `${stem}.wav`);
  const workAsrJsonPath = path.join(cfg.workDir, `${stem}.json`);
  const workCuesPath = path.join(cfg.workDir, `${stem}.cues.json`);
  const workAtomsPath = path.join(cfg.workDir, `${stem}.atoms.json`);

  const emitStage = (stage, percent, detail = {}) => {
    bus?.emitStage(jobId, stage, { episode: baseName, percent, ...detail });
  };
  const emitProgress = (progress) => {
    bus?.emitProgress(jobId, { episode: baseName, ...progress });
  };

  if (!force && fs.existsSync(files.noSpeechPath)) {
    logger.log(`[skip] ${baseName} (marked no-speech / silent or music-only video)`);
    emitStage('done', 100, { skipped: true, noSpeech: true });
    return {
      skipped: true,
      noSpeech: true,
      episode: baseName,
      resolvedInputPath: effectiveInputPath,
      outputFiles: files,
    };
  }

  if (
    phase !== 'asr' &&
    !force &&
    !retranslate &&
    fs.existsSync(files.targetSrtPath) &&
    fs.existsSync(files.qcPath)
  ) {
    logger.log(`[skip] ${baseName} (${path.basename(files.targetSrtPath)} + qc.json already exist)`);
    emitStage('done', 100, { skipped: true });
    return {
      skipped: true,
      episode: baseName,
      resolvedInputPath: effectiveInputPath,
      outputFiles: files,
    };
  }

  let cues = [];
  let sourceMode = 'asr';
  let segStats = null;

  const officialSrt = findOfficialSourceSrt(episodeDir, isSingleFile ? baseName : null, sourceLang);
  if (officialSrt) {
    sourceMode = 'official-srt';
    emitStage('segment', 25, { message: `Using official ${files.srcTag} SRT` });
    const rawSrt = fs.readFileSync(officialSrt, 'utf8');
    const parsedCues = parseSrt(rawSrt);
    cues = cfg.segmentation.regroupOfficialSrt
      ? regroupSrtCues(parsedCues, cfg.segmentation)
      : parsedCues;
    atomicWriteFileSync(workCuesPath, JSON.stringify({ source: 'official-srt', cues }, null, 2));
    logger.log(`[stage1-3] ${baseName}: official SRT (${path.basename(officialSrt)}) -> ${cues.length} cues`);
  } else {
    let asrJsonPath = !force
      ? findCachedAsrJson(baseName, stem, cfg.workDir, cfg.legacyWorkDir, isSingleFile ? null : path.dirname(episodeDir))
      : null;

    if (!asrJsonPath) {
      if (phase === 'translate') {
        if (fs.existsSync(files.sourceJsonPath)) {
          sourceMode = 'source-json-fallback';
          const srcObj = loadJson(files.sourceJsonPath);
          cues = (srcObj.segments || [])
            .map((sg) => {
              const start = Number(sg.start) || 0;
              const end = Number(sg.end) || 0;
              const dur = Math.max(0.1, Math.round((end - start) * 1000) / 1000);
              const text = String(sg.text || '').trim();
              return { start, end, dur, text, cps: Math.round((text.length / dur) * 10) / 10 };
            })
            .filter((c) => c.text);
        } else {
          throw new Error(`Phase 'translate' requested, but no cached ASR JSON or source JSON found for ${baseName}`);
        }
      } else {
        throwIfAborted(signal);
        emitStage('extract-audio', 5, { message: 'Extracting 16kHz mono WAV' });
        logger.log(`[stage1] ${baseName}: extracting 16kHz mono WAV -> local workDir`);
        await extractLocalWav16k(episodeDir, workWavPath, mediaFile, {
          ffmpegExe: cfg.runtime?.ffmpegExe || 'ffmpeg',
          audioFilter: cfg.asr?.audioFilter,
          signal,
        });
        try {
          throwIfAborted(signal);
          if (vramScheduler) {
            emitStage('vram-asr', 12, { message: 'Preparing GPU for ASR' });
            await vramScheduler.prepareForAsr({ signal });
          }
          emitStage('asr', 15, { message: `Running word-aligned ASR (${cfg.asr.provider || 'crispasr'})` });
          logger.log(`[stage2] ${baseName}: running ASR (${cfg.asr.provider || 'crispasr'})...`);

          const singleChunkExec = async (wavIn, jsonOut, aCfg, wDir, rOpts) => {
            if (asrRunner) {
              return asrRunner(wavIn, jsonOut, aCfg, wDir, rOpts);
            }
            if (aCfg.provider === 'whisper-cpp') {
              return runWhisperCppAsr(wavIn, jsonOut, aCfg, wDir, rOpts);
            }
            try {
              return await runCrispAsr(wavIn, jsonOut, aCfg, wDir, rOpts);
            } catch (asrErr) {
              const fb = aCfg._fallbackWhisper;
              if (fb && fb.exe && fb.model && !rOpts?.signal?.aborted) {
                logger.warn(
                  `[stage2] crispasr failed (${asrErr.message.slice(0, 120)}); falling back to whisper.cpp...`
                );
                return runWhisperCppAsr(
                  wavIn,
                  jsonOut,
                  { ...aCfg, exe: fb.exe, model: fb.model, provider: 'whisper-cpp' },
                  wDir,
                  rOpts
                );
              }
              throw asrErr;
            }
          };

          asrJsonPath = await runSilenceChunkedAsr(
            workWavPath,
            workAsrJsonPath,
            cfg.asr,
            cfg.workDir,
            singleChunkExec,
            {
              signal,
              logger,
              onChunkProgress: ({ chunkIndex, totalChunks }) => {
                const pct = Math.round(15 + (chunkIndex / Math.max(1, totalChunks)) * 18);
                emitProgress({ stage: 'asr', completed: chunkIndex, total: totalChunks, percent: pct });
              },
            }
          );
        } finally {
          if (!cfg.keepWorkWav && fs.existsSync(workWavPath)) {
            try { fs.unlinkSync(workWavPath); } catch { /* ignore */ }
          }
        }
      }
    } else if (!cfg.keepWorkWav && fs.existsSync(workWavPath)) {
      try { fs.unlinkSync(workWavPath); } catch { /* ignore */ }
    }

    if (asrJsonPath) {
      throwIfAborted(signal);
      emitStage('segment', 35, { message: 'Running V4 syntactic DP segmentation' });
      const needSegment = force || retranslate || !fs.existsSync(workCuesPath);
      if (needSegment) {
        const crispJson = loadJson(asrJsonPath);
        const segResult = segmentAlignedJson(crispJson, { ...cfg.segmentation, sourceLang });
        cues = segResult.cues;
        segStats = segResult.stats;

        atomicWriteFileSync(workAtomsPath, JSON.stringify({ atoms: segResult.atoms }));
        atomicWriteFileSync(workCuesPath, JSON.stringify({ source: 'segmenter-v4', stats: segStats, cues }, null, 2));
        atomicWriteFileSync(files.sourceJsonPath, JSON.stringify({ segments: segResult.segments }, null, 2));
        atomicWriteFileSync(files.asrSourceSrtPath, buildSourceSrt(cues));
        logger.log(
          `[stage3] ${baseName}: ${segResult.words.length} words -> ${segResult.atoms.length} atoms -> ${cues.length} cues (natBound=${segStats.naturalBoundaryRate}%, avgCPS=${segStats.avgCps})`
        );
      } else {
        const saved = loadJson(workCuesPath);
        cues = saved.cues || [];
        segStats = saved.stats || null;
      }
    }
  }

  cues = cues.filter((c) => String(c?.text || '').trim().length > 0);
  if (cues.length === 0) {
    atomicWriteFileSync(
      files.noSpeechPath,
      JSON.stringify(
        {
          episode: baseName,
          pipelineVersion: cfg.pipelineVersion,
          reason: 'Zero aligned spoken words detected (silent screen-recording or music-only video)',
          generated: new Date().toISOString(),
        },
        null,
        2
      )
    );
    logger.log(`[no-speech] ${baseName}: zero aligned spoken words -> wrote .no-speech.json marker`);
    emitStage('done', 100, { noSpeech: true, cues: 0 });
    return {
      skipped: false,
      noSpeech: true,
      episode: baseName,
      cues: 0,
      resolvedInputPath: effectiveInputPath,
      outputFiles: files,
    };
  }

  if (phase === 'asr') {
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    logger.log(`[asr-done] ${baseName}: ${cues.length} cues ready (${elapsedSec}s)`);
    emitStage('done', 100, { phase: 'asr', cues: cues.length });
    return {
      skipped: false,
      phase: 'asr',
      episode: baseName,
      cues: cues.length,
      resolvedInputPath: effectiveInputPath,
      outputFiles: files,
    };
  }

  throwIfAborted(signal);
  let managedEndpoint = null;
  if (vramScheduler) {
    emitStage('vram-llm', 40, { message: 'Starting managed translation model' });
    managedEndpoint = await vramScheduler.prepareForTranslation({ signal, cfg });
  }

  let targetList = [];
  let qcDetails = [];
  let activeTranslatorDesc = '';

  emitStage('translate', 42, { totalCues: cues.length, sourceLang, targetLang });

  if (cfg.translation.mode === 'batch') {
    logger.log(
      `[stage4] ${baseName}: batch-translating ${cues.length} cues (${sourceLang} -> ${targetLang}, window=${cfg.translation.llm.batchSize})...`
    );
    const checkpointPath = path.join(cfg.workDir, `${stem}.${files.tgtTag}.trans.part.json`);
    const batchRes = await translateEpisodeBatchMode(
      cues,
      isSingleFile ? null : episodeDir,
      baseName,
      cfg,
      ({ completed, total, tokPerSec }) => {
        const pct = Math.min(94, Math.round(42 + (completed / Math.max(1, total)) * 52));
        logger.log(`  progress: ${completed}/${total}${tokPerSec ? ` (${tokPerSec} tok/s)` : ''}`);
        emitProgress({ stage: 'translate', completed, total, percent: pct, tokPerSec });
      },
      { sourceLang, targetLang, signal, endpoint: managedEndpoint, checkpointPath, force }
    );
    targetList = batchRes.targetList;
    qcDetails = batchRes.qcDetails;
    activeTranslatorDesc = `${batchRes.endpoint.serverModelId} @ ${batchRes.endpoint.api} (sliding-window batch=${cfg.translation.llm.batchSize})`;
  } else {
    const primaryCfg = managedEndpoint
      ? { ...cfg.translation.primary, api: managedEndpoint.api, model: managedEndpoint.model }
      : cfg.translation.primary;
    const primaryUp = await checkServerReachable(primaryCfg.api, primaryCfg.apiKey);
    if (!primaryUp) {
      throw new Error(
        `Primary translation server unreachable at ${primaryCfg.api}. Start your local MT server or use --translator-mode batch.`
      );
    }

    logger.log(`[stage4] ${baseName}: translating ${cues.length} cues via ${primaryCfg.model}...`);
    const res = await translateAllCues(
      cues,
      { ...cfg.translation, primary: primaryCfg },
      cfg.glossary,
      ({ completed, total }) => {
        const pct = Math.min(94, Math.round(42 + (completed / Math.max(1, total)) * 52));
        logger.log(`  progress: ${completed}/${total}`);
        emitProgress({ stage: 'translate', completed, total, percent: pct });
      },
      { sourceLang, targetLang, signal }
    );
    targetList = res.targetList;
    qcDetails = res.qcDetails;
    activeTranslatorDesc = `${primaryCfg.model} @ ${primaryCfg.api}`;
  }

  emitStage('export', 96, { message: 'Writing subtitles & QC report' });
  const rejectedSet = new Set(
    qcDetails.filter((d) => d.status === 'rejected').map((d) => d.index)
  );
  const fmtOpts = {
    maxCharsPerLine: cfg.formatting?.maxCharsPerLine || 0,
    bilingual: cfg.bilingual,
    rejectedSet,
    sourceLang,
    targetLang,
  };
  const { targetSrt, biSrt, fallbackCount } = buildSrtFiles(cues, targetList, fmtOpts);

  atomicWriteFileSync(files.targetSrtPath, targetSrt);
  if (cfg.bilingual && biSrt !== null) {
    atomicWriteFileSync(files.bilingualSrtPath, biSrt);
  }
  if (cfg.formatting?.exportAss || cfg.formatting?.burnSubtitles) {
    const assContent = buildAssFile(cues, targetList, fmtOpts);
    atomicWriteFileSync(files.bilingualAssPath, '\uFEFF' + assContent);
  }
  if (cfg.formatting?.exportVtt) {
    const vttContent = buildVttFile(cues, targetList, fmtOpts);
    const vttOut = cfg.bilingual ? files.bilingualVttPath : files.targetVttPath;
    atomicWriteFileSync(vttOut, vttContent);
  }

  let burnedVideo = null;
  if (cfg.formatting?.burnSubtitles) {
    const srcMedia = findEpisodeMediaSource(episodeDir, mediaFile, baseName);
    if (srcMedia?.path && /\.(mp4|mkv|mov|webm)$/i.test(srcMedia.path)) {
      emitStage('burn', 98, { message: 'Burning styled subtitles into MP4' });
      logger.log(`[stage6] ${baseName}: burning hard subtitles -> ${path.basename(files.burnedVideoPath)}`);
      burnedVideo = await burnSubtitlesToVideo({
        videoPath: srcMedia.path,
        subtitlePath: files.bilingualAssPath,
        outputPath: files.burnedVideoPath,
        ffmpegExe: cfg.runtime?.ffmpegExe || 'ffmpeg',
        signal,
      });
    }
  }

  const counts = { valid: 0, suspect: 0, rejected: 0 };
  let fallbackRepaired = 0;
  for (const item of qcDetails) {
    counts[item.status] = (counts[item.status] || 0) + 1;
    if (item.tier === 'fallback') fallbackRepaired++;
  }
  const qcSummary = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');

  const qcReport = {
    episode: baseName,
    pipelineVersion: cfg.pipelineVersion,
    sourceLang,
    targetLang,
    polishedVersion: cfg.translation.mode === 'batch' ? cfg.polish?.polishVersion || '2.0-llm' : undefined,
    sourceMode,
    generated: new Date().toISOString(),
    cues: cues.length,
    fallbackCues: fallbackCount,
    enFallbackCues: fallbackCount,
    fallbackRepairedCues: fallbackRepaired,
    segmentationStats: segStats,
    qcSummary,
    segments_detail: qcDetails,
  };
  atomicWriteFileSync(files.qcPath, '\uFEFF' + JSON.stringify(qcReport, null, 2));

  const metaReport = {
    pipelineVersion: cfg.pipelineVersion,
    sourceLang,
    targetLang,
    sourceMode,
    asr: `${cfg.asr.backend} (${path.basename(cfg.asr.model)})${cfg.asr.alignerModel ? ` + ${path.basename(cfg.asr.alignerModel)}` : ''}`,
    segmentation: 'segmenter-v4 (multilang + restitch + abbrev/weak-word guard + DP + silence-gap polish)',
    translatorMode: cfg.translation.mode,
    translatorPrimary: activeTranslatorDesc,
    translatorFallback:
      cfg.translation.mode === 'batch'
        ? 'inline-single-cue-llm-retry'
        : cfg.translation.fallback.enabled
          ? `${cfg.translation.fallback.model || 'auto'} @ ${cfg.translation.fallback.api}`
          : 'disabled',
    params: {
      maxCharsPerLine: cfg.formatting?.maxCharsPerLine || 0,
      batchSize: cfg.translation.llm.batchSize,
      bilingual: cfg.bilingual,
      exportAss: Boolean(cfg.formatting?.exportAss),
      exportVtt: Boolean(cfg.formatting?.exportVtt),
      burnedVideo: burnedVideo ? path.basename(burnedVideo) : null,
    },
    generated: new Date().toISOString(),
  };
  atomicWriteFileSync(files.metaPath, '\uFEFF' + JSON.stringify(metaReport, null, 2));

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  logger.log(
    `[done] ${baseName}: ${cues.length} cues | ${qcSummary} | fallback=${fallbackCount} (${elapsedSec}s)`
  );
  emitStage('done', 100, { cues: cues.length, counts, fallbackCount, elapsedSec: Number(elapsedSec) });

  return {
    skipped: false,
    episode: baseName,
    resolvedInputPath: effectiveInputPath,
    sourceLang,
    targetLang,
    cues: cues.length,
    counts,
    fallbackCount,
    enFallbackCount: fallbackCount,
    fallbackRepaired,
    burnedVideo,
    elapsedSec: Number(elapsedSec),
    outputFiles: files,
  };
}
