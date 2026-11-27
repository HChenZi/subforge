#!/usr/bin/env node
/**
 * Audits and optionally cleans redundant `.wav` audio files in `workDir` (and optional `legacyWorkDir`)
 * whose word-level `.json` ASR transcripts already exist on disk.
 *
 * Usage:
 *   node scripts/clean-workdir.js            # Dry-run report only
 *   node scripts/clean-workdir.js --apply    # Delete redundant .wav files
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';

const apply = process.argv.includes('--apply');
const cfg = loadConfig();

const dirsToScan = [...new Set([cfg.legacyWorkDir, cfg.workDir].filter((d) => d && fs.existsSync(d)))];

if (dirsToScan.length === 0) {
  console.log('No work directories exist yet.');
  process.exit(0);
}

for (const dir of dirsToScan) {
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile());
  let totalBytes = 0;
  let wavBytes = 0;
  let removableWavCount = 0;
  let removableWavBytes = 0;
  const toDelete = [];

  for (const f of files) {
    const full = path.join(dir, f.name);
    const sz = fs.statSync(full).size;
    totalBytes += sz;

    if (f.name.toLowerCase().endsWith('.wav')) {
      wavBytes += sz;
      const matchingJson = full.replace(/\.wav$/i, '.json');
      if (fs.existsSync(matchingJson)) {
        removableWavCount++;
        removableWavBytes += sz;
        toDelete.push(full);
      }
    }
  }

  console.log(`\nDirectory: ${dir}`);
  console.log(`  Total files: ${files.length} (${(totalBytes / 1048576).toFixed(1)} MB)`);
  console.log(`  WAV files:   ${(wavBytes / 1048576).toFixed(1)} MB`);
  console.log(
    `  Reclaimable WAVs (transcript .json preserved): ${removableWavCount} files (${(removableWavBytes / 1048576).toFixed(1)} MB)`
  );

  if (apply && toDelete.length > 0) {
    for (const p of toDelete) {
      fs.unlinkSync(p);
    }
    console.log(`  [APPLIED] Deleted ${toDelete.length} redundant WAV files.`);
  } else if (!apply && toDelete.length > 0) {
    console.log(`  [DRY-RUN] Pass --apply to reclaim ${(removableWavBytes / 1048576).toFixed(1)} MB.`);
  }
}
