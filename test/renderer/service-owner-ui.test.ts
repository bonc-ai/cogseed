import { beforeAll, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const root = resolve(__dirname, '../..');
const rendererEntry = join(root, 'src/renderer-next/dist/index.html');

beforeAll(() => {
  if (!existsSync(rendererEntry)) {
    execFileSync(process.execPath, ['scripts/build-bot-renderer.cjs'], { cwd: root, timeout: 120_000 });
  }
}, 130_000);

it.skipIf(process.platform === 'win32')('React external agent catalog validates pairing, owner scope and signed receipts on the production page', () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/service-owner-ui.cjs'), rendererEntry], {
    cwd: root, env, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.error || ''}\n${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.stdout).toContain('Service owner UI passed');
}, 50_000);
