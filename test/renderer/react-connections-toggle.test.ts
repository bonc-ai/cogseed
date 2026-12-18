import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1')('checks a second Electron node, then toggles connectors and skills through their original writers', async () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const shared = mkdtempSync(join(tmpdir(), 'cogseed-pair-check-'));
  const launch = async (role: string) => {
    const { stdout } = await promisify(execFile)(electron,
      [resolve(__dirname, 'fixtures/react-connections-toggle.cjs'), rendererEntry, shared, role], {
        env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
      });
    return JSON.parse(stdout.trim().split('\n').filter(Boolean).pop()!);
  };
  try {
    const results = await Promise.allSettled([
      launch('peer'),
      launch('caller').finally(() => writeFileSync(join(shared, 'done'), 'done')),
    ]);
    const errors = results.flatMap(item => item.status === 'rejected'
      ? [String(item.reason) + '\n' + item.reason.stdout + '\n' + item.reason.stderr] : []);
    expect(errors).toEqual([]);
    const [peer, caller] = results.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
    expect(peer).toMatchObject({ served: true, savedNodes: 0 });
    expect(caller.failed).toEqual([]);
    expect(caller.passes.length).toBeGreaterThan(5);
    expect(caller.passes).toContain('handshake is not execution authority');
  } finally {
    rmSync(shared, { recursive: true, force: true });
  }
}, 70_000);
