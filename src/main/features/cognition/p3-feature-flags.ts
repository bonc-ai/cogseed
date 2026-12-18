/**
 * Unified P3 algorithm feature-flag registry (all flags default to `false`).
 *
 * Resolution priority (lowest -> highest):
 *   1. `DEFAULT_P3_FEATURE_FLAGS` (all `false`)
 *   2. Optional sync per-user JSON config (`<uid>/cloud/config/preferences.json` & `<uid>/local/config/p3-feature-flags.json`)
 *   3. Process/injected env vars (`COGSEED_P3_*`)
 *   4. Explicit `overrides` argument (tests / gray rollout callers)
 *
 * Strictly synchronous with zero module-load side effects.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type P3FeatureFlagName =
  | 'hybridRetrieval'
  | 'scanVectorClustering'
  | 'bayesianObservation'
  | 'confidenceCalibration'
  | 'localIntentRouter';

export type P3FeatureFlags = Record<P3FeatureFlagName, boolean>;

export const DEFAULT_P3_FEATURE_FLAGS: Readonly<P3FeatureFlags> = Object.freeze({
  hybridRetrieval: false,
  scanVectorClustering: false,
  bayesianObservation: false,
  confidenceCalibration: false,
  localIntentRouter: false,
});

export const P3_FEATURE_FLAG_ENV_KEYS: Readonly<Record<P3FeatureFlagName, string>> = Object.freeze({
  hybridRetrieval: 'COGSEED_P3_HYBRID_RETRIEVAL',
  scanVectorClustering: 'COGSEED_P3_SCAN_VECTOR_CLUSTERING',
  bayesianObservation: 'COGSEED_P3_BAYESIAN_OBSERVATION',
  confidenceCalibration: 'COGSEED_P3_CONFIDENCE_CALIBRATION',
  localIntentRouter: 'COGSEED_P3_LOCAL_INTENT_ROUTER',
});

const FLAG_NAMES: readonly P3FeatureFlagName[] = Object.freeze([
  'hybridRetrieval',
  'scanVectorClustering',
  'bayesianObservation',
  'confidenceCalibration',
  'localIntentRouter',
]);

function parseFlagValue(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  if (norm === '1' || norm === 'true' || norm === 'on') return true;
  if (norm === '0' || norm === 'false' || norm === 'off') return false;
  return undefined;
}

function readJsonObjectSync(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function applyBag(target: Partial<P3FeatureFlags>, bag: unknown): void {
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return;
  const record = bag as Record<string, unknown>;
  for (const flag of FLAG_NAMES) {
    const parsed = parseFlagValue(record[flag]);
    if (parsed !== undefined) target[flag] = parsed;
  }
}

function readUserP3FeatureFlagsSync(userId: string): Partial<P3FeatureFlags> | null {
  try {
    if (typeof userId !== 'string' || !userId || !/^[A-Za-z0-9_-]+$/.test(userId)) {
      return null;
    }
    if (!process.env.COGSEED_WORKSPACE_ROOT) {
      return null;
    }
    // Lazy require avoids importing paths.ts (which throws/creates dirs on load) when no workspace root is active.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const paths = require('../../paths') as typeof import('../../paths');
    const out: Partial<P3FeatureFlags> = {};

    const prefs = readJsonObjectSync(paths.userPreferencesFile(userId));
    if (prefs) {
      applyBag(out, prefs.p3_feature_flags ?? prefs.p3FeatureFlags);
    }

    const localConfigFile = path.join(paths.userLocalConfigDir(userId), 'p3-feature-flags.json');
    const localObj = readJsonObjectSync(localConfigFile);
    if (localObj) {
      applyBag(out, localObj.flags && typeof localObj.flags === 'object' ? localObj.flags : localObj);
    }

    return out;
  } catch {
    return null;
  }
}

export function resolveP3FeatureFlags(
  overrides?: Partial<P3FeatureFlags> | null,
  options?: { userId?: string; env?: Record<string, string | undefined> },
): P3FeatureFlags {
  const resolved: P3FeatureFlags = { ...DEFAULT_P3_FEATURE_FLAGS };

  if (options?.userId) {
    const userFlags = readUserP3FeatureFlagsSync(options.userId);
    if (userFlags) {
      for (const flag of FLAG_NAMES) {
        if (typeof userFlags[flag] === 'boolean') {
          resolved[flag] = userFlags[flag]!;
        }
      }
    }
  }

  const env = options?.env !== undefined
    ? options.env
    : (typeof process !== 'undefined' && process.env ? process.env : undefined);
  if (env) {
    for (const flag of FLAG_NAMES) {
      const envVal = parseFlagValue(env[P3_FEATURE_FLAG_ENV_KEYS[flag]]);
      if (envVal !== undefined) {
        resolved[flag] = envVal;
      }
    }
  }

  if (overrides && typeof overrides === 'object') {
    for (const flag of FLAG_NAMES) {
      if (typeof overrides[flag] === 'boolean') {
        resolved[flag] = overrides[flag]!;
      }
    }
  }

  return resolved;
}

export function isP3FeatureEnabled(
  flag: P3FeatureFlagName,
  overrides?: Partial<P3FeatureFlags> | null,
  options?: { userId?: string; env?: Record<string, string | undefined> },
): boolean {
  return resolveP3FeatureFlags(overrides, options)[flag];
}
