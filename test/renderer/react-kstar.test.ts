import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

const refreshOnly = process.env.COGSEED_VERIFY_KSTAR_REFRESH_ONLY === '1';
it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')(
  refreshOnly ? 'refreshes the KSTAR review page with its own accessible label'
    : 'opens the current BOT KSTAR review workbench and persists envelope confirmation', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-kstar.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  const report = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop()!);
  expect(report.failed).toEqual([]);
  if (refreshOnly) expect(report.passes).toContain('KSTAR review refresh reads the review owner');
  else expect(report.passes.length).toBeGreaterThan(10);
}, 55_000);
