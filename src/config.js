import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeLangCode, getLanguageProfile } from './languages/index.js';

function detectProjectRoot() {
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      if (fs.existsSync(path.join(candidate, 'config', 'default.json'))) {
        return candidate;
      }
    }
  } catch { /* Node SEA / CJS bundle fallback */ }

  const exeDir = path.dirname(process.execPath);
  const resEnv = process.env.SUBFORGE_RESOURCE_DIR || '';
  const candidates = [
    resEnv,
    resEnv ? path.join(resEnv, '_up_', '_up_') : '',
    exeDir,
    path.join(exeDir, '_up_', '_up_'),
    path.join(exeDir, 'resources'),
    path.resolve(exeDir, '..'),
    path.resolve(exeDir, '..', 'Resources'),
    path.resolve(exeDir, '..', 'Resources', '_up_', '_up_'),
    path.resolve(exeDir, '..', 'lib', 'SubForge'),
    process.cwd(),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'config', 'default.json'))) {
      return dir;
    }
  }
  return process.cwd();
}

export const PROJECT_ROOT = detectProjectRoot();

function isDesktopOrStandaloneBinary() {
  if (process.env.SUBFORGE_DESKTOP_MODE === '1') return true;
  if (process.env.SUBFORGE_DESKTOP_MODE === '0') return false;
  const exeName = path.basename(process.execPath || '');
  return Boolean(exeName && !/^node(?:\.exe)?$/i.test(exeName));
}

/**
 * Single source of truth for the writable runtime/user-data directory across
 * CLI, Web GUI, standalone `subforge-cli` SEA binary, and Tauri v2 Desktop.
 */
export function resolveRuntimeRoot(cfg = {}, overrides = {}) {
  if (typeof overrides === 'string' && overrides) {
    return path.resolve(overrides);
  }
  if (overrides?.runtimeDir) {
    return path.resolve(overrides.runtimeDir);
  }
  if (cfg?.runtime?.dataDir) {
    return path.resolve(cfg.runtime.dataDir);
  }
  if (process.env.SUBFORGE_RUNTIME_DIR) {
    return path.resolve(process.env.SUBFORGE_RUNTIME_DIR);
  }
  if (isDesktopOrStandaloneBinary()) {
    const portableMarker = path.join(path.dirname(process.execPath), 'portable.marker');
    if (fs.existsSync(portableMarker)) {
      return path.join(path.dirname(process.execPath), 'runtime');
    }
    if (process.platform === 'win32') {
      return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SubForge');
    }
    if (process.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Application Support', 'SubForge');
    }
    return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'subforge');
  }
  return path.join(PROJECT_ROOT, 'runtime');
}

export function loadJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

/**
 * Atomic file writer (writes to sibling `.tmp.<pid>` then renames) to prevent
 * truncated/corrupted SRT or JSON files on network shares if interrupted.
 */
export function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
    throw err;
  }
}

