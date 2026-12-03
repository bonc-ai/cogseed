/**
 * Legacy compatibility bridge (P4; FK-16 / D10).
 *
 * The old KSTAR data stays **read-only compatible**. Nothing in this module
 * rewrites, moves or deletes a legacy record: old task/requirement/episode ids
 * are *mapped* to the record that owns them in the current model, and the
 * mapping is kept as its own append-only record. Absence is semantic — an id
 * whose target cannot be resolved is recorded as `missing`/`ambiguous`, never
 * substituted with `''` or a freshly invented id.
 *
 * Hard rules encoded here (design §3/§7):
 * - A run is pinned to exactly one `ExecutionRoute`. A persisted pin always
 *   wins; an unreadable pin is a hold, never a silent default to the old loop;
 *   asking to change an existing run's route is a typed conflict. The new and
 *   old loops must never advance the same run.
 * - A failed mapping is recoverable: an unresolved entry stays on the record
 *   and stays in the batch plan's `retry` list. A later resolution is appended
 *   as a new fact instead of overwriting the earlier one; two different targets
 *   for one legacy id are surfaced as a conflict for a human, never merged.
 * - A `waiting_user` task keeps its token, scan snapshot, run and route across a
 *   restart. The user's reply resumes the *same* task; the state is never
 *   converted to `recoverable` and never opens a new task.
 * - Planning old history never mutates it (`mutatesHistory: false`), and every
 *   planned id is derived from the input: no random ids, no clock in an id.
 *
 * Scope: pure decisions plus the single append-only `legacy-map` record. No
 * model calls, no process spawn, no scheduler, no timers, no `console.*`
 * (warnings go through the module logger).
 */

import { createHash } from 'node:crypto';

