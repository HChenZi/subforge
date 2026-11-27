import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { processEpisode } from '../pipeline.js';
import { MEDIA_EXT_PRIORITY } from '../media.js';
import { deepMerge } from '../config.js';
import { throwIfAborted } from '../events.js';
import { resolveRuntimePreset } from '../runtime/preset-resolver.js';
import { isHttpUrl } from '../url-ingest.js';

/**
 * In-memory sequential Job Queue with AbortController cancelation,
 * live SSE progress broadcasting, URL ingestion support, and automatic two-pass batching.
 */

function expandTargets(rawPaths = []) {
  const targets = [];
  for (const raw of rawPaths) {
    const p = String(raw || '').trim();
    if (!p) continue;
    if (isHttpUrl(p)) {
      targets.push(p);
      continue;
    }
    if (!fs.existsSync(p)) continue;
    const stat = fs.statSync(p);
    if (stat.isFile()) {
      targets.push(path.resolve(p));
    } else if (stat.isDirectory()) {
      const entries = fs.readdirSync(p, { withFileTypes: true });
      const subDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('_'));
      const directMedia = entries.filter(
        (e) =>
          e.isFile() &&
          (MEDIA_EXT_PRIORITY.some((ext) => e.name.toLowerCase().endsWith(ext)) ||
            e.name.toLowerCase().endsWith('.srt'))
      );
      if (directMedia.length > 0 && subDirs.length === 0) {
        targets.push(path.resolve(p));
      } else if (subDirs.length > 0) {
        for (const d of subDirs) targets.push(path.join(p, d.name));
      } else {
        for (const m of directMedia) targets.push(path.join(p, m.name));
      }
    }
  }
  return targets;
}

function displayTargetLabel(t) {
  if (isHttpUrl(t)) {
    try {
      const u = new URL(t);
      return `${u.hostname}${u.pathname}`.slice(0, 48);
    } catch {
      return t.slice(0, 48);
    }
  }
  return path.basename(t);
}

export class JobManager {
  constructor({ bus, getConfig, vramScheduler }) {
    this.bus = bus;
    this.getConfig = getConfig;
    this.vramScheduler = vramScheduler;
    this.jobs = new Map();
    this.controllers = new Map();
    this.queue = [];
    this.runningId = null;
  }

