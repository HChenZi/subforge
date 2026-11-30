import { loadModelRegistry } from './paths.js';
import { buildLlamaServerArgs } from './offload-calc.js';
import { resolveActiveLlmEndpoint } from '../context-translator.js';

/**
 * Single-GPU / Unified-Memory VRAM Mutual-Exclusion Scheduler.
 * Automatically unloads managed LLM before Stage 2 ASR and launches the
 * right-sized llama-server before Stage 4 translation.
 */

export class VramScheduler {
  constructor({ supervisor, hardware, env, bus = null }) {
    this.supervisor = supervisor;
    this.hardware = hardware;
    this.env = env;
    this.bus = bus;
  }

  async prepareForAsr() {
    const status = this.supervisor?.getStatus();
    if (status?.running) {
      this.bus?.emitRuntime({ state: 'unloading-for-asr', modelId: status.modelId });
      await this.supervisor.stop();
    }
  }

  async prepareForTranslation({ cfg, modelId = null, signal = null } = {}) {
    // 1. If user explicitly pointed to an external API or a live local server is already up, reuse it
    if (cfg?.translation?.llm?.api) {
      const ep = await resolveActiveLlmEndpoint(cfg.translation.llm);
      if (ep) return ep;
    }

    // 2. If a managed model is requested & local llama-server + model file exist, launch with auto-computed offload
    const registry = loadModelRegistry();
    const targetId = modelId || this._resolveModelIdFromPreset(cfg, registry);
    const modelEntry = registry.models.find((m) => m.id === targetId);
    const installed = targetId ? this.env?.installedModels?.[targetId] : null;
    const llamaExe = this.env?.engines?.llamaServer;

    if (modelEntry && installed?.path && llamaExe) {
      const { args, alias } = buildLlamaServerArgs(modelEntry, installed.path, this.hardware);
      const info = await this.supervisor.start({
        exePath: llamaExe,
        args,
        modelId: modelEntry.id,
        alias,
        signal,
      });
      return {
        api: info.api,
        apiKey: '',
        model: info.model,
        serverModelId: info.serverModelId,
      };
    }

    // 3. Fallback to probing any already-running local OpenAI-compatible server
    const liveEp = await resolveActiveLlmEndpoint(cfg.translation.llm);
    if (liveEp) return liveEp;

    throw new Error(
      `No translation model ready. Install a model via \`subforge-cli models install ${targetId || 'hy-mt3-7b-q4_k_m'}\` or start a local OpenAI-compatible server.`
    );
  }

  _resolveModelIdFromPreset(cfg, registry) {
    const presetId = cfg?.preset && cfg.preset !== 'auto'
      ? cfg.preset
      : this.hardware?.recommendedPreset || 'balanced-8g';
    const preset = (registry.presets || []).find((p) => p.id === presetId);
    return preset?.translatorModel || '';
  }

  async releaseAll() {
    await this.supervisor?.stop();
  }
}