import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { readKstarJsonRecord, replaceKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { isExecutionRoute, isOpaqueIdentity, type ExecutionRoute } from './execution-contract';
import { kstarRecordPath } from './paths';
import { KSTAR_SCHEMA_VERSION, type KstarJsonRecord } from './types';

const log = createLogger('kstar.legacy-bridge');

// ── Run route resolution ─────────────────────────────────────────────────

/**
 * Where a run came from, as the host sees it. Mirrors the host entry
 * vocabulary (`task-route.ts`); external entries only ever observe outer
 * evidence, so they are not admitted to the joint-v1 task loop.
 */
export type RunEntryKind = 'commander_text' | 'worker' | 'group_member' | 'cli' | 'unknown';

/** Entries that may *explicitly* open the joint-v1 task loop. */
export const JOINT_V1_ENTRY_KINDS: readonly RunEntryKind[] = Object.freeze(['commander_text', 'worker', 'group_member']);

/** Host session kinds known to run a real task loop. */
export const JOINT_V1_SESSION_KINDS: readonly string[] = Object.freeze(['gconv', 'gmember', 'mruntime']);

export interface ResolveRunRouteInput {
  runId: string;
  /** Persisted route pin read from the run record; `undefined` = no pin yet. */
  persistedRoute?: unknown;
  /** Entry kind (where the run came from). */
  entry: RunEntryKind;
  /** Route the caller asks for; `undefined` = "take the existing/default route". */
  requestedRoute?: unknown;
  /** Host conversation/session kind (`gconv`, `gmember`, `mruntime`, …). */
  sessionKind?: unknown;
}

export type RunRouteFailureCode = 'legacy_route_unreadable' | 'legacy_route_conflict' | 'legacy_route_not_allowed';

export interface RunRouteResolution {
  ok: true;
  runId: string;
  route: ExecutionRoute;
  /** Why this route: an existing pin, an explicit request, or the legacy default. */
  source: 'persisted' | 'requested' | 'default';
}

export interface RunRouteHold {
  ok: false;
  /** `hold` = the run must not start/advance yet; `conflict` = two routes claimed. */
  kind: 'hold' | 'conflict';
  code: RunRouteFailureCode;
  runId: string;
  detail: string;
  /** Present for a conflict: the pin that stays in force. */
  persistedRoute?: ExecutionRoute;
  /** Present for a conflict when the requested value is itself a known route. */
  requestedRoute?: ExecutionRoute;
}

export type RunRouteResult = RunRouteResolution | RunRouteHold;

function requireIdentity(value: unknown, label: string): string {
  if (!isOpaqueIdentity(value)) throw new Error(`invalid ${label}`);
  return value;
}

/**
 * Decide the one route a run may use.
 *
 * - A persisted route always wins, even for an entry that could not open it.
 * - A persisted value that is not a known route is a **hold**: defaulting to
 *   `legacy` would silently run a joint-v1 run on the old loop (or the reverse).
 * - A new run defaults to `legacy`; `joint-v1` needs an explicit request from an
 *   admitted entry and session kind.
 * - Asking to change an existing run's route is a conflict, never a re-route.
 */
export function resolveRunRoute(input: ResolveRunRouteInput): RunRouteResult {
  const runId = requireIdentity(input?.runId, 'kstar run id');
  const hasPersisted = input.persistedRoute !== undefined;
  const persisted = input.persistedRoute;
  const hasRequested = input.requestedRoute !== undefined;
  const requested = input.requestedRoute;

  if (hasPersisted) {
    if (!isExecutionRoute(persisted)) {
      log.warn('held run route: persisted route is unreadable', { runId, code: 'legacy_route_unreadable' });
      return {
        ok: false,
        kind: 'hold',
        code: 'legacy_route_unreadable',
        runId,
        detail: 'persisted route is not a known execution route',
      };
    }
    if (hasRequested && requested !== persisted) {
      log.warn('held run route: route change requested for a pinned run', { runId, code: 'legacy_route_conflict' });
      return {
        ok: false,
        kind: 'conflict',
        code: 'legacy_route_conflict',
        runId,
        detail: 'a run is pinned to one execution route and cannot be re-routed',
        persistedRoute: persisted,
        ...(isExecutionRoute(requested) ? { requestedRoute: requested } : {}),
      };
    }
    return { ok: true, runId, route: persisted, source: 'persisted' };
  }

  if (hasRequested) {
    if (!isExecutionRoute(requested)) {
      return {
        ok: false,
        kind: 'hold',
        code: 'legacy_route_not_allowed',
        runId,
        detail: 'requested route is not a known execution route',
      };
    }
    if (requested === 'legacy') return { ok: true, runId, route: 'legacy', source: 'requested' };
    // joint-v1: only an explicitly admitted entry/session may open the new loop.
    if (!JOINT_V1_ENTRY_KINDS.includes(input.entry)) {
      return {
        ok: false,
        kind: 'hold',
        code: 'legacy_route_not_allowed',
        runId,
        detail: 'entry kind is not admitted to the joint-v1 route',
      };
    }
    const sessionKind = input.sessionKind;
    if (typeof sessionKind !== 'string' || !JOINT_V1_SESSION_KINDS.includes(sessionKind)) {
      return {
        ok: false,
        kind: 'hold',
        code: 'legacy_route_not_allowed',
        runId,
        detail: 'session kind is not admitted to the joint-v1 route',
      };
    }
    return { ok: true, runId, route: 'joint-v1', source: 'requested' };
  }

  // No pin, no request: new runs stay on the old loop until it is asked for.
  return { ok: true, runId, route: 'legacy', source: 'default' };
}

// ── Legacy reference mapping ─────────────────────────────────────────────

export type LegacyReferenceKind =
  | 'kstar-task'
  | 'kstar-requirement'
  | 'kstar-episode'
  | 'kstar-review'
  | 'cogseed-task'
  | 'run'
  | 'conversation';

export const LEGACY_REFERENCE_KINDS: readonly LegacyReferenceKind[] = Object.freeze([
  'kstar-task',
  'kstar-requirement',
  'kstar-episode',
  'kstar-review',
  'cogseed-task',
  'run',
  'conversation',
]);

export type LegacyMappingStatus = 'mapped' | 'missing' | 'ambiguous';

export interface LegacyMappingEntry {
  legacyId: string;
  kind: LegacyReferenceKind;
  /** Owner record (current task/conversation) the legacy reference belongs to. */
  ownerId: string;
  /** Only on `mapped`: the resolved target record. Absent when unresolved. */
  targetId?: string;
  mappedAt: string;
  status: LegacyMappingStatus;
}

/**
 * One mapping decision. `missing`/`ambiguous` carry no target at all — the
 * absence is the fact. `ownerId` always says where the lookup happened.
 */
export type MapLegacyReferenceInput =
  | {
      legacyId: string;
      kind: LegacyReferenceKind;
      status: 'mapped';
      ownerId: string;
      targetId: string;
    }
  | { legacyId: string; kind: LegacyReferenceKind; status: 'missing'; ownerId: string }
  | { legacyId: string; kind: LegacyReferenceKind; status: 'ambiguous'; ownerId: string };

export type MapLegacyReferenceResult =
  | { ok: true; created: boolean; entry: LegacyMappingEntry }
  | {
      ok: false;
      code: 'legacy_map_conflict';
      legacyId: string;
      kind: LegacyReferenceKind;
      existing: LegacyMappingEntry;
      requested: { status: LegacyMappingStatus; ownerId: string; targetId?: string };
    };

export interface LegacyBridgeDeps {
  /** Clock for the `mappedAt` data field (tests inject a fixed clock). */
  now?: () => string;
}

export const LEGACY_MAP_COLLECTION = 'legacy-map';
export const LEGACY_MAP_RECORD_ID = 'map';

export interface LegacyMapRecord extends KstarJsonRecord {
  schemaVersion: 1;
  /** Store owner = the user id. Entry-level `ownerId` is the owner record. */
  ownerId: string;
  id: 'map';
  /** Append-only: entries are never rewritten, reordered or removed. */
  entries: LegacyMappingEntry[];
  updatedAt: string;
}

function isMappingEntry(value: unknown): value is LegacyMappingEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (!isOpaqueIdentity(row.legacyId)) return false;
  if (!LEGACY_REFERENCE_KINDS.includes(row.kind as LegacyReferenceKind)) return false;
  if (!safeId(row.ownerId)) return false;
  if (typeof row.mappedAt !== 'string' || !row.mappedAt) return false;
  if (row.status !== 'mapped' && row.status !== 'missing' && row.status !== 'ambiguous') return false;
  if (row.status === 'mapped') return safeId(row.targetId);
  // An unresolved entry must not carry a target. `null` is not "absent".
  return row.targetId === undefined;
}

