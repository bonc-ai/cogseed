import { expect } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkLaunch, checkExit, completion } from '../../../../scripts/test-env/test-child.cjs';
import { source } from '../../../helpers/fixture-source.cjs';

export function startHost(repo: string, name: string, args: string[], receiptDir: string,
  extraEnv: NodeJS.ProcessEnv = {}, sourceRepo = repo) {
  const entry = path.join(repo, 'test/main/features/group_chat/fixtures', name + '.cjs');
  checkLaunch(repo, entry);
  const expected = source(repo, entry, path.join(sourceRepo, 'src/main/features/users.ts'), sourceRepo);
  const receipt = path.join(receiptDir, 'source-' + name + '-' + randomUUID() + '.json');
  const child = spawn(process.env.COGSEED_TEST_NODE || process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv, NODE_ENV: 'test', ELECTRON_RUN_AS_NODE: '1',
      COGSEED_FIXTURE_ROOT: repo, COGSEED_FIXTURE_RECEIPT: receipt, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' },
  });
  let out = '', err = '', exit: { code: number | null, signal: string | null, error?: Error } | undefined;
  child.stdout.on('data', data => out += data);
  child.stderr.on('data', data => err += data);
  const done = completion(child).then(result => { exit = result; });
  function check(allowSuccess = false) {
    if (fs.existsSync(receipt + '.errors')) throw new Error(fs.readFileSync(receipt + '.errors', 'utf8'));
    if (exit) {
      checkExit(exit, out + '\n' + err);
      if (!allowSuccess) throw new Error(`${name} exited without the expected result`);
    }
  }
  function verifySource() {
    const actual = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    assert.deepEqual(actual, expected, 'unexpected fixture source');
    return actual;
  }
  let expectedExit: 'SIGKILL' | number | undefined;
  function expectExit(value: 'SIGKILL' | number) { expectedExit = value; }
  async function stop() {
    if (!exit && child.kill('SIGKILL')) expectedExit = 'SIGKILL';
    await done;
    // Cleanup must continue even if a failure occurred after the final read.
    const errors = receipt + '.errors';
    expect.soft(fs.existsSync(errors) ? fs.readFileSync(errors, 'utf8') : '').toBe('');
    expect.soft(exit?.error).toBeUndefined();
    if (expectedExit === 'SIGKILL') {
      // Node reports a forced child termination on Windows as exit code 1
      // with no signal. Preserve the same killed-process assertion while
      // accepting the platform's process model.
      if (process.platform === 'win32') {
        expect.soft(exit?.signal === null || exit?.signal === 'SIGKILL').toBe(true);
        if (exit?.signal === null) expect.soft(exit?.code).not.toBe(0);
      } else {
        expect.soft(exit?.signal).toBe('SIGKILL');
      }
    } else {
      expect.soft(exit?.signal).toBeNull();
      expect.soft(exit?.code).toBe(expectedExit);
    }
  }
  return { child, done, check, verifySource, expectExit, stop, get exit() { return exit; }, get out() { return out; }, get err() { return err; } };
}
