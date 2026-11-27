import { DICT } from '../i18n/dict.js';
import {
  apiFetch,
  getApiBase,
  getSessionToken,
  subscribeEvents,
  pickNativePath,
  listenNativeFileDrop,
} from './bridge.js';

const state = {
  locale: localStorage.getItem('sf_locale') || 'zh-CN',
  theme: localStorage.getItem('sf_theme') || 'dark',
  targets: [],
  system: null,
  catalog: null,
  jobs: [],
  downloads: new Map(),
  bundleSetup: null,
  qcData: null,
  qcPath: '',
  qcFilter: 'all',
  qcPendingEdits: new Map(),
  fsCallback: null,
  fsCurrentDir: '',
  fsMode: 'file',
  pendingLicenseDl: null,
  glossaryObj: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const t = (key) => DICT[state.locale]?.[key] || DICT['en-US']?.[key] || key;

function showToast(msg, ms = 2800) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), ms);
}

function applyI18n() {
  document.documentElement.lang = state.locale;
  document.documentElement.dataset.theme = state.theme;
  $('#btn-locale').textContent = state.locale === 'zh-CN' ? 'EN' : '中文';
  $('#btn-theme').textContent = state.theme === 'dark' ? '☀' : '☾';
  for (const el of $$('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of $$('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  renderOnboarding();
  renderCatalog();
  renderJobs();
}

function addTargets(paths) {
  for (const raw of paths) {
    const p = String(raw || '').trim();
    if (p && !state.targets.includes(p)) state.targets.push(p);
  }
  renderTargets();
}

function renderTargets() {
  const ul = $('#target-list');
  ul.innerHTML = '';
  for (const p of state.targets) {
    const li = document.createElement('li');
    const isUrl = /^https?:\/\//i.test(p);
    li.innerHTML = `<span>${isUrl ? '🔗 ' : ''}${p.replace(/</g, '&lt;')}</span><button class="btn btn-sm">×</button>`;
    li.querySelector('button').onclick = () => {
      state.targets = state.targets.filter((x) => x !== p);
      renderTargets();
    };
    ul.appendChild(li);
  }
}

function renderOnboarding() {
  const card = $('#onboarding-card');
  if (!card || !state.system?.setupPlan) return;
  const plan = state.system.setupPlan;
  const setup = state.bundleSetup || state.system.activeBundleSetup;

  if ((plan.ready || plan.onboardingCompleted) && setup?.status !== 'running') {
    card.style.display = 'none';
    return;
  }

  card.style.display = 'block';
  const hw = state.system.hardware;
  const gpuDesc = hw.primaryGpu
    ? `${hw.primaryGpu.name} (${hw.primaryGpu.totalVramGB} GB VRAM)`
    : `CPU (${hw.cpuThreads} Threads)`;
  const presetName =
    plan.preset?.name?.[state.locale] || plan.preset?.name?.['en-US'] || plan.presetId;
  const missingNames = [
    ...plan.missingEngines.map((e) => e.displayName),
    ...plan.missingModels.map((m) => m.displayName),
  ];

  $('#onboard-plan-summary').innerHTML = `
    <div><strong>GPU / CPU:</strong> ${gpuDesc} → <span class="badge badge-accent">${presetName}</span></div>
    <div class="catalog-meta" style="margin-top:4px;">
      ${missingNames.join(' + ')} · <strong>~${plan.estimatedDownloadGB} GB</strong>
    </div>
  `;
  $('#chk-onboard-mirror').checked = Boolean(state.catalog?.hfMirror);

  const progWrap = $('#onboard-progress-wrap');
  const btnInstall = $('#btn-onboard-install');
  if (setup && setup.status === 'running') {
    progWrap.style.display = 'block';
    $('#onboard-progress-fill').style.width = `${setup.percent || 0}%`;
    $('#onboard-progress-text').textContent = `[${setup.completed}/${setup.total}] ${setup.currentName || ''}...`;
    btnInstall.disabled = true;
  } else {
    progWrap.style.display = setup?.error ? 'block' : 'none';
    if (setup?.error) {
      $('#onboard-progress-text').textContent = setup.error;
    }
    btnInstall.disabled = false;
  }
}

function renderJobs() {
  const wrap = $('#job-list');
  if (!state.jobs.length) {
    wrap.innerHTML = `<p class="catalog-meta">${t('queueEmpty')}</p>`;
    return;
  }
  wrap.innerHTML = state.jobs
    .map((j) => {
      const badgeCls =
        j.status === 'completed'
          ? 'badge-green'
          : j.status === 'failed' || j.status === 'cancelled'
            ? 'badge-red'
            : 'badge-accent';
      const qcLinks = (j.results || [])
        .filter((r) => r?.outputFiles?.qcPath)
        .map(
          (r) =>
            `<button class="btn btn-sm" data-open-qc="${encodeURIComponent(r.outputFiles.qcPath)}">${t('openInQc')}: ${r.episode}</button>`
        )
        .join('');
      return `
        <div class="catalog-item" style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>
              <strong>${(j.currentEpisode || j.id).replace(/</g, '&lt;')}</strong>
              <span class="badge ${badgeCls}" style="margin-left:8px;">${j.status} · ${j.stage}</span>
              <span class="catalog-meta" style="margin-left:8px;">${j.sourceLang} → ${j.targetLang} (${j.completedItems || 0}/${j.totalItems || 1})</span>
              ${j.tokPerSec ? `<span class="badge badge-green" style="margin-left:6px;">${j.tokPerSec} tok/s</span>` : ''}
            </div>
            <div class="btn-row">
              ${
                j.status === 'running' || j.status === 'queued'
                  ? `<button class="btn btn-danger btn-sm" data-cancel-job="${j.id}">${t('btnCancel')}</button>`
                  : ''
              }
              ${qcLinks}
            </div>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${j.percent || 0}%"></div></div>
          ${j.error ? `<div style="color:var(--red);font-size:12px;">${j.error}</div>` : ''}
        </div>
      `;
    })
    .join('');

  for (const btn of $$('[data-cancel-job]')) {
    btn.onclick = () => apiFetch(`/api/jobs/${btn.dataset.cancelJob}/cancel`, { method: 'POST' });
  }
  for (const btn of $$('[data-open-qc]')) {
    btn.onclick = () => {
      const p = decodeURIComponent(btn.dataset.openQc);
      $('#inp-qc-path').value = p;
      switchTab('workbench');
      loadQcFile(p);
    };
  }
}

function renderCatalog() {
  if (!state.catalog || !state.system) return;
  const hw = state.system.hardware;
  const gpuText = hw.primaryGpu
    ? `${hw.primaryGpu.name} (${hw.primaryGpu.totalVramGB} GB)`
    : `CPU (${hw.cpuThreads}T)`;
  $('#gpu-pill').textContent = gpuText;
  $('#hw-details').innerHTML = `
    <strong>${hw.platform}-${hw.arch}</strong> · CPU: ${hw.cpuModel} (${hw.cpuThreads}T) ·
    RAM: ${hw.totalRamGB} GB · GPU: ${gpuText} ·
    Recommended: <span class="badge badge-accent">${hw.recommendedBackend} / ${hw.recommendedPreset}</span>
  `;
  $('#chk-hf-mirror').checked = Boolean(state.catalog.hfMirror);

  // Engines
  $('#engines-grid').innerHTML = state.catalog.engines
    .map((e) => {
      const dl = state.downloads.get(e.id);
      const isInstalled = Boolean(e.installedPath);
      return `
        <div class="catalog-item">
          <div>
            <h4>${e.displayName} ${e.recommended ? `<span class="badge badge-accent">${t('badgeRecommended')}</span>` : ''}</h4>
            <div class="catalog-meta">
              <span class="badge ${isInstalled ? 'badge-green' : 'badge-yellow'}">${isInstalled ? t('statusInstalled') : t('statusNotInstalled')}</span>
              · ${e.license}
            </div>
            ${isInstalled ? `<div class="catalog-meta" style="margin-top:4px;word-break:break-all;">${e.installedPath}</div>` : ''}
            ${dl ? `<div class="progress-track"><div class="progress-fill" style="width:${dl.percent || 0}%"></div></div><div class="catalog-meta">${dl.status} ${dl.percent || 0}%</div>` : ''}
          </div>
          <div class="btn-row" style="justify-content:flex-start;">
            ${
              dl
                ? `<button class="btn btn-danger btn-sm" data-cancel-dl="${e.id}">${t('btnCancelDl')}</button>`
                : `<button class="btn btn-primary btn-sm" data-dl-kind="engine" data-dl-id="${e.id}">${t('btnDownload')}</button>`
            }
          </div>
        </div>
      `;
    })
    .join('');

  // Models
  $('#models-grid').innerHTML = state.catalog.models
    .map((m) => {
      const dl = state.downloads.get(m.id);
      const isInstalled = Boolean(m.installed);
      const c = m.compatibility;
      const tierBadge =
        c.tier === 'optimal'
          ? `<span class="badge badge-green">${t('badgeOptimal')}</span>`
          : c.tier === 'hybrid'
            ? `<span class="badge badge-yellow">${t('badgeHybrid')}</span>`
            : c.tier === 'cpu'
              ? `<span class="badge badge-yellow">${t('badgeCpu')}</span>`
              : `<span class="badge badge-red">${t('badgeInsufficient')}</span>`;
      const gb = (m.sizeBytes / 1024 ** 3).toFixed(2);
      return `
        <div class="catalog-item">
          <div>
            <h4>${m.displayName}</h4>
            <div class="catalog-meta">${gb} GB · ${m.role.toUpperCase()} · ${tierBadge} ${
              isInstalled ? `<span class="badge badge-green">${t('statusInstalled')}</span>` : ''
            }</div>
            <div class="catalog-meta" style="margin-top:4px;">${c.reason}</div>
            ${dl ? `<div class="progress-track"><div class="progress-fill" style="width:${dl.percent || 0}%"></div></div><div class="catalog-meta">${dl.status} ${dl.percent || 0}% ${dl.speedBps ? `(${(dl.speedBps / 1048576).toFixed(1)} MB/s)` : ''}</div>` : ''}
          </div>
          <div class="btn-row" style="justify-content:flex-start;">
            ${
              dl
                ? `<button class="btn btn-danger btn-sm" data-cancel-dl="${m.id}">${t('btnCancelDl')}</button>`
                : `<button class="btn btn-primary btn-sm" data-dl-kind="model" data-dl-id="${m.id}">${t('btnDownload')}</button>
                   <button class="btn btn-sm" data-link-model="${m.id}">${t('btnLinkLocal')}</button>`
            }
          </div>
        </div>
      `;
    })
    .join('');

  for (const btn of $$('[data-dl-id]')) {
    btn.onclick = () => startDownloadClick(btn.dataset.dlKind, btn.dataset.dlId);
  }
  for (const btn of $$('[data-cancel-dl]')) {
    btn.onclick = () => apiFetch(`/api/downloads/${encodeURIComponent(btn.dataset.cancelDl)}`, { method: 'DELETE' });
  }
  for (const btn of $$('[data-link-model]')) {
    btn.onclick = async () => {
      const nativePaths = await pickNativePath({ directory: false, multiple: false });
      const handleSelected = async (filePath) => {
        if (!filePath) return;
        await apiFetch('/api/models/link-local', {
          method: 'POST',
          body: { kind: 'model', id: btn.dataset.linkModel, filePath },
        });
        showToast(t('savedToast'));
        await loadAll();
      };
      if (nativePaths !== null) {
        if (nativePaths[0]) await handleSelected(nativePaths[0]);
      } else {
        openFsModal('file', handleSelected);
      }
    };
  }
}

async function startDownloadClick(kind, id) {
  if (kind === 'model') {
    const m = state.catalog.models.find((x) => x.id === id);
    if (m && !m.licenseAccepted) {
      state.pendingLicenseDl = { kind, id };
      $('#lic-info').innerHTML = `${m.displayName} — <a href="${m.licenseUrl}" target="_blank" style="color:var(--accent);">${m.licenseName}</a>`;
      $('#modal-license').classList.add('open');
      return;
    }
  }
  await apiFetch('/api/downloads', { method: 'POST', body: { kind, id, acceptLicense: true } });
}

async function loadQcFile(qcPath) {
  try {
    const data = await apiFetch(`/api/episodes/inspect?qcPath=${encodeURIComponent(qcPath)}`);
    state.qcData = data;
    state.qcPath = qcPath;
    state.qcPendingEdits.clear();
    renderQcTable(true);
  } catch (err) {
    showToast(err.message);
  }
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(Math.floor(s % 60)).padStart(2, '0');
  return `${mm}:${ss}`;
}

function renderQcTable(refreshTrack = false) {
  const wrap = $('#qc-table-wrap');
  const playerWrap = $('#qc-player-wrap');
  const player = $('#qc-player');
  const track = $('#qc-track');
  if (!state.qcData?.qc) {
    wrap.innerHTML = '';
    if (playerWrap) playerWrap.style.display = 'none';
    return;
  }

  if (state.qcData.mediaFile && playerWrap && player) {
    const tok = encodeURIComponent(getSessionToken());
    const streamUrl = `${getApiBase()}/api/media/stream?path=${encodeURIComponent(state.qcData.mediaFile)}&token=${tok}`;
    if (player.dataset.loadedMedia !== state.qcData.mediaFile) {
      player.dataset.loadedMedia = state.qcData.mediaFile;
      player.src = streamUrl;
    }
    if (track && refreshTrack) {
      track.src = `${getApiBase()}/api/episodes/vtt?qcPath=${encodeURIComponent(state.qcPath)}&token=${tok}&ts=${Date.now()}`;
    }
    playerWrap.style.display = 'block';
  } else if (playerWrap) {
    playerWrap.style.display = 'none';
  }

  const cues = state.qcData.cues || [];
  const rows = (state.qcData.qc.segments_detail || []).filter((d) => {
    if (state.qcFilter === 'all') return true;
    if (state.qcFilter === 'polished') return d.tier === 'llm-polish' || d.tier === 'manual-edit';
    return d.status === state.qcFilter;
  });

  wrap.innerHTML = `
    <table class="qc-table">
      <thead><tr><th style="width:92px;">Time</th><th style="width:86px;">QC</th><th>Source</th><th>Translation</th><th style="width:90px;">Action</th></tr></thead>
      <tbody>
        ${rows
          .map((d) => {
            const cue = cues[d.index];
            const timeBtn = cue
              ? `<button class="btn btn-sm" data-seek-sec="${cue.start}">▶ ${fmtSec(cue.start)}</button>`
              : `#${d.index}`;
            const val = state.qcPendingEdits.has(d.index)
              ? state.qcPendingEdits.get(d.index)
              : d.tgt ?? d.zh ?? '';
            const cls = d.status === 'valid' ? 'badge-green' : d.status === 'suspect' ? 'badge-yellow' : 'badge-red';
            return `
              <tr>
                <td>${timeBtn}</td>
                <td><span class="badge ${cls}" title="${(d.note || '').replace(/"/g, '&quot;')}">${d.status}</span></td>
                <td>${(d.src ?? d.en ?? '').replace(/</g, '&lt;')}</td>
                <td><input type="text" data-cue-idx="${d.index}" value="${val.replace(/"/g, '&quot;')}" /></td>
                <td><button class="btn btn-sm" data-retrans="${d.index}">${t('btnRetranslateCue')}</button></td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;

  for (const btn of $$('[data-seek-sec]')) {
    btn.onclick = () => {
      if (player && playerWrap?.style.display !== 'none') {
        player.currentTime = Number(btn.dataset.seekSec) || 0;
        player.play().catch(() => {});
      }
    };
  }

  for (const inp of $$('[data-cue-idx]')) {
    inp.oninput = () => state.qcPendingEdits.set(Number(inp.dataset.cueIdx), inp.value);
  }
  for (const btn of $$('[data-retrans]')) {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.retrans);
      btn.disabled = true;
      try {
        const res = await apiFetch('/api/episodes/retranslate-cue', {
          method: 'POST',
          body: { qcPath: state.qcPath, index: idx },
        });
        state.qcPendingEdits.set(idx, res.translated);
        const inp = document.querySelector(`[data-cue-idx="${idx}"]`);
        if (inp) inp.value = res.translated;
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  }
}

async function openFsModal(mode, onPick) {
  state.fsMode = mode;
  state.fsCallback = onPick;
  $('#btn-fs-select-dir').style.display = mode === 'dir' ? 'inline-block' : 'none';
  $('#modal-fs').classList.add('open');
  await browseDir(state.fsCurrentDir || '');
}

async function browseDir(dirPath) {
  const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
  const data = await apiFetch(`/api/fs/browse${q}`);
  state.fsCurrentDir = data.current;
  $('#inp-fs-cur').value = data.current;
  const ul = $('#fs-entries');
  ul.innerHTML = '';
  for (const e of data.entries) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${e.isDir ? '📁' : '📄'} ${e.name}</span>`;
    li.onclick = () => {
      if (e.isDir) {
        browseDir(e.path);
      } else if (state.fsMode === 'file') {
        $('#modal-fs').classList.remove('open');
        state.fsCallback?.(e.path);
      }
    };
    ul.appendChild(li);
  }
}

function switchTab(tab) {
  for (const b of $$('.tab-btn')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const v of $$('.view')) v.classList.toggle('active', v.id === `view-${tab}`);
}

async function loadAll(refresh = false) {
  const [sys, cat, jobsRes, setRes, glRes] = await Promise.all([
    apiFetch(`/api/system/status${refresh ? '?refresh=1' : ''}`),
    apiFetch('/api/catalog'),
    apiFetch('/api/jobs'),
    apiFetch('/api/settings'),
    apiFetch('/api/glossary'),
  ]);

  state.system = sys;
  state.catalog = cat;
  state.jobs = jobsRes.jobs || [];
  state.glossaryObj = glRes;
  if (sys.activeBundleSetup) state.bundleSetup = sys.activeBundleSetup;

  const srcSel = $('#sel-source-lang');
  const tgtSel = $('#sel-target-lang');
  srcSel.innerHTML =
    `<option value="auto">Auto Detect</option>` +
    sys.languages.map((l) => `<option value="${l.id}">${l.nativeName} (${l.id})</option>`).join('');
  tgtSel.innerHTML = sys.languages
    .map((l) => `<option value="${l.id}">${l.nativeName} (${l.id})</option>`)
    .join('');
  srcSel.value = setRes.sourceLang || 'en';
  tgtSel.value = setRes.targetLang || 'zh-CN';

  const presetSel = $('#sel-preset');
  presetSel.innerHTML = cat.presets
    .map((p) => {
      const label = p.name[state.locale] || p.name['en-US'];
      const rec = p.id === cat.recommendedPreset ? ` ★` : '';
      return `<option value="${p.id}">${label}${rec}</option>`;
    })
    .join('');
  presetSel.value = setRes.preset === 'auto' ? cat.recommendedPreset : setRes.preset;

  $('#chk-bilingual').checked = setRes.bilingual !== false;
  $('#chk-export-ass').checked = Boolean(setRes.formatting?.exportAss);
  $('#chk-export-vtt').checked = Boolean(setRes.formatting?.exportVtt);

  $('#set-llm-api').value = setRes.translation?.llm?.api || '';
  $('#set-llm-model').value = setRes.translation?.llm?.model || '';
  $('#set-llm-key').value = setRes.translation?.llm?.apiKey || '';
  $('#txt-glossary-terms').value = (glRes.allowedAsciiTerms || []).join(', ');
  const repEl = $('#txt-glossary-replacements');
  if (repEl) repEl.value = JSON.stringify(glRes.replacements || [], null, 2);

  renderOnboarding();
  renderCatalog();
  renderJobs();
}

function bindEvents() {
  for (const b of $$('.tab-btn')) b.onclick = () => switchTab(b.dataset.tab);

  $('#btn-locale').onclick = () => {
    state.locale = state.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
    localStorage.setItem('sf_locale', state.locale);
    applyI18n();
  };
  $('#btn-theme').onclick = () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('sf_theme', state.theme);
    applyI18n();
  };

  // Zero-Config Onboarding buttons
  $('#btn-onboard-install').onclick = async () => {
    try {
      const hfMirror = $('#chk-onboard-mirror').checked;
      const presetId = $('#sel-preset').value || 'auto';
      const res = await apiFetch('/api/setup/bundle', {
        method: 'POST',
        body: { presetId, hfMirror, includeYtDlp: true },
      });
      if (res.alreadyReady) {
        await loadAll(true);
      } else if (res.setup) {
        state.bundleSetup = res.setup;
        renderOnboarding();
      }
    } catch (err) {
      showToast(err.message);
    }
  };
  $('#btn-onboard-dismiss').onclick = async () => {
    await apiFetch('/api/setup/dismiss', { method: 'POST' });
    if (state.system?.setupPlan) state.system.setupPlan.onboardingCompleted = true;
    renderOnboarding();
  };

  $('#btn-pick-files').onclick = async () => {
    const paths = await pickNativePath({ directory: false, multiple: true });
    if (paths !== null) addTargets(paths);
    else openFsModal('file', (p) => addTargets([p]));
  };
  $('#btn-pick-folder').onclick = async () => {
    const paths = await pickNativePath({ directory: true, multiple: false });
    if (paths !== null) addTargets(paths);
    else openFsModal('dir', (p) => addTargets([p]));
  };
  $('#btn-clear-targets').onclick = () => {
    state.targets = [];
    renderTargets();
  };

  const handleAddUrl = () => {
    const inp = $('#inp-video-url');
    const url = inp.value.trim();
    if (!url) return;
    if (!/^https?:\/\/\S+$/i.test(url)) {
      showToast('Please enter a valid http(s):// video URL');
      return;
    }
    addTargets([url]);
    inp.value = '';
  };
  $('#btn-add-url').onclick = handleAddUrl;
  $('#inp-video-url').onkeydown = (e) => {
    if (e.key === 'Enter') handleAddUrl();
  };

  $('#btn-start-job').onclick = async () => {
    const pendingUrl = $('#inp-video-url').value.trim();
    if (pendingUrl && /^https?:\/\/\S+$/i.test(pendingUrl)) {
      addTargets([pendingUrl]);
      $('#inp-video-url').value = '';
    }
    if (!state.targets.length) {
      showToast(t('dropTitle'));
      return;
    }
    try {
      await apiFetch('/api/jobs', {
        method: 'POST',
        body: {
          targets: state.targets,
          sourceLang: $('#sel-source-lang').value,
          targetLang: $('#sel-target-lang').value,
          preset: $('#sel-preset').value,
          bilingual: $('#chk-bilingual').checked,
          exportAss: $('#chk-export-ass').checked,
          exportVtt: $('#chk-export-vtt').checked,
          burnSubtitles: $('#chk-burn-video').checked,
          retranslate: $('#chk-retranslate').checked,
        },
      });
    } catch (err) {
      showToast(err.message);
    }
  };

  $('#btn-refresh-hw').onclick = () => loadAll(true);
  $('#chk-hf-mirror').onchange = async (e) => {
    await apiFetch('/api/settings', { method: 'PUT', body: { runtime: { hfMirror: e.target.checked } } });
    await loadAll();
  };

  $('#btn-browse-qc').onclick = async () => {
    const paths = await pickNativePath({ directory: false, multiple: false });
    if (paths !== null && paths[0]) {
      $('#inp-qc-path').value = paths[0];
      loadQcFile(paths[0]);
    } else {
      openFsModal('file', (p) => {
        $('#inp-qc-path').value = p;
        loadQcFile(p);
      });
    }
  };
  $('#btn-load-qc').onclick = () => loadQcFile($('#inp-qc-path').value.trim());

  for (const b of $$('.qc-filter')) {
    b.onclick = () => {
      state.qcFilter = b.dataset.filter;
      for (const x of $$('.qc-filter')) x.classList.toggle('active', x === b);
      renderQcTable(false);
    };
  }

  $('#btn-save-srt').onclick = async () => {
    if (!state.qcPath || state.qcPendingEdits.size === 0) return;
    const updates = [...state.qcPendingEdits.entries()].map(([index, text]) => ({ index, text }));
    await apiFetch('/api/episodes/cues', { method: 'PATCH', body: { qcPath: state.qcPath, updates } });
    showToast(t('savedToast'));
    await loadQcFile(state.qcPath);
  };

  $('#btn-burn-qc').onclick = async () => {
    if (!state.qcPath) return;
    const btn = $('#btn-burn-qc');
    btn.disabled = true;
    showToast(t('burningToast'), 4000);
    try {
      if (state.qcPendingEdits.size > 0) {
        const updates = [...state.qcPendingEdits.entries()].map(([index, text]) => ({ index, text }));
        await apiFetch('/api/episodes/cues', { method: 'PATCH', body: { qcPath: state.qcPath, updates } });
        state.qcPendingEdits.clear();
      }
      const res = await apiFetch('/api/episodes/burn', { method: 'POST', body: { qcPath: state.qcPath } });
      showToast(`${t('burnedDoneToast')}${res.outputPath}`, 4500);
    } catch (err) {
      showToast(err.message, 4000);
    } finally {
      btn.disabled = false;
    }
  };

  $('#btn-save-settings').onclick = async () => {
    await apiFetch('/api/settings', {
      method: 'PUT',
      body: {
        translation: {
          llm: {
            api: $('#set-llm-api').value.trim(),
            model: $('#set-llm-model').value.trim(),
            apiKey: $('#set-llm-key').value.trim(),
          },
        },
      },
    });
    showToast(t('savedToast'));
  };

  $('#btn-save-glossary').onclick = async () => {
    const terms = $('#txt-glossary-terms')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let replacements = state.glossaryObj?.replacements || [];
    const repEl = $('#txt-glossary-replacements');
    if (repEl && repEl.value.trim()) {
      try {
        const parsed = JSON.parse(repEl.value);
        if (Array.isArray(parsed)) replacements = parsed;
      } catch (e) {
        showToast(`Invalid JSON: ${e.message}`);
        return;
      }
    }
    const updated = { ...(state.glossaryObj || {}), allowedAsciiTerms: terms, replacements };
    await apiFetch('/api/glossary', { method: 'PUT', body: updated });
    showToast(t('savedToast'));
  };

  // Pure-browser dragover visual feedback & click fallback on #drop-zone
  const dz = $('#drop-zone');
  if (dz) {
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (!window.__TAURI_INTERNALS__ && !window.__TAURI__) {
        openFsModal('file', (p) => addTargets([p]));
      }
    });
  }

  $('#btn-fs-up').onclick = () => {
    const cur = state.fsCurrentDir;
    const parent = cur.replace(/[\\/][^\\/]+[\\/]?$/, '') || cur;
    browseDir(parent);
  };
  $('#btn-fs-select-dir').onclick = () => {
    $('#modal-fs').classList.remove('open');
    state.fsCallback?.(state.fsCurrentDir);
  };
  $('#btn-fs-close').onclick = () => $('#modal-fs').classList.remove('open');

  $('#btn-lic-close').onclick = () => $('#modal-license').classList.remove('open');
  $('#btn-lic-accept').onclick = async () => {
    $('#modal-license').classList.remove('open');
    if (state.pendingLicenseDl) {
      const { kind, id } = state.pendingLicenseDl;
      state.pendingLicenseDl = null;
      await apiFetch('/api/downloads', { method: 'POST', body: { kind, id, acceptLicense: true } });
    }
  };

  // Native Tauri drag-and-drop gives exact filesystem paths
  listenNativeFileDrop((paths) => addTargets(paths));

  // SSE real-time updates
  subscribeEvents((evt) => {
    if (evt.type === 'job:updated' && evt.job) {
      const idx = state.jobs.findIndex((j) => j.id === evt.job.id);
      if (idx >= 0) state.jobs[idx] = evt.job;
      else state.jobs.unshift(evt.job);
      renderJobs();
    } else if (evt.type === 'setup:updated' && evt.setup) {
      state.bundleSetup = evt.setup;
      if (evt.setup.status === 'completed') {
        loadAll(true);
      } else {
        renderOnboarding();
      }
    } else if (evt.type === 'download:progress' && evt.id) {
      if (evt.status === 'completed' || evt.status === 'failed' || evt.status === 'cancelled') {
        state.downloads.delete(evt.id);
        if (state.bundleSetup?.status !== 'running') {
          loadAll(true);
        }
      } else {
        state.downloads.set(evt.id, evt);
        renderCatalog();
      }
    }
  });
}

applyI18n();
bindEvents();
loadAll();