function validateLegacyMapRecord(userId: string, record: KstarJsonRecord): LegacyMapRecord {
  if (
    record.schemaVersion !== KSTAR_SCHEMA_VERSION
    || record.ownerId !== userId
    || record.id !== LEGACY_MAP_RECORD_ID
  ) {
    throw new Error('malformed legacy map record');
  }
  const entries = record.entries;
  if (!Array.isArray(entries) || !entries.every(isMappingEntry)) {
    throw new Error('malformed legacy map record');
  }
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new Error('malformed legacy map record');
  }
  return record as unknown as LegacyMapRecord;
}

/** Read the persisted map. A malformed map is an error, not an empty map. */
export async function readLegacyMap(userId: string): Promise<LegacyMapRecord | null> {
  if (!safeId(userId)) throw new Error('invalid kstar legacy map user id');
  const raw = await readKstarJsonRecord(userId, LEGACY_MAP_COLLECTION, LEGACY_MAP_RECORD_ID);
  return raw ? validateLegacyMapRecord(userId, raw) : null;
}

/**
 * `fileEditLock` is keyed by path, and the kstar store already takes the record
 * path lock inside every write. Taking that same key again here would deadlock
 * (the mutex is not reentrant), so the read-modify-write serializes on a sibling
 * key while the write itself still goes through the store.
 */
function legacyMapEditLock(userId: string) {
  return fileEditLock(`${kstarRecordPath(userId, LEGACY_MAP_COLLECTION, LEGACY_MAP_RECORD_ID)}:rmw`);
}