export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function deepMerge(target, source) {
  const out = structuredClone(target);
  if (!isPlainObject(source)) return out;
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

/**
 * Resolves mapped drive paths (e.g. Windows drive letters -> UNC paths) automatically
 * when running in background/service sessions where user drive mappings are unavailable.
 */
export function resolveSafePath(inputPath, aliases = {}) {
  if (!inputPath) return inputPath;
  if (fs.existsSync(inputPath)) return inputPath;
  const norm = inputPath.replace(/\//g, '\\');
  for (const [fromPrefix, toPrefix] of Object.entries(aliases || {})) {
    if (norm.toLowerCase().startsWith(fromPrefix.toLowerCase())) {
      const candidate = toPrefix + norm.slice(fromPrefix.length);
      if (fs.existsSync(candidate) || !fs.existsSync(fromPrefix)) {
        return candidate;
      }
    }
  }
  return inputPath;
}

/**
 * Layered configuration loader:
 *   1. `config/default.json`
 *   2. `config/local.json` (optional, gitignored)
 *   3. `user-settings.json` in writable runtime data directory
 *   4. Custom config file via `overrides.configPath` or `SUBFORGE_CONFIG`
 *   5. Environment variables (`SUBFORGE_*` / `OPENAI_API_KEY`)
 *   6. Explicit CLI / Job overrides
 */
export function loadConfig(overrides = {}) {
  let cfg = loadJson(path.join(PROJECT_ROOT, 'config', 'default.json'));

  const localCfgPath = path.join(PROJECT_ROOT, 'config', 'local.json');
  if (!overrides.ignoreLocalConfig && fs.existsSync(localCfgPath)) {
    cfg = deepMerge(cfg, loadJson(localCfgPath));
  }

  // User-level settings persisted in writable runtime data directory (safe in read-only Tauri installs)
  const runtimeRoot = resolveRuntimeRoot(cfg, overrides);
  const userSettingsPath = path.join(runtimeRoot, 'user-settings.json');
  if (!overrides.ignoreLocalConfig && fs.existsSync(userSettingsPath)) {
    try {
      cfg = deepMerge(cfg, loadJson(userSettingsPath));
    } catch { /* ignore corrupt user settings */ }
  }

  const customCfgPath = overrides.configPath || process.env.SUBFORGE_CONFIG;
  if (customCfgPath) {
    const resolvedCustom = path.resolve(customCfgPath);
    if (!fs.existsSync(resolvedCustom)) {
      throw new Error(`Config file not found: ${resolvedCustom}`);
    }
    cfg = deepMerge(cfg, loadJson(resolvedCustom));
  }

  // Environment variable overrides
  const envApiKey = process.env.SUBFORGE_API_KEY || process.env.OPENAI_API_KEY || '';
  if (process.env.SUBFORGE_MEDIA_ROOT) cfg.mediaRoot = process.env.SUBFORGE_MEDIA_ROOT;
  if (process.env.SUBFORGE_WORK_DIR) cfg.workDir = process.env.SUBFORGE_WORK_DIR;
  if (process.env.SUBFORGE_ASR_EXE) cfg.asr.exe = process.env.SUBFORGE_ASR_EXE;
  if (process.env.SUBFORGE_LLM_API) cfg.translation.llm.api = process.env.SUBFORGE_LLM_API;
  if (process.env.SUBFORGE_LLM_MODEL) cfg.translation.llm.model = process.env.SUBFORGE_LLM_MODEL;
  if (process.env.SUBFORGE_SOURCE_LANG) cfg.sourceLang = process.env.SUBFORGE_SOURCE_LANG;
  if (process.env.SUBFORGE_TARGET_LANG) cfg.targetLang = process.env.SUBFORGE_TARGET_LANG;
  if (process.env.SUBFORGE_RUNTIME_DIR && cfg.runtime) cfg.runtime.dataDir = process.env.SUBFORGE_RUNTIME_DIR;
  if (envApiKey) {
    if (!cfg.translation.llm.apiKey) cfg.translation.llm.apiKey = envApiKey;
    if (!cfg.translation.primary.apiKey) cfg.translation.primary.apiKey = envApiKey;
    if (!cfg.translation.fallback.apiKey) cfg.translation.fallback.apiKey = envApiKey;
  }

  // CLI / Job flag overrides
  cfg.formatting = cfg.formatting || {};
  if (overrides.mediaRoot) cfg.mediaRoot = overrides.mediaRoot;
  if (overrides.workDir) cfg.workDir = overrides.workDir;
  if (overrides.sourceLang) cfg.sourceLang = overrides.sourceLang;
  if (overrides.targetLang) cfg.targetLang = overrides.targetLang;
  if (overrides.preset) cfg.preset = overrides.preset;
  if (overrides.promptPreset) cfg.translation.promptPreset = overrides.promptPreset;
  if (overrides.bilingual !== undefined) cfg.bilingual = Boolean(overrides.bilingual);
  if (overrides.exportAss !== undefined) cfg.formatting.exportAss = Boolean(overrides.exportAss);
  if (overrides.exportVtt !== undefined) cfg.formatting.exportVtt = Boolean(overrides.exportVtt);
  if (overrides.burnSubtitles !== undefined) cfg.formatting.burnSubtitles = Boolean(overrides.burnSubtitles);
  if (overrides.keepWorkWav !== undefined) cfg.keepWorkWav = Boolean(overrides.keepWorkWav);
  if (overrides.translatorMode) cfg.translation.mode = overrides.translatorMode;
  if (overrides.llmApi) cfg.translation.llm.api = overrides.llmApi;
  if (overrides.llmModel) cfg.translation.llm.model = overrides.llmModel;
  if (overrides.apiKey) {
    cfg.translation.llm.apiKey = overrides.apiKey;
    cfg.translation.primary.apiKey = overrides.apiKey;
    cfg.translation.fallback.apiKey = overrides.apiKey;
  }
  if (overrides.batchSize) cfg.translation.llm.batchSize = Number(overrides.batchSize);
  if (overrides.primaryApi) cfg.translation.primary.api = overrides.primaryApi;
  if (overrides.primaryModel) cfg.translation.primary.model = overrides.primaryModel;
  if (overrides.concurrency) cfg.translation.primary.concurrency = Number(overrides.concurrency);
  if (overrides.enableFallback !== undefined) cfg.translation.fallback.enabled = Boolean(overrides.enableFallback);
  if (overrides.fallbackApi) cfg.translation.fallback.api = overrides.fallbackApi;
  if (overrides.fallbackModel) cfg.translation.fallback.model = overrides.fallbackModel;

  // Normalize languages and sync ASR language code unless explicitly overridden
  cfg.sourceLang = normalizeLangCode(cfg.sourceLang || cfg.asr?.language || 'en', 'en');
  cfg.targetLang = normalizeLangCode(cfg.targetLang || 'zh-CN', 'zh-CN');
  const srcProf = getLanguageProfile(cfg.sourceLang, 'en');
  if (cfg.sourceLang !== 'auto') {
    cfg.asr.language = srcProf.asrCode;
  } else {
    cfg.asr.language = 'auto';
  }

  const finalRuntimeRoot = resolveRuntimeRoot(cfg, overrides);

  // Normalize relative workDir & mediaRoot: in installed desktop/SEA mode default to writable runtimeRoot
  const useAppDataBase = isDesktopOrStandaloneBinary();
  if (cfg.workDir && !path.isAbsolute(cfg.workDir)) {
    const workBase = useAppDataBase ? finalRuntimeRoot : PROJECT_ROOT;
    cfg.workDir = path.resolve(workBase, cfg.workDir);
  }
  if (cfg.mediaRoot && !path.isAbsolute(cfg.mediaRoot) && useAppDataBase) {
    cfg.mediaRoot = path.resolve(finalRuntimeRoot, cfg.mediaRoot);
  }
  cfg.mediaRoot = resolveSafePath(cfg.mediaRoot, cfg.driveRootAliases);
  cfg.asr.hotwordsFile = resolveSafePath(cfg.asr.hotwordsFile, cfg.driveRootAliases);

  const baseGlossary = loadJson(path.join(PROJECT_ROOT, 'config', 'glossary.json'));
  const userGlossaryPath = path.join(finalRuntimeRoot, 'user-glossary.json');
  let userGlossary = null;
  if (!overrides.ignoreLocalConfig && fs.existsSync(userGlossaryPath)) {
    try {
      userGlossary = loadJson(userGlossaryPath);
    } catch { /* ignore */ }
  }
  const effectiveGlossary = userGlossary
    ? {
        replacements: Array.isArray(userGlossary.replacements)
          ? userGlossary.replacements
          : baseGlossary.replacements || [],
        allowedAsciiTerms: Array.isArray(userGlossary.allowedAsciiTerms)
          ? userGlossary.allowedAsciiTerms
          : baseGlossary.allowedAsciiTerms || [],
      }
    : baseGlossary;

  const termSet = new Set((effectiveGlossary.allowedAsciiTerms || []).map((t) => t.trim()).filter(Boolean));
  if (cfg.asr.hotwordsFile && fs.existsSync(cfg.asr.hotwordsFile)) {
    const lines = fs.readFileSync(cfg.asr.hotwordsFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const ln of lines) {
      const t = ln.trim();
      if (t && !t.startsWith('#')) termSet.add(t);
    }
  }
  cfg.glossary = {
    replacements: effectiveGlossary.replacements || [],
    allowedAsciiTerms: [...termSet],
  };

  return cfg;
}

/**
 * Generates an ASCII-only collision-free stem: `<sanitized-40chars>-<sha256-8hex>`.
 */
export function buildEpisodeStem(name) {
  let sanitized = String(name || '')
    .replace(/[^A-Za-z0-9-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
  if (sanitized.length > 40) {
    sanitized = sanitized.slice(0, 40).replace(/-+$/g, '');
  }
  const hash = crypto.createHash('sha256').update(String(name || ''), 'utf8').digest('hex').slice(0, 8);
  return sanitized ? `${sanitized}-${hash}` : hash;
}
