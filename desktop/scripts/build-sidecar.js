#!/usr/bin/env node
/**
 * Builds the zero-dependency Node 22 Single Executable Application (SEA) sidecar
 * for Tauri v2 `bundle.externalBin` across Windows, macOS, and Linux.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const DIST_DIR = path.join(DESKTOP_ROOT, 'dist');
const BIN_DIR = path.join(DESKTOP_ROOT, 'src-tauri', 'binaries');

function detectTargetTriple() {
  if (process.env.TAURI_TARGET_TRIPLE) return process.env.TAURI_TARGET_TRIPLE;
  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
    const m = out.match(/^host:\s*(.+)$/m);
    if (m) return m[1].trim();
  } catch { /* fallback */ }
  const map = {
    'win32-x64': 'x86_64-pc-windows-msvc',
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
  };
  return map[`${process.platform}-${process.arch}`] || 'x86_64-unknown-linux-gnu';
}

fs.mkdirSync(DIST_DIR, { recursive: true });
fs.mkdirSync(BIN_DIR, { recursive: true });

const triple = detectTargetTriple();
const isWin = triple.includes('windows');
const isMac = triple.includes('apple-darwin');
const bundlePath = path.join(DIST_DIR, 'sidecar.cjs');
const seaConfigPath = path.join(DIST_DIR, 'sea-config.json');
const blobPath = path.join(DIST_DIR, 'sea-prep.blob');
const outBin = path.join(BIN_DIR, `subforge-cli-${triple}${isWin ? '.exe' : ''}`);
const standaloneCliBin = path.join(DIST_DIR, `subforge-cli-${process.platform}-${process.arch}${isWin ? '.exe' : ''}`);

console.log(`[sidecar] Target triple: ${triple}`);

// 1. Bundle pure-ESM SubForge CLI into single CJS file for Node SEA
const esbuildBin = path.join(
  DESKTOP_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'
);
execFileSync(
  esbuildBin,
  [
    path.join(REPO_ROOT, 'src', 'cli.js'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--target=node22',
    '--define:import.meta.url=undefined',
    `--outfile=${bundlePath}`,
  ],
  { stdio: 'inherit', shell: process.platform === 'win32' }
);

// 2. Collect static Web UI assets (`src/web/*`) so standalone `subforge-cli gui` works anywhere
const webRoot = path.join(REPO_ROOT, 'src', 'web');
const seaAssets = {};
if (fs.existsSync(webRoot)) {
  const walkWeb = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkWeb(full);
      else {
        const rel = path.relative(webRoot, full).replace(/\\/g, '/');
        seaAssets[`web/${rel}`] = full;
      }
    }
  };
  walkWeb(webRoot);
}

// 3. Generate Node SEA preparation blob
fs.writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useCodeCache: true,
      assets: seaAssets,
    },
    null,
    2
  )
);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

// 3. Copy Node binary and inject SEA blob via postject
fs.copyFileSync(process.execPath, outBin);
if (isMac) {
  execFileSync('codesign', ['--remove-signature', outBin], { stdio: 'inherit' });
}

const postjectBin = path.join(
  DESKTOP_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'postject.cmd' : 'postject'
);
const postjectArgs = [
  outBin,
  'NODE_SEA_BLOB',
  blobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (isMac) postjectArgs.push('--macho-segment-name', 'NODE_SEA');

execFileSync(postjectBin, postjectArgs, { stdio: 'inherit', shell: process.platform === 'win32' });

if (isMac) {
  execFileSync('codesign', ['--sign', '-', outBin], { stdio: 'inherit' });
}

fs.copyFileSync(outBin, standaloneCliBin);
console.log(`[sidecar] Built standalone subforge-cli: ${outBin}`);
console.log(`[sidecar] Exported standalone CLI release binary: ${standaloneCliBin}`);