function mappingTimestamp(now: (() => string) | undefined): string {
  const value = now ? now() : nowIso();
  if (typeof value !== 'string' || !value.trim()) throw new Error('invalid legacy map timestamp');
  return value;
}

function normalizeMappingInput(input: MapLegacyReferenceInput): {
  legacyId: string;
  kind: LegacyReferenceKind;
  status: LegacyMappingStatus;
  ownerId: string;
  targetId?: string;
} {
  if (!input || typeof input !== 'object') throw new Error('invalid legacy reference mapping input');
  const legacyId = requireIdentity(input.legacyId, 'legacy reference id');
  const kind = input.kind;
  if (!LEGACY_REFERENCE_KINDS.includes(kind)) throw new Error('invalid legacy reference kind');
  if (!safeId(input.ownerId)) throw new Error('invalid legacy reference owner id');
  const status = input.status;
  if (status === 'mapped') {
    if (!safeId(input.targetId)) throw new Error('invalid legacy reference target id');
    return { legacyId, kind, status, ownerId: input.ownerId, targetId: input.targetId };
  }
  if (status !== 'missing' && status !== 'ambiguous') throw new Error('invalid legacy reference mapping status');
  // Runtime guard for JS callers: absence is semantic, never a filled-in value.
  if (Object.prototype.hasOwnProperty.call(input, 'targetId')) {
    throw new Error('unresolved legacy reference must not carry a target id');
  }
  return { legacyId, kind, status, ownerId: input.ownerId };
}

/**
 * Record (append-only) what one legacy id resolves to.
 *
 * - Replaying the same id+kind+target is a no-op (`created: false`).
 * - A different target for an already resolved id is a conflict: the first
 *   mapping stays on disk and the caller must surface it.
 * - A previously `missing`/`ambiguous` id that is resolved later is appended as
 *   a new fact (that is what makes a failed mapping recoverable); the earlier
 *   entry is kept, so history is never rewritten.
 * - The legacy record itself is never read or written here.
 */
export async function mapLegacyReference(
  userId: string,
  input: MapLegacyReferenceInput,
  deps: LegacyBridgeDeps = {},
): Promise<MapLegacyReferenceResult> {
  if (!safeId(userId)) throw new Error('invalid kstar legacy map user id');
  const normalized = normalizeMappingInput(input);
  const entry: LegacyMappingEntry = {
    legacyId: normalized.legacyId,
    kind: normalized.kind,
    ownerId: normalized.ownerId,
    ...(normalized.targetId !== undefined ? { targetId: normalized.targetId } : {}),
    mappedAt: mappingTimestamp(deps.now),
    status: normalized.status,
  };

  return legacyMapEditLock(userId).runExclusive(async (): Promise<MapLegacyReferenceResult> => {
    const existing = await readLegacyMap(userId);
    const current = existing?.entries.find(candidate =>
      candidate.kind === normalized.kind && candidate.legacyId === normalized.legacyId);

    if (current) {
      if (
        current.status === entry.status
        && current.ownerId === entry.ownerId
        && current.targetId === entry.targetId
      ) {
        return { ok: true, created: false, entry: current };
      }
      // A resolved mapping is never overwritten or downgraded. An unresolved
      // mapping (missing/ambiguous) may still be resolved later: recovery is an
      // append, never a rewrite of the earlier entry.
      if (current.status === 'mapped') {
        log.warn('legacy reference mapping conflict', {
          kind: entry.kind,
          legacyId: entry.legacyId,
          existingStatus: current.status,
          requestedStatus: entry.status,
        });
        return {
          ok: false,
          code: 'legacy_map_conflict',
          legacyId: entry.legacyId,
          kind: entry.kind,
          existing: current,
          requested: {
            status: entry.status,
            ownerId: entry.ownerId,
            ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
          },
        };
      }
    }

    const record: LegacyMapRecord = {
      schemaVersion: KSTAR_SCHEMA_VERSION,
      ownerId: userId,
      id: LEGACY_MAP_RECORD_ID,
      entries: existing ? [...existing.entries, entry] : [entry],
      updatedAt: entry.mappedAt,
    };
    if (existing) await replaceKstarJsonRecord(userId, LEGACY_MAP_COLLECTION, record);
    else await writeKstarJsonRecord(userId, LEGACY_MAP_COLLECTION, record);
    return { ok: true, created: true, entry };
  });
}

