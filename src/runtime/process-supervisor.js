import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

/**
 * Managed child-process supervisor for `llama-server`.
 * Guarantees clean port allocation, /health readiness polling, idle auto-unload,
 * and zero-zombie process-tree cleanup across Windows, macOS, and Linux.
 */

export function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function killProcessTreeSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch { /* already exited */ }
}

export class LlamaProcessSupervisor {
  constructor({ bus = null, idleUnloadSec = 300 } = {}) {
    this.bus = bus;
    this.idleUnloadSec = idleUnloadSec;
    this.child = null;
    this.activeInfo = null;
    this.idleTimer = null;
    this._hooksInstalled = false;
  }

  getStatus() {
    if (!this.child || this.child.exitCode !== null) {
      return { running: false, modelId: null, port: null, api: null };
    }
    return {
      running: true,
      pid: this.child.pid,
      ...this.activeInfo,
    };
  }

  touchIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.idleUnloadSec || this.idleUnloadSec <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.stop().catch(() => {});
    }, this.idleUnloadSec * 1000);
    this.idleTimer.unref?.();
  }

  installExitHooks({ watchStdinEof = false } = {}) {
    if (this._hooksInstalled) return;
    this._hooksInstalled = true;

    const cleanup = () => {
      if (this.child?.pid) {
        killProcessTreeSync(this.child.pid);
      }
    };

    process.on('exit', cleanup);
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });

    // For Tauri Sidecar mode: if parent Rust host crashes/exits, stdin closes -> immediate cleanup
    if (watchStdinEof) {
      process.stdin.resume();
      process.stdin.on('end', () => {
        cleanup();
        process.exit(0);
      });
    }
  }

  async start({ exePath, args, port, modelId, alias, signal = null, timeoutMs = 120000 }) {
    if (this.child && this.child.exitCode === null && this.activeInfo?.modelId === modelId) {
      this.touchIdleTimer();
      return this.activeInfo;
    }

    await this.stop();
    this.installExitHooks();

    const actualPort = port || (await findFreePort());
    const finalArgs = args.map((a, i) => (args[i - 1] === '--port' ? String(actualPort) : a));
    const binDir = path.dirname(exePath);

    const env = { ...process.env };
    if (process.platform === 'linux') {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${binDir}:${env.LD_LIBRARY_PATH}` : binDir;
    } else if (process.platform === 'darwin') {
      env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH ? `${binDir}:${env.DYLD_LIBRARY_PATH}` : binDir;
    }

    this.bus?.emitRuntime({ state: 'starting', modelId, port: actualPort });

    const child = spawn(exePath, finalArgs, {
      cwd: binDir,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
    });

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        this.activeInfo = null;
        this.bus?.emitRuntime({ state: 'stopped', modelId, exitCode: code });
      }
    });

    const healthUrl = `http://127.0.0.1:${actualPort}/health`;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await this.stop();
        throw new Error('Cancelled while waiting for llama-server startup');
      }
      if (child.exitCode !== null) {
        throw new Error(`llama-server exited prematurely (code=${child.exitCode}): ${stderrTail.trim()}`);
      }
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          this.activeInfo = {
            modelId,
            alias: alias || modelId,
            port: actualPort,
            api: `http://127.0.0.1:${actualPort}/v1/chat/completions`,
            model: alias || modelId,
            serverModelId: alias || modelId,
          };
          this.touchIdleTimer();
          this.bus?.emitRuntime({ state: 'ready', ...this.activeInfo });
          return this.activeInfo;
        }
      } catch { /* still loading model weights */ }
      await new Promise((r) => setTimeout(r, 500));
    }

    await this.stop();
    throw new Error(`Timed out waiting for llama-server health check on port ${actualPort}`);
  }

  async stop() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.activeInfo = null;

    if (child.exitCode === null && child.pid) {
      killProcessTreeSync(child.pid);
    }
    this.bus?.emitRuntime({ state: 'stopped' });
  }
}