  listJobs() {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  getJob(id) {
    return this.jobs.get(id) || null;
  }

  enqueue(req) {
    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const targets = expandTargets(Array.isArray(req.targets) ? req.targets : [req.target]);
    if (targets.length === 0) {
      throw new Error('No valid media files, directories, or video URLs found in target selection.');
    }

    const job = {
      id,
      status: 'queued',
      targets,
      sourceLang: req.sourceLang || 'en',
      targetLang: req.targetLang || 'zh-CN',
      preset: req.preset || 'auto',
      bilingual: req.bilingual !== false,
      exportAss: Boolean(req.exportAss),
      exportVtt: Boolean(req.exportVtt),
      burnSubtitles: Boolean(req.burnSubtitles),
      retranslate: Boolean(req.retranslate),
      force: Boolean(req.force),
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      stage: 'queued',
      percent: 0,
      completedItems: 0,
      totalItems: targets.length,
      currentEpisode: displayTargetLabel(targets[0]),
      tokPerSec: null,
      results: [],
      error: null,
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this.bus.emitEvent('job:updated', { job });
    this._pump();
    return job;
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      this.queue = this.queue.filter((qid) => qid !== id);
      this.bus.emitEvent('job:updated', { job });
      return true;
    }
    const ctrl = this.controllers.get(id);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    return false;
  }

  async _pump() {
    if (this.runningId || this.queue.length === 0) return;
    const id = this.queue.shift();
    const job = this.jobs.get(id);
    if (!job || job.status !== 'queued') {
      this._pump();
      return;
    }

    this.runningId = id;
    const controller = new AbortController();
    this.controllers.set(id, controller);

    job.status = 'running';
    job.startedAt = Date.now();
    this.bus.emitEvent('job:updated', { job });

    const baseCfg = this.getConfig();
    const runCfg = resolveRuntimePreset(
      deepMerge(baseCfg, {
        sourceLang: job.sourceLang,
        targetLang: job.targetLang,
        preset: job.preset,
        bilingual: job.bilingual,
        formatting: {
          exportAss: job.exportAss,
          exportVtt: job.exportVtt,
          burnSubtitles: job.burnSubtitles,
        },
      }),
      {
        hardware: this.vramScheduler?.hardware || null,
        env: this.vramScheduler?.env || null,
        presetOverride: job.preset,
      }
    );

    const onStage = (evt) => {
      if (evt.jobId !== id) return;
      job.stage = evt.stage;
      if (typeof evt.percent === 'number') {
        const itemBase = (job.completedItems / Math.max(1, job.totalItems)) * 100;
        const itemSpan = 100 / Math.max(1, job.totalItems);
        job.percent = Math.min(99, Math.round(itemBase + (evt.percent / 100) * itemSpan));
      }
      if (evt.episode) job.currentEpisode = evt.episode;
      this.bus.emitEvent('job:updated', { job });
    };

    const onProgress = (evt) => {
      if (evt.jobId !== id) return;
      if (evt.tokPerSec) job.tokPerSec = evt.tokPerSec;
      if (typeof evt.percent === 'number') {
        const itemBase = (job.completedItems / Math.max(1, job.totalItems)) * 100;
        const itemSpan = 100 / Math.max(1, job.totalItems);
        job.percent = Math.min(99, Math.round(itemBase + (evt.percent / 100) * itemSpan));
      }
      this.bus.emitEvent('job:updated', { job });
    };

    this.bus.on('job:stage', onStage);
    this.bus.on('job:progress', onProgress);

    try {
      const asrFailedTargets = new Set();
      const resolvedUrlTargets = new Map();
      let failedCount = 0;

      // Two-pass batching when multiple items are queued: ASR all first, then translate all
      if (job.targets.length > 1 && !job.retranslate) {
        for (const t of job.targets) {
          throwIfAborted(controller.signal);
          job.currentEpisode = displayTargetLabel(t);
          try {
            const asrRes = await processEpisode(t, runCfg, {
              phase: 'asr',
              force: job.force,
              bus: this.bus,
              jobId: id,
              signal: controller.signal,
              vramScheduler: this.vramScheduler,
            });
            if (asrRes?.resolvedInputPath) {
              resolvedUrlTargets.set(t, asrRes.resolvedInputPath);
            }
          } catch (epErr) {
            if (epErr.name === 'AbortError' || controller.signal.aborted) throw epErr;
            asrFailedTargets.add(t);
            failedCount++;
            job.results.push({ episode: displayTargetLabel(t), target: t, failed: true, error: epErr.message });
          }
        }
      }

      for (const t of job.targets) {
        throwIfAborted(controller.signal);
        if (asrFailedTargets.has(t)) {
          job.completedItems++;
          job.percent = Math.round((job.completedItems / Math.max(1, job.totalItems)) * 100);
          this.bus.emitEvent('job:updated', { job });
          continue;
        }
        const effectiveTarget = resolvedUrlTargets.get(t) || t;
        job.currentEpisode = displayTargetLabel(effectiveTarget);
        try {
          const res = await processEpisode(effectiveTarget, runCfg, {
            phase: 'all',
            force: job.force,
            retranslate: job.retranslate,
            bus: this.bus,
            jobId: id,
            signal: controller.signal,
            vramScheduler: this.vramScheduler,
          });
          job.results.push(res);
        } catch (epErr) {
          if (epErr.name === 'AbortError' || controller.signal.aborted) throw epErr;
          failedCount++;
          job.results.push({ episode: displayTargetLabel(t), target: t, failed: true, error: epErr.message });
        }
        job.completedItems++;
        job.percent = Math.round((job.completedItems / Math.max(1, job.totalItems)) * 100);
        this.bus.emitEvent('job:updated', { job });
      }

      if (failedCount === job.targets.length && failedCount > 0) {
        job.status = 'failed';
        job.error = job.results.find((r) => r.error)?.error || 'All items failed';
      } else {
        job.status = 'completed';
        job.stage = 'done';
        job.percent = 100;
        if (failedCount > 0) {
          job.error = `${failedCount}/${job.targets.length} item(s) failed`;
        }
      }
      job.finishedAt = Date.now();
    } catch (err) {
      job.status = err.name === 'AbortError' || controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = err.message;
      job.finishedAt = Date.now();
    } finally {
      this.bus.off('job:stage', onStage);
      this.bus.off('job:progress', onProgress);
      this.controllers.delete(id);
      this.runningId = null;
      this.bus.emitEvent('job:updated', { job });
      this._pump();
    }
  }
}
