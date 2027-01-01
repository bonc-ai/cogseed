import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1' || process.env.COGSEED_VERIFY_REACT_SETTINGS === '1')('shows the auto-update retry entry and manual security re-check progress in the formal settings page', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-settings-parity.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || ''}`).toBe(0);
  expect(result.stdout).toContain('Settings parity verified');
}, 70_000);