// ── waiting_user restart ─────────────────────────────────────────────────

export type WaitingStatePart = 'token' | 'snapshot' | 'run' | 'route';

export interface RestoreWaitingUserInput {
  runId: string;
  /** Persisted route of the waiting run. */
  route?: unknown;
  /** Persisted confirmation token reference (never the token body). */
  token?: unknown;
  /** Persisted scan/snapshot reference the token is bound to. */
  snapshot?: unknown;
}

export type WaitingRestoreResult =
  | {
      action: 'resume_original';
      runId: string;
      tokenRef: string;
      snapshotRef: string;
      route: ExecutionRoute;
      /** The task was and stays waiting; the reply resumes it. */
      taskStatus: 'waiting_user';
      recoverable: false;
      opensNewTask: false;
    }
  | {
      action: 'held';
      code: 'waiting_state_missing' | 'legacy_route_unreadable';
      runId: string;
      missing: WaitingStatePart[];
      unreadable: WaitingStatePart[];
      taskStatus: 'waiting_user';
      recoverable: false;
      opensNewTask: false;
    };

function readWaitingRef(
  value: unknown,
  part: WaitingStatePart,
  missing: WaitingStatePart[],
  unreadable: WaitingStatePart[],
): string | undefined {
  if (value === undefined) {
    missing.push(part);
    return undefined;
  }
  if (!isOpaqueIdentity(value)) {
    unreadable.push(part);
    return undefined;
  }
  return value;
}

/**
 * Decide how a restarted `waiting_user` run continues.
 *
 * Only a complete token + snapshot + run + route may resume, and it resumes the
 * original task. Anything missing is a hold: the run must not be turned into
 * `recoverable`, and no new task may be opened — a restart is not a reason to
 * discard the user's pending confirmation.
 *
 * Pure: the persisted waiting state is an input, so this function cannot
 * fabricate a token or a snapshot by reading some other record.
 */
export function restoreWaitingUser(userId: string, input: RestoreWaitingUserInput): WaitingRestoreResult {
  if (!safeId(userId)) throw new Error('invalid kstar waiting restore user id');
  const runId = requireIdentity(input?.runId, 'waiting run id');
  const missing: WaitingStatePart[] = [];
  const unreadable: WaitingStatePart[] = [];
  const tokenRef = readWaitingRef(input.token, 'token', missing, unreadable);
  const snapshotRef = readWaitingRef(input.snapshot, 'snapshot', missing, unreadable);
  let route: ExecutionRoute | undefined;
  if (input.route === undefined) {
    missing.push('route');
  } else if (isExecutionRoute(input.route)) {
    route = input.route;
  } else {
    unreadable.push('route');
  }

  if (!tokenRef || !snapshotRef || !route) {
    // An unreadable route is the more specific diagnosis; otherwise the state
    // is simply incomplete and the pending confirmation cannot be resumed.
    const code = unreadable.includes('route') ? 'legacy_route_unreadable' : 'waiting_state_missing';
    log.warn('held waiting_user restore', { runId, code, missing, unreadable });
    return {
      action: 'held',
      code,
      runId,
      missing,
      unreadable,
      taskStatus: 'waiting_user',
      recoverable: false,
      opensNewTask: false,
    };
  }
  return {
    action: 'resume_original',
    runId,
    tokenRef,
    snapshotRef,
    route,
    taskStatus: 'waiting_user',
    recoverable: false,
    opensNewTask: false,
  };
}

// ── Legacy batch migration planning ──────────────────────────────────────

export type LegacyBatchSkipReason = 'already_mapped' | 'unreadable' | 'duplicate';

export interface LegacyBatchSkip {
  /** Position in the caller's input list; stable for the same list. */
  inputIndex: number;
  /** Present only when a usable legacy id could be read (absence is semantic). */
  legacyId?: string;
  reason: LegacyBatchSkipReason;
}

