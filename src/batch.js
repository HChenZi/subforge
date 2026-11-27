import fs from 'node:fs';
import path from 'node:path';
import { loadJson, buildEpisodeStem, atomicWriteFileSync } from './config.js';
import { findOfficialSourceSrt, findCachedAsrJson } from './media.js';
import { evaluateCueTranslation } from './qc.js';
import { processEpisode } from './pipeline.js';
import { parseSrt, buildSrtFiles } from './srt.js';
import {
  translateCuePrimary,
  translateCueWithFallback,
  checkServerReachable,
} from './translator.js';
import { buildSubtitleFilenames } from './languages/index.js';

function hasNaTruncationBug(enText, zhText) {
  if (!enText || !zhText) return false;
  const naWords = String(enText).match(/\b([A-Za-z]{2,})na[A-Za-z0-9]*\b/gi) || [];
  for (const w of naWords) {
    const idx = w.toLowerCase().indexOf('na');
    if (idx >= 2) {
      const choppedPrefix = w.slice(0, idx);
      const re = new RegExp(`(?<![A-Za-z])${choppedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`);
      if (re.test(zhText) && !zhText.toLowerCase().includes(w.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

export function auditMediaLibrary(cfg) {
  if (!fs.existsSync(cfg.mediaRoot)) {
    throw new Error(`mediaRoot directory not found: ${cfg.mediaRoot}`);
  }
  const skipRe = cfg.batch?.skipDirRegex ? new RegExp(cfg.batch.skipDirRegex) : null;
  const dirs = fs
    .readdirSync(cfg.mediaRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const summary = {
    totalDirs: 0,
    skippedByRule: 0,
    noSpeechMarked: 0,
    cleanCompleted: 0,
    minorFallbackCompleted: 0,
    dirtyCompleted: 0,
    missingZhSrt: 0,
    missingBreakdown: { officialSrtReady: 0, cachedAsrReady: 0, needsAsr: 0 },
  };

  const dirtyEpisodes = [];
  const minorFallbackEpisodes = [];
  const missingEpisodes = [];

  for (const name of dirs) {
    if (name.startsWith('_')) continue;
    summary.totalDirs++;

    if (skipRe && skipRe.test(name)) {
      summary.skippedByRule++;
      continue;
    }

    const epDir = path.join(cfg.mediaRoot, name);
    const stem = buildEpisodeStem(name);
    const sourceLang = cfg.sourceLang || 'en';
    const targetLang = cfg.targetLang || 'zh-CN';
    const files = buildSubtitleFilenames(epDir, name, sourceLang, targetLang, false);
    if (fs.existsSync(files.noSpeechPath)) {
      summary.noSpeechMarked++;
      continue;
    }

    const zhSrt = files.targetSrtPath;
    const qcFile = files.qcPath;
    const metaFile = files.metaPath;
    const hasCachedAsr = Boolean(findCachedAsrJson(name, stem, cfg.workDir, cfg.legacyWorkDir, cfg.mediaRoot));
    const hasOfficialSrt = Boolean(findOfficialSourceSrt(epDir, null, sourceLang));

    if (!fs.existsSync(zhSrt)) {
      summary.missingZhSrt++;
      const readiness = hasOfficialSrt
        ? 'official-srt'
        : hasCachedAsr
          ? 'cached-asr'
          : 'needs-asr';
      if (readiness === 'official-srt') summary.missingBreakdown.officialSrtReady++;
      else if (readiness === 'cached-asr') summary.missingBreakdown.cachedAsrReady++;
      else summary.missingBreakdown.needsAsr++;

      missingEpisodes.push({ episode: name, dir: epDir, readiness });
      continue;
    }

    const issues = [];
    let version = 'unknown';
    if (fs.existsSync(metaFile)) {
      try {
        const m = loadJson(metaFile);
        version = String(m.pipelineVersion || m.scriptVersion || 'unknown');
      } catch { /* ignore */ }
    }

    if (!fs.existsSync(qcFile)) {
      issues.push('missing .qc.json');
    } else {
      try {
        const qcObj = loadJson(qcFile);
        const epSrcLang = qcObj.sourceLang || sourceLang;
        const epTgtLang = qcObj.targetLang || targetLang;
        const details = qcObj.segments_detail || [];
        let badCount = 0;
        let naChopCount = 0;
        let splitAbbrevCount = 0;

        for (let i = 0; i < details.length; i++) {
          const seg = details[i];
          const srcTxt = String(seg.src ?? seg.en ?? '');
          const tgtTxt = String(seg.tgt ?? seg.zh ?? '');
          const reeval = evaluateCueTranslation(tgtTxt, srcTxt, cfg.glossary, {
            sourceLang: epSrcLang,
            targetLang: epTgtLang,
          });
          if (reeval.status !== 'valid' || seg.status === 'rejected') {
            badCount++;
          }
          if (epSrcLang === 'en' && hasNaTruncationBug(srcTxt, tgtTxt)) {
            naChopCount++;
          }
          const nextSrc = i < details.length - 1 ? String(details[i + 1].src ?? details[i + 1].en ?? '').trim() : '';
          if (
            epSrcLang === 'en' &&
            (/\b(?:U\.\s*S\.|v\.|vs\.|e\.g\.|i\.e\.)\s*$/i.test(srcTxt.trim()) ||
              (/\b[a-z0-9-]+\.\s*$/i.test(srcTxt.trim()) && /^(?:com|org|net|io|ai|dev|js|py)\b/i.test(nextSrc)))
          ) {
            splitAbbrevCount++;
          }
        }

        if (naChopCount > 0) issues.push(`na-truncation=${naChopCount}`);
        if (splitAbbrevCount > 0) issues.push(`broken-abbrev-split=${splitAbbrevCount}`);
        if (badCount > 0) issues.push(`bad-or-rejected-cues=${badCount}`);
      } catch (e) {
        issues.push(`corrupt qc.json: ${e.message}`);
      }
    }

    if (issues.length > 0) {
      const isStructuralDirty = issues.some(
        (x) => x.startsWith('na-truncation') || x.startsWith('missing') || x.startsWith('corrupt')
      );
      const isModernPipeline = version !== 'unknown' && !version.startsWith('subtitle-pipeline');
      if (!isStructuralDirty && isModernPipeline) {
        summary.minorFallbackCompleted++;
        minorFallbackEpisodes.push({
          episode: name,
          dir: epDir,
          version,
          hasCachedAsr,
          issues,
        });
      } else {
        summary.dirtyCompleted++;
        dirtyEpisodes.push({
          episode: name,
          dir: epDir,
          version,
          hasCachedAsr,
          issues,
        });
      }
    } else {
      summary.cleanCompleted++;
    }
  }

  return { summary, dirtyEpisodes, minorFallbackEpisodes, missingEpisodes };
}

export async function repairFlaggedCues(cfg, opts = {}) {
  const { dryRun = false, useFallbackOnly = false, logger = console } = opts;

  const dirs = fs
    .readdirSync(cfg.mediaRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort();

  const targets = [];
  let totalFlaggedCues = 0;

  const sourceLang = cfg.sourceLang || 'en';
  const targetLang = cfg.targetLang || 'zh-CN';

  for (const name of dirs) {
    const epDir = path.join(cfg.mediaRoot, name);
    const files = buildSubtitleFilenames(epDir, name, sourceLang, targetLang, false);
    const qcPath = files.qcPath;
    if (!fs.existsSync(qcPath)) continue;

    const qcObj = loadJson(qcPath);
    const epSrcLang = qcObj.sourceLang || sourceLang;
    const epTgtLang = qcObj.targetLang || targetLang;
    const details = qcObj.segments_detail || [];
    const flaggedIndices = [];

    for (let i = 0; i < details.length; i++) {
      const seg = details[i];
      const recheck = evaluateCueTranslation(seg.tgt ?? seg.zh, seg.src ?? seg.en, cfg.glossary, {
        sourceLang: epSrcLang,
        targetLang: epTgtLang,
      });
      if (seg.status !== 'valid' || recheck.status !== 'valid') {
        flaggedIndices.push(i);
      }
    }

    if (flaggedIndices.length > 0) {
      targets.push({ name, epDir, files, qcPath, qcObj, epSrcLang, epTgtLang, flaggedIndices });
      totalFlaggedCues += flaggedIndices.length;
    }
  }

  logger.log(`[repair] Found ${totalFlaggedCues} flagged cues across ${targets.length} episodes.`);
  if (dryRun || totalFlaggedCues === 0) {
    for (const t of targets.slice(0, 30)) {
      logger.log(`  - ${t.name}: ${t.flaggedIndices.length} cue(s)`);
    }
    return { episodesRepaired: 0, cuesRepaired: 0, totalFlaggedCues, dryRun };
  }

  const primaryUp =
    !useFallbackOnly && (await checkServerReachable(cfg.translation.primary.api, cfg.translation.primary.apiKey));
  const fallbackUp =
    cfg.translation.fallback?.enabled &&
    (await checkServerReachable(cfg.translation.fallback.api, cfg.translation.fallback.apiKey));

  if (!primaryUp && !fallbackUp) {
    throw new Error(
      `Neither primary (${cfg.translation.primary.api}) nor fallback (${cfg.translation.fallback.api}) server is reachable.`
    );
  }

  let episodesUpdated = 0;
  let cuesFixed = 0;

  for (const t of targets) {
    const stem = buildEpisodeStem(t.name);
    const workCuesPath = path.join(cfg.workDir, `${stem}.cues.json`);
    const asrSrcSrtPath = t.files.asrSourceSrtPath;

    let cues = null;
    if (fs.existsSync(workCuesPath)) {
      cues = loadJson(workCuesPath).cues;
    } else if (fs.existsSync(asrSrcSrtPath)) {
      cues = parseSrt(fs.readFileSync(asrSrcSrtPath, 'utf8'));
    }

    const details = t.qcObj.segments_detail || [];
    if (!cues || cues.length !== details.length) {
      logger.warn(`[repair] Skipping ${t.name}: cue count mismatch, use --retranslate instead.`);
      continue;
    }

    let fixedInEp = 0;
    const langOpts = { sourceLang: t.epSrcLang, targetLang: t.epTgtLang };
    for (const idx of t.flaggedIndices) {
      const srcText = cues[idx].text;
      const curCheck = evaluateCueTranslation(details[idx].tgt ?? details[idx].zh, srcText, cfg.glossary, langOpts);
      if (curCheck.status === 'valid') {
        details[idx].status = 'valid';
        details[idx].note = '';
        fixedInEp++;
        continue;
      }

      let candidate = '';
      let usedTier = 'primary';
      if (primaryUp) {
        try {
          candidate = await translateCuePrimary(srcText, cfg.translation.primary, cfg.glossary, langOpts);
        } catch { /* ignore */ }
      }

      let check = evaluateCueTranslation(candidate, srcText, cfg.glossary, langOpts);
      if (check.status !== 'valid' && fallbackUp) {
        try {
          candidate = await translateCueWithFallback(cues, idx, cfg.translation.fallback, cfg.glossary, langOpts);
          check = evaluateCueTranslation(candidate, srcText, cfg.glossary, langOpts);
          usedTier = 'fallback';
        } catch { /* ignore */ }
      }

      if (check.status === 'valid') {
        details[idx] = {
          index: idx,
          status: 'valid',
          note: `repaired (${usedTier})`,
          tier: usedTier,
          src: srcText,
          tgt: candidate,
          en: srcText,
          zh: candidate,
        };
        fixedInEp++;
      }
    }

    if (fixedInEp > 0) {
      const tgtList = details.map((d, i) => (d.status === 'rejected' ? cues[i].text : d.tgt ?? d.zh));
      const rejectedSet = new Set(details.filter((d) => d.status === 'rejected').map((d) => d.index));
      const { targetSrt, biSrt, fallbackCount } = buildSrtFiles(cues, tgtList, {
        maxCharsPerLine: cfg.formatting.maxCharsPerLine,
        bilingual: cfg.bilingual,
        rejectedSet,
        ...langOpts,
      });

      atomicWriteFileSync(t.files.targetSrtPath, targetSrt);
      if (cfg.bilingual && biSrt !== null) {
        atomicWriteFileSync(t.files.bilingualSrtPath, biSrt);
      }

      const counts = { valid: 0, suspect: 0, rejected: 0 };
      for (const d of details) counts[d.status] = (counts[d.status] || 0) + 1;
      t.qcObj.fallbackCues = fallbackCount;
      t.qcObj.enFallbackCues = fallbackCount;
      t.qcObj.qcSummary = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k}=${n}`)
        .join(', ');
      t.qcObj.repairedAt = new Date().toISOString();
      atomicWriteFileSync(t.qcPath, '\uFEFF' + JSON.stringify(t.qcObj, null, 2));

      episodesUpdated++;
      cuesFixed += fixedInEp;
      logger.log(`[repaired] ${t.name}: fixed ${fixedInEp}/${t.flaggedIndices.length} cue(s) -> ${t.qcObj.qcSummary}`);
    }
  }

  logger.log(`[repair-done] Fixed ${cuesFixed}/${totalFlaggedCues} cues across ${episodesUpdated} episodes.`);
  return { episodesRepaired: episodesUpdated, cuesRepaired: cuesFixed, totalFlaggedCues, dryRun: false };
}

export async function runBatch(cfg, opts = {}) {
  const {
    mode = 'missing',
    phase = 'all',
    limit = 0,
    dryRun = false,
    force = false,
    logger = console,
    vramScheduler = null,
  } = opts;

  const audit = auditMediaLibrary(cfg);
  let targets = [];

  if (mode === 'missing') {
    targets = audit.missingEpisodes.map((e) => ({ ...e, retranslate: false }));
  } else if (mode === 'dirty') {
    targets = audit.dirtyEpisodes.map((e) => ({ ...e, retranslate: true }));
  } else if (mode === 'all-pending') {
    targets = [
      ...audit.missingEpisodes.map((e) => ({ ...e, retranslate: false })),
      ...audit.dirtyEpisodes.map((e) => ({ ...e, retranslate: true })),
    ];
  } else {
    throw new Error(`Unknown batch mode: ${mode}`);
  }

  if (limit > 0) {
    targets = targets.slice(0, limit);
  }

  logger.log(
    `[batch] mode=${mode} phase=${phase} targets=${targets.length} (clean=${audit.summary.cleanCompleted}, minorFallback=${audit.summary.minorFallbackCompleted}, dirty=${audit.summary.dirtyCompleted}, missing=${audit.summary.missingZhSrt})`
  );

  if (dryRun) {
    for (const [idx, t] of targets.entries()) {
      const detail = t.issues ? t.issues.join('; ') : t.readiness;
      logger.log(`  [${idx + 1}/${targets.length}] ${t.episode} (${detail})`);
    }
    return { ok: 0, failed: [], dryRun: true, targets: targets.length };
  }

  let ok = 0;
  const failed = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    logger.log(`\n[${i + 1}/${targets.length}] ${t.episode}`);
    try {
      await processEpisode(t.dir, cfg, {
        force,
        retranslate: t.retranslate,
        phase,
        logger,
        vramScheduler,
      });
      ok++;
    } catch (err) {
      logger.error(`[FAILED] ${t.episode}: ${err.message}`);
      failed.push({ episode: t.episode, dir: t.dir, error: err.message });
    }
  }

  if (failed.length > 0) {
    const failLogPath = path.join(cfg.workDir, 'batch-failed.json');
    atomicWriteFileSync(failLogPath, JSON.stringify(failed, null, 2));
    logger.warn(`[batch] ${failed.length} failed episodes written to ${failLogPath}`);
  }

  return { ok, failed, dryRun: false, targets: targets.length };
}
