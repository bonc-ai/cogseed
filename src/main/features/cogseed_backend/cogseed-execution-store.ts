import * as fs from 'node:fs/promises';

import { createLogger } from '../../logger';
import { appendJsonlAtomic, genId12, invalidateLineCount, nowIso, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { assertCogSeedRequestId, assertCogSeedTaskId, assertCogSeedUserId, cogseedExecutionEventsFile, cogseedExecutionRecordFile } from './paths';

export const COGSEED_EXECUTION_SCHEMA_VERSION = 1 as const;
const log = createLogger('cogseed-backend:execution-store');
export type CogSeedExecutionStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface CogSeedExecutionRecord {
  schemaVersion: typeof COGSEED_EXECUTION_SCHEMA_VERSION;
  executionId: string;
  taskId: string;
  sessionId: string;
  runtimeSessionId: string;
  ownerId: string;
  kind: 'cogseed-agent';
  status: CogSeedExecutionStatus;
  boundary: 'real';
  permissionMode: 'cogseed-runtime';
  /** The original attempt, independent of the execution record's own lifecycle.
   * Older records may only have this information in the third event. */
  recallSnapshot?: { status: 'completed' | 'failed' | 'cancelled'; requestId: string };
  eventCount?: number;
  toolStartedCount?: number;
  toolFinishedCount?: number;
  modelDeltaCount?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CogSeedExecutionEvent {
  schemaVersion: typeof COGSEED_EXECUTION_SCHEMA_VERSION;
  eventId: string;
  executionId: string;
  sequence: number;
  type: string;
  createdAt: string;
  payload: Record<string, unknown>;
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function assertExecutionId(executionId: string): string {
  if (!/^cogseed-exec-[A-Za-z0-9_-]+$/.test(executionId)) throw new Error('invalid CogSeed execution id');
  return executionId;
}

function validateRecord(userId: string, executionId: string, value: unknown): CogSeedExecutionRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed execution record');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_EXECUTION_SCHEMA_VERSION || row.ownerId !== userId || row.executionId !== executionId) throw new Error('malformed CogSeed execution record');
  if (row.kind !== 'cogseed-agent' || row.boundary !== 'real' || row.permissionMode !== 'cogseed-runtime') throw new Error('malformed CogSeed execution record');
  if (typeof row.taskId !== 'string' || typeof row.sessionId !== 'string' || typeof row.runtimeSessionId !== 'string') throw new Error('malformed CogSeed execution record');
  assertCogSeedTaskId(row.taskId);
  if (!String(row.sessionId).startsWith('cogseed-session-') || !String(row.runtimeSessionId).startsWith('mruntime-')) throw new Error('malformed CogSeed execution record');
  if (typeof row.status !== 'string' || !['queued', 'running', 'completed', 'failed', 'cancelled'].includes(row.status)) throw new Error('malformed CogSeed execution record');
  if (row.recallSnapshot !== undefined) {
    const snapshot = row.recallSnapshot as Record<string, unknown> | null;
    if (!snapshot || (snapshot.status !== 'completed' && snapshot.status !== 'failed' && snapshot.status !== 'cancelled')
      || typeof snapshot.requestId !== 'string'
      || (row.status !== 'queued' && row.status !== 'running' && row.status !== snapshot.status)) {
      throw new Error('malformed CogSeed execution snapshot');
    }
    assertCogSeedRequestId(snapshot.requestId);
  }
  if (typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string') throw new Error('malformed CogSeed execution record');
  return row as unknown as CogSeedExecutionRecord;
}

function validateEvent(userId: string, executionId: string, value: unknown): CogSeedExecutionEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed execution event');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_EXECUTION_SCHEMA_VERSION || row.executionId !== executionId) throw new Error('malformed CogSeed execution event');
  if (typeof row.eventId !== 'string' || !row.eventId.startsWith('cogseed-exec-event-')) throw new Error('malformed CogSeed execution event');
  if (typeof row.sequence !== 'number' || !Number.isInteger(row.sequence) || row.sequence < 1 || typeof row.type !== 'string' || typeof row.createdAt !== 'string') throw new Error('malformed CogSeed execution event');
  if (!row.payload || typeof row.payload !== 'object' || Array.isArray(row.payload)) throw new Error('malformed CogSeed execution event');
  void userId;
  return row as unknown as CogSeedExecutionEvent;
}

export async function read(userId: string, executionId: string): Promise<CogSeedExecutionRecord> {
  assertCogSeedUserId(userId);
  const id = assertExecutionId(executionId);
  try {
    return validateRecord(userId, id, JSON.parse(await fs.readFile(cogseedExecutionRecordFile(userId, id), 'utf8')));
  } catch (error) {
    if (isEnoent(error)) throw new Error('CogSeed execution record not found');
    if (error instanceof SyntaxError) throw new Error('malformed CogSeed execution record');
    throw error;
  }
}

export async function create(userId: string, input: Omit<CogSeedExecutionRecord, 'schemaVersion' | 'createdAt' | 'updatedAt' | 'completedAt'>): Promise<CogSeedExecutionRecord> {
  assertCogSeedUserId(userId);
  const id = assertExecutionId(input.executionId);
  try { return await read(userId, id); } catch (error) { if (!(error instanceof Error) || !/not found/i.test(error.message)) throw error; }
  const createdAt = nowIso();
  const record: CogSeedExecutionRecord = { ...input, schemaVersion: COGSEED_EXECUTION_SCHEMA_VERSION, ownerId: userId, createdAt, updatedAt: createdAt };
  await writeJson(cogseedExecutionRecordFile(userId, id), record);
  return record;
}

// Node and Electron use V8. Only EOF while parsing an object is evidence of
// a torn append. An unrecognised diagnostic must preserve the original bytes.
function endedDuringRecord(line: string, error: unknown): boolean {
  if (!(error instanceof SyntaxError) || !line.startsWith('{')) return false;
  const position = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
  return error.message === 'Unexpected end of JSON input' || (position !== null && Number(position[1]) === line.length);
}

async function readEventsUnlocked(userId: string, executionId: string): Promise<CogSeedExecutionEvent[]> {
  const file = cogseedExecutionEventsFile(userId, executionId);
  let bytes: Buffer;
  try { bytes = await fs.readFile(file); } catch (error) { if (isEnoent(error)) return []; throw error; }
  const rows: CogSeedExecutionEvent[] = [];
  // Always validate the prefix before touching the tail. Use byte offsets
  // because the final write may have stopped in a multibyte character.
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const line = bytes.toString('utf8', start, newline < 0 ? bytes.length : newline);
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch (error) {
      if (newline >= 0 || !endedDuringRecord(line, error)) {
        throw new Error('malformed CogSeed execution event at line ' + (rows.length + 1));
      }
      await fs.truncate(file, start);
      invalidateLineCount(file);
      log.warn('Removed an interrupted execution event tail', { sequence: rows.length + 1 });
      break;
    }
    const event = validateEvent(userId, executionId, parsed);
    if (event.sequence !== rows.length + 1) throw new Error('malformed CogSeed execution event sequence');
    rows.push(event);
    if (newline < 0) {
      await fs.appendFile(file, '\n', { encoding: 'utf8', flush: true });
      invalidateLineCount(file);
      log.warn('Restored an execution event separator', { sequence: event.sequence });
      break;
    }
    start = newline + 1;
  }
  return rows;
}

export async function appendEvent(userId: string, executionId: string, type: string, payload: Record<string, unknown>): Promise<CogSeedExecutionEvent> {
  assertCogSeedUserId(userId);
  const id = assertExecutionId(executionId);
  await read(userId, id);
  const file = cogseedExecutionEventsFile(userId, id);
  return fileEditLock(file).runExclusive(async () => {
    const prior = await readEventsUnlocked(userId, id);
    const event: CogSeedExecutionEvent = { schemaVersion: COGSEED_EXECUTION_SCHEMA_VERSION, eventId: 'cogseed-exec-event-' + genId12(), executionId: id, sequence: prior.length + 1, type, createdAt: nowIso(), payload: JSON.parse(JSON.stringify(payload)) };
    await appendJsonlAtomic(file, event, { repairTornTail: true, flush: true });
    return event;
  });
}

export async function readEvents(userId: string, executionId: string): Promise<CogSeedExecutionEvent[]> {
  assertCogSeedUserId(userId);
  const id = assertExecutionId(executionId);
  return fileEditLock(cogseedExecutionEventsFile(userId, id)).runExclusive(() => readEventsUnlocked(userId, id));
}

export async function complete(userId: string, executionId: string, status: Exclude<CogSeedExecutionStatus, 'queued' | 'running'>, facts: Pick<CogSeedExecutionRecord, 'eventCount' | 'toolStartedCount' | 'toolFinishedCount' | 'modelDeltaCount'> = {}): Promise<CogSeedExecutionRecord> {
  assertCogSeedUserId(userId);
  const id = assertExecutionId(executionId);
  const file = cogseedExecutionRecordFile(userId, id);
  return fileEditLock(file).runExclusive(async () => {
    const current = await read(userId, id);
    if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') return current;
    const updated: CogSeedExecutionRecord = { ...current, ...facts, status, updatedAt: nowIso(), completedAt: nowIso() };
    await writeJson(file, updated);
    return updated;
  });
}