/** An entry a later run must try again; it is never silently dropped. */
export interface LegacyBatchRetryItem {
  inputIndex: number;
  legacyId?: string;
  reason: 'unreadable';
}

export interface LegacyMigrationEntry {
  legacyId: string;
  kind: LegacyReferenceKind;
}

export interface LegacyMigrationBatch {
  /** Deterministic id: derived from the batch's own ordered entries. */
  batchId: string;
  entries: LegacyMigrationEntry[];
  /** Entries skipped inside this batch's input window (see plan.skipped). */
  skipped: LegacyBatchSkip[];
}

export interface LegacyBatchPlanInput {
  /** Raw legacy entries in stored order; each one is shape-checked. */
  entries: readonly unknown[];
  /** Legacy refs that already have a resolved mapping in the legacy map. */
  alreadyMapped?: readonly LegacyMigrationEntry[];
  /** Last completed legacy id from a previous plan; planning resumes after it. */
  resumeAfter?: string;
  /** Entries per batch (default 25). */
  batchSize?: number;
}

export interface LegacyBatchPlan {
  /** Ordered units of work; a plan with nothing to do has no batches. */
  batches: LegacyMigrationBatch[];
  /** Every skipped entry in input order (a flattened view of the batches). */
  skipped: LegacyBatchSkip[];
  /** Unreadable entries to carry in the completion stamp for the next run. */
  retry: LegacyBatchRetryItem[];
  /** Resume point actually used; `null` when planning started at the beginning. */
  resumeAfter: string | null;
  /** Id to persist once every batch completed; `null` when there is no work. */
  checkpoint: string | null;
  totalEntries: number;
  plannedEntries: number;
  /** Planning old history never rewrites it. */
  mutatesHistory: false;
}

const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 500;

function normalizeBatchSize(value: unknown): number {
  if (value === undefined) return DEFAULT_BATCH_SIZE;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_BATCH_SIZE) {
    throw new Error('invalid legacy batch size');
  }
  return value;
}

function parseLegacyEntry(raw: unknown): { ok: true; entry: LegacyMigrationEntry } | { ok: false; legacyId?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const row = raw as Record<string, unknown>;
  const legacyId = typeof row.legacyId === 'string' ? row.legacyId.trim() : '';
  if (!isOpaqueIdentity(legacyId)) return { ok: false };
  if (!LEGACY_REFERENCE_KINDS.includes(row.kind as LegacyReferenceKind)) {
    // The id is readable even when the kind is not, so retry can name it.
    return { ok: false, legacyId };
  }
  return { ok: true, entry: { legacyId, kind: row.kind as LegacyReferenceKind } };
}

function mappingKey(kind: LegacyReferenceKind, legacyId: string): string {
  return `${kind}\u0000${legacyId}`;
}

function batchIdFor(entries: readonly LegacyMigrationEntry[]): string {
  const digest = createHash('sha256');
  for (const entry of entries) {
    digest.update(entry.kind);
    digest.update('\u0000');
    digest.update(entry.legacyId);
    digest.update('\u0001');
  }
  return `legacy-batch-${digest.digest('hex').slice(0, 16)}`;
}

/**
 * Plan the batches for mapping old history. Pure: it reads no store and writes
 * nothing, so a plan can be recomputed from its input at any time.
 *
 * - Entries that already have a resolved mapping are skipped as
 *   `already_mapped`; running the same plan again is a no-op.
 * - Entries whose stored shape cannot be read are skipped as `unreadable` and
 *   repeated in `retry` (the completion stamp), because a failed item may never
 *   be silently dropped.
 * - `resumeAfter` skips entries up to and including the last completed id. A
 *   resume point that is not in this input plans from the beginning: re-mapping
 *   is idempotent, so that can repeat work but never skips unplanned work.
 */
