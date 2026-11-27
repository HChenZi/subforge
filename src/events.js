import { EventEmitter } from 'node:events';

/**
 * Structured event bus bridging core pipeline stages, runtime manager,
 * and download workers to both CLI loggers and GUI SSE streams.
 */
export class SubForgeEventBus extends EventEmitter {
  emitEvent(type, payload = {}) {
    const evt = {
      type,
      timestamp: Date.now(),
      ...payload,
    };
    this.emit(type, evt);
    this.emit('*', evt);
    return evt;
  }

  emitStage(jobId, stage, detail = {}) {
    return this.emitEvent('job:stage', { jobId, stage, ...detail });
  }

  emitProgress(jobId, progress = {}) {
    return this.emitEvent('job:progress', { jobId, ...progress });
  }

  emitLog(jobId, level, message) {
    return this.emitEvent('job:log', { jobId, level, message });
  }

  emitRuntime(status = {}) {
    return this.emitEvent('runtime:status', status);
  }

  emitDownload(progress = {}) {
    return this.emitEvent('download:progress', progress);
  }
}

export function createEventBus() {
  return new SubForgeEventBus();
}

export function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function throwIfAborted(signal, message = 'Operation cancelled by user') {
  if (signal?.aborted) {
    throw createAbortError(message);
  }
}
