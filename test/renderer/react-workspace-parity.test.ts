import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('creates a template workspace and opens scoped tasks, artifacts, assets and the assistant composer', () => {
  const rendererEntry = join(__dirname, '../../src/renderer-next/dist/index.html');
  expect(existsSync(rendererEntry), 'Build the production renderer before running its Electron fixture').toBe(true);
  const requireCjs = createRequire(import.meta.url);
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-workspace-parity.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 35_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(result.stdout).toContain('workspace parity passed');
}, 40_000);
