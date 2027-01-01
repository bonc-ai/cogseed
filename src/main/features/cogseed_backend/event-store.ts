import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { AtomicAppendUncertainError, appendJsonlAtomic, genId12, invalidateLineCount, nowIso } from '../../storage';
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { logErrorRef } from '../../util/log-redact';
import { assertCogSeedTaskId, assertCogSeedUserId, cogseedTaskEventsFile, cogseedTaskFile } from './paths';
import { COGSEED_AGENT_BACKEND_SCHEMA_VERSION, type CogSeedTaskEvent, type CogSeedTaskEventType } from './types';

const MAX_EVENT_PAYLOAD_CHARS = 16_384;
const COGSEED_TASK_EVENT_TYPES = new Set<string>([
  'task.planned',
  'task.created',
  'task.queued',
  'task.started',
  'task.background',
  'task.waiting_user',
  'model.delta',
  'progress',
  'tool.started',
  'tool.finished',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.recoverable',
  'task.archived',
  'artifact',
]);
const TERMINAL_EVENTS = new Set<CogSeedTaskEventType>(['task.completed', 'task.failed', 'task.cancelled']);
const log = createLogger('cogseed-backend:event-store');

export interface CogSeedDashboardChange {
  schemaVersion: 1;
  revision: number;
  changeKind: 'task';
  taskId: string;
  sessionId: string;
  occurredAt: string;
  /** Optional invalidation metadata; never execution authority or a durable cursor. */
  eventType?: CogSeedTaskEventType;
  browserChanged?: true;
  /** A task event invalidates each derived operations-center projection. */
  domains: Array<'tasks' | 'sessions' | 'agents' | 'collaboration'>;
}

type CogSeedDashboardChangeListener = (change: CogSeedDashboardChange) => void;

const dashboardChangeListeners = new Map<string, Set<CogSeedDashboardChangeListener>>();
const dashboardRevisions = new Map<string, number>();

export function publishDashboardChange(userId: string, event: Pick<CogSeedTaskEvent, 'taskId' | 'sessionId' | 'createdAt'> &
  ({ type: CogSeedTaskEventType; payload?: Record<string, unknown> } | { type: 'browser.closed' })): void {
  const revision = (dashboardRevisions.get(userId) ?? 0) + 1;
  dashboardRevisions.set(userId, revision);
  const change: CogSeedDashboardChange = {
    schemaVersion: 1,
    revision,
    changeKind: 'task',
    taskId: event.taskId,
    sessionId: event.sessionId,
    occurredAt: event.createdAt,
    ...(event.type === 'browser.closed' ? {} : { eventType: event.type }),
    ...(event.type === 'browser.closed' || (event.type === 'tool.finished' && event.payload?.name === 'browser_open') ? { browserChanged: true as const } : {}),
    domains: ['tasks', 'sessions', 'agents', 'collaboration'],
  };
  for (const listener of dashboardChangeListeners.get(userId) ?? []) {
    try { listener(change); }
    catch (error) { log.warn('CogSeed dashboard change listener failed', { error: logErrorRef(error) }); }
  }
}

export function subscribeCogSeedDashboardChanges(
  userId: string,
  listener: CogSeedDashboardChangeListener,
): () => void {
  assertCogSeedUserId(userId);
  const listeners = dashboardChangeListeners.get(userId) ?? new Set<CogSeedDashboardChangeListener>();
  listeners.add(listener);
  dashboardChangeListeners.set(userId, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) dashboardChangeListeners.delete(userId);
  };
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function encodePayload(payload: Record<string, unknown>): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid CogSeed event payload');
  let encoded: string;
  try { encoded = JSON.stringify(payload); }
  catch { throw new Error('invalid CogSeed event payload'); }
  if (!encoded || encoded[0] !== '{') throw new Error('invalid CogSeed event payload');
  if (encoded.length > MAX_EVENT_PAYLOAD_CHARS) throw new Error('CogSeed event payload exceeds limit');
  return encoded;
}

