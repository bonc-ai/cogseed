import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const entry = join(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('preserves production desktop layout and isolates histories across two Electron profiles', async () => {
  expect(existsSync(entry)).toBe(true);
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = promisify(execFile);
  const results = await Promise.allSettled(['first', 'second'].map(async mode => {
    const { stdout } = await run(electron, [join(__dirname, 'fixtures/desktop-dual-client.cjs'), mode, entry], {
      env, encoding: 'utf8', timeout: 28000, killSignal: 'SIGKILL',
    });
    return JSON.parse(stdout.split('\n').reverse().find(line => line.startsWith('{"mode"'))!);
  }));
  const errors = results.flatMap(item => item.status === 'rejected' ? [String(item.reason) + '\n' + (item.reason.stderr || '')] : []);
  expect(errors).toEqual([]);
  const [first, second] = results.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
  expect(first.readHistory && second.readHistory).toBe(true);
  expect(second.images).toEqual(first.images);
  expect(second.composerStyles).toEqual(first.composerStyles);
  // Recorded against the production desktop build at 1280 x 800.
  // Independent checks prevent identical regressions in both profiles from passing.
  const shadow = 'rgba(20, 40, 30, 0.04) 0px 1px 2px 0px, rgba(20, 40, 30, 0.05) 0px 8px 24px 0px';
  expect(first.composerStyles).toEqual({
    card: ['640px', '10px 14px 12px', '6px', '17px', shadow],
    editor: ['48px', '200px', '6px 4px', '15px'],
    recipient: ['28px', '0px 8px', '7px', '13px'],
    menu: ['250px', '250px', '11px', shadow],
  });
  expect(first.images).toEqual({ 'fixture-default': 'squirrel-beret', 'fixture-chosen': 'squirrel-headset' });
  expect(second.sourceCid).not.toEqual(first.sourceCid);
  expect(second.nav).toEqual([]);
  expect(first.nav).toEqual([]);
}, 35000);
