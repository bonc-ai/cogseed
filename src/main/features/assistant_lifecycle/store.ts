// Durable lifecycle gate store. Read/write only; callers own the lifecycle
// lock. A broken gate is corruption, never "available".
import * as fs from 'node:fs';
import { readJson, writeJson } from '../../storage';
import { userAssistantLifecycleGateFile } from '../../paths';
import {
  AssistantLifecycleError, type AssistantLifecycleGate, type AssistantLifecycleState,
  isAssistantLifecycleState,
} from './types';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,120}$/;

function assertId(value: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value) || value !== value.trim()) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', `invalid assistant lifecycle ${label}`);
  }
  return value;
}

export function assistantLifecycleGateFile(userId: string, agentId: string): string {
  assertId(userId, 'user id');
  assertId(agentId, 'agent id');
  return userAssistantLifecycleGateFile(userId, agentId);
}

export function parseAssistantLifecycleGate(
  userId: string,
  agentId: string,
  raw: unknown,
): AssistantLifecycleGate | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'invalid assistant lifecycle gate');
  }
  const row = raw as Record<string, unknown>;
  if (row.schemaVersion !== 1 || row.ownerId !== userId || row.agentId !== agentId
    || !isAssistantLifecycleState(row.state)
    || typeof row.revision !== 'string' || !row.revision
    || typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt))) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'invalid assistant lifecycle gate');
  }
  if (row.operationId !== undefined && (typeof row.operationId !== 'string' || !SAFE_ID.test(row.operationId))) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'invalid assistant lifecycle operation');
  }
  if (row.archiveBatchId !== undefined && (typeof row.archiveBatchId !== 'string' || !SAFE_ID.test(row.archiveBatchId))) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'invalid assistant lifecycle batch');
  }
  // `state` is the sole phase discriminator. Silently dropping an extra
  // phase could turn an unknown durable state into executable `available`.
  // Completion audit belongs in the operation receipt, not an available gate.
  if (Object.prototype.hasOwnProperty.call(row, 'phase')
    || (row.state === 'available' && (row.operationId !== undefined || row.archiveBatchId !== undefined))
    || (row.state !== 'available' && row.operationId === undefined)
    || ((row.state === 'archived' || row.state === 'deleted') && row.archiveBatchId === undefined)) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'invalid assistant lifecycle phase fields');
  }
  return {
    schemaVersion: 1,
    ownerId: userId,
    agentId,
    state: row.state,
    revision: row.revision,
    ...(typeof row.operationId === 'string' ? { operationId: row.operationId } : {}),
    ...(typeof row.archiveBatchId === 'string' ? { archiveBatchId: row.archiveBatchId } : {}),
    updatedAt: row.updatedAt,
  };
}

/** Missing file = no gate. An existing but broken file throws corruption. */
export async function readAssistantLifecycleGate(
  userId: string,
  agentId: string,
): Promise<AssistantLifecycleGate | null> {
  const file = assistantLifecycleGateFile(userId, agentId);
  // existsSync masks EACCES and other failures as absence. Only a real
  // ENOENT from stat means no gate; a raced disappearance during read stays
  // fail-closed because strict readJson returns {} for missing files.
  try {
    await fs.promises.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'assistant lifecycle gate is unreadable');
  }
  let raw: unknown;
  try {
    raw = await readJson<unknown>(file, { strict: true });
  } catch {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'assistant lifecycle gate is unreadable');
  }
  return parseAssistantLifecycleGate(userId, agentId, raw);
}

/** Low-level write used by the service and by wiring tests; the caller must
 *  hold the (userId, agentId) lifecycle lock. */
export async function writeAssistantLifecycleGate(
  userId: string,
  gate: AssistantLifecycleGate,
): Promise<AssistantLifecycleGate> {
  const parsed = parseAssistantLifecycleGate(userId, gate.agentId, gate);
  if (!parsed) throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', 'assistant lifecycle gate is required');
  await writeJson(assistantLifecycleGateFile(userId, gate.agentId), parsed);
  return parsed;
}

export async function clearAssistantLifecycleGate(userId: string, agentId: string): Promise<void> {
  const file = assistantLifecycleGateFile(userId, agentId);
  await fs.promises.rm(file, { force: true });
}

export function gateBlocksDispatch(state: AssistantLifecycleState | undefined): boolean {
  return state === 'deletion_pending' || state === 'archived' || state === 'deleted';
}
