/**
 * ZCode headless runs need ZCode's own provider-config pair in the child
 * environment, or the bundled CLI refuses to start.
 *
 * `zcode.cjs` resolves its built-in provider config from its entrypoint
 * (verified on 0.17.0, `resolveBundledZCodeBuiltinProviderConfig`):
 *
 *   <dir(entrypoint)>/provider/zcode-builtin.json
 *   <dir(entrypoint)>/../../../../../config/provider/zcode-builtin.json
 *
 * For the bundled CLI at `<App>/Contents/Resources/glm/zcode.cjs` neither
 * exists — the real file ships at `<App>/Contents/Resources/config/provider/`
 * (macOS) / `resources\config\provider\` (Windows), so the second candidate
 * resolves to `/config/provider/...` and the CLI exits immediately with
 * `无法定位 CLI ZCode Built-in Provider Config`. The ZCode desktop app never
 * hits this because it exports the pair to its own children:
 *
 *   ZCODE_BUILTIN_PROVIDER_CONFIG_FILE   ← <bundle>/config/provider/zcode-builtin.json
 *   ZCODE_PERSONAL_PROVIDER_CONFIG_FILE  ← ~/.zcode/v2/provider_config.json
 *
 * The CLI requires BOTH or neither (it throws "必须同时提供" for a lone one),
 * and the personal file is what carries the user's selected provider/model —
 * supplying only the built-in one fails later with "Select a model before
 * sending a message". So an integration that spawns the bundled CLI directly
 * must resolve the pair itself; inheriting the process env is not enough when
 * the host (CogSeed) was launched from Finder/Explorer.
 *
 * An explicit env pair always wins, so a user whose ZCode install lives
 * elsewhere (or a wrapper that sets the pair) can override discovery.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const ZCODE_BUILTIN_PROVIDER_ENV = 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE';
export const ZCODE_PERSONAL_PROVIDER_ENV = 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE';

export interface ZcodeProviderResolution {
  /** The env pair to merge into the child process (empty when unresolved). */
  env: Record<string, string>;
  builtin?: string;
  personal?: string;
  /** Human-readable, actionable failure; absent when both files resolved. */
  error?: string;
}

export interface ResolveZcodeProviderOptions {
  /** Detected `zcode.cjs` path; discovery is relative to its directory. */
  binPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Injectable for tests; defaults to `fs.existsSync`. */
  exists?: (filePath: string) => boolean;
}

function defaultExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/**
 * Resolve the provider-config pair for one ZCode headless spawn.
 *
 * Precedence:
 *   1. Both `ZCODE_*_PROVIDER_CONFIG_FILE` variables set → use as-is (and
 *      verify the files exist; an explicit setting that points at nothing is
 *      a configuration error, not a reason to silently fall back).
 *   2. `<dir(binPath)>/provider/zcode-builtin.json` — the CLI's own first
 *      choice (a wrapper may place it there).
 *   3. `<dir(binPath)>/../config/provider/zcode-builtin.json` — the app
 *      bundle layout.
 *   4. Personal config: `~/.zcode/v2/provider_config.json`, then the legacy
 *      `~/.zcode/provider_config.json`.
 */
export function resolveZcodeProviderEnv(options: ResolveZcodeProviderOptions = {}): ZcodeProviderResolution {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const exists = options.exists ?? defaultExists;

  const explicitBuiltin = String(env[ZCODE_BUILTIN_PROVIDER_ENV] || '').trim();
  const explicitPersonal = String(env[ZCODE_PERSONAL_PROVIDER_ENV] || '').trim();

  if (explicitBuiltin || explicitPersonal) {
    if (!explicitBuiltin || !explicitPersonal) {
      return {
        env: {},
        error: `${ZCODE_BUILTIN_PROVIDER_ENV} and ${ZCODE_PERSONAL_PROVIDER_ENV} must be set together (ZCode CLI contract)`,
      };
    }
    const missing = [explicitBuiltin, explicitPersonal].filter((filePath) => !exists(filePath));
    if (missing.length) {
      return { env: {}, error: `ZCode provider config files named by the environment do not exist: ${missing.join(', ')}` };
    }
    return {
      env: { [ZCODE_BUILTIN_PROVIDER_ENV]: explicitBuiltin, [ZCODE_PERSONAL_PROVIDER_ENV]: explicitPersonal },
      builtin: explicitBuiltin,
      personal: explicitPersonal,
    };
  }

  const binDir = (() => {
    if (!options.binPath) return '';
    // A symlinked entrypoint (e.g. `COGSEED_ZCODE_PATH=/usr/local/bin/zcode`)
    // still points into the bundle — resolve it so discovery sees the real
    // `<bundle>/glm/zcode.cjs` layout instead of the symlink's own directory.
    let resolved = options.binPath;
    try {
      resolved = fs.realpathSync(options.binPath);
    } catch { /* not a real path (tests / stale env) — use it as given */ }
    return pathApi.dirname(resolved);
  })();
  const builtinCandidates = binDir
    ? [
        pathApi.join(binDir, 'provider', 'zcode-builtin.json'),
        pathApi.join(binDir, '..', 'config', 'provider', 'zcode-builtin.json'),
      ]
    : [];
  const personalCandidates = [
    pathApi.join(home, '.zcode', 'v2', 'provider_config.json'),
    pathApi.join(home, '.zcode', 'provider_config.json'),
  ];

  const builtin = builtinCandidates.find(exists);
  const personal = personalCandidates.find(exists);

  if (!builtin) {
    return {
      env: {},
      ...(personal ? { personal } : {}),
      error: `Cannot find the ZCode built-in provider config (zcode-builtin.json). Looked in: ${
        builtinCandidates.length ? builtinCandidates.join(', ') : '(no CLI path was supplied)'
      }. Verify the ZCode install, or set ${ZCODE_BUILTIN_PROVIDER_ENV} and ${ZCODE_PERSONAL_PROVIDER_ENV}.`,
    };
  }
  if (!personal) {
    return {
      env: {},
      builtin,
      error: `Cannot find the ZCode personal provider config (provider_config.json). Looked in: ${personalCandidates.join(
        ', ',
      )}. Launch the ZCode desktop app once and finish sign-in/model selection, or set ${ZCODE_PERSONAL_PROVIDER_ENV}.`,
    };
  }

  return {
    env: { [ZCODE_BUILTIN_PROVIDER_ENV]: builtin, [ZCODE_PERSONAL_PROVIDER_ENV]: personal },
    builtin,
    personal,
  };
}
