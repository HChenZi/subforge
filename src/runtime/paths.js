import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveRuntimeRoot, loadJson, atomicWriteFileSync } from '../config.js';

/**
 * Cross-platform runtime & model storage path resolver.
 * Supports portable mode (`./runtime` next to project or executable with `portable.marker`)
 * and OS-native desktop application data directories (Windows / macOS / Linux).
 */

export function getRuntimeRoot(cfg = {}) {
  return resolveRuntimeRoot(cfg);
}

export function getEnginesDir(cfg = {}) {
  return path.join(getRuntimeRoot(cfg), 'engines');
}

export function getModelsDir(cfg = {}) {
  return path.join(getRuntimeRoot(cfg), 'models');
}

export function getStateFilePath(cfg = {}) {
  return path.join(getRuntimeRoot(cfg), 'runtime-state.json');
}

export function getUserSettingsPath(cfg = {}) {
  return path.join(getRuntimeRoot(cfg), 'user-settings.json');
}

export function getUserGlossaryPath(cfg = {}) {
  return path.join(getRuntimeRoot(cfg), 'user-glossary.json');
}

export function loadRuntimeState(cfg = {}) {
  const file = getStateFilePath(cfg);
  if (!fs.existsSync(file)) {
    return {
      linkedModels: {},
      linkedEngines: {},
      acceptedLicenses: [],
      onboardingCompleted: false,
    };
  }
  try {
    const data = loadJson(file);
    return {
      linkedModels: data.linkedModels || {},
      linkedEngines: data.linkedEngines || {},
      acceptedLicenses: Array.isArray(data.acceptedLicenses) ? data.acceptedLicenses : [],
      onboardingCompleted: Boolean(data.onboardingCompleted),
    };
  } catch {
    return { linkedModels: {}, linkedEngines: {}, acceptedLicenses: [], onboardingCompleted: false };
  }
}

export function saveRuntimeState(state, cfg = {}) {
  const file = getStateFilePath(cfg);
  atomicWriteFileSync(file, JSON.stringify(state, null, 2));
}

export function loadEngineRegistry() {
  return loadJson(path.join(PROJECT_ROOT, 'config', 'engines.json'));
}

export function loadModelRegistry() {
  return loadJson(path.join(PROJECT_ROOT, 'config', 'models.json'));
}

export function getPlatformKey() {
  return `${process.platform}-${process.arch}`;
}
