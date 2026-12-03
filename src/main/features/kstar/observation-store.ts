/**
 * KSTAR observation store (P2) — the raw, per-instance observation ledger.
 *
 * One append-only JSONL file per execution instance:
 * `<uid>/cloud/kstar/observations/<instanceId>.jsonl`. This log is the fact
 * source; episode/review aggregates are derived views and never rewrite it.
 *
 * Invariants encoded here:
 * - Append-only. Lines are never rewritten or deleted; there is no replace or
 *   purge API in this module.
 * - Idempotent replay. The stable id is the envelope's `observationId`
 *   (`observationIdFor`); an identical body is a no-op.
 * - Conflict. Same stable id with a different body is a typed
 *   `ObservationConflictError` (`OBSERVATION_ID_CONFLICT`), never a silent
 *   second line and never an overwrite.
 * - Reading never crashes on bad content. Malformed lines are skipped with a
 *   warn so one torn/corrupt line cannot hide the rest of history. An
 *   *unreadable* ledger is not an empty ledger: IO errors surface, because
 *   "could not read" must not be mistaken for "no unresolved side effects".
 * - Late evidence stays with its instance. The file is keyed by `instanceId`,
 *   so evidence for a superseded instance can never be read as proof for the
 *   active one.
 * - A stored observation is not a success. `unknown`, intent-only and
 *   error/cancelled facts are preserved verbatim for the caller to interpret;
 *   this module never coerces them to `ok`.
 *
 * Persisted row shape (why the envelope is nested): `appendJsonlByIdIdempotent`
 * needs a top-level `id`, while `validateObservationEnvelope` rejects unknown
 * fields. Nesting keeps the persisted envelope exactly the contract shape.
 */

import * as fs from 'node:fs/promises';

import { createLogger } from '../../logger';
import { appendJsonlByIdIdempotent } from '../../storage';
import { kstarObservationLogPath } from './paths';
import {
  validateObservationEnvelope,
  type KstarContractCode,
  type ObservationEnvelope,
} from './execution-contract';

const log = createLogger('kstar.observation-store');

/** Typed conflict code: the stable id already exists with a different body. */
export const OBSERVATION_ID_CONFLICT_CODE = 'OBSERVATION_ID_CONFLICT';

/** Persisted JSONL row. `id` is the stable id; `observation` is the envelope. */
interface StoredObservationRecord {
  id: string;
  observation: ObservationEnvelope;
}

/** A candidate that is not a valid observation envelope. Nothing is written. */
export class ObservationContractError extends Error {
  readonly code: KstarContractCode;
  readonly detail?: string;

  constructor(code: KstarContractCode, detail?: string) {
    super(`invalid kstar observation: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'ObservationContractError';
    this.code = code;
    this.detail = detail;
  }
}

/** Same stable id, different body. Carries the already-stored envelope so the
 * caller can keep reporting the recorded fact instead of the rejected claim. */
export class ObservationConflictError extends Error {
  readonly code = OBSERVATION_ID_CONFLICT_CODE;

  constructor(
    readonly observationId: string,
    /** Stored envelope for that id, or null when the existing line itself is
     * unreadable (the conflict is real either way). */
    readonly existing: ObservationEnvelope | null,
  ) {
    super(`kstar observation id conflict: ${observationId}`);
    this.name = 'ObservationConflictError';
  }
}

/** Shape/code based so callers still recognize the conflict across module
 * instances or a serialization boundary (same rationale as recall). */
export function observationConflictOf(error: unknown): ObservationConflictError | undefined {
  const record = error as { code?: unknown } | null | undefined;
  if (!record || record.code !== OBSERVATION_ID_CONFLICT_CODE) return undefined;
  return error as ObservationConflictError;
}

export interface AppendObservationRecordResult {
  /** `added` for a new line; `existing` when an identical body was replayed. */
  status: 'added' | 'existing';
  /** The envelope as recorded (the already-stored one on replay). */
  observation: ObservationEnvelope;
}

function validateEnvelope(input: unknown): ObservationEnvelope {
  const parsed = validateObservationEnvelope(input);
  if (parsed.ok === false) throw new ObservationContractError(parsed.code, parsed.detail);
  return parsed.value;
}

function storedRecordOf(row: unknown): StoredObservationRecord | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.length === 0) return null;
  if (!record.observation || typeof record.observation !== 'object' || Array.isArray(record.observation)) {
    return null;
  }
  return { id: record.id, observation: record.observation as ObservationEnvelope };
}

function sameBody(current: StoredObservationRecord, incoming: StoredObservationRecord): boolean {
  const existing = validateObservationEnvelope(current.observation);
  if (existing.ok === false) return false;
  // The wrapper id and the envelope id must agree; a divergence means the line
  // was tampered with, which is not an idempotent replay.
  if (existing.value.observationId !== current.id) return false;
  return JSON.stringify(existing.value) === JSON.stringify(incoming.observation);
}

/**
 * Append one validated observation. Identical replays are idempotent; a
 * same-id/different-body record throws {@link ObservationConflictError}.
 * Never rewrites or deletes anything.
 */
export async function appendObservationRecord(
  userId: string,
  envelope: ObservationEnvelope,
): Promise<AppendObservationRecordResult> {
  const observation = validateEnvelope(envelope);
  const logPath = kstarObservationLogPath(userId, observation.instanceId);
  const incoming: StoredObservationRecord = { id: observation.observationId, observation };

  const result = await appendJsonlByIdIdempotent<StoredObservationRecord>(
    logPath,
    incoming,
    (current, next) => {
      if (!sameBody(current, next)) {
        const existing = validateObservationEnvelope(current?.observation);
        throw new ObservationConflictError(next.id, existing.ok ? existing.value : null);
      }
      return true;
    },
  );

  const recorded = validateObservationEnvelope(result.record?.observation);
  return {
    status: result.inserted ? 'added' : 'existing',
    observation: recorded.ok ? recorded.value : observation,
  };
}

/**
 * Read one instance's ledger in file order. Malformed lines are skipped with a
 * warn; a missing log is an empty ledger. Any other IO failure is thrown — an
 * unreadable ledger must not be reported as "no facts".
 */
export async function readObservationRecords(
  userId: string,
  instanceId: string,
): Promise<ObservationEnvelope[]> {
  const logPath = kstarObservationLogPath(userId, instanceId);
  let text: string;
  try {
    text = await fs.readFile(logPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const observations: ObservationEnvelope[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const lineNumber = index + 1;

    let row: unknown;
    try {
      row = JSON.parse(line) as unknown;
    } catch {
      // Note: storage.readJsonl drops unparseable lines silently; this ledger
      // warns precisely because a torn line is the normal crash signature.
      log.warn('skipping malformed observation line', { instanceId, line: lineNumber });
      continue;
    }

    const stored = storedRecordOf(row);
    if (!stored) {
      log.warn('skipping malformed observation record', { instanceId, line: lineNumber });
      continue;
    }

    const parsed = validateObservationEnvelope(stored.observation);
    if (parsed.ok === false) {
      log.warn('skipping invalid observation', {
        instanceId,
        line: lineNumber,
        observationId: stored.id,
        code: parsed.code,
      });
      continue;
    }
    if (parsed.value.observationId !== stored.id) {
      log.warn('skipping observation with mismatched stable id', {
        instanceId,
        line: lineNumber,
        observationId: stored.id,
      });
      continue;
    }
    observations.push(parsed.value);
  }
  return observations;
}
