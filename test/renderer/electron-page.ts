import assert from 'node:assert/strict';
import type { SpawnSyncReturns } from 'node:child_process';
import { checkExit } from '../../scripts/test-env/test-child.cjs';
import type { source } from '../helpers/fixture-source.cjs';

export function readPageResult(result: SpawnSyncReturns<string>, expected: ReturnType<typeof source>, count: number, required: string[]) {
  const { status, signal, error, stdout, stderr } = result;
  checkExit({ code: status, signal, error }, `${stdout}\n${stderr}`);
  const line = stdout?.trim().split('\n').pop();
  assert.ok(line, 'missing page result');
  const report = JSON.parse(line);
  assert.deepEqual(report.source, expected, 'unexpected page source');
  assert.deepEqual(report.uncaughtErrors, [], 'uncaught page exceptions');
  assert.deepEqual(report.failures, []);
  const names = report.checks.map(check => check.ok === true && check.name);
  assert.ok(names.every(name => typeof name === 'string' && name.length), 'failed or unnamed check');
  assert.equal(names.length, count, 'unexpected check count');
  assert.equal(new Set(names).size, count, 'duplicate checks');
  for (const name of required) assert.ok(names.includes(name), 'missing page check: ' + name);
  return report;
}