function validateEvent(taskId: string, value: unknown): CogSeedTaskEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed event');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_AGENT_BACKEND_SCHEMA_VERSION || row.taskId !== taskId) throw new Error('malformed CogSeed event');
  if (typeof row.eventId !== 'string' || !row.eventId.startsWith('cogseed-event-')) throw new Error('malformed CogSeed event');
  if (typeof row.sessionId !== 'string' || !row.sessionId.startsWith('cogseed-session-')) throw new Error('malformed CogSeed event');
  if (typeof row.sequence !== 'number' || !Number.isInteger(row.sequence) || row.sequence < 1) throw new Error('malformed CogSeed event');
  if (typeof row.type !== 'string' || !COGSEED_TASK_EVENT_TYPES.has(row.type)
    || typeof row.createdAt !== 'string') throw new Error('malformed CogSeed event');
  encodePayload(row.payload as Record<string, unknown>);
  return row as unknown as CogSeedTaskEvent;
}

// Ordinary progress writes need only the next sequence. Reuse a verified
// prefix only after hashing its current bytes under the lock. File metadata
// alone cannot detect a same-size rewrite. Never retain paths or payloads.
const validatedPrefixes = new Map<string, { length: number; count: number; digest: string }>();
const MAX_PREFIXES = 64;

/** Read the whole file into a Buffer and validate every row under the file
 * lock, even for a bounded result. This costs O(file bytes) time and memory
 * per scan. Do not publish results before the suffix passes validation.
 * Byte offsets keep a torn UTF-8 tail from shifting the repair boundary. */
async function scanEventsUnlocked(
  userId: string, taskId: string, visit?: (event: CogSeedTaskEvent) => void, readOnly = false,
): Promise<number> {
  const file = cogseedTaskEventsFile(userId, taskId);
  let bytes: Buffer;
  try { bytes = await fs.readFile(file); }
  catch (error) {
    if (isEnoent(error)) return 0;
    throw error;
  }

  // Owned writes, terminals, readers and readback always inspect every row.
  // Even the fast path still reads and hashes O(file bytes) per append.
  const key = userId + '\0' + taskId;
  const hash = !visit && !readOnly && bytes.length >= 65536 ? createHash('sha256') : null;
  const prefix = hash && validatedPrefixes.get(key);
  let count = 0;
  let start = 0;
  if (hash && prefix && prefix.length <= bytes.length) {
    hash.update(bytes.subarray(0, prefix.length));
    if (hash.copy().digest('hex') === prefix.digest) {
      count = prefix.count;
      start = prefix.length;
    }
    hash.update(bytes.subarray(prefix.length));
  } else {
    hash?.update(bytes);
  }
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const incomplete = newline === -1;
    if (incomplete && readOnly) throw new Error('incomplete CogSeed event receipt');
    const line = bytes.toString('utf8', start, incomplete ? bytes.length : newline);
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch {
      if (!incomplete) throw new Error('malformed CogSeed event at line ' + (count + 1));
      // Only the final partial JSON value may be discarded. A well-formed
      // value with an unknown schema or wrong sequence must survive for review.
      await fs.truncate(file, start);
      invalidateLineCount(file);
      log.warn('Recovered an interrupted CogSeed event append', { task_id: taskId });
      break;
    }
    const event = validateEvent(taskId, parsed);
    if (event.sequence !== count + 1) throw new Error('malformed CogSeed event sequence');
    count++;
    visit?.(event);
    if (incomplete) {
      await fs.appendFile(file, '\n', 'utf8');
      invalidateLineCount(file);
      log.warn('Recovered an interrupted CogSeed event append', { task_id: taskId });
      break;
    }
    start = newline + 1;
  }
  // Repairs change the file. Only cache a complete, validated snapshot.
  if (hash && start === bytes.length) {
    validatedPrefixes.delete(key);
    if (validatedPrefixes.size >= MAX_PREFIXES) validatedPrefixes.delete(validatedPrefixes.keys().next().value!);
    validatedPrefixes.set(key, { length: bytes.length, count, digest: hash.digest('hex') });
  }
  return count;
}