export function planLegacyBatchMigration(input: LegacyBatchPlanInput): LegacyBatchPlan {
  if (!input || !Array.isArray(input.entries)) throw new Error('invalid legacy migration entries');
  const batchSize = normalizeBatchSize(input.batchSize);
  const resumeAfter = input.resumeAfter;
  if (resumeAfter !== undefined && (typeof resumeAfter !== 'string' || !resumeAfter)) {
    throw new Error('invalid legacy resume checkpoint');
  }
  const alreadyMapped = new Set<string>();
  for (const ref of input.alreadyMapped ?? []) {
    if (!ref || typeof ref !== 'object' || !isOpaqueIdentity(ref.legacyId)
      || !LEGACY_REFERENCE_KINDS.includes(ref.kind)) {
      throw new Error('invalid legacy map reference');
    }
    alreadyMapped.add(mappingKey(ref.kind, ref.legacyId));
  }

  const skipped: LegacyBatchSkip[] = [];
  const retry: LegacyBatchRetryItem[] = [];
  const batches: LegacyMigrationBatch[] = [];
  const seen = new Set<string>();
  let pendingSkips: LegacyBatchSkip[] = [];
  let open: { entries: LegacyMigrationEntry[]; skipped: LegacyBatchSkip[] } | null = null;

  const recordSkip = (skip: LegacyBatchSkip): void => {
    skipped.push(skip);
    if (open) open.skipped.push(skip);
    else pendingSkips.push(skip);
  };

  const parsedEntries = input.entries.map((raw, index) => ({ index, parsed: parseLegacyEntry(raw) }));
  // A resume point that is not in this input starts the plan from the
  // beginning: re-mapping is idempotent, so that can repeat work but never
  // skips unplanned work.
  const resumeIndex = resumeAfter === undefined
    ? -1
    : parsedEntries.findIndex(item => item.parsed.ok && item.parsed.entry.legacyId === resumeAfter);
  const resumePointFound = resumeIndex >= 0;
  const planFrom = resumePointFound ? resumeIndex + 1 : 0;

  for (const item of parsedEntries) {
    const index = item.index;
    const parsed = item.parsed;
    if (parsed.ok === false) {
      // Unreadable shapes cannot be placed relative to a resume point, so they
      // are always reported — never assumed completed.
      const skip: LegacyBatchSkip = {
        inputIndex: index,
        ...(parsed.legacyId ? { legacyId: parsed.legacyId } : {}),
        reason: 'unreadable',
      };
      recordSkip(skip);
      retry.push({
        inputIndex: index,
        ...(parsed.legacyId ? { legacyId: parsed.legacyId } : {}),
        reason: 'unreadable',
      });
      continue;
    }

    // Entries up to and including the checkpoint were completed already.
    if (index < planFrom) continue;

    const entry = parsed.entry;
    const key = mappingKey(entry.kind, entry.legacyId);
    if (seen.has(key)) {
      recordSkip({
        inputIndex: index,
        legacyId: entry.legacyId,
        reason: 'duplicate',
      });
      continue;
    }
    seen.add(key);
    if (alreadyMapped.has(key)) {
      recordSkip({
        inputIndex: index,
        legacyId: entry.legacyId,
        reason: 'already_mapped',
      });
      continue;
    }

    if (!open) {
      open = { entries: [], skipped: pendingSkips };
      pendingSkips = [];
    }
    open.entries.push(entry);
    if (open.entries.length >= batchSize) {
      batches.push({ batchId: batchIdFor(open.entries), entries: open.entries, skipped: open.skipped });
      open = null;
    }
  }
  if (open) {
    batches.push({ batchId: batchIdFor(open.entries), entries: open.entries, skipped: open.skipped });
  }

  const lastBatch = batches[batches.length - 1];
  const lastEntry = lastBatch ? lastBatch.entries[lastBatch.entries.length - 1] : undefined;
  return {
    batches,
    skipped,
    retry,
    resumeAfter: resumePointFound && typeof resumeAfter === 'string' ? resumeAfter : null,
    checkpoint: lastEntry ? lastEntry.legacyId : null,
    totalEntries: input.entries.length,
    plannedEntries: batches.reduce((count, batch) => count + batch.entries.length, 0),
    mutatesHistory: false,
  };
}
