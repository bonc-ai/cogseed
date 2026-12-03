/**
 * Execution-instance authority (P2).
 *
 * One run pins exactly one active instance; a replan/target/binding change
 * creates a NEW instance and switches the active pointer with CAS. Earlier
 * instances stay on disk as history (read-only), so late evidence keeps its
 * instance instead of finishing the newer target (FK-13).
 *
 * Storage split matches the data-domain rules:
 * - instance bodies are KSTAR cloud records (`execution-instances`), append-only
 *   in the idempotent sense: the same body replays, a different body conflicts;
 * - the active pointer per run is a small KSTAR record (`execution-active`)
 *   rewritten under a file lock with an expected-previous check.
 *
 * Feature functions take userId first. No model calls, no timers.
 */

import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { isOpaqueIdentity, validateExecutionInstance, type ExecutionInstance } from './execution-contract';
import { readKstarJsonRecord, replaceKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { kstarRecordPath } from './paths';
import { KSTAR_SCHEMA_VERSION, type KstarJsonRecord } from './types';

const log = createLogger('kstar.execution-instance');

export const INSTANCE_COLLECTION = 'execution-instances';
export const ACTIVE_INSTANCE_COLLECTION = 'execution-active';
const MAX_HISTORY = 32;

export interface ExecutionInstanceRecord extends KstarJsonRecord {
  schemaVersion: typeof KSTAR_SCHEMA_VERSION;
  /** Same as the instance id; kept top-level for the shared record validator. */
  id: string;
  instance: ExecutionInstance;
  recordedAt: string;
}

export interface ActiveInstanceRecord extends KstarJsonRecord {
  schemaVersion: typeof KSTAR_SCHEMA_VERSION;
  id: string;
  runId: string;
  instanceId: string;
  taskRevision: string;
  activatedAt: string;
  previousInstanceId?: string;
  /** Bounded newest-first history of activated instance ids for this run. */
  history: string[];
}

export function activeInstanceRecordId(runId: unknown): string {
  if (!isOpaqueIdentity(runId)) throw new Error('invalid execution run id');
  return `active-${runId}`;
}

export interface ActivateInstanceInput {
  instance: ExecutionInstance;
  /**
   * The active instance the caller believes it is replacing. Required for a
   * supersede: a stale caller must get a conflict, not silently move the run's
   * target under evidence it never saw.
   */
  expectedActiveInstanceId?: string | null;
  activatedAt?: string;
}

export interface ActivateInstanceResult {
  status: 'activated' | 'existing' | 'conflict';
  active: ActiveInstanceRecord;
  detail?: string;
}

/**
 * Persist an instance and (optionally) make it the run's active one.
 *
 * A first activation has no expected predecessor. A supersede must name the
 * current active instance; anything else is a CAS conflict.
 */
export async function activateExecutionInstance(
  userId: string,
  input: ActivateInstanceInput,
): Promise<ActivateInstanceResult> {
  const parsed = validateExecutionInstance(input?.instance);
  if (parsed.ok === false) {
    throw new Error(`invalid execution instance: ${parsed.code}`);
  }
  const instance = parsed.value;
  const activatedAt = input.activatedAt || new Date().toISOString();
  if (Number.isNaN(Date.parse(activatedAt))) throw new Error('invalid instance activation time');
  const record: ExecutionInstanceRecord = {
    schemaVersion: KSTAR_SCHEMA_VERSION,
    ownerId: userId,
    id: instance.instanceId,
    instance,
    recordedAt: activatedAt,
  };
  // Instance bodies are immutable: an existing record with the same body is a
  // replay (its `recordedAt` stays as first written), a different body conflicts.
  const stored = await readKstarJsonRecord(userId, INSTANCE_COLLECTION, instance.instanceId)
    .catch(() => null);
  if (stored) {
    const storedInstance = (stored as ExecutionInstanceRecord).instance;
    if (JSON.stringify(storedInstance) !== JSON.stringify(instance)) {
      throw new Error('kstar execution instance conflict');
    }
  } else {
    await writeKstarJsonRecord(userId, INSTANCE_COLLECTION, record);
  }

  const pointerId = activeInstanceRecordId(instance.runId);
  // An early read lets a concurrent caller observe the same stale pointer; the
  // authoritative comparison happens again INSIDE the CAS lock below. Only
  // writing under a lock (while comparing outside) let two supersedes both
  // report `activated` (independent acceptance defect KACC-03).
  //
  // A dedicated lock key is used: the record write below takes the store's own
  // path lock, and re-entering that same non-reentrant lock would deadlock.
  const preRead = await readActiveInstanceRecord(userId, instance.runId);
  if (preRead && preRead.instanceId === instance.instanceId) {
    return { status: 'existing', active: preRead };
  }
  const casLock = fileEditLock(kstarRecordPath(userId, ACTIVE_INSTANCE_COLLECTION, pointerId) + '.cas');
  return casLock.runExclusive(async (): Promise<ActivateInstanceResult> => {
    const current = await readActiveInstanceRecord(userId, instance.runId);
    if (current && current.instanceId === instance.instanceId) {
      return { status: 'existing', active: current };
    }
    const expected = input.expectedActiveInstanceId;
    if (expected === undefined) {
      // Caller did not state a predecessor: only a first activation may proceed.
      if (current) {
        return {
          status: 'conflict',
          active: current,
          detail: 'an active instance already exists; a supersede must name it',
        };
      }
    } else if ((current?.instanceId ?? null) !== expected) {
      return {
        status: 'conflict',
        active: current as ActiveInstanceRecord,
        detail: 'active instance changed before this supersede',
      };
    }
    const history = [instance.instanceId, ...(current?.history ?? [])]
      .filter((id, index, all) => all.indexOf(id) === index)
      .slice(0, MAX_HISTORY);
    const next: ActiveInstanceRecord = {
      schemaVersion: KSTAR_SCHEMA_VERSION,
      ownerId: userId,
      id: pointerId,
      runId: instance.runId,
      instanceId: instance.instanceId,
      taskRevision: instance.taskRevision,
      activatedAt,
      ...(current ? { previousInstanceId: current.instanceId } : {}),
      history,
    };
    // Inside the CAS lock the pointer may legitimately change, so replace is
    // the correct write; a failed CAS returned above without touching it.
    const persisted = current
      ? await replaceKstarJsonRecord(userId, ACTIVE_INSTANCE_COLLECTION, next)
      : await writeKstarJsonRecord(userId, ACTIVE_INSTANCE_COLLECTION, next)
        .catch(async (error: Error) => {
          if (!/conflict/i.test(error.message)) throw error;
          // Defensive: something outside this lock created the pointer. Re-read
          // and re-validate instead of overwriting the competition.
          const raced = await readActiveInstanceRecord(userId, instance.runId);
          if (raced) {
            if (raced.instanceId === instance.instanceId) return raced;
            if (expected === undefined || raced.instanceId !== expected) return raced;
          }
          return replaceKstarJsonRecord(userId, ACTIVE_INSTANCE_COLLECTION, next);
        });
    if ((persisted as ActiveInstanceRecord).instanceId !== instance.instanceId) {
      return {
        status: 'conflict',
        active: persisted as ActiveInstanceRecord,
        detail: 'active instance changed while activating',
      };
    }
    return { status: 'activated', active: persisted as ActiveInstanceRecord };
  });
}

/** Required reads preserve absence/corruption instead of disabling a safety gate. */
export class ExecutionInstanceReadError extends Error {
  readonly code = 'KSTAR_EXECUTION_INSTANCE_UNAVAILABLE';
  constructor(readonly reason: 'active_missing' | 'active_unreadable' | 'instance_missing' | 'instance_unreadable' | 'binding_mismatch') {
    super(`Execution instance unavailable: ${reason}`);
    this.name = 'ExecutionInstanceReadError';
  }
}

interface ExecutionInstanceReadOptions { required?: boolean }

export async function readExecutionInstance(
  userId: string,
  instanceId: string,
  options: ExecutionInstanceReadOptions = {},
): Promise<ExecutionInstance | null> {
  try {
    const record = await readKstarJsonRecord(userId, INSTANCE_COLLECTION, instanceId);
    if (!record) {
      if (options.required) throw new ExecutionInstanceReadError('instance_missing');
      return null;
    }
    const parsed = validateExecutionInstance((record as ExecutionInstanceRecord).instance);
    if (options.required && (!parsed.ok || parsed.value.instanceId !== instanceId)) {
      throw new ExecutionInstanceReadError('instance_unreadable');
    }
    return parsed.ok ? parsed.value : null;
  } catch (error) {
    if (options.required) throw error instanceof ExecutionInstanceReadError
      ? error : new ExecutionInstanceReadError('instance_unreadable');
    log.warn('execution instance unreadable', {
      instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function readActiveInstanceRecord(
  userId: string,
  runId: string,
  options: ExecutionInstanceReadOptions = {},
): Promise<ActiveInstanceRecord | null> {
  try {
    const record = await readKstarJsonRecord(userId, ACTIVE_INSTANCE_COLLECTION, activeInstanceRecordId(runId));
    if (!record) {
      if (options.required) throw new ExecutionInstanceReadError('active_missing');
      return null;
    }
    const pointer = record as ActiveInstanceRecord;
    if (pointer.runId !== runId || !isOpaqueIdentity(pointer.instanceId)) {
      throw new Error('active instance pointer mismatch');
    }
    return pointer;
  } catch (error) {
    if (options.required) throw error instanceof ExecutionInstanceReadError
      ? error : new ExecutionInstanceReadError('active_unreadable');
    log.warn('active instance pointer unreadable', {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function readActiveExecutionInstance(
  userId: string,
  runId: string,
  options: ExecutionInstanceReadOptions = {},
): Promise<{ pointer: ActiveInstanceRecord; instance: ExecutionInstance } | null> {
  const pointer = await readActiveInstanceRecord(userId, runId, options);
  if (!pointer) return null;
  const instance = await readExecutionInstance(userId, pointer.instanceId, options);
  if (options.required && instance && (instance.runId !== runId
    || instance.taskRevision !== pointer.taskRevision)) {
    throw new ExecutionInstanceReadError('binding_mismatch');
  }
  return instance ? { pointer, instance } : null;
}

// ── Terminal decision ledger (P2 wiring) ─────────────────────────────────

export const DECISION_COLLECTION = 'execution-decisions';

export interface ExecutionDecisionRecord extends KstarJsonRecord {
  schemaVersion: typeof KSTAR_SCHEMA_VERSION;
  id: string;
  runId: string;
  instanceId: string;
  decision: string;
  reasonCodes: string[];
  acceptanceDefined: boolean;
  acceptanceMet: boolean;
  forecastQuality?: string;
  decidedAt: string;
}

/**
 * Record the host's terminal recommendation once per run. It is advisory: the
 * host still commits the terminal state, but the decision and its reasons stay
 * auditable instead of living only in a log line.
 */
export async function recordExecutionDecision(
  userId: string,
  input: {
    requestId: string;
    runId: string;
    instanceId: string;
    decision: string;
    reasonCodes: readonly string[];
    acceptanceDefined: boolean;
    acceptanceMet: boolean;
    forecastQuality?: string;
    decidedAt?: string;
  },
): Promise<{ status: 'added' | 'existing'; record: ExecutionDecisionRecord }> {
  if (!isOpaqueIdentity(input?.requestId) || !isOpaqueIdentity(input?.runId)) {
    throw new Error('execution decision requires host ids');
  }
  const decidedAt = input.decidedAt || new Date().toISOString();
  if (Number.isNaN(Date.parse(decidedAt))) throw new Error('invalid execution decision time');
  const id = `decision-${input.requestId}`;
  const record: ExecutionDecisionRecord = {
    schemaVersion: KSTAR_SCHEMA_VERSION,
    ownerId: userId,
    id,
    runId: input.runId,
    instanceId: input.instanceId,
    decision: input.decision,
    reasonCodes: input.reasonCodes.slice(0, 16),
    acceptanceDefined: input.acceptanceDefined === true,
    acceptanceMet: input.acceptanceMet === true,
    ...(input.forecastQuality ? { forecastQuality: input.forecastQuality } : {}),
    decidedAt,
  };
  const existing = await readKstarJsonRecord(userId, DECISION_COLLECTION, id).catch(() => null);
  if (existing) return { status: 'existing', record: existing as ExecutionDecisionRecord };
  const persisted = await writeKstarJsonRecord(userId, DECISION_COLLECTION, record);
  return { status: 'added', record: persisted as ExecutionDecisionRecord };
}
