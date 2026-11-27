import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Full-Stack End-to-End Test:
 * 1. Spawns real `node src/cli.js sidecar --port 0` child process (Tauri v2 handshake protocol).
 * 2. Spins up a real local OpenAI-compatible mock LLM server.
 * 3. Submits end-to-end subtitle jobs via POST /api/jobs (en -> zh-CN and en -> ja),
 *    verifying SSE events, SRT/bilingual SRT generation, QC inspection, AI single-cue
 *    retranslation, inline manual cue editing, and local model linking.
 * 4. Closes sidecar stdin to verify zero-zombie automatic exit.
 */

function startMockLlmServer() {
  const srv = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'hy-mt3-30b-a3b' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
      const sysMsg = body.messages?.find((m) => m.role === 'system')?.content || '';
      const isJa = /Japanese/i.test(sysMsg) || /Japanese/i.test(userMsg);

      let content = '';
      if (userMsg.includes('[#0]') && userMsg.includes('[#1]')) {
        content = isJa
          ? '[#0] それでは Docker コンテナを起動してみましょう。\n[#1] 次に free -m コマンドでメモリを確認します。'
          : '[#0] 现在我们来启动这个 Docker 容器。\n[#1] 接着运行 free -m 命令查看当前内存。';
      } else {
        // Single-cue retranslation
        content = isJa
          ? 'Docker コンテナを今すぐ起動します。'
          : '我们马上运行 free -m 来检查可用内存。';
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content }, finish_reason: 'stop' }],
          timings: { predicted_per_second: 24.5 },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function spawnSidecar(envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'cli.js'), 'sidecar', '--port', '0'], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buf = '';
    let errBuf = '';
    child.stderr?.on('data', (c) => { errBuf += c.toString('utf8'); });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Timed out waiting for sidecar handshake. stderr=${errBuf.slice(-400)}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          const hs = JSON.parse(line);
          if (hs.ready && hs.port && hs.token && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ child, port: hs.port, token: hs.token });
          }
        } catch { /* wait for JSON line */ }
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Sidecar exited prematurely (code=${code}): ${errBuf.slice(-400)}`));
      }
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

test('E2E: Sidecar handshake -> Multi-lang jobs (en->zh-CN & en->ja) -> SSE -> QC edit & AI retranslate -> stdin-EOF exit', async () => {
  const mockLlm = await startMockLlmServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subforge-e2e-'));
  const runtimeDir = path.join(tmpDir, 'runtime');
  const epDir = path.join(tmpDir, '2026-11-27 - Docker Memory Demo');
  fs.mkdirSync(epDir, { recursive: true });

  // Provide an official English SRT so Stage 1-3 runs deterministically without needing audio hardware
  const sampleSrt = [
    '1',
    '00:00:01,000 --> 00:00:03,500',
    'Now let us start this Docker container.',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,800',
    'Next we run the free -m command to inspect memory.',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(epDir, 'demo.en.srt'), sampleSrt, 'utf8');

  let child = null;
  const sseAbort = new AbortController();
  let sseReader = null;

  try {
    const spawned = await spawnSidecar({
      SUBFORGE_RUNTIME_DIR: runtimeDir,
      SUBFORGE_WORK_DIR: path.join(tmpDir, 'work'),
      SUBFORGE_LLM_API: `http://127.0.0.1:${mockLlm.port}/v1/chat/completions`,
      SUBFORGE_LLM_MODEL: 'hy-mt3-30b-a3b',
    });
    child = spawned.child;
    const { port, token } = spawned;
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'X-SubForge-Token': token, 'Content-Type': 'application/json' };
    // 1. Verify HTML serves with injected token
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('SubForge Studio'));
    assert.ok(html.includes('__SUBFORGE_TOKEN__'));

    // 2. Open SSE stream and collect live job events
    const sseEvents = [];
    const ssePromise = (async () => {
      try {
        const res = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, {
          signal: sseAbort.signal,
        });
        sseReader = res.body.getReader();
        const decoder = new TextDecoder();
        let acc = '';
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          acc += decoder.decode(value, { stream: true });
          const parts = acc.split('\n\n');
          acc = parts.pop() || '';
          for (const part of parts) {
            const line = part.trim();
            if (line.startsWith('data: ')) {
              sseEvents.push(JSON.parse(line.slice(6)));
            }
          }
        }
      } catch { /* expected abort/cancel */ }
    })();

    // Helper to enqueue a job and wait for completion
    async function runAndWaitJob(payload) {
      const createRes = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      assert.equal(createRes.status, 201);
      const { job } = await createRes.json();

      for (let i = 0; i < 60; i++) {
        const listRes = await fetch(`${base}/api/jobs`, { headers });
        const { jobs } = await listRes.json();
        const cur = jobs.find((j) => j.id === job.id);
        if (cur && (cur.status === 'completed' || cur.status === 'failed')) {
          return cur;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Job ${job.id} timed out`);
    }

    // 3. E2E Job 1: English -> Simplified Chinese
    const zhJob = await runAndWaitJob({
      targets: [epDir],
      sourceLang: 'en',
      targetLang: 'zh-CN',
      preset: 'balanced-8g',
      bilingual: true,
    });
    assert.equal(zhJob.status, 'completed', zhJob.error || 'zhJob failed');
    assert.equal(zhJob.tokPerSec, 24.5);

    const epName = path.basename(epDir);
    const zhSrtPath = path.join(epDir, `${epName}.zh.srt`);
    const biSrtPath = path.join(epDir, `${epName}.zh-en.srt`);
    const qcPath = path.join(epDir, `${epName}.qc.json`);
    assert.ok(fs.existsSync(zhSrtPath), 'zh.srt should exist');
    assert.ok(fs.existsSync(biSrtPath), 'zh-en.srt should exist');
    assert.ok(fs.existsSync(qcPath), 'qc.json should exist');
    assert.ok(fs.readFileSync(zhSrtPath, 'utf8').includes('Docker 容器'));

    // 4. E2E Job 2: English -> Japanese (multi-language pipeline)
    const jaJob = await runAndWaitJob({
      targets: [epDir],
      sourceLang: 'en',
      targetLang: 'ja',
      preset: 'balanced-8g',
      bilingual: true,
      force: true,
    });
    assert.equal(jaJob.status, 'completed', jaJob.error || 'jaJob failed');
    const jaSrtPath = path.join(epDir, `${epName}.ja.srt`);
    const jaBiPath = path.join(epDir, `${epName}.ja-en.srt`);
    const jaQcPath = path.join(epDir, `${epName}.ja.qc.json`);
    assert.ok(fs.existsSync(jaSrtPath), 'ja.srt should exist');
    assert.ok(fs.existsSync(jaBiPath), 'ja-en.srt should exist');
    assert.ok(fs.existsSync(jaQcPath), 'ja.qc.json should coexist alongside zh qc.json');
    assert.ok(fs.existsSync(qcPath), 'zh qc.json must not be overwritten');
    const jaSrtText = fs.readFileSync(jaSrtPath, 'utf8');
    assert.ok(jaSrtText.includes('Docker') && jaSrtText.includes('コンテナ'));

    // 5. E2E QC Workbench: inspect + AI single-cue retranslate + manual edit save on ja.qc.json
    const inspRes = await fetch(`${base}/api/episodes/inspect?qcPath=${encodeURIComponent(jaQcPath)}`, { headers });
    assert.equal(inspRes.status, 200);
    const inspData = await inspRes.json();
    assert.equal(inspData.qc.segments_detail.length, 2);

    const retransRes = await fetch(`${base}/api/episodes/retranslate-cue`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ qcPath: jaQcPath, index: 0 }),
    });
    assert.equal(retransRes.status, 200);
    const retransData = await retransRes.json();
    assert.ok(retransData.translated.includes('Docker'));

    const editRes = await fetch(`${base}/api/episodes/cues`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        qcPath: jaQcPath,
        updates: [{ index: 1, text: '手動で修正した free -m の字幕です。' }],
      }),
    });
    assert.equal(editRes.status, 200);
    assert.ok(fs.readFileSync(jaSrtPath, 'utf8').includes('手動で修正した free -m'));

    // 6. Verify SSE received live events
    sseAbort.abort();
    await sseReader?.cancel().catch(() => {});
    await Promise.race([ssePromise, new Promise((r) => setTimeout(r, 1000))]);
    assert.ok(sseEvents.some((e) => e.type === 'hello'));
    assert.ok(sseEvents.some((e) => e.type === 'job:updated' && e.job?.status === 'completed'));

    // 7. Verify zero-zombie stdin-EOF shutdown (Tauri host exit simulation)
    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Sidecar did not exit on stdin EOF')), 4000);
      child.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
  } finally {
    sseAbort.abort();
    sseReader?.cancel().catch(() => {});
    if (child && child.exitCode === null) child.kill('SIGKILL');
    mockLlm.server.closeAllConnections?.();
    mockLlm.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
