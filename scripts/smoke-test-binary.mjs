#!/usr/bin/env node
/**
 * Cross-Platform Real-Binary End-to-End Smoke Test (Windows / macOS / Linux).
 *
 * Simulates a real end-user installation by copying the compiled `subforge-cli`
 * Node SEA binary + `config/` into an isolated install directory, then running
 * it from an unrelated neutral working directory (`os.tmpdir()`):
 *   1. `subforge-cli doctor --json`
 *   2. `subforge-cli setup --dry-run --json`
 *   3. `subforge-cli models list --json`
 *   4. `subforge-cli sidecar --port 0` handshake + Web UI (`/`) + API endpoints + stdin-EOF exit
 *   5. Live-check `config/engines.json` asset resolution for this exact OS/arch
 *   6. Real FFmpeg synthetic video + `subforge-cli burn` hard-subtitle MP4 verification (if ffmpeg is installed)
 *
 * Usage:
 *   node scripts/smoke-test-binary.mjs [path/to/subforge-cli-binary]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveGitHubReleaseAsset } from '../src/runtime/downloader.js';

const execFileAsync = promisify(execFile);

function findBuiltBinary(argPath) {
  if (argPath && fs.existsSync(argPath)) return path.resolve(argPath);
  const distDir = path.resolve('desktop/dist');
  if (fs.existsSync(distDir)) {
    const candidates = fs
      .readdirSync(distDir)
      .filter((f) => f.startsWith('subforge-cli-'))
      .map((f) => path.join(distDir, f));
    if (candidates.length > 0) return candidates[0];
  }
  return null;
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const binSrc = findBuiltBinary(process.argv[2]);
  if (!binSrc) {
    throw new Error('Could not locate compiled subforge-cli binary. Build via `cd desktop && npm run build:sidecar` or pass binary path as argv[2].');
  }

  const platformKey = `${process.platform}-${process.arch}`;
  console.log(`[smoke] Platform: ${platformKey}`);
  console.log(`[smoke] Binary  : ${binSrc}`);

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-smoke-'));
  const installDir = path.join(stageRoot, 'install');
  const homeDir = path.join(stageRoot, 'home');
  const neutralCwd = path.join(stageRoot, 'neutral-cwd');
  fs.mkdirSync(path.join(installDir, 'config'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(neutralCwd, { recursive: true });

  const binName = process.platform === 'win32' ? 'subforge-cli.exe' : 'subforge-cli';
  const installedBin = path.join(installDir, binName);
  fs.copyFileSync(binSrc, installedBin);
  if (process.platform !== 'win32') {
    fs.chmodSync(installedBin, 0o755);
  }
  for (const cfgFile of ['default.json', 'engines.json', 'models.json', 'glossary.json']) {
    fs.copyFileSync(path.resolve('config', cfgFile), path.join(installDir, 'config', cfgFile));
  }
  const promptsDir = path.resolve('config', 'prompts');
  if (fs.existsSync(promptsDir)) {
    fs.cpSync(promptsDir, path.join(installDir, 'config', 'prompts'), { recursive: true });
  }

  const baseEnv = {
    ...process.env,
    SUBFORGE_HOME: homeDir,
    SUBFORGE_RESOURCE_DIR: installDir,
  };

  try {
    // 1. doctor --json from neutral cwd
    console.log('[smoke] 1/6 Checking `subforge-cli doctor --json`...');
    const { stdout: docOut } = await execFileAsync(installedBin, ['doctor', '--json'], {
      cwd: neutralCwd,
      env: baseEnv,
      windowsHide: true,
      timeout: 30000,
    });
    const doc = JSON.parse(docOut);
    if (!doc.ok || !doc.hardware || !doc.setupPlan) {
      throw new Error(`Invalid doctor output: ${docOut.slice(0, 300)}`);
    }
    console.log(`[smoke]   OK: cpu=${doc.hardware.cpuModel} | preset=${doc.setupPlan.presetId}`);

    // 2. setup --dry-run --json
    console.log('[smoke] 2/6 Checking `subforge-cli setup --dry-run --json`...');
    const { stdout: setupOut } = await execFileAsync(installedBin, ['setup', '--dry-run', '--json'], {
      cwd: neutralCwd,
      env: baseEnv,
      windowsHide: true,
      timeout: 30000,
    });
    const setupJson = JSON.parse(setupOut);
    if (!setupJson.ok || !setupJson.dryRun || !setupJson.plan) {
      throw new Error(`Invalid setup --dry-run output: ${setupOut.slice(0, 300)}`);
    }
    console.log(`[smoke]   OK: missingEngines=${setupJson.plan.missingEngines.length}, missingModels=${setupJson.plan.missingModels.length}`);

    // 3. models list --json
    console.log('[smoke] 3/6 Checking `subforge-cli models list --json`...');
    const { stdout: modOut } = await execFileAsync(installedBin, ['models', 'list', '--json'], {
      cwd: neutralCwd,
      env: baseEnv,
      windowsHide: true,
      timeout: 30000,
    });
    const modJson = JSON.parse(modOut);
    if (!modJson.ok || !Array.isArray(modJson.models) || modJson.models.length < 5) {
      throw new Error(`Invalid models list output: ${modOut.slice(0, 300)}`);
    }
    console.log(`[smoke]   OK: ${modJson.models.length} models in registry`);

    // 4. Sidecar handshake + Web UI + API + stdin-EOF clean exit
    console.log('[smoke] 4/6 Checking `subforge-cli sidecar --port 0` (desktop GUI backend)...');
    const sidecar = spawn(installedBin, ['sidecar', '--port', '0'], {
      cwd: neutralCwd,
      env: { ...baseEnv, SUBFORGE_DESKTOP_MODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBuf = '';
    sidecar.stderr.on('data', (d) => (stderrBuf += d.toString()));

    try {
      const handshake = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => {
          sidecar.kill();
          reject(new Error(`Sidecar handshake timeout. stderr: ${stderrBuf}`));
        }, 20000);
        sidecar.stdout.on('data', (chunk) => {
          buf += chunk.toString();
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(buf.slice(0, nl).trim()));
            } catch (e) {
              reject(new Error(`Invalid handshake line: ${buf.slice(0, nl)}`));
            }
          }
        });
        sidecar.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Sidecar exited early (${code}). stderr: ${stderrBuf}`));
        });
      });

      if (!handshake.ready || !handshake.port || !handshake.token) {
        throw new Error(`Bad handshake payload: ${JSON.stringify(handshake)}`);
      }
      const baseUrl = `http://127.0.0.1:${handshake.port}`;
      const headers = { 'X-SubForge-Token': handshake.token };

      const uiRes = await fetch(`${baseUrl}/`);
      const uiHtml = await uiRes.text();
      if (!uiRes.ok || !uiHtml.includes('SubForge')) {
        throw new Error(`Web UI failed (${uiRes.status})`);
      }
      const statusRes = await fetch(`${baseUrl}/api/system/status`, { headers });
      if (!statusRes.ok) throw new Error(`/api/system/status failed (${statusRes.status})`);
      const catRes = await fetch(`${baseUrl}/api/catalog`, { headers });
      if (!catRes.ok) throw new Error(`/api/catalog failed (${catRes.status})`);
      const planRes = await fetch(`${baseUrl}/api/setup/plan`, { headers });
      if (!planRes.ok) throw new Error(`/api/setup/plan failed (${planRes.status})`);

      // Close stdin and verify clean exit
      const exitCode = await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          sidecar.kill();
          reject(new Error('Sidecar did not exit cleanly after stdin EOF'));
        }, 10000);
        sidecar.once('exit', (code) => {
          clearTimeout(t);
          resolve(code);
        });
        sidecar.stdin.end();
      });
      if (exitCode !== 0) throw new Error(`Sidecar exited with code ${exitCode}`);
      console.log(`[smoke]   OK: handshake port=${handshake.port}, UI+API healthy, clean stdin-EOF exit`);
    } finally {
      if (sidecar.exitCode === null) {
        sidecar.kill();
        await new Promise((r) => sidecar.once('exit', r));
      }
    }

    // 5. Verify live engine catalog resolution for this OS/arch
    console.log(`[smoke] 5/6 Verifying live GitHub Release engine assets for ${platformKey}...`);
    const engReg = JSON.parse(fs.readFileSync(path.join(installDir, 'config', 'engines.json'), 'utf8'));
    let checkedEngines = 0;
    for (const eng of engReg.engines) {
      const spec = eng.platforms?.[platformKey];
      if (!spec) continue;
      const hit = await resolveGitHubReleaseAsset(spec.repo || eng.repo, spec.assetRegex);
      console.log(`[smoke]   OK: ${eng.id} -> ${hit.name} (${hit.tag})`);
      checkedEngines++;
    }
    if (checkedEngines === 0) {
      throw new Error(`No engines matched platform ${platformKey}`);
    }

    // 6. Real FFmpeg video + `subforge-cli burn` hard-subtitle test (when ffmpeg is installed)
    if (hasFfmpeg()) {
      console.log('[smoke] 6/6 Testing real FFmpeg hard-subtitle burn-in via `subforge-cli burn`...');
      const sampleMp4 = path.join(neutralCwd, 'sample.mp4');
      const sampleAss = path.join(neutralCwd, 'sample.ass');
      const burnedMp4 = path.join(neutralCwd, 'sample.burned.mp4');
      execFileSync(
        'ffmpeg',
        ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=2', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sampleMp4],
        { windowsHide: true }
      );
      fs.writeFileSync(
        sampleAss,
        `[Script Info]\nScriptType: v4.00+\nPlayResX: 320\nPlayResY: 180\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,18,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.10,0:00:01.90,Default,,0,0,0,,SubForge Smoke Test\n`,
        'utf8'
      );
      const { stdout: burnOut } = await execFileAsync(
        installedBin,
        ['burn', sampleMp4, '--sub', sampleAss, '--output', burnedMp4, '--json'],
        { cwd: neutralCwd, env: baseEnv, windowsHide: true, timeout: 60000 }
      );
      const burnJson = JSON.parse(burnOut);
      if (!burnJson.ok || !fs.existsSync(burnedMp4) || fs.statSync(burnedMp4).size < 1000) {
        throw new Error(`Burn failed: ${burnOut}`);
      }
      console.log(`[smoke]   OK: burned MP4 (${fs.statSync(burnedMp4).size} bytes)`);
    } else {
      console.log('[smoke] 6/6 Skipping FFmpeg burn test (ffmpeg not in PATH on this runner)');
    }

    console.log(`\n[smoke] ALL CHECKS PASSED ON ${platformKey}!`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[smoke] FAILED:', err.message);
  if (err.stdout) console.error('[smoke] STDOUT:', String(err.stdout).trim());
  if (err.stderr) console.error('[smoke] STDERR:', String(err.stderr).trim());
  process.exit(1);
});
