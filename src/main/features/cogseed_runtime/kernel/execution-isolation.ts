/**
 * Machine-local, user/workspace cleanup quarantine. Register BEFORE spawning,
 * persist before starting effects, and remove only after tree/pipe proof.
 * The synchronous memory entry closes the outer-deadline/durable-write race.
 * Malformed or unavailable state rejects; callers MUST NOT catch-and-allow.
 * Records are evidence of unresolved work, never authority to kill a saved PID.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cogseedRuntimeRoot } from '../../../paths';
import { fileEditLock } from '../../../util/locks';
import { canonicalizePath } from '../../../util/path-sandbox';
import { cleanupIsSettled, type CleanupState } from '../../../util/execution-receipt';

export interface CleanupIsolationRecord {
  schemaVersion: 1;
  executionId: string;
  callId: string;
  workspaceRoot: string;
  cleanup: Exclude<CleanupState, 'not_needed' | 'confirmed'>;
  reason: string;
  recordedAt: string;
}
type RecordInput = Omit<CleanupIsolationRecord, 'schemaVersion' | 'recordedAt'>;
const active = new Map<string, Map<string, CleanupIsolationRecord>>();
function recordPath(userId: string): string {
  if (!userId || userId === '.' || userId === '..' || /[\\/]/.test(userId)) throw unavailable();
  return path.join(cogseedRuntimeRoot(userId), 'execution-isolation.json');
}
function unavailable(): Error {
  return Object.assign(new Error('cleanup isolation state is unavailable or malformed; conflicting actions are blocked'),
    { code: 'E_RUNTIME_ISOLATION_UNAVAILABLE' });
}
function key(record: Pick<CleanupIsolationRecord, 'executionId' | 'callId'>): string {
  return JSON.stringify([record.executionId, record.callId]);
}
function memory(userId: string): Map<string, CleanupIsolationRecord> {
  const target = recordPath(userId);
  let records = active.get(target);
  if (!records) { records = new Map(); active.set(target, records); }
  return records;
}
function validRecord(value: unknown): value is CleanupIsolationRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as CleanupIsolationRecord;
  return record.schemaVersion === 1 && typeof record.executionId === 'string' && !!record.executionId
    && typeof record.callId === 'string' && !!record.callId
    && typeof record.workspaceRoot === 'string' && path.isAbsolute(record.workspaceRoot)
    && (record.cleanup === 'pending' || record.cleanup === 'failed')
    && typeof record.reason === 'string' && !!record.reason
    && typeof record.recordedAt === 'string' && Number.isFinite(Date.parse(record.recordedAt));
}
async function readAll(userId: string, ownsGuard = false): Promise<CleanupIsolationRecord[]> {
  try {
    if (!ownsGuard) {
      try { await fs.access(`${recordPath(userId)}.guard`); throw unavailable(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const raw = JSON.parse(await fs.readFile(recordPath(userId), 'utf8'));
    if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.records) || !raw.records.every(validRecord)) throw unavailable();
    return raw.records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw unavailable();
  }
}
/** Cross-worker mutation guard: fail closed immediately; never wait or steal a stale guard. */
async function withStoreLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const target = recordPath(userId);
  return fileEditLock(`${target}.lock`).runExclusive(async () => {
    let guard: fs.FileHandle;
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      guard = await fs.open(`${target}.guard`, 'wx', 0o600);
    } catch { throw unavailable(); }
    let outcome: { value: T } | { error: unknown };
    let releaseError: Error | undefined;
    try { outcome = { value: await work() }; }
    catch (error) { outcome = { error }; }
    finally {
      // Capture release failure here; throw outside finally so a successful
      // work result cannot hide it and a failed work result cannot allow use.
      try { await guard.close(); await fs.unlink(`${target}.guard`); }
      catch { releaseError = unavailable(); }
    }
    if (releaseError) throw releaseError;
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  });
}
async function writeAll(userId: string, records: CleanupIsolationRecord[]): Promise<void> {
  const target = recordPath(userId);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const handle = await fs.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, records })}\n`, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, target);
  } catch {
    // The original failure remains visible; a failed write never clears memory.
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw unavailable();
  }
}
function overlaps(left: string, right: string): boolean {
  const a = canonicalizePath(left);
  const b = canonicalizePath(right);
  const contains = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  return contains(a, b) || contains(b, a);
}
function makeRecord(record: RecordInput): CleanupIsolationRecord {
  if (!record.workspaceRoot || !path.isAbsolute(record.workspaceRoot)) throw unavailable();
  const next = { ...record, workspaceRoot: canonicalizePath(record.workspaceRoot), schemaVersion: 1 as const,
    recordedAt: new Date().toISOString() };
  if (!validRecord(next)) throw unavailable();
  return next;
}
/** Immediate quarantine; a failed durable write rejects and retains memory. */
export async function recordCleanupPending(userId: string, record: RecordInput): Promise<void> {
  const next = makeRecord(record);
  memory(userId).set(key(next), next);
  await withStoreLock(userId, async () => {
    const records = await readAll(userId, true);
    await writeAll(userId, [...records.filter(item => key(item) !== key(next)), next]);
  });
}
/** Unknown workspace conflicts with any unresolved execution for that user. */
export async function cleanupConflict(userId: string, workspaceRoot: string | undefined): Promise<CleanupIsolationRecord | undefined> {
  const matches = (item: CleanupIsolationRecord) => !workspaceRoot || overlaps(item.workspaceRoot, workspaceRoot);
  const live = [...memory(userId).values()].find(matches);
  if (live) return live;
  return (await readAll(userId)).find(matches);
}
/** Host-only, after independently proving this exact execution has stopped. */
export async function clearCleanupPending(userId: string, executionId: string, callId: string): Promise<void> {
  const id = key({ executionId, callId });
  await withStoreLock(userId, async () => {
    const records = await readAll(userId, true);
    const next = records.filter(item => key(item) !== id);
    if (next.length !== records.length) await writeAll(userId, next);
    memory(userId).delete(id);
  });
}
export interface ExecutionCleanupLease {
  /** MUST resolve before spawn. Recheck abort immediately after this barrier. */
  ready: Promise<void>;
  /** Clears only settled cleanup; pending/failed are persisted for both stop causes. */
  finish(cleanup: CleanupState, reason: string): Promise<void>;
}
/**
 * Registers synchronously before returning. The caller owns spawn and proof;
 * the main loop can use cleanupConflict even when its per-call deadline wins.
 * IDs must be unique per invocation, never a digest of repeated command text.
 */
export function beginExecutionCleanup(userId: string, record: RecordInput): ExecutionCleanupLease {
  const next = makeRecord(record);
  const live = memory(userId);
  const conflict = [...live.values()].some(item => overlaps(item.workspaceRoot, next.workspaceRoot));
  if (!conflict) live.set(key(next), next);
  const ready = withStoreLock(userId, async () => {
    const records = await readAll(userId, true);
    if (conflict || records.some(item => overlaps(item.workspaceRoot, next.workspaceRoot))) {
      if (!conflict) live.delete(key(next)); // no spawn, no new unresolved effects
      throw Object.assign(new Error('workspace has an unresolved process lifecycle'), { code: 'E_EXECUTION_CLEANUP_PENDING' });
    }
    await writeAll(userId, [...records, next]);
  });
  // A deadline can abandon ready, but the lease must retain the failed state.
  void ready.catch(() => {});
  return { ready, finish: async (cleanup, reason) => {
    await ready;
    if (cleanupIsSettled(cleanup)) await clearCleanupPending(userId, next.executionId, next.callId);
    else await recordCleanupPending(userId, { ...next, cleanup: cleanup as 'pending' | 'failed', reason });
  } };
}
