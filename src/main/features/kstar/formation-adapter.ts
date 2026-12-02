/**
 * KSTAR formation adapter (P3) — durable processing reference, draft
 * submission and the human-confirmed commit hand-off.
 *
 * THREE DISTINCT AUTHORITIES (D05 / D06 / D08 / D12)
 * --------------------------------------------------
 * 1. Foreground execution facts: the `ExecutionInstance` and its host-bound
 *    `ObservationEnvelope`s are the only source of "what really happened".
 *    `buildFormationReference` freezes their ids/refs into a recoverable
 *    reference. It never rebuilds an episode from the final answer text and
 *    never copies free-form bodies: ids, paths, hashes and bounded evidence
 *    pointers only (R10).
 * 2. Learning admission (`learning-admission`): whether KSTAR learning may
 *    produce anything at all is decided by the *current* authorization and
 *    the human-confirmation rules. D08: an existing nightly/non-KSTAR grant
 *    is not a KSTAR permanent-write authority. D06: new KSTAR learning stops
 *    at a draft candidate; permanent knowledge writes and skill activation
 *    need a current human confirmation bound to the exact body.
 * 3. Knowledge-home writer: this module never writes the ontology or a skill
 *    revision itself. `commitKnowledgeDraft` verifies the human confirmation
 *    binding and then delegates to an injected writer, returning `committed`
 *    only with a real receipt.
 *
 * DRAFT-ONLY LIMIT
 * ----------------
 * `submitFormationDraft` only enqueues a draft. It never writes permanent
 * knowledge and never activates a skill. The enqueue itself is injected: this
 * module starts no scheduler, timer, worker or process. Without an injected
 * trigger the result is `pending` (`background_trigger_unavailable`), and
 * without a reported background quota (D13) it is `pending` too — the adapter
 * refuses to invent a quota or to spend one it cannot see.
 *
 * STORAGE NOTE (P0 constraint)
 * ----------------------------
 * The public reference identity is `fref:<instanceId>` (deterministic, no
 * randomUUID/Date.now). The P0 record store only accepts path-safe ids
 * (`storage.safeId`), so the durable record id is a deterministic projection
 * (`fref-<instanceId>` for safe ids, `fref-h<sha256>` otherwise) and the
 * public `referenceId` is stored in the body. Replays therefore stay
 * idempotent and a different body for the same reference still conflicts.
 */

import { createHash } from 'node:crypto';

