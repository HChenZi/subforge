import fs from 'node:fs';
import { deepMerge } from '../config.js';
import { loadModelRegistry } from './paths.js';

/**
 * Resolves a hardware/quality preset into a fully-wired runtime configuration,
 * aligning ASR provider/model/aligner, translation mode, prompt preset, and ffmpeg path
 * identically across CLI (`subforge run/batch`) and GUI (`JobManager`).
 */
export function resolveRuntimePreset(baseCfg, { hardware = null, env = null, presetOverride = null } = {}) {
  const cfg = deepMerge(baseCfg, {});
  const registry = loadModelRegistry();

  const requestedPreset = presetOverride || cfg.preset || 'auto';
  const effectivePresetId =
    requestedPreset === 'auto'
      ? hardware?.recommendedPreset || 'balanced-8g'
      : requestedPreset;

  const preset = (registry.presets || []).find((p) => p.id === effectivePresetId) || null;
  cfg.resolvedPreset = effectivePresetId;

  // Sync discovered ffmpeg & yt-dlp
  if (env?.engines?.ffmpeg) {
    cfg.runtime = cfg.runtime || {};
    cfg.runtime.ffmpegExe = env.engines.ffmpeg;
  }
  if (env?.engines?.ytDlp) {
    cfg.runtime = cfg.runtime || {};
    cfg.runtime.ytDlpExe = env.engines.ytDlp;
  }

  // Apply preset translator mode & prompt preset
  if (preset) {
    if (preset.translatorMode && !cfg._explicitTranslatorMode) {
      cfg.translation.mode = preset.translatorMode;
    }
    if (preset.translatorModel) {
      const trModel = registry.models.find((m) => m.id === preset.translatorModel);
      if (trModel?.promptPreset && cfg.translation.promptPreset === 'auto') {
        cfg.translation.promptPreset = trModel.promptPreset;
      }
      cfg.translation.managedModelId = preset.translatorModel;
    }

    // Link preset ASR & Aligner models when installed in runtime/models or discovered
    const installed = env?.installedModels || {};
    if (preset.asrModel && installed[preset.asrModel]?.path) {
      const asrEntry = registry.models.find((m) => m.id === preset.asrModel);
      if (!cfg.asr.model || !fs.existsSync(cfg.asr.model) || presetOverride) {
        cfg.asr.model = installed[preset.asrModel].path;
        if (asrEntry?.runtime?.backend) {
          cfg.asr.backend = asrEntry.runtime.backend;
        }
      }
    }
    if (preset.alignerModel && installed[preset.alignerModel]?.path) {
      if (!cfg.asr.alignerModel || !fs.existsSync(cfg.asr.alignerModel) || presetOverride) {
        cfg.asr.alignerModel = installed[preset.alignerModel].path;
      }
    }
  }

  // Resolve ASR executable & automatic whisper.cpp fallback if crispasr is missing
  const hasCrispasr = Boolean(
    (cfg.asr.exe && fs.existsSync(cfg.asr.exe)) || env?.engines?.crispasr
  );
  const whisperExe = env?.engines?.whisperCpp || null;
  const installed = env?.installedModels || {};
  const whisperModelEntry =
    installed['whisper-large-v3-turbo-q8_0'] || installed['whisper-base-q8_0'] || null;

  if (cfg.asr.provider === 'whisper-cpp' && whisperExe) {
    cfg.asr.exe = whisperExe;
    if ((!cfg.asr.model || !fs.existsSync(cfg.asr.model)) && whisperModelEntry?.path) {
      cfg.asr.model = whisperModelEntry.path;
    }
  } else if (hasCrispasr) {
    cfg.asr.provider = 'crispasr';
    if ((!cfg.asr.exe || !fs.existsSync(cfg.asr.exe)) && env?.engines?.crispasr) {
      cfg.asr.exe = env.engines.crispasr;
    }
  } else if (whisperExe && whisperModelEntry?.path) {
    cfg.asr.provider = 'whisper-cpp';
    cfg.asr.exe = whisperExe;
    cfg.asr.model = whisperModelEntry.path;
  }

  // Attach fallback ASR descriptor for runtime recovery (e.g. crispasr 0xC0000142)
  cfg.asr._fallbackWhisper =
    whisperExe && whisperModelEntry?.path
      ? { exe: whisperExe, model: whisperModelEntry.path }
      : null;

  return cfg;
}