async function readAllEventsUnlocked(userId: string, taskId: string, readOnly = false) {
  const rows: CogSeedTaskEvent[] = [];
  await scanEventsUnlocked(userId, taskId, event => rows.push(event), readOnly);
  return rows;
}

/** Owning task callers must not roll back terminal JSON after this: its
 * event exists or the actual append was attempted. Authority requires a
 * fresh owning operation to verify the exact durable event. */
export class CogSeedTaskEventAppendUncertainError extends Error {
  constructor(readonly originalError: unknown) {
    super('CogSeed task event append requires original readback recovery');
    this.name = 'CogSeedTaskEventAppendUncertainError';
  }
}

export async function appendCogSeedTaskEvent(
  userId: string,
  taskId: string,
  sessionId: string,
  type: CogSeedTaskEventType,
  payload: Record<string, unknown>,
  /** Optional traceability refs (cid / agent / run) recorded on the event so a
   *  run can be attributed without parsing the session id. */
  refs?: { conversationId?: string; agentId?: string; runId?: string },
  /** Owning execution proof, rechecked after event/storage lock waits. */
  authorize?: () => Promise<void>,
): Promise<CogSeedTaskEvent> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  if (!sessionId.startsWith('cogseed-session-')) throw new Error('invalid CogSeed session id');
  const file = cogseedTaskEventsFile(userId, taskId);
  let inserted = false;
  const event = await fileEditLock(file).runExclusive(async () => {
    let durableEventObserved = false;
    try {
      await authorize?.();
      // Owned receipts require exact prefix readback. Ordinary terminals
      // need only the current attempt's lifecycle rows, never model deltas.
      const terminalWrite = TERMINAL_EVENTS.has(type);
      const prior: CogSeedTaskEvent[] = [];
      const count = await scanEventsUnlocked(userId, taskId, authorize || terminalWrite ? row => {
        if (authorize) prior.push(row);
        else if (terminalWrite && row.type.startsWith('task.')) {
          // A failed task can legitimately re-enter the queue.
          if (row.type === 'task.queued' && prior.at(-1)?.type === 'task.failed') prior.length = 0;
          prior.push(row);
        }
      } : undefined);
      // Purge holds this lock until both the stream and its task are gone.
      // A queued writer must not recreate an orphan stream after that point.
      if (!count) {
        try { await fs.access(cogseedTaskFile(userId, taskId)); }
        catch (error) {
          if (isEnoent(error)) throw new Error('Cannot append an event to a missing CogSeed task');
          throw error;
        }
      }
      const expected = {
        taskId, sessionId, type,
        ...(refs?.conversationId ? { conversationId: refs.conversationId } : {}),
        ...(refs?.agentId ? { agentId: refs.agentId } : {}),
        ...(refs?.runId ? { runId: refs.runId } : {}),
        payload: JSON.parse(encodePayload(payload)) as Record<string, unknown>,
      };
      const verifyReadback = async (expectedRows: CogSeedTaskEvent[]) => {
        const readback = await readAllEventsUnlocked(userId, taskId);
        await authorize?.();
        if (!isDeepStrictEqual(readback, expectedRows)) throw new Error('CogSeed event append readback conflict');
      };
      // An earlier writer may have lost its acknowledgement after append,
      // including when the ordinary task JSON was subsequently rolled back.
      if (terminalWrite) {
        const terminal = prior.filter(row => TERMINAL_EVENTS.has(row.type));
        if (terminal.length) {
          const row = terminal[0];
          if (terminal.length !== 1
            || !isDeepStrictEqual(row, {schemaVersion:COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
              eventId:row.eventId,sequence:row.sequence,createdAt:row.createdAt,...expected})
            || prior.some(later => later.sequence > row.sequence && later.type.startsWith('task.'))) {
            throw new Error('CogSeed original terminal event conflict');
          }
          durableEventObserved = true;
          if (authorize) {
            await authorize();
            await verifyReadback(prior);
          }
          return row;
        }
      }
      const event: CogSeedTaskEvent = {
        schemaVersion: COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
        eventId: `cogseed-event-${genId12()}`,
        sequence: count + 1,
        createdAt: nowIso(),
        ...expected,
      };
      await authorize?.();
      try {
        await appendJsonlAtomic(file, event, { authorize });
      } catch (error) {
        if (authorize || !terminalWrite) throw error;
        // An I/O error alone cannot distinguish a rejected write from a
        // lost acknowledgement. Only this exact generated row proves it.
        invalidateLineCount(file);
        const rows = await readAllEventsUnlocked(userId, taskId, true);
        if (rows.length !== event.sequence || !isDeepStrictEqual(rows.at(-1), event)) throw error;
        log.warn('Recovered terminal event after an uncertain append', { error: logErrorRef(error) });
      }
      durableEventObserved = true;
      if (authorize) await verifyReadback([...prior,event]);
      inserted = true;
      return event;
    } catch (error) {
      if (authorize && (durableEventObserved || error instanceof AtomicAppendUncertainError)) {
        throw new CogSeedTaskEventAppendUncertainError(error);
      }
      throw error;
    }
  });
  if (inserted) publishDashboardChange(userId, event);
  return event;
}