import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { assertAuthorizationCurrent, type AuthorizationAdapterDeps, type CurrentAuthorization, type NormalizedCaptureAuthorization } from './authorization-adapter';
import {
  acquireFormationSubmissionLease, formationReferenceHash, readFormationSubmission, writeFormationSubmission,
  type FormationSubmissionBinding,
} from './formation-submission-store';
import { readKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { kstarRecordPath } from './paths';
import { fileEditLock } from '../../util/locks';
import {
  isOpaqueIdentity,
  executionMatchesHostRequest,
  validateExecutionSourceIdentity,
  validateExecutionBinding,
  validateKnowledgeRef,
  validateExecutionInstance,
  validateObservationEnvelope,
  validateObservationReference,
  type ExecutionInstance,
  type KnowledgeRef,
  type ObservationEnvelope,
  type ObservationKind,
  type ObservationOutcome,
} from './execution-contract';
import { executionRunIdForRequest } from './execution-instance-service';
import {
  admitLearningWrite,
  confirmationMatches,
  confirmationMismatchReasons,
  type ContentIdentity,
  type ConfirmationBinding,
  type KnowledgeHome,
  type LearningReasonCode,
} from './learning-admission';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.formation-adapter');

export const FORMATION_REF_SCHEMA_VERSION = 1;
export const FORMATION_REF_COLLECTION = 'formation-refs';
export const FORMATION_DRAFT_COLLECTION = 'formation-drafts';
/** Bounded evidence pointer list (R10): never an unbounded body dump. */
export const FORMATION_EVIDENCE_REF_LIMIT = 64;

export type FormationReasonCode =
  | LearningReasonCode
  | 'reference_id_invalid'
  | 'reference_not_found'
  | 'reference_unreadable'
  | 'draft_state_unreadable'
  | 'draft_state_write_failed'
  | 'submission_busy'
  | 'submission_unknown'
  | 'submission_binding_conflict'
  | 'dispatch_state_unknown'
  | 'dispatch_state_changed'
  | 'atomic_dispatch_unavailable'
  | 'receipt_lookup_failed'
  | 'receipt_binding_invalid'
  | 'draft_enqueued'
  | 'existing'
  | 'background_trigger_unavailable'
  | 'enqueue_failed'
  | 'enqueue_receipt_missing'
  | 'enqueue_receipt_invalid'
  | 'invalid_target'
  | 'commit_trigger_unavailable'
  | 'commit_conflict'
  | 'commit_failed'
  | 'commit_receipt_missing'
  | 'knowledge_committed'
  | 'invalid_request'
  | 'no_active_instance'
  | 'reference_build_failed';

// ── Reference identity ───────────────────────────────────────────────────

function assertInstanceId(instanceId: unknown): string {
  if (typeof instanceId !== 'string' || instanceId.trim().length === 0) {
    throw new Error('formation reference requires a non-empty instance id');
  }
  return instanceId.trim();
}

/** Public reference id: `fref:<instanceId>`. Deterministic, never random. */
export function formationReferenceId(instanceId: string): string {
  return `fref:${assertInstanceId(instanceId)}`;
}

function parseReferenceId(referenceId: unknown): string {
  if (typeof referenceId !== 'string' || !referenceId.startsWith('fref:')) {
    throw new Error('invalid formation reference id');
  }
  return assertInstanceId(referenceId.slice('fref:'.length));
}

/** Path-safe suffix for a record id; the public id keeps its `fref:` form. */
function recordIdSuffix(instanceId: string): string {
  return safeId(instanceId) ? instanceId : `h${createHash('sha256').update(instanceId).digest('hex').slice(0, 32)}`;
}

export function formationRecordIdForInstance(instanceId: string): string {
  return `fref-${recordIdSuffix(assertInstanceId(instanceId))}`;
}

export function formationRecordIdForReference(referenceId: string): string {
  return formationRecordIdForInstance(parseReferenceId(referenceId));
}

export function formationDraftRecordIdForReference(referenceId: string): string {
  return `fdraft-${recordIdSuffix(parseReferenceId(referenceId))}`;
}

// ── Reference record ─────────────────────────────────────────────────────

export interface FormationObservationRef {
  observationId: string;
  actionRef: string;
  kind: ObservationKind;
  sequence: number;
  at: string;
  outcome?: ObservationOutcome;
  receiptRef?: string;
  verifierRef?: string;
  evidenceRefs?: string[];
  reasonCode?: string;
}

export interface FormationReferenceRecord extends KstarJsonRecord {
  schemaVersion: typeof FORMATION_REF_SCHEMA_VERSION;
  /** Public reference identity, `fref:<instanceId>` (see storage note). */
  referenceId: string;
  source: 'kstar_formation';
  /** D06: this reference may feed a draft only, never a permanent write. */
  writeLimit: 'draft_only';
  instanceId: string;
  traceId: string;
  taskId: string;
  runId: string;
  taskRevision: string;
  supersedesInstanceId?: string;
  kstarOrigin?: ExecutionInstance['kstarOrigin'];
  continuation?: ExecutionInstance['continuation'];
  binding: ExecutionInstance['binding'];
  knowledgeRefs: KnowledgeRef[];
  situationRef: string;
  taskSpecRef: string;
  policyVersion: string;
  budgetRef: string;
  /** Host-bound observation identities in execution order, ids only. */
  observationRefs: FormationObservationRef[];
  /** Bounded, sorted evidence pointers (ids/paths/hashes only). */
  evidenceRefs: string[];
  evidenceRefsTruncated?: true;
  recordedAt: string;
}

export interface BuildFormationReferenceInput {
  instance: ExecutionInstance;
  observations: readonly ObservationEnvelope[];
  /** Extra evidence pointers from the host (ids/paths/hashes only). */
  evidenceRefs?: readonly string[];
  /**
   * Exact task-end timestamp. Omit to derive it from the newest observation —
   * which keeps a same-input replay byte-identical. When there are no
   * observations at all, `now()` is the only honest source, so pass
   * `recordedAt` if the reference must replay exactly.
   */
  recordedAt?: string;
  now?: () => string;
}

function assertIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
    throw new Error(`formation reference ${label} must be an ISO timestamp`);
  }
  return value;
}

/**
 * Freeze one execution instance + its observations into a deterministic,
 * recoverable reference. Same inputs => same body => idempotent replay; a
 * different body for the same instance id is a real conflict (surfaced by the
 * store, and logged here).
 */
