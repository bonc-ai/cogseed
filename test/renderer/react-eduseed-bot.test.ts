import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('opens EduSeed and verifies its read-only role-bound course board through Electron', () => {
  const entry = resolve(__dirname, '../../src/renderer-next/dist/index.html');
  expect(existsSync(entry)).toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-eduseed-bot.cjs'), entry], {
    env, encoding: 'utf8', timeout: 40_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || ''}`).toBe(0);
  expect(result.stdout).toContain('"eduseed":"passed"');
}, 45_000);