export async function readCogSeedTaskEvents(
  userId: string,
  taskId: string,
  afterSequence = 0,
  limit = 200,
  /** Read the newest window in one validated store read; ordinary replay
   * remains oldest-first after the supplied cursor. */
  options: { latest?: boolean } = {},
): Promise<CogSeedTaskEvent[]> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const after = Math.max(0, Math.floor(Number(afterSequence) || 0));
  const max = Math.max(1, Math.min(Math.floor(Number(limit) || 1), 500));
  const file = cogseedTaskEventsFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const window: CogSeedTaskEvent[] = [];
    let offset = 0;
    await scanEventsUnlocked(userId, taskId, event => {
      if (event.sequence <= after) return;
      if (window.length < max) window.push(event);
      else if (options.latest) {
        window[offset] = event;
        offset = (offset + 1) % max;
      }
    });
    return offset ? window.slice(offset).concat(window.slice(0, offset)) : window;
  });
}

/** Locate a durable receipt across the whole task stream, not the default
 * first replay window. The owning caller still validates its exact identity. */
export async function findCogSeedTaskEvent(
  userId: string,
  taskId: string,
  matches: (event: CogSeedTaskEvent) => boolean,
  options: { readOnly?: boolean; latest?: boolean } = {},
): Promise<CogSeedTaskEvent | undefined> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskEventsFile(userId, taskId);
  // A first match stops the caller's predicate only. A corrupt suffix must
  // still invalidate that match. A latest search needs the predicate on every row.
  let found: CogSeedTaskEvent | undefined;
  await fileEditLock(file).runExclusive(() => scanEventsUnlocked(userId, taskId, event => {
    if ((!found || options.latest) && matches(event)) found = event;
  }, options.readOnly));
  return found;
}

/** Count a full buffered snapshot, retaining only counters after the scan. */
export async function countCogSeedTaskEvents(userId: string, taskId: string) {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskEventsFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const facts = { eventCount: 0, toolStartedCount: 0, toolFinishedCount: 0, modelDeltaCount: 0 };
    facts.eventCount = await scanEventsUnlocked(userId, taskId, event => {
      if (event.type === 'tool.started') facts.toolStartedCount++;
      if (event.type === 'tool.finished') facts.toolFinishedCount++;
      if (event.type === 'model.delta') facts.modelDeltaCount++;
    });
    return facts;
  });
}