export async function buildFormationReference(
  userId: string,
  input: BuildFormationReferenceInput,
): Promise<FormationReferenceRecord> {
  if (!input || !input.instance) throw new Error('formation reference requires an execution instance');
  const parsedInstance = validateExecutionInstance(input.instance);
  if (parsedInstance.ok === false) {
    throw new Error(`formation reference requires a valid execution instance: ${parsedInstance.code}`);
  }
  const instance = parsedInstance.value;
  if (!Array.isArray(input.observations)) throw new Error('formation reference requires the observation list');

  const observationRefs: FormationObservationRef[] = [];
  const seen = new Map<string, FormationObservationRef>();
  for (const raw of input.observations) {
    const parsed = validateObservationEnvelope(raw);
    if (parsed.ok === false) {
      throw new Error(`formation reference observation is not a valid envelope: ${parsed.code}`);
    }
    const observation = parsed.value;
    if (observation.instanceId !== instance.instanceId) {
      throw new Error('formation reference observation belongs to another instance');
    }
    if (observation.traceId !== instance.traceId || observation.taskId !== instance.taskId
      || observation.runId !== instance.runId) {
      throw new Error('formation reference observation belongs to another run');
    }
    const ref: FormationObservationRef = {
      observationId: observation.observationId,
      actionRef: observation.actionRef,
      kind: observation.kind,
      sequence: observation.sequence,
      at: observation.at,
      ...(observation.outcome !== undefined ? { outcome: observation.outcome } : {}),
      ...(observation.receiptRef !== undefined ? { receiptRef: observation.receiptRef } : {}),
      ...(observation.verifierRef !== undefined ? { verifierRef: observation.verifierRef } : {}),
      ...(observation.evidenceRefs !== undefined ? { evidenceRefs: [...observation.evidenceRefs] } : {}),
      ...(observation.reasonCode !== undefined ? { reasonCode: observation.reasonCode } : {}),
    };
    const previous = seen.get(ref.observationId);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(ref)) {
        throw new Error(`formation reference observation conflict: ${ref.observationId}`);
      }
      continue;
    }
    seen.set(ref.observationId, ref);
    observationRefs.push(ref);
  }
  observationRefs.sort((a, b) => a.sequence - b.sequence || a.observationId.localeCompare(b.observationId));

  const evidence = new Set<string>();
  for (const ref of input.evidenceRefs || []) {
    if (typeof ref !== 'string' || ref.trim().length === 0) {
      throw new Error('formation reference evidence refs must be non-empty strings');
    }
    evidence.add(ref.trim());
  }
  for (const observation of observationRefs) {
    if (observation.receiptRef) evidence.add(observation.receiptRef);
    if (observation.verifierRef) evidence.add(observation.verifierRef);
    for (const ref of observation.evidenceRefs || []) evidence.add(ref);
  }
  const sortedEvidence = [...evidence].sort();
  const evidenceRefsTruncated = sortedEvidence.length > FORMATION_EVIDENCE_REF_LIMIT;
  const evidenceRefs = evidenceRefsTruncated
    ? sortedEvidence.slice(0, FORMATION_EVIDENCE_REF_LIMIT)
    : sortedEvidence;

  let recordedAt: string;
  if (input.recordedAt !== undefined) {
    recordedAt = assertIsoTimestamp(input.recordedAt, 'recordedAt');
  } else if (observationRefs.length) {
    // Newest observation time is a durable, replay-stable timestamp (a wall
    // clock read would make an identical replay a conflict).
    recordedAt = observationRefs.reduce((newest, observation) => (
      Date.parse(observation.at) > Date.parse(newest) ? observation.at : newest
    ), observationRefs[0].at);
  } else {
    recordedAt = assertIsoTimestamp(input.now ? input.now() : new Date().toISOString(), 'recordedAt');
  }

  const record: FormationReferenceRecord = {
    schemaVersion: FORMATION_REF_SCHEMA_VERSION,
    ownerId: userId,
    id: formationRecordIdForInstance(instance.instanceId),
    referenceId: formationReferenceId(instance.instanceId),
    source: 'kstar_formation',
    writeLimit: 'draft_only',
    instanceId: instance.instanceId,
    traceId: instance.traceId,
    taskId: instance.taskId,
    runId: instance.runId,
    taskRevision: instance.taskRevision,
    ...(instance.supersedesInstanceId !== undefined
      ? { supersedesInstanceId: instance.supersedesInstanceId } : {}),
    ...(instance.kstarOrigin === undefined ? {} : { kstarOrigin: { ...instance.kstarOrigin } }),
    ...(instance.continuation === undefined ? {} : { continuation: { ...instance.continuation } }),
    binding: instance.binding,
    knowledgeRefs: instance.knowledgeRefs.map(ref => ({ ...ref })),
    situationRef: instance.situationRef,
    taskSpecRef: instance.taskSpecRef,
    policyVersion: instance.policyVersion,
    budgetRef: instance.budgetRef,
    observationRefs,
    evidenceRefs,
    ...(evidenceRefsTruncated ? { evidenceRefsTruncated: true as const } : {}),
    recordedAt,
  };

  try {
    const persisted = await readKstarJsonRecord(userId, FORMATION_REF_COLLECTION, record.id);
    if (persisted) {
      // Replay the persisted immutable projection, not a schema migration.
      // The historical builder omitted supported observation reason fields;
      // only those exact absences may be projected away for comparison.
      const existing = parseFormationReference(persisted, record.referenceId, record.id);
      const replay = { ...record, observationRefs: record.observationRefs.map((ref, index) => {
        const previous = existing.observationRefs[index];
        if (previous?.observationId === ref.observationId
          && !Object.prototype.hasOwnProperty.call(previous, 'reasonCode')) {
          const { reasonCode: _reason, ...legacyRef } = ref;
          return legacyRef;
        }
        return ref;
      }) };
      if (formationReferenceHash(replay) !== formationReferenceHash(existing)) {
        throw new Error('kstar formation-refs record conflict');
      }
      return existing;
    }
    return await writeKstarJsonRecord(userId, FORMATION_REF_COLLECTION, record);
  } catch (error) {
    // A same-id/different-body replay is a real conflict, not a transient
    // failure: leave it visible for the caller instead of overwriting facts.
    if (/conflict/i.test(error instanceof Error ? error.message : String(error))) {
      log.warn('formation reference conflict', { instanceId: instance.instanceId });
    }
    throw error;
  }
}

