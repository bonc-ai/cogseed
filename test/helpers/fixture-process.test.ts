import { it, expect } from 'vitest';
import { spawn, type SpawnSyncReturns } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { checkExit, checkLaunch, completion } from '../../scripts/test-env/test-child.cjs';
import { source } from './fixture-source.cjs';
import { readPageResult } from '../renderer/electron-page';

it('distinguishes missing cwd, missing script, launch error, signal and nonzero exit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'process check '));
  try {
    const missing = path.join(root, 'missing');
    expect(() => checkLaunch(missing, __filename)).toThrow(/cwd .*ENOENT/);
    expect(() => checkLaunch(root, missing)).toThrow(/entry .*ENOENT/);
    const failed = await completion(spawn(missing, [__filename], { cwd: root }));
    expect(() => checkExit(failed)).toThrow(/spawn .*ENOENT/);
    const runtime = process.env.COGSEED_TEST_NODE || process.execPath;
    const killed = await completion(spawn(runtime, ['-e', "process.kill(process.pid, 'SIGKILL')"], { cwd: root }));
    expect(() => checkExit(killed)).toThrow(process.platform === 'win32' ? /code=/ : /signal=SIGKILL/);
    expect(() => checkExit({ code: 2, signal: null })).toThrow(/code=2/);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

it('rejects zero exit without a complete clean report for the expected checkout and scenario', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'other checkout '));
  try {
    const entry = path.join(root, 'entry.cjs');
    fs.copyFileSync(__filename, entry);
    const expected = source(__dirname, __filename, __filename);
    const other = source(root, entry, entry);
    const report = { source: expected, uncaughtErrors: [], failures: [], checks: [{ name: 'expected', ok: true }] };
    const parse = (stdout: string) => readPageResult({ status: 0, signal: null, stdout, stderr: '' } as SpawnSyncReturns<string>, expected, 1, ['expected']);
    expect(other.entry.sha256).toBe(expected.entry.sha256);
    expect(() => parse('')).toThrow(/missing page result/);
    expect(() => parse('invalid')).toThrow(SyntaxError);
    expect(() => parse(JSON.stringify({ ...report, source: other }))).toThrow(/unexpected page source/);
    expect(() => parse(JSON.stringify({ ...report, uncaughtErrors: ['unhandled rejection'] }))).toThrow(/uncaught page exceptions/);
    expect(() => parse(JSON.stringify({ ...report, checks: [{ name: 'other', ok: true }] }))).toThrow(/missing page check/);
    expect(() => parse(JSON.stringify({ ...report, checks: [] }))).toThrow(/check count/);
    expect(() => parse(JSON.stringify({ ...report, checks: [{ name: 'expected', ok: false }] }))).toThrow(/failed or unnamed/);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});
