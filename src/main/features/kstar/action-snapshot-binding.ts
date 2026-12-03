/**
 * Host references to the PR's persisted action snapshots, never a second forecast.
 *
 * The event is only a wake-up: identities come from the durable task, the
 * current active execution instance and the snapshot file in this user's KSTAR
 * store. One immutable receipt per snapshot allows every forecast in a run to
 * be referenced, with stable replay and conflicts on rebinding. Opaque snapshot
 * ids are hashed for paths. No prose becomes acceptance or observed evidence.
 */
import { createHash } from 'node:crypto';

import { fileEditLock } from '../../util/locks';
import { readCogSeedTask } from '../cogseed_backend/task-store';
import { listActionSnapshots, type KstarActionSnapshot } from './action-snapshot';
import { readKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { activeInstanceRecordId, readActiveExecutionInstance, ACTIVE_INSTANCE_COLLECTION } from './execution-instance-store';
import { executionRunIdForRequest } from './execution-instance-service';
import { kstarRecordPath } from './paths';
import type { KstarJsonRecord } from './types';

export const ACTION_SNAPSHOT_BINDING_COLLECTION = 'action-snapshot-bindings';

export interface ActionSnapshotBinding extends KstarJsonRecord {
  schemaVersion: 1;
  id: string;
  ownerId: string;
  taskId: string;
  requestId: string;
  runtimeSessionId: string;
  runId: string;
  instanceId: string;
  snapshotIds: string[];
  recordedAt: string;
}

export interface BindActionSnapshotsInput {
  taskId: string;
  requestId: string;
  runtimeSessionId: string;
  /** Captured by the host at run startup, never taken from event metadata. */
  expectedInstanceId: string;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** The PR reader deliberately tolerates damaged history; references require a
 * complete persisted snapshot, not just its minimally readable id/sequence. */
function isSnapshot(row: KstarActionSnapshot): boolean {
  return row?.schemaVersion === 1 && typeof row.id === 'string' && row.id.trim().length > 0
    && Number.isSafeInteger(row.seq) && row.seq >= 0
    && typeof row.instance?.requestId === 'string' && typeof row.instance?.runtimeSessionId === 'string'
    && typeof row.frozenAt === 'string' && Number.isFinite(Date.parse(row.frozenAt))
    && strings(row.aHat?.plan) && strings(row.aHat?.expectedTools) && strings(row.aHat?.expectedActors)
    && typeof row.rHat?.summary === 'string' && strings(row.rHat?.acceptanceSignals)
    && !!row.knowledgePin && typeof row.knowledgePin.skillVersionPins === 'object';
}

export async function bindActionSnapshotsForTask(
  userId: string,
  input: BindActionSnapshotsInput,
): Promise<Array<{ status: 'added' | 'existing'; record: ActionSnapshotBinding }>> {
  // Request/session comparisons are exact, including opaque characters. None
  // of these ids is interpolated into a new binding path.
  const task = await readCogSeedTask(userId, input.taskId);
  if (!task || task.ownerId !== userId || task.taskId !== input.taskId
    || task.requestId !== input.requestId || task.runtimeSessionId !== input.runtimeSessionId
    || task.executionRoute !== 'joint-v1'
    || (task.executionKind && task.executionKind !== 'cogseed-native')
    || !input.expectedInstanceId) {
    throw new Error('action snapshot host scope mismatch');
  }
  const runId = executionRunIdForRequest(task.requestId);
  // Share activation's CAS lock so a supersede cannot move the pointer between
  // the authoritative instance read and these durable reference writes.
  const activeLock = kstarRecordPath(userId, ACTIVE_INSTANCE_COLLECTION, activeInstanceRecordId(runId)) + '.cas';
  return fileEditLock(activeLock).runExclusive(async () => {
    const active = await readActiveExecutionInstance(userId, runId, { required: true });
    if (!active || active.instance.taskId !== task.taskId || active.instance.runId !== runId
      || active.instance.instanceId !== input.expectedInstanceId) {
      throw new Error('action snapshot active instance binding mismatch');
    }
    const rows = await listActionSnapshots(userId, task.runtimeSessionId);
    const snapshots = rows.filter(row => isSnapshot(row)
      && row.instance.requestId === task.requestId && row.instance.runtimeSessionId === task.runtimeSessionId);
    const receipts: Array<{ status: 'added' | 'existing'; record: ActionSnapshotBinding }> = [];
    const seen = new Set<string>();
    for (const snapshot of snapshots) {
      // A duplicated identity with another persisted scope is corrupt, not a
      // model hint that may be repaired into this task.
      if (rows.some(row => row.id === snapshot.id && (row.instance?.requestId !== task.requestId
        || row.instance?.runtimeSessionId !== task.runtimeSessionId))) {
        throw new Error('action snapshot identity conflict');
      }
      if (seen.has(snapshot.id)) continue;
      seen.add(snapshot.id);
      const id = `asb-${createHash('sha256').update(snapshot.id).digest('hex')}`;
      const mapping = {
        schemaVersion: 1 as const, id, ownerId: userId, taskId: task.taskId,
        requestId: task.requestId, runtimeSessionId: task.runtimeSessionId,
        runId, instanceId: active.instance.instanceId, snapshotIds: [snapshot.id],
      };
      const receipt = await fileEditLock(kstarRecordPath(userId, ACTION_SNAPSHOT_BINDING_COLLECTION, id) + '.binding')
        .runExclusive(async () => {
          const existing = await readKstarJsonRecord(userId, ACTION_SNAPSHOT_BINDING_COLLECTION, id);
          if (existing) {
            if (Object.entries(mapping).some(([key, value]) => JSON.stringify(existing[key]) !== JSON.stringify(value))
              || typeof existing.recordedAt !== 'string' || !Number.isFinite(Date.parse(existing.recordedAt))) {
              throw new Error('action snapshot binding conflict');
            }
            return { status: 'existing' as const, record: existing as ActionSnapshotBinding };
          }
          const record: ActionSnapshotBinding = { ...mapping, recordedAt: new Date().toISOString() };
          await writeKstarJsonRecord(userId, ACTION_SNAPSHOT_BINDING_COLLECTION, record);
          return { status: 'added' as const, record };
        });
      receipts.push(receipt);
    }
    return receipts;
  });
}
