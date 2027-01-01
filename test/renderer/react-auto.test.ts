import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

const desktop = it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1');
function launch(...args: string[]) {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env, TZ: 'Asia/Shanghai' };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-auto.cjs'), rendererEntry, ...args], {
    env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  return result.stdout;
}

desktop('reads schedules and receipts, creates a paused plan and isolates late responses', () => {
  const report = JSON.parse(launch().trim().split('\n').filter(Boolean).pop()!);
  expect(report.failed).toEqual([]);
  expect(report.passes.length).toBeGreaterThan(6);
}, 70_000);

desktop('prefills Hub task templates and gates fill-ins and one-time dates', () => {
  const report = JSON.parse(launch('', 'template').trim().split('\n').filter(Boolean).pop()!);
  expect(report.failed).toEqual([]);
  expect(report.passes.length).toBeGreaterThan(6);
}, 70_000);

desktop('dispatches trial and catchup from one plan and never dispatches either twice after restart', () => {
  const profile = mkdtempSync(join(tmpdir(), 'cogseed-routine-restart-'));
  try {
    const receipt = (stage: string) => JSON.parse(launch(profile, stage).split('\n').find(line => line.startsWith('{"stage"'))!);
    const first = receipt('dispatch');
    expect(first).toMatchObject({ stage: 'dispatch', calls: 2 });
    expect(first.roots).toHaveLength(2);
    expect(receipt('restore')).toEqual({ stage: 'restore', roots: first.roots, calls: 0 });
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}, 130_000);
