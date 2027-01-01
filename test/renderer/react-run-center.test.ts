import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1' || process.env.COGSEED_VERIFY_REACT_RUN_CENTER === '1')(
  'shows translated real runs with usable narrow details, recent history and a full queue',
  () => {
    expect(existsSync(rendererEntry), 'Build the React renderer before opening Electron').toBe(true);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const stock = resolve(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
    const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
    const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-run-center.cjs'), rendererEntry], {
      env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
    });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  }, 25_000,
);
