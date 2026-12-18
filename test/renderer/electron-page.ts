import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkExit, checkLaunch } from '../../scripts/test-env/test-child.cjs';
import { source } from '../helpers/fixture-source.cjs';

const requireCjs = createRequire(import.meta.url);

export function readPageResult(result: SpawnSyncReturns<string>, expected: ReturnType<typeof source>, count: number, required: string[]) {
  const { status, signal, error, stdout, stderr } = result;
  checkExit({ code: status, signal, error }, `${stdout}\n${stderr}`);
  const line = stdout?.trim().split('\n').pop();
  assert.ok(line, 'missing page result');
  const report = JSON.parse(line);
  assert.deepEqual(report.source, expected, 'unexpected page source');
  assert.deepEqual(report.uncaughtErrors, [], 'uncaught page exceptions');
  assert.deepEqual(report.failures, []);
  const names = expected.fixture.real.endsWith('task-learning-boundary-page.cjs')
    ? report.keyboard
    : report.checks.map(check => check.ok === true && check.name);
  assert.ok(names.every(name => typeof name === 'string' && name.length), 'failed or unnamed check');
  assert.equal(names.length, count, 'unexpected check count');
  assert.equal(new Set(names).size, count, 'duplicate checks');
  for (const name of required) assert.ok(names.includes(name), 'missing page check: ' + name);
  return report;
}

export function runPage(repo: string, name: string, count: number, required: string[], timeout = 60_000) {
  const entry = join(repo, 'test/renderer/fixtures', name + '.cjs');
  checkLaunch(repo, entry);
  const expected = source(repo, entry, join(repo, 'src/renderer/index.html'));
  const env = { ...process.env, COGSEED_FIXTURE_ROOT: repo };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [entry], { cwd: repo, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  return readPageResult(result, expected, count, required);
}
