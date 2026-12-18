import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const requireCjs = createRequire(import.meta.url);

it('keeps original feature names while scoping automation to the selected assistant on the real renderer', () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/assistant-shell-navigation.cjs')], {
    env, encoding: 'utf8', timeout: 45000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  expect(JSON.parse(result.stdout.trim().split('\n').pop()!)).toMatchObject({ failures: [], writes: [] });
}, 55000);
