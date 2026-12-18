import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

const desktop = it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1');
function launch(...args: string[]) {
  expect(existsSync(rendererEntry)).toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-desktop-shell.cjs'), rendererEntry, ...args], {
    env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || ''}`).toBe(0);
  return result.stdout;
}

desktop('fits the settings, cognition and run center modules into the desktop shell', () => {
  launch();
}, 35_000);

desktop('restores all three appearance choices after quitting Electron', () => {
  const profile = mkdtempSync(join(tmpdir(), 'cogseed-theme-restart-'));
  try {
    for (const [expected, system, next, effective] of [
      ['system', 'light', 'light', 'light'],
      ['light', 'dark', 'dark', 'dark'],
      ['dark', 'light', 'system', 'light'],
      ['system', 'dark', '', 'light'],
    ]) {
      const output = launch(profile, expected, system, next);
      const receipt = JSON.parse(output.trim().split('\n').find(line => line.startsWith('{"expected"'))!);
      expect(receipt).toEqual({ expected, system, selected: next || 'system', effective });
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}, 125_000);
