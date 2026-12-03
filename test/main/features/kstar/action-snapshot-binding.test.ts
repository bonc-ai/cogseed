/** Real disk records and host identities; no binding-store mock. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KstarForecastEnvelope } from '../../../../src/main/features/cogseed_runtime/kernel/kstar-forecast';

const USER = 'snapshot-binding-user';
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-binding-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.resetModules();
});
afterEach(async () => { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); });

const envelope: KstarForecastEnvelope = {
  schemaVersion: 1, knowledge: { basis: 'not_applicable', refs: [] },
  actions: [{ sequence: 0, action: 'read report', expectedResult: 'all requirements met',
    expectedTools: ['read_file'], expectedActors: [], acceptanceSignals: ['prose says success'] }],
};

async function fixture() {
  const { createCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { startOrdinaryInstance } = await import('../../../../src/main/features/kstar/execution-instance-service');
  const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
  const store = await import('../../../../src/main/features/kstar/episode-store');
  const { task } = await createCogSeedTask(USER, { requestId: 'req-bind', task: 'Read report', executionRoute: 'joint-v1' });
  const instance = await startOrdinaryInstance(USER, { taskId: task.taskId, requestId: task.requestId, route: 'joint-v1' });
  const scope = { taskId: task.taskId, requestId: task.requestId, runtimeSessionId: task.runtimeSessionId,
    expectedInstanceId: instance.instanceId };
  const append = () => snapshots.appendActionSnapshots(USER, scope, envelope);
  return { task, instance, scope, append, snapshots, store };
}

// Import lazily so missing implementation gives an explicit red test while
// all setup and persisted PR records still use their real owners.
const binding = () => import('../../../../src/main/features/kstar/action-snapshot-binding');

describe('host-bound PR snapshot references', () => {
  it('returns the original receipt on replay and keeps every later forecast bindable', async () => {
    const f = await fixture();
    const first = await f.append();
    const bytes = await fs.readFile(f.snapshots.actionSnapshotPath(USER, f.scope.runtimeSessionId), 'utf8');
    const { bindActionSnapshotsForTask } = await binding();
    const added = await bindActionSnapshotsForTask(USER, f.scope);
    expect(added).toEqual([{ status: 'added', record: expect.objectContaining({
      schemaVersion: 1, ownerId: USER, taskId: f.task.taskId, requestId: f.task.requestId,
      runtimeSessionId: f.task.runtimeSessionId, runId: f.instance.runId, instanceId: f.instance.instanceId,
      snapshotIds: [first[0].id], recordedAt: expect.any(String),
    }) }]);
    const replay = await bindActionSnapshotsForTask(USER, f.scope);
    expect(replay).toEqual([{ status: 'existing', record: added[0].record }]);
    expect(await fs.readFile(f.snapshots.actionSnapshotPath(USER, f.scope.runtimeSessionId), 'utf8')).toBe(bytes);
    const later = await f.append();
    const all = await bindActionSnapshotsForTask(USER, f.scope);
    expect(all.map(row => row.status)).toEqual(['existing', 'added']);
    expect(all.map(row => row.record.snapshotIds)).toEqual([[first[0].id], [later[0].id]]);
    expect(new Set(all.map(row => row.record.id)).size).toBe(2);
  });

  it('serializes concurrent replay without generating conflicting recordedAt receipts', async () => {
    const f = await fixture(); await f.append();
    const { bindActionSnapshotsForTask } = await binding();
    const [one, two] = await Promise.all([
      bindActionSnapshotsForTask(USER, f.scope), bindActionSnapshotsForTask(USER, f.scope),
    ]);
    expect(one[0].record).toEqual(two[0].record);
    expect([one[0].status, two[0].status].sort()).toEqual(['added', 'existing']);
  });

  it.each(['requestId', 'runtimeSessionId', 'expectedInstanceId'] as const)('rejects a foreign %s', async field => {
    const f = await fixture(); await f.append();
    const { bindActionSnapshotsForTask } = await binding();
    await expect(bindActionSnapshotsForTask(USER, { ...f.scope, [field]: 'foreign' })).rejects.toThrow(/scope|instance|binding/i);
    expect(await f.store.listKstarJsonRecords(USER, 'action-snapshot-bindings')).toEqual([]);
  });

  it('rejects another owner and a task/run mismatch in the active host instance', async () => {
    const f = await fixture(); await f.append();
    const { bindActionSnapshotsForTask } = await binding();
    await expect(bindActionSnapshotsForTask('other-owner', f.scope)).rejects.toThrow();
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const file = kstarRecordPath(USER, 'execution-instances', f.instance.instanceId);
    const original = JSON.parse(await fs.readFile(file, 'utf8'));
    for (const patch of [{ taskId: 'foreign-task' }, { runId: 'foreign-run' }]) {
      await fs.writeFile(file, JSON.stringify({ ...original, instance: { ...original.instance, ...patch } }));
      await expect(bindActionSnapshotsForTask(USER, f.scope)).rejects.toThrow();
    }
    expect(await f.store.listKstarJsonRecords(USER, 'action-snapshot-bindings')).toEqual([]);
  });

  it('cannot bind absent snapshots, snapshots of another owner, request or session, or malformed records', async () => {
    const f = await fixture();
    const { bindActionSnapshotsForTask } = await binding();
    expect(await bindActionSnapshotsForTask(USER, f.scope)).toEqual([]);
    await f.snapshots.appendActionSnapshots('other-owner', f.scope, envelope);
    expect(await bindActionSnapshotsForTask(USER, f.scope)).toEqual([]);
    const [snapshot] = await f.append();
    const file = f.snapshots.actionSnapshotPath(USER, f.scope.runtimeSessionId);
    for (const row of [
      { ...snapshot, instance: { ...snapshot.instance, requestId: 'foreign' } },
      { ...snapshot, instance: { ...snapshot.instance, runtimeSessionId: 'foreign' } },
      { schemaVersion: 1, id: snapshot.id, seq: 0 },
    ]) {
      await fs.writeFile(file, JSON.stringify(row) + '\n');
      expect(await bindActionSnapshotsForTask(USER, f.scope)).toEqual([]);
    }
    expect(await f.store.listKstarJsonRecords(USER, 'action-snapshot-bindings')).toEqual([]);
  });

  it('hashes opaque snapshot ids, rejects conflicting scope for an existing id', async () => {
    const f = await fixture();
    const [snapshot] = await f.append();
    const opaqueId = '../forecast:opaque/身份';
    await fs.writeFile(f.snapshots.actionSnapshotPath(USER, f.scope.runtimeSessionId), JSON.stringify({ ...snapshot, id: opaqueId }) + '\n');
    const { bindActionSnapshotsForTask } = await binding();
    const [first] = await bindActionSnapshotsForTask(USER, f.scope);
    expect(first.record.id).toMatch(/^asb-[a-f0-9]{64}$/);
    expect(first.record.snapshotIds).toEqual([opaqueId]);
    const { activateExecutionInstance } = await import('../../../../src/main/features/kstar/execution-instance-store');
    const next = { ...f.instance, instanceId: 'superseded-instance', taskRevision: 'next' };
    await activateExecutionInstance(USER, { instance: next, expectedActiveInstanceId: f.instance.instanceId });
    await expect(bindActionSnapshotsForTask(USER, { ...f.scope, expectedInstanceId: next.instanceId })).rejects.toThrow(/conflict/i);
    const records = await f.store.listKstarJsonRecords(USER, 'action-snapshot-bindings');
    expect(records).toEqual([first.record]);
  });

  it('rejects owner-corrupt receipts rather than overwriting them', async () => {
    const f = await fixture(); await f.append();
    const { bindActionSnapshotsForTask } = await binding();
    const [first] = await bindActionSnapshotsForTask(USER, f.scope);
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const file = kstarRecordPath(USER, 'action-snapshot-bindings', first.record.id);
    const foreign = JSON.stringify({ ...first.record, ownerId: 'foreign-owner' });
    await fs.writeFile(file, foreign);
    await expect(bindActionSnapshotsForTask(USER, f.scope)).rejects.toThrow(/owner/i);
    expect(await fs.readFile(file, 'utf8')).toBe(foreign);
  });
});
