import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('links, routes, confirms and unbinds IM using offline adapters', () => {
  const requireCjs = createRequire(import.meta.url);
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const profile = mkdtempSync(join(tmpdir(), 'cogseed-im-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-messaging.cjs'),
      resolve(__dirname, '../../src/renderer-next/dist/index.html'), profile], {
      env, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('IM desktop passed');
  } finally { rmSync(profile, { recursive: true, force: true, maxRetries: 4 }); }
}, 50_000);
