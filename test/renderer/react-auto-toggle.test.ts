import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('toggles routines through the original owner and only reports owner readback', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env, TZ: 'Asia/Shanghai' };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-auto-toggle.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  const report = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop()!);
  expect(report.failed).toEqual([]);
  expect(report.passes.length).toBeGreaterThan(6);
}, 70_000);
