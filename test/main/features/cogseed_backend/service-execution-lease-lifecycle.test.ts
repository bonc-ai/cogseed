/** Deterministic retention contract; no GC/finalizer timing or production test API. */
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const uid = 'service-lease-lifecycle-user';
let root: string | undefined, previous: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await drainMainRuntimeForTest(uid);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

it('release removes the live guard graph while preserving same-call tombstone and original-owner idempotency', async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-lease-lifecycle-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const feature = await import('../../../../src/main/features/a2a/service-execution-context');
  const task = { taskId: 'cogseed-task-lifecycle', requestId: 'req-service-lifecycle',
    sessionId: 'cogseed-session-agent-lifecycle', runtimeSessionId: 'mruntime-lifecycle',
    executionId: 'cogseed-exec-lifecycle', conversationId: 'a2a-svc-' + 'd'.repeat(40) } as any;
  const key = JSON.stringify([uid, task.requestId]);
  const tuple = JSON.stringify([uid, task.taskId, task.sessionId, task.runtimeSessionId, task.requestId, task.executionId]);
  let owner: Map<unknown, unknown> | undefined;
  const originalSet = Map.prototype.set;
  // Observe only registration of this exact tuple, then restore Map before
  // release. This inspects retention deterministically without forcing GC or
  // exporting private lease state from production.
  const observe = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k, value) {
    if (k === key && value?.tuple === tuple) owner = this;
    return originalSet.call(this, k, value);
  });
  let release: () => void;
  try { release = feature.bindServiceExecutionRunLease(uid, task, () => {}); }
  finally { observe.mockRestore(); }
  expect(owner).toBeTruthy();
  const active = owner!.get(key) as Record<string, unknown>;
  expect(Object.values(active).some(value => typeof value === 'function')).toBe(true);
  feature.assertServiceExecutionRunLease(uid, task);
  release!();
  const tombstone = owner!.get(key) as Record<string, unknown>;
  expect(tombstone).not.toBe(active);
  expect(tombstone).toEqual({ tuple, released: true });
  expect(Object.values(tombstone).every(value => typeof value === 'string' || typeof value === 'boolean')).toBe(true);
  expect(() => feature.assertServiceExecutionRunLease(uid, task)).toThrow('original_lease_unavailable');
  expect(() => feature.bindServiceExecutionRunLease(uid, task, () => {})).toThrow('lease_already_bound');
  release!();
  expect(owner!.get(key)).toBe(tombstone);
});
