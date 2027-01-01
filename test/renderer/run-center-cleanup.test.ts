// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { afterEach, expect, it, vi } from 'vitest';
import { isTaskArchivable, isTaskPurgeable, processTaskSelection } from '../../src/renderer-next/src/components/runCenterCleanup';
import { optionalRunCenterRead, reportRunCenterIssue } from '../../src/renderer-next/src/api/runCenterLog';
import { purgeArchivedRunCenterTasks, readRunCenterBoard } from '../../src/renderer-next/src/api/runCenter';

const current = () => true;
const ids = Array.from({ length: 1001 }, (_, i) => 'task-' + i);
afterEach(() => { vi.unstubAllGlobals(); });

it('requires a host grant even on the archived tab and refuses stale protected grants', async () => {
  const row = { taskId: 'a', status: 'cancelled', column: 'archived', title: 'A', sourceKind: 'agent', updatedAt: 'today' };
  const invoke = vi.fn().mockResolvedValueOnce({ tasks: [row, { ...row, taskId: 'b', actions: { purge: true } }] })
    .mockResolvedValueOnce({ purgedTaskIds: [] });
  vi.stubGlobal('window', { cogseed: { invoke } });
  const [legacy, granted] = (await readRunCenterBoard()).tasks;
  expect(isTaskPurgeable(legacy)).toBe(false);
  expect(isTaskPurgeable(granted)).toBe(true);
  expect(isTaskPurgeable({ ...granted, reviewStatus: 'waiting_confirmation' })).toBe(false);
  expect(isTaskPurgeable({ ...granted, resultDeliveryState: 'pending-recovery' })).toBe(false);
  expect(isTaskArchivable({ actions: { archive: true, archiveBatch: false } })).toBe(false);
  await expect(purgeArchivedRunCenterTasks(['b'])).rejects.toThrow('invalid envelope');
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('deduplicates before splitting at 500 and separates failures from retained items', async () => {
  const execute = vi.fn(async (batch: string[]) => ({
    changed: batch.slice(0, -1), failed: batch.length === 1 ? batch : [],
    changedCount: batch.length - 1, skippedCount: batch.length === 1 ? 0 : 1,
  }));
  const result = await processTaskSelection([...ids, ids[42]], execute, current);
  expect(execute.mock.calls.map(([batch]) => batch.length)).toEqual([500, 500, 1]);
  expect(execute.mock.calls.flatMap(([batch]) => batch)).toEqual(ids);
  expect(result).toMatchObject({ failed: 1, skipped: 2, unconfirmed: 0 });
  expect(result?.changed.size).toBe(998);
});

it('never replays or continues past a lost receipt, and distinguishes unsent work', async () => {
  const execute = vi.fn().mockResolvedValueOnce({ changed: ids.slice(0, 500), failed: [] })
    .mockRejectedValueOnce(new Error('lost response'));
  const result = await processTaskSelection(ids, execute, current);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(result?.cause).toMatchObject({ message: 'lost response' });
  expect(result?.changed).toEqual(new Set(ids.slice(0, 500)));
  expect(result?.unknown).toEqual(new Set(ids.slice(500, 1000)));
  expect(result).toMatchObject({ failed: 0, skipped: 1, unconfirmed: 500, issue: 'request' });
});

it('deduplicates identical receipts and isolates overlapping or unreported IDs', async () => {
  const result = await processTaskSelection(['a', 'b', 'c', 'd', 'e'], async () => ({
    changed: ['a', 'a', 'b'], failed: ['b', 'c', 'c'], retained: ['d'],
  }), current);
  expect(result?.changed).toEqual(new Set(['a']));
  expect(result?.unknown).toEqual(new Set(['b', 'e']));
  expect(result).toMatchObject({ failed: 1, skipped: 1, issue: 'receipt' });
});

it.each([
  { changed: ['task-0', 'foreign'], failed: [] },
  { changed: ['task-0'], failed: [], changedCount: 2, skippedCount: 498 },
  { changed: ['task-0'], failed: [], changedCount: 1, skippedCount: 1 },
])('preserves valid IDs but stops on inconsistent receipts %j', async receipt => {
  const execute = vi.fn().mockResolvedValue(receipt);
  const result = await processTaskSelection(ids, execute, current);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(result?.changed).toEqual(new Set(['task-0']));
  expect(result).toMatchObject({ failed: 0, unconfirmed: 499, skipped: 501, issue: 'receipt' });
});

it('discards cross-account responses before dispatching another batch', async () => {
  let alive = true;
  const execute = vi.fn(async (batch: string[]) => {
    alive = false;
    return { changed: batch, failed: [] };
  });
  expect(await processTaskSelection(ids, execute, () => alive)).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(['synchronous throw', 'rejection'])('keeps optional reads usable and diagnostics private on log %s', async failure => {
  const invoke = vi.fn(() => {
    const offline = new Error('log transport unavailable');
    if (failure === 'synchronous throw') throw offline;
    return Promise.reject(offline);
  });
  vi.stubGlobal('window', { cogseed: { invoke } });
  const error = new TypeError('private document title /local/workspace/private.txt');
  await expect(optionalRunCenterRead('bots', Promise.reject(error))).resolves.toBeNull();
  await expect(optionalRunCenterRead('nodes', Promise.resolve([]))).resolves.toEqual([]);
  expect(() => reportRunCenterIssue('purge-receipt', error, 3)).not.toThrow();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[0]).toMatchObject(['log.record', { level: 'warn', data: [{ source: 'bots', reason: 'type' }] }]);
  expect(invoke.mock.calls[1]).toMatchObject(['log.record', {
    level: 'error', data: [{ source: 'purge-receipt', reason: 'inconsistent', count: 3 }],
  }]);
  expect(JSON.stringify(invoke.mock.calls)).not.toContain('private');
});
