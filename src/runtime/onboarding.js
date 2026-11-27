import {
  getPlatformKey,
  loadEngineRegistry,
  loadModelRegistry,
  loadRuntimeState,
} from './paths.js';

/**
 * Zero-Config Onboarding & Starter Bundle Planner.
 *
 * Computes the exact set of missing engines (FFmpeg, CrispASR / whisper.cpp,
 * hardware-matched llama.cpp backend, yt-dlp) and GGUF weights required to run
 * a chosen preset out-of-the-box on the user's machine.
 */

export function planSetupBundle({
  cfg = {},
  hardware = null,
  env = null,
  presetId = 'auto',
  includeYtDlp = true,
} = {}) {
  const engReg = loadEngineRegistry();
  const modReg = loadModelRegistry();
  const state = loadRuntimeState(cfg);
  const plat = getPlatformKey();

  const effectivePresetId =
    !presetId || presetId === 'auto'
      ? hardware?.recommendedPreset || 'balanced-8g'
      : presetId;

  const preset =
    (modReg.presets || []).find((p) => p.id === effectivePresetId) ||
    (modReg.presets || [])[0] ||
    null;

  const findPlatformEngine = (predicate) =>
    (engReg.engines || []).find((e) => e.platforms?.[plat] && predicate(e)) || null;

  const missingEngines = [];
  const missingModels = [];

  // 1. Audio extraction engine (FFmpeg)
  if (!env?.engines?.ffmpeg) {
    const ff = findPlatformEngine((e) => e.family === 'ffmpeg');
    if (ff) missingEngines.push(ff);
  }

  // 2. Primary Word-Aligned ASR engine (CrispASR, or whisper.cpp fallback)
  if (!env?.engines?.crispasr && !env?.engines?.whisperCpp) {
    const crisp = findPlatformEngine((e) => e.family === 'crispasr');
    const whisp = findPlatformEngine((e) => e.family === 'whisper-cpp');
    if (crisp) missingEngines.push(crisp);
    else if (whisp) missingEngines.push(whisp);
  }

  // 3. Managed LLM engine (llama-server matching GPU backend) when preset uses a local translator model
  const hasExternalApi =
    effectivePresetId === 'external-api' &&
    Boolean(cfg?.translation?.llm?.api || (env?.liveServers || []).length > 0);

  if (preset?.translatorModel && !env?.engines?.llamaServer && !hasExternalApi) {
    const recBackend = hardware?.recommendedBackend || 'vulkan';
    const llama =
      findPlatformEngine((e) => e.family === 'llama-cpp' && e.backend === recBackend) ||
      findPlatformEngine((e) => e.family === 'llama-cpp' && e.backend === 'vulkan') ||
      findPlatformEngine((e) => e.family === 'llama-cpp' && e.backend === 'cpu');
    if (llama) missingEngines.push(llama);
  }

  // 4. Optional yt-dlp for one-paste video URL ingestion
  if (includeYtDlp && !env?.engines?.ytDlp) {
    const ytdlp = findPlatformEngine((e) => e.family === 'yt-dlp');
    if (ytdlp) missingEngines.push(ytdlp);
  }

  // 5. Required models for the preset
  const installedModels = env?.installedModels || {};
  const wantModelIds = [preset?.asrModel, preset?.alignerModel, preset?.translatorModel].filter(Boolean);
  for (const mid of wantModelIds) {
    if (!installedModels[mid]) {
      const m = (modReg.models || []).find((x) => x.id === mid);
      if (m) missingModels.push(m);
    }
  }

  const approxEngineBytes = missingEngines.length * 65 * 1024 * 1024;
  const modelBytes = missingModels.reduce((sum, m) => sum + (Number(m.sizeBytes) || 0), 0);
  const estimatedDownloadBytes = approxEngineBytes + modelBytes;

  const licenseMap = new Map();
  for (const m of missingModels) {
    if (m.licenseId && !licenseMap.has(m.licenseId)) {
      licenseMap.set(m.licenseId, {
        licenseId: m.licenseId,
        licenseName: m.licenseName || m.licenseId,
        licenseUrl: m.licenseUrl || '',
      });
    }
  }

  const coreReady =
    Boolean(env?.engines?.ffmpeg) &&
    Boolean(env?.engines?.crispasr || env?.engines?.whisperCpp) &&
    (hasExternalApi ||
      (env?.liveServers || []).length > 0 ||
      Boolean(cfg?.translation?.llm?.api) ||
      (Boolean(env?.engines?.llamaServer) &&
        (!preset?.translatorModel || Boolean(installedModels[preset.translatorModel]))));

  return {
    platform: plat,
    presetId: effectivePresetId,
    preset,
    ready: missingModels.length === 0 && missingEngines.filter((e) => e.family !== 'yt-dlp').length === 0,
    coreReady,
    onboardingCompleted: Boolean(state.onboardingCompleted),
    missingEngines: missingEngines.map((e) => ({
      id: e.id,
      family: e.family,
      displayName: e.displayName,
      license: e.license,
      licenseUrl: e.licenseUrl,
    })),
    missingModels: missingModels.map((m) => ({
      id: m.id,
      role: m.role,
      displayName: m.displayName,
      sizeBytes: m.sizeBytes,
      licenseId: m.licenseId,
      licenseName: m.licenseName,
      licenseUrl: m.licenseUrl,
    })),
    estimatedDownloadBytes,
    estimatedDownloadGB: Number((estimatedDownloadBytes / 1024 ** 3).toFixed(2)),
    licenses: [...licenseMap.values()],
  };
}
