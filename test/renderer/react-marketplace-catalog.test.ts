import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('runs the Hub catalog lifecycle and My/Installed views in Connections', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-marketplace-catalog.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(result.stdout).toContain('"failed":[]');
}, 100_000);

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('gates quality and security install overrides behind an explicit confirm', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-marketplace-catalog.cjs'), rendererEntry, 'override'], {
    env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(result.stdout).toContain('"failed":[]');
}, 100_000);

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('rechecks a blocked Skill contribution with its existing staging token', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-marketplace-catalog.cjs'), rendererEntry, 'recheck'], {
    env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(result.stdout).toContain('"failed":[]');
}, 100_000);

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('fills the structured security declaration and shows agent admission blocking details', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-marketplace-catalog.cjs'), rendererEntry, 'security'], {
    env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(result.stdout).toContain('"failed":[]');
}, 100_000);
