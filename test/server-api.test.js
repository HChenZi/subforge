import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubForgeServer } from '../src/server/app.js';

test('Local Server API: enforces session token, exposes status/catalog, and saves QC cue edits atomically', async () => {
  const srv = await createSubForgeServer({ configOverrides: { ignoreLocalConfig: true } });
  const { port, token } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-srv-'));

  try {
    // 1. Unauthorized request rejected
    const unauth = await fetch(`${base}/api/system/status`);
    assert.equal(unauth.status, 401);

    // 2. Authorized system status & catalog
    const statusRes = await fetch(`${base}/api/system/status`, {
      headers: { 'X-SubForge-Token': token },
    });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.ok(Array.isArray(statusData.languages) && statusData.languages.length >= 8);
    assert.ok(statusData.hardware.totalRamGB > 0);

    const catRes = await fetch(`${base}/api/catalog`, {
      headers: { 'X-SubForge-Token': token },
    });
    assert.equal(catRes.status, 200);
    const catData = await catRes.json();
    assert.ok(catData.models.some((m) => m.id === 'hy-mt3-30b-a3b-q4_k_m'));
    assert.ok(catData.presets.length >= 4);

    // 2b. Zero-Config Onboarding setup plan endpoint
    const planRes = await fetch(`${base}/api/setup/plan?preset=balanced-8g`, {
      headers: { 'X-SubForge-Token': token },
    });
    assert.equal(planRes.status, 200);
    const planData = await planRes.json();
    assert.equal(planData.plan.presetId, 'balanced-8g');

    // 3. QC inspection, live WebVTT track, & inline edit syncing SRT + ASS atomically
    const qcPath = path.join(tmpDir, 'demo.qc.json');
    const asrSrtPath = path.join(tmpDir, 'demo.asr.en.srt');
    const existingAssPath = path.join(tmpDir, 'demo.zh-en.ass');
    fs.writeFileSync(asrSrtPath, '1\r\n00:00:01,000 --> 00:00:03,000\r\nRun free -m now.\r\n', 'utf8');
    fs.writeFileSync(existingAssPath, '[Script Info]\r\n', 'utf8');
    fs.writeFileSync(
      qcPath,
      JSON.stringify({
        episode: 'demo',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        segments_detail: [
          { index: 0, status: 'suspect', en: 'Run free -m now.', zh: '现在自由地跑。', src: 'Run free -m now.', tgt: '现在自由地跑。' },
        ],
      }),
      'utf8'
    );

    const patchRes = await fetch(`${base}/api/episodes/cues`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-SubForge-Token': token },
      body: JSON.stringify({ qcPath, updates: [{ index: 0, text: '现在运行 free -m 命令。' }] }),
    });
    assert.equal(patchRes.status, 200);
    const updatedSrt = fs.readFileSync(path.join(tmpDir, 'demo.zh.srt'), 'utf8');
    const updatedAss = fs.readFileSync(existingAssPath, 'utf8');
    assert.ok(updatedSrt.includes('现在运行 free -m 命令。'));
    assert.ok(updatedAss.includes('现在运行 free -m 命令。'));

    const vttRes = await fetch(
      `${base}/api/episodes/vtt?qcPath=${encodeURIComponent(qcPath)}&token=${encodeURIComponent(token)}`
    );
    assert.equal(vttRes.status, 200);
    const vttText = await vttRes.text();
    assert.ok(vttText.startsWith('WEBVTT') && vttText.includes('现在运行 free -m 命令。'));
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