function parseFormationReference(
  record: KstarJsonRecord | null,
  referenceId: string,
  recordId: string,
): FormationReferenceRecord {
  if (!record) throw new Error('formation reference not found');
  const allowed = ['schemaVersion', 'ownerId', 'id', 'referenceId', 'source', 'writeLimit', 'instanceId', 'traceId', 'taskId',
    'runId', 'taskRevision', 'supersedesInstanceId', 'kstarOrigin', 'continuation', 'binding', 'knowledgeRefs', 'situationRef', 'taskSpecRef',
    'policyVersion', 'budgetRef', 'observationRefs', 'evidenceRefs', 'evidenceRefsTruncated', 'recordedAt'];
  if (record.schemaVersion !== FORMATION_REF_SCHEMA_VERSION || Object.keys(record).some(key => !allowed.includes(key))) {
    throw new Error('formation reference shape mismatch');
  }
  if (record.id !== recordId) throw new Error('formation reference record id mismatch');
  if (record.referenceId !== referenceId) throw new Error('formation reference identity mismatch');
  if (record.source !== 'kstar_formation') throw new Error('not a KSTAR formation reference');
  if (record.writeLimit !== 'draft_only') throw new Error('formation reference write limit mismatch');
  for (const key of ['instanceId', 'traceId', 'taskId', 'runId'] as const) {
    if (!isOpaqueIdentity(record[key])) throw new Error('formation reference identity missing');
  }
  if (formationReferenceId(record.instanceId as string) !== referenceId) throw new Error('formation reference instance identity mismatch');
  if (record.supersedesInstanceId !== undefined && (!isOpaqueIdentity(record.supersedesInstanceId)
    || record.supersedesInstanceId === record.instanceId)) throw new Error('formation reference predecessor mismatch');
  if (!validateExecutionSourceIdentity(record).ok) throw new Error('formation reference origin/continuation mismatch');
  for (const key of ['taskRevision', 'situationRef', 'taskSpecRef', 'policyVersion', 'budgetRef'] as const) {
    if (typeof record[key] !== 'string' || !(record[key] as string).trim()) throw new Error('formation reference field missing');
  }
  if (!validateExecutionBinding(record.binding).ok || !Array.isArray(record.knowledgeRefs)
    || record.knowledgeRefs.some(ref => !validateKnowledgeRef(ref).ok)) throw new Error('formation reference binding malformed');
  assertIsoTimestamp(record.recordedAt, 'recordedAt');
  if (record.evidenceRefsTruncated !== undefined && record.evidenceRefsTruncated !== true) {
    throw new Error('formation reference truncation malformed');
  }
  if (!Array.isArray(record.observationRefs)) throw new Error('formation reference observations missing');
  const seen = new Set<string>();
  for (const ref of record.observationRefs) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)
      || Object.keys(ref).some(key => !['observationId', 'actionRef', 'kind', 'sequence', 'at', 'outcome', 'receiptRef', 'verifierRef', 'evidenceRefs', 'reasonCode'].includes(key))) {
      throw new Error('formation reference observation malformed');
    }
    const parsed = validateObservationReference({ ...ref, schemaVersion: 1, traceId: record.traceId, taskId: record.taskId,
      runId: record.runId, instanceId: record.instanceId });
    if (!parsed.ok || seen.has(parsed.value.observationId)) throw new Error('formation reference observation malformed');
    seen.add(parsed.value.observationId);
  }
  if (!Array.isArray(record.evidenceRefs) || record.evidenceRefs.length > FORMATION_EVIDENCE_REF_LIMIT
    || record.evidenceRefs.some(ref => typeof ref !== 'string' || !ref.trim())) throw new Error('formation reference evidence missing');
  // Return original bytes' field order/absence; parsing must not migrate hashes.
  return record as FormationReferenceRecord;
}

interface LoadedFormationReference {
  recordId: string;
  reference: FormationReferenceRecord;
}

