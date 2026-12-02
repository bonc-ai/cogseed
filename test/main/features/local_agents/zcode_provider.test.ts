import { describe, it, expect } from 'vitest';
import {
  resolveZcodeProviderEnv,
  ZCODE_BUILTIN_PROVIDER_ENV,
  ZCODE_PERSONAL_PROVIDER_ENV,
} from '../../../../src/main/features/local_agents/zcode_provider';

/**
 * The resolver exists because the bundled CLI's entrypoint-relative lookup
 * misses the app-bundle layout (see zcode_provider.ts). These cases cover the
 * contracts that keep the pre-flight honest: an explicit pair is trusted only
 * when the files exist, discovery follows the real macOS/Windows layouts, and
 * a missing personal config is reported as "log in once", not as a generic
 * spawn failure.
 */

const MAC_BIN = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
const MAC_BUILTIN = '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json';
const MAC_BUILTIN_NEAR_CLI = '/Applications/ZCode.app/Contents/Resources/glm/provider/zcode-builtin.json';
const MAC_PERSONAL = '/Users/u/.zcode/v2/provider_config.json';

const WIN_BIN = 'C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs';
const WIN_BUILTIN = 'C:\\Program Files\\ZCode\\resources\\config\\provider\\zcode-builtin.json';
const WIN_PERSONAL = 'C:\\Users\\u\\.zcode\\v2\\provider_config.json';

function existing(paths: string[]) {
  const set = new Set(paths);
  return (filePath: string) => set.has(filePath);
}

describe('resolveZcodeProviderEnv', () => {
  it('trusts a complete explicit env pair when both files exist', () => {
    const result = resolveZcodeProviderEnv({
      env: {
        [ZCODE_BUILTIN_PROVIDER_ENV]: '/opt/zcode/zcode-builtin.json',
        [ZCODE_PERSONAL_PROVIDER_ENV]: '/opt/zcode/provider_config.json',
      },
      home: '/Users/u',
      platform: 'darwin',
      exists: existing(['/opt/zcode/zcode-builtin.json', '/opt/zcode/provider_config.json']),
    });
    expect(result.error).toBeUndefined();
    expect(result.env).toEqual({
      [ZCODE_BUILTIN_PROVIDER_ENV]: '/opt/zcode/zcode-builtin.json',
      [ZCODE_PERSONAL_PROVIDER_ENV]: '/opt/zcode/provider_config.json',
    });
  });

  it('reports an explicit pair whose files are gone instead of silently falling back', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: {
        [ZCODE_BUILTIN_PROVIDER_ENV]: '/gone/zcode-builtin.json',
        [ZCODE_PERSONAL_PROVIDER_ENV]: '/gone/provider_config.json',
      },
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_BUILTIN, MAC_PERSONAL]),
    });
    expect(result.env).toEqual({});
    expect(result.error).toContain('/gone/zcode-builtin.json');
    expect(result.error).toContain('/gone/provider_config.json');
  });

  it('rejects a lone explicit variable — the CLI requires the pair together', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: { [ZCODE_BUILTIN_PROVIDER_ENV]: MAC_BUILTIN },
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_BUILTIN, MAC_PERSONAL]),
    });
    expect(result.error).toContain('must be set together');
  });

  it('discovers the macOS bundle layout and the v2 personal config', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: {},
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_BUILTIN, MAC_PERSONAL]),
    });
    expect(result.error).toBeUndefined();
    expect(result.env).toEqual({
      [ZCODE_BUILTIN_PROVIDER_ENV]: MAC_BUILTIN,
      [ZCODE_PERSONAL_PROVIDER_ENV]: MAC_PERSONAL,
    });
  });

  it('prefers a provider file beside the CLI (wrapper layout) over the bundle path', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: {},
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_BUILTIN_NEAR_CLI, MAC_BUILTIN, MAC_PERSONAL]),
    });
    expect(result.env[ZCODE_BUILTIN_PROVIDER_ENV]).toBe(MAC_BUILTIN_NEAR_CLI);
  });

  it('names the personal config gap as an actionable login step', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: {},
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_BUILTIN]),
    });
    expect(result.env).toEqual({});
    expect(result.error).toContain('provider_config.json');
    expect(result.error).toContain('ZCode desktop app');
    expect(result.error).toContain('/Users/u/.zcode/v2/provider_config.json');
  });

  it('lists every searched built-in location when the install is incomplete', () => {
    const result = resolveZcodeProviderEnv({
      binPath: MAC_BIN,
      env: {},
      home: '/Users/u',
      platform: 'darwin',
      exists: existing([MAC_PERSONAL]),
    });
    expect(result.env).toEqual({});
    expect(result.error).toContain(MAC_BUILTIN_NEAR_CLI);
    expect(result.error).toContain(MAC_BUILTIN);
  });

  it('resolves the Windows resources layout with win32 separators', () => {
    const result = resolveZcodeProviderEnv({
      binPath: WIN_BIN,
      env: {},
      home: 'C:\\Users\\u',
      platform: 'win32',
      exists: existing([WIN_BUILTIN, WIN_PERSONAL]),
    });
    expect(result.error).toBeUndefined();
    expect(result.env).toEqual({
      [ZCODE_BUILTIN_PROVIDER_ENV]: WIN_BUILTIN,
      [ZCODE_PERSONAL_PROVIDER_ENV]: WIN_PERSONAL,
    });
  });
});