export async function loadFormationReference(
  userId: string,
  referenceId: unknown,
): Promise<{ ok: true; value: LoadedFormationReference } | { ok: false; reason: FormationReasonCode }> {
  let recordId: string;
  try {
    recordId = formationRecordIdForReference(String(referenceId || ''));
  } catch {
    return { ok: false, reason: 'reference_id_invalid' };
  }
  let raw: KstarJsonRecord | null;
  try {
    raw = await readKstarJsonRecord(userId, FORMATION_REF_COLLECTION, recordId);
  } catch (error) {
    log.warn('formation reference unreadable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: 'reference_unreadable' };
  }
  if (!raw) return { ok: false, reason: 'reference_not_found' };
  try {
    return { ok: true, value: { recordId, reference: parseFormationReference(raw, String(referenceId), recordId) } };
  } catch (error) {
    log.warn('formation reference malformed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: 'reference_unreadable' };
  }
}

// ── Draft submission ─────────────────────────────────────────────────────

export interface FormationDraftEnqueueInput {
  /** Receiver must retain this identity; it never changes on recovery. */
  idempotencyKey: string;
  referenceHash: string;
  referenceId: string;
  instanceId: string;
  /** Observation identities only — the trigger re-reads the facts itself. */
  observationRefs: string[];
  evidenceRefs: string[];
}

export interface FormationDraftRecord extends KstarJsonRecord {
  schemaVersion: 1;
  referenceId: string;
  draftId: string;
  status: 'draft';
  createdAt: string;
}

export interface SubmitFormationDraftInput {
  referenceId: string;
  authorization: CurrentAuthorization;
}

export interface FormationDispatchState {
  limit?: number;
  used?: number;
  foregroundCancelled?: boolean;
  foregroundExhausted?: boolean;
  /** Opaque owner revisions; missing must not be replaced with defaults. */
  foregroundRevision?: string;
  quotaRevision?: string;
}

export interface FormationDraftReceipt extends FormationSubmissionBinding {
  ownerId: string;
  draftId: string;
}

export interface FormationDispatchAdmission {
  source: 'kstar_formation';
  operation: 'automatic_background';
  /** Owner must compare all effective settings, not epoch equality alone. */
  authorization: NormalizedCaptureAuthorization & { grantEpoch: string };
  foregroundRevision: string;
  quotaRevision: string;
  limit: number;
  used: number;
  units: 1;
}

export interface FormationAtomicEnqueueInput extends FormationDraftEnqueueInput {
  ownerId: string;
  admission: FormationDispatchAdmission;
}

export type FormationDispatchRefusal = 'authorization_changed' | 'foreground_cancelled'
  | 'foreground_exhausted' | 'background_quota_exhausted' | 'dispatch_state_changed';

export type FormationAtomicEnqueueResult =
  | { status: 'accepted'; receipt: FormationDraftReceipt & {
      authorizationEpoch: string; foregroundRevision: string; quotaRevision: string; reservationRef: string;
    } }
  | { status: 'not_dispatched'; reason: FormationDispatchRefusal; binding: FormationSubmissionBinding & { ownerId: string } };

export interface FormationSubmitDeps {
  /** Production owner serializes local admissions across different references. */
  withDispatchAdmission?: <T>(operation: () => Promise<T>) => Promise<T>;
  /** @deprecated Unfenced enqueue cannot authorize dispatch and is never called. */
  enqueueDraft?: (input: FormationDraftEnqueueInput) => Promise<{ draftId: string }>;
  /**
   * REQUIRED receiving boundary for new work. The owner must serialize source/
   * stored authorization + epoch, foreground cancellation/exhaustion/revision,
   * and quota revision with one-unit reservation and durable idempotent enqueue.
   * A withDispatchAdmission implementation may keep its lock through final
   * authorization validation and publication; a read-then-callback is not enough.
   * `not_dispatched` attests NO publication/reservation, including on recovery;
   * a transport error or missing receipt is UNKNOWN, never this refusal.
   * The production draft receiver implements this capability; absent => pending.
   */
  enqueueDraftAtomically?: (input: FormationAtomicEnqueueInput) => Promise<FormationAtomicEnqueueResult>;
  /** Fresh reads from the owning settings service, never a queued view. */
  authorizationDeps?: AuthorizationAdapterDeps;
  /** Owning task cancellation/exhaustion and trigger ledger; missing is unknown. */
  readDispatchState?: (userId: string, referenceId: string) => Promise<FormationDispatchState | null>;
  /** Read-only authoritative recovery. A missing result never authorizes retry. */
  findDraftByIdempotencyKey?: (key: string) => Promise<FormationDraftReceipt | null>;
  /** @deprecated Static quota snapshots cannot authorize dispatch. */
  backgroundBudget?: { limit?: number; used?: number };
  /** Explicit calling-source admission; the retired generic producer defaults to held. */
  kstarSourceAdmitted?: () => boolean;
  now?: () => string;
  /** Production receipt consumer, after the submission claim is released. */
  afterDraftAccepted?: (referenceId: string) => Promise<unknown>;
}

export interface FormationSubmitResult {
  status: 'draft' | 'pending' | 'held' | 'failed';
  draftId?: string;
  reasons: FormationReasonCode[];
}

function defaultSourceAdmitted(): boolean {
  // The retired generic producer awaits Task2B source proof. PR candidates use
  // per-candidate admission; the independent draft receiver explicitly admits
  // only its draft source under a current user grant, never permanent writes.
  return false;
}

function parseFormationDraft(
  record: KstarJsonRecord | null,
  referenceId: string,
  recordId: string,
): FormationDraftRecord | null {
  if (!record) return null;
  if (record.id !== recordId) throw new Error('formation draft record id mismatch');
  if (record.referenceId !== referenceId) throw new Error('formation draft reference mismatch');
  if (typeof record.draftId !== 'string' || !record.draftId.trim()) throw new Error('formation draft id missing');
  if (record.status !== 'draft') throw new Error('formation draft status invalid');
  return record as FormationDraftRecord;
}

/**
 * Claim one reference locally, persist intent before enqueue, then retain an
 * accepted receipt or an unknown outcome. There is deliberately no blind retry
 * path: prepared may mean the previous host died AFTER the receiver accepted.
 * The local lease provides no distributed exactly-once guarantee; a future
 * receiver still owns durable idempotency and atomic quota reservations.
 */
export async function submitFormationDraft(
  userId: string,
  input: SubmitFormationDraftInput,
  deps: FormationSubmitDeps = {},
): Promise<FormationSubmitResult> {
  if (deps.withDispatchAdmission) {
    return deps.withDispatchAdmission(() => submitFormationDraft(userId, input, { ...deps, withDispatchAdmission: undefined }));
  }
  let draftRecordId: string;
  try { draftRecordId = formationDraftRecordIdForReference(input?.referenceId); } catch {
    return { status: 'failed', reasons: ['reference_id_invalid'] };
  }
  return fileEditLock(`${kstarRecordPath(userId, FORMATION_DRAFT_COLLECTION, draftRecordId)}.claim`)
    .runExclusive(async (): Promise<FormationSubmitResult> => {
      let lease: Awaited<ReturnType<typeof acquireFormationSubmissionLease>>;
      try { lease = await acquireFormationSubmissionLease(userId, input.referenceId); } catch {
        return { status: 'pending', reasons: ['draft_state_unreadable'] };
      }
      if (!lease) return { status: 'pending', reasons: ['submission_busy'] };
      const claim = lease;
      try {
        // Both reference and ledgers are re-read under the same host claim.
        const loaded = await loadFormationReference(userId, input.referenceId);
        if (loaded.ok === false) return { status: 'failed', reasons: [loaded.reason] };
        const { reference } = loaded.value;
        const binding: FormationSubmissionBinding = {
          referenceId: reference.referenceId,
          idempotencyKey: reference.referenceId,
          referenceHash: formationReferenceHash(reference),
        };
        const submission = await readFormationSubmission(userId, reference.referenceId);
        if (submission && (submission.referenceHash !== binding.referenceHash
          || submission.idempotencyKey !== binding.idempotencyKey)) {
          return { status: 'failed', reasons: ['submission_binding_conflict'] };
        }
        const raw = await readKstarJsonRecord(userId, FORMATION_DRAFT_COLLECTION, draftRecordId);
        const existing = parseFormationDraft(raw, reference.referenceId, draftRecordId);
        if (existing && (!submission || (submission.phase === 'accepted' && submission.draftId === existing.draftId))) {
          return { status: 'draft', draftId: existing.draftId, reasons: ['existing'] };
        }

        const accept = async (draftId: string, reason: 'existing' | 'draft_enqueued'): Promise<FormationSubmitResult> => {
          if (existing && existing.draftId !== draftId) return { status: 'pending', reasons: ['receipt_binding_invalid'] };
          try {
            await claim.assertOwned();
            await writeFormationSubmission(userId, { ...binding, phase: 'accepted', draftId });
            await claim.assertOwned();
            if (!existing) await writeKstarJsonRecord(userId, FORMATION_DRAFT_COLLECTION, {
              schemaVersion: 1, ownerId: userId, id: draftRecordId, referenceId: reference.referenceId,
              draftId, status: 'draft',
              createdAt: assertIsoTimestamp(deps.now?.() ?? new Date().toISOString(), 'createdAt'),
            } satisfies FormationDraftRecord);
            return { status: 'draft', draftId, reasons: [reason] };
          } catch {
            // Prepared/accepted remains durable even if the receipt mirror or
            // accepted transition cannot be written. Never report 'not done'.
            return { status: 'pending', draftId, reasons: ['draft_state_write_failed'] };
          }
        };
        if (submission && submission.phase !== 'prepared_not_dispatched') {
          if (submission.phase === 'accepted') return await accept(submission.draftId, 'existing');
          if (!deps.findDraftByIdempotencyKey) return { status: 'pending', reasons: ['submission_unknown'] };
          let receipt: FormationDraftReceipt | null;
          try { receipt = await deps.findDraftByIdempotencyKey(binding.idempotencyKey); } catch {
            return { status: 'pending', reasons: ['receipt_lookup_failed'] };
          }
          if (!receipt) return { status: 'pending', reasons: ['submission_unknown'] };
          if (receipt.ownerId !== userId || receipt.referenceId !== binding.referenceId
            || receipt.idempotencyKey !== binding.idempotencyKey || receipt.referenceHash !== binding.referenceHash
            || typeof receipt.draftId !== 'string' || !receipt.draftId.trim()) {
            return { status: 'pending', reasons: ['receipt_binding_invalid'] };
          }
          return await accept(receipt.draftId.trim(), 'existing');
        }

        const authorization = input.authorization && { ...input.authorization,
          capture: input.authorization.capture && { ...input.authorization.capture } };
        if (!authorization || authorization.source !== 'kstar_formation' || !authorization.capture) {
          return { status: 'held', reasons: ['authorization_unknown'] };
        }
        const sourceAdmitted = () => {
          try { return (deps.kstarSourceAdmitted ?? defaultSourceAdmitted)() === true; } catch { return false; }
        };
        if (!sourceAdmitted()) return { status: 'held', reasons: ['source_not_admitted'] };
        if (authorization.capture.stored !== true || authorization.automaticBackground?.allowed !== true) {
          return { status: 'held', reasons: ['authorization_changed'] };
        }
        if (typeof deps.enqueueDraftAtomically !== 'function') return {
          status: 'pending', reasons: [deps.enqueueDraft ? 'atomic_dispatch_unavailable' : 'background_trigger_unavailable'],
        };

        const dispatchGate = async (): Promise<
          { admission: FormationDispatchAdmission } | { refusal: FormationSubmitResult }
        > => {
          // State is read LAST, after the slower owning authorization check.
          // This narrows the local gap; only the owner transaction closes it.
          const current = await assertAuthorizationCurrent(userId, authorization, {
            ...deps.authorizationDeps, kstarSourceAdmitted: sourceAdmitted, operation: 'automatic_background',
          });
          if (!current.ok) return { refusal: { status: 'held', reasons: ['authorization_changed'] } };
          let state: FormationDispatchState | null;
          try { state = await deps.readDispatchState?.(userId, reference.referenceId) ?? null; } catch {
            return { refusal: { status: 'pending', reasons: ['dispatch_state_unknown'] } };
          }
          if (!state || typeof state.foregroundCancelled !== 'boolean' || typeof state.foregroundExhausted !== 'boolean') {
            return { refusal: { status: 'pending', reasons: ['dispatch_state_unknown'] } };
          }
          const admission = admitLearningWrite({
            authorization, artifactKind: 'draft_candidate', sourceAdmitted: sourceAdmitted(),
            backgroundBudget: { limit: state.limit, used: state.used },
            foreground: { cancelled: state.foregroundCancelled, exhausted: state.foregroundExhausted },
          });
          if (!admission.admitted) return { refusal: {
            status: admission.status === 'unknown' ? 'pending' : 'held', reasons: [...admission.reasons],
          } };
          if (typeof state.foregroundRevision !== 'string' || !state.foregroundRevision.trim()
            || typeof state.quotaRevision !== 'string' || !state.quotaRevision.trim()
            || typeof authorization.capture?.grantEpoch !== 'string' || !authorization.capture.grantEpoch.trim()
            || state.limit === undefined || state.used === undefined) {
            return { refusal: { status: 'pending', reasons: ['dispatch_state_unknown'] } };
          }
          return { admission: { source: 'kstar_formation', operation: 'automatic_background',
            authorization: { ...authorization.capture, grantEpoch: authorization.capture.grantEpoch },
            foregroundRevision: state.foregroundRevision, quotaRevision: state.quotaRevision,
            limit: state.limit, used: state.used, units: 1 } };
        };
        const preflight = await dispatchGate();
        if ('refusal' in preflight) return preflight.refusal;
        await claim.assertOwned();
        try { await writeFormationSubmission(userId, { ...binding, phase: 'prepared' }); } catch {
          return { status: 'pending', reasons: ['draft_state_write_failed'] };
        }
        // Disk persistence can take time: queued authorization, quota and task
        // status must all be re-read before crossing the actual trigger boundary.
        await claim.assertOwned();
        const notDispatched = async (result: FormationSubmitResult): Promise<FormationSubmitResult> => {
          try {
            await writeFormationSubmission(userId, { ...binding, phase: 'prepared_not_dispatched' }, claim);
            return result;
          } catch { return { status: 'pending', reasons: [...result.reasons, 'draft_state_write_failed'] }; }
        };
        const unknown = async (reason: 'enqueue_failed' | 'enqueue_receipt_missing' | 'enqueue_receipt_invalid'): Promise<FormationSubmitResult> => {
          try {
            await claim.assertOwned();
            await writeFormationSubmission(userId, { ...binding, phase: 'unknown', reason });
          } catch { return { status: 'pending', reasons: [reason, 'draft_state_write_failed'] }; }
          return { status: 'pending', reasons: [reason, 'submission_unknown'] };
        };
        // No intervening filesystem await after the final state read. A cancel
        // can still race any local read: the receiver MUST fence it atomically.
        const latest = await dispatchGate();
        if ('refusal' in latest) return await notDispatched(latest.refusal);
        let enqueued: FormationAtomicEnqueueResult;
        try {
          enqueued = await deps.enqueueDraftAtomically({ ...binding, ownerId: userId, admission: latest.admission,
            instanceId: reference.instanceId,
            observationRefs: reference.observationRefs.map(ref => ref.observationId), evidenceRefs: [...reference.evidenceRefs] });
        } catch { return await unknown('enqueue_failed'); }
        if (enqueued?.status === 'not_dispatched') {
          if (enqueued.binding?.ownerId !== userId || enqueued.binding.referenceId !== binding.referenceId
            || enqueued.binding.idempotencyKey !== binding.idempotencyKey || enqueued.binding.referenceHash !== binding.referenceHash) return await unknown('enqueue_receipt_invalid');
          if (!['authorization_changed', 'foreground_cancelled', 'foreground_exhausted',
            'background_quota_exhausted', 'dispatch_state_changed'].includes(enqueued.reason)) return await unknown('enqueue_receipt_invalid');
          return await notDispatched({ status: 'held', reasons: [enqueued.reason] });
        }
        if (enqueued?.status !== 'accepted' || !enqueued.receipt
          || typeof enqueued.receipt.draftId !== 'string' || !enqueued.receipt.draftId.trim()) return await unknown('enqueue_receipt_missing');
        const receipt = enqueued.receipt;
        if (receipt.ownerId !== userId || receipt.referenceId !== binding.referenceId
          || receipt.idempotencyKey !== binding.idempotencyKey || receipt.referenceHash !== binding.referenceHash
          || receipt.authorizationEpoch !== latest.admission.authorization.grantEpoch
          || receipt.foregroundRevision !== latest.admission.foregroundRevision || receipt.quotaRevision !== latest.admission.quotaRevision
          || typeof receipt.reservationRef !== 'string' || !receipt.reservationRef.trim()) return await unknown('enqueue_receipt_invalid');
        return await accept(receipt.draftId.trim(), 'draft_enqueued');
      } catch {
        return { status: 'pending', reasons: ['draft_state_unreadable'] };
      } finally {
        // A release failure cannot erase an accepted receipt or justify retry.
        await claim.release().catch(() => { log.warn('formation lease release failed'); });
      }
    }).then(async result => {
      if (result.status === 'draft' && deps.afterDraftAccepted) {
        await deps.afterDraftAccepted(input.referenceId).catch(() => { log.warn('formation consumer deferred', { referenceId: input.referenceId }); });
      }
      return result;
    });
}

// ── Human-confirmed commit hand-off ──────────────────────────────────────

export interface KnowledgeCommitRequest {
  referenceId: string;
  target: KnowledgeHome;
  contentHash: string;
  baseVersion: string;
  evidencePolicyVersion: string;
  confirmationId: string;
}

export interface CommitKnowledgeDraftInput {
  referenceId: string;
  /** The home that owns the authoritative write. */
  target: KnowledgeHome;
  /** The body identity the draft would write now. */
  current: ContentIdentity;
  /** The human confirmation of the exact body. */
  confirmation?: { confirmationId: string; binding: ConfirmationBinding } | null;
}

export interface FormationCommitDeps {
  /** The owning writer (ontology or skill revision transaction). */
  commit?: (input: KnowledgeCommitRequest) => Promise<{ receiptRef?: string }>;
}

export interface FormationCommitResult {
  status: 'committed' | 'pending' | 'rejected' | 'conflict' | 'failed';
  receiptRef?: string;
  reasons: FormationReasonCode[];
}

/**
 * Hand a confirmed draft to the knowledge-home writer.
 *
 * This function itself never writes permanent knowledge and never activates a
 * skill: it verifies the reference and the current human confirmation binding,
 * then delegates. A stale content hash/base version/evidence policy is
 * `rejected`, never silently re-confirmed. `committed` is returned only when
 * the writer returns a real receipt; without an injected writer the result is
 * `pending`.
 */
export async function commitKnowledgeDraft(
  userId: string,
  input: CommitKnowledgeDraftInput,
  deps: FormationCommitDeps = {},
): Promise<FormationCommitResult> {
  if (!input || (input.target !== 'ontology' && input.target !== 'skill')) {
    return { status: 'failed', reasons: ['invalid_target'] };
  }
  const loaded = await loadFormationReference(userId, input.referenceId);
  if (loaded.ok === false) return { status: 'failed', reasons: [loaded.reason] };
  const reference = loaded.value.reference;

  const confirmation = input.confirmation;
  if (!confirmation || typeof confirmation.confirmationId !== 'string'
    || confirmation.confirmationId.trim().length === 0 || !confirmation.binding) {
    return { status: 'rejected', reasons: ['human_confirmation_missing'] };
  }
  if (!confirmationMatches(confirmation.binding, input.current)) {
    return {
      status: 'rejected',
      reasons: confirmationMismatchReasons(confirmation.binding, input.current),
    };
  }
  if (!deps.commit) {
    return { status: 'pending', reasons: ['commit_trigger_unavailable'] };
  }

  let committed: { receiptRef?: string } | undefined;
  try {
    committed = await deps.commit({
      referenceId: reference.referenceId,
      target: input.target,
      contentHash: input.current.contentHash,
      baseVersion: input.current.baseVersion,
      evidencePolicyVersion: input.current.evidencePolicyVersion,
      confirmationId: confirmation.confirmationId.trim(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('knowledge draft commit failed', { instanceId: reference.instanceId, error: message });
    return /conflict/i.test(message)
      ? { status: 'conflict', reasons: ['commit_conflict'] }
      : { status: 'failed', reasons: ['commit_failed'] };
  }
  const receiptRef = committed && typeof committed.receiptRef === 'string' ? committed.receiptRef.trim() : '';
  if (!receiptRef) {
    // A writer that returns no receipt has not proven a commit. Never claim it.
    return { status: 'failed', reasons: ['commit_receipt_missing'] };
  }
  return { status: 'committed', receiptRef, reasons: ['knowledge_committed'] };
}

// ── Run-terminal capture (P3 wiring) ─────────────────────────────────────

export interface CaptureFormationForRunInput {
  taskId: string;
  requestId: string;
  /** Defaults to the shared host storage projection for requestId. */
  runId?: string;
}

export interface CaptureFormationForRunResult {
  status: 'no_instance' | 'built' | 'held' | 'pending' | 'failed';
  referenceId?: string;
  reasons: FormationReasonCode[];
}

/**
 * Persist the durable formation reference at a joint-v1 task's terminal
 * boundary, then hand it to the existing background trigger **only** through
 * the learned admission.
 *
 * Nothing here calls a model. With today's authorization (the KSTAR source is
 * still isolated) the admission returns `held`, so the reference is stored and
 * the reason is visible instead of a background job being started.
 */
export async function captureFormationForRun(
  userId: string,
  input: CaptureFormationForRunInput,
  deps: FormationSubmitDeps & {
    authorization?: CurrentAuthorization;
    runId?: string;
  } = {},
): Promise<CaptureFormationForRunResult> {
  if (!input || !isOpaqueIdentity(input.taskId) || !isOpaqueIdentity(input.requestId)) {
    return { status: 'failed', reasons: ['invalid_request'] };
  }
  const runId = input.runId || deps.runId || executionRunIdForRequest(input.requestId);
  const { readActiveExecutionInstance } = await import('./execution-instance-store');
  const { readInstanceObservations } = await import('./observation-service');
  const active = await readActiveExecutionInstance(userId, runId);
  if (!active) return { status: 'no_instance', reasons: ['no_active_instance'] };
  if (active.instance.taskId !== input.taskId) return { status: 'failed', reasons: ['invalid_request'] };
  const { readCogSeedTask } = await import('../cogseed_backend/task-store');
  const host = await readCogSeedTask(userId, input.taskId);
  if ((active.instance.continuation && !host)
    || (host && !executionMatchesHostRequest(active.instance, host, input.requestId))
    || (!host && active.instance.kstarOrigin && active.instance.kstarOrigin.requestId !== input.requestId)) {
    return { status: 'failed', reasons: ['invalid_request'] };
  }

  let referenceId: string;
  try {
    const reference = await buildFormationReference(userId, {
      instance: active.instance,
      observations: (await readInstanceObservations(userId, active.instance.instanceId)).observations,
      ...(deps.now ? { now: deps.now } : {}),
    });
    referenceId = reference.referenceId;
  } catch (error) {
    log.warn('formation reference build failed', {
      instanceId: active.instance.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'failed', reasons: ['reference_build_failed'] };
  }

  const authorization = deps.authorization
    ?? await (await import('./authorization-adapter')).readCurrentAuthorization(userId, {
      ...deps.authorizationDeps,
      source: 'kstar_formation',
      ...(deps.kstarSourceAdmitted ? { kstarSourceAdmitted: deps.kstarSourceAdmitted } : {}),
    }).catch(() => undefined);
  if (!authorization) return { status: 'failed', referenceId, reasons: ['authorization_unknown'] };

  const submitted = await submitFormationDraft(userId, { referenceId, authorization }, deps);
  const status = submitted.status === 'draft'
    ? 'built' as const
    : submitted.status === 'pending'
      ? 'pending' as const
      : submitted.status === 'held'
        ? 'held' as const
        : 'failed' as const;
  return { status, referenceId, reasons: submitted.reasons };
}
