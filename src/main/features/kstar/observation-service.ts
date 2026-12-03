/**
 * KSTAR observation service (P2) — host-owned identity, receipts, and derived
 * read views over the append-only observation log.
 *
 * The model proposes a fact; the host decides whose fact it is, whether the
 * receipt is real, and what a reader may conclude. Nothing here calls a model,
 * schedules work, or spawns a process.
 *
 * Invariants encoded here:
 * - Host-owned identity. An optional `hostBinding` must match the candidate
 *   exactly on trace/task/run/instance/action, and the stable `observationId`
 *   must be the deterministic `observationIdFor(identity)` value. A caller
 *   cannot record a fact against another instance or action.
 * - Append-only + idempotent replay. Identical replays report `existing`; a
 *   same-id/different-body record reports `conflict` as a typed *result* (not
 *   a throw) and leaves the stored fact untouched.
 * - A receipt is evidence, not prose. Settled/verified facts need a non-blank
 *   receipt ref, and a model's own claim marker (`model_claim`) is never a
 *   verifier. `unknown` is a real outcome and is preserved.
 * - A write that cannot be made durable throws `ObservationWriteFailedError`
 *   with `stopNewSideEffects: true`; the caller must stop producing new side
 *   effects instead of continuing without evidence.
 * - Unresolved is not success. A settled `unknown`, or an intent/started fact
 *   without a settled/verified follow-up, makes `hasUnresolvedSideEffect` true.
 * - Late evidence stays with its instance. Reads are per instance; a fact for a
 *   superseded instance is stored under that instance and never attributed to
 *   the active one.
 * - The summary is a derived view only; it never replaces the raw log.
 */

import { createLogger } from '../../logger';
import {
  observationIdFor,
  validateObservationEnvelope,
  type KstarContractCode,
  type ObservationEnvelope,
} from './execution-contract';
import {
  ObservationContractError,
  appendObservationRecord,
  observationConflictOf,
  readObservationRecords,
  type AppendObservationRecordResult,
} from './observation-store';

const log = createLogger('kstar.observation-service');

/** The marker a model uses to "verify" its own claim. A host verifier ref
 * never normalizes to this value; accepting it would turn self-report into a
 * verified fact. */
export const MODEL_CLAIM_VERIFIER_REF = 'model_claim';

const BOUND_IDENTITY_FIELDS = ['traceId', 'taskId', 'runId', 'instanceId', 'actionRef'] as const;

export type ObservationRejectionCode =
  | KstarContractCode
  | 'observation_identity_mismatch'
  | 'observation_verifier_invalid';

/** A candidate that the host refuses to record. Nothing is written. */
export class ObservationRejectedError extends Error {
  readonly code: ObservationRejectionCode;
  readonly detail?: string;

  constructor(code: ObservationRejectionCode, detail?: string) {
    super(`kstar observation rejected: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'ObservationRejectedError';
    this.code = code;
    this.detail = detail;
  }
}

/** The durable log could not be written (IO error, unwritable path, or an
 * unusable id segment). `stopNewSideEffects` is the caller's instruction: do
 * not keep acting without evidence. */
export class ObservationWriteFailedError extends Error {
  readonly code = 'OBSERVATION_WRITE_FAILED';
  readonly stopNewSideEffects = true as const;

  constructor(readonly observationId: string, cause?: unknown) {
    super(`failed to append kstar observation ${observationId}`, { cause });
    this.name = 'ObservationWriteFailedError';
  }
}

/** Identity the host believes the candidate belongs to. */
export interface ObservationHostBinding {
  traceId: string;
  taskId: string;
  runId: string;
  instanceId: string;
  actionRef: string;
}

export interface ObservationCandidate extends Omit<ObservationEnvelope, 'observationId'> {
  /** Host-derived stable id. When omitted the service derives it; an explicit
   * value must equal `observationIdFor(instanceId, actionRef, sequence)`. */
  observationId?: string;
  /** When supplied, every bound identity field must match the candidate. */
  hostBinding?: ObservationHostBinding;
}

export type AppendObservationStatus = 'added' | 'existing' | 'conflict';

export interface AppendObservationResult {
  status: AppendObservationStatus;
  /** Recorded envelope (`added`/`existing`), or the stored fact on conflict. */
  observation: ObservationEnvelope;
}

export interface ObservationSummary {
  intentCount: number;
  settledCount: number;
  verifiedCount: number;
  /** Last observation per host-assigned actionRef, in log order. */
  latestByAction: Record<string, ObservationEnvelope>;
}

export interface InstanceObservations {
  observations: ObservationEnvelope[];
  summary: ObservationSummary;
}

export interface ObservationServiceDeps {
  /** Persistence seam; defaults to the append-only store. Tests inject failures. */
  writer?: (userId: string, envelope: ObservationEnvelope) => Promise<AppendObservationRecordResult>;
  /** Read seam; defaults to the append-only store. */
  reader?: (userId: string, instanceId: string) => Promise<ObservationEnvelope[]>;
}

function assertHostBinding(
  input: ObservationCandidate,
  hostBinding: ObservationHostBinding | undefined,
): void {
  if (!hostBinding) return;
  for (const field of BOUND_IDENTITY_FIELDS) {
    const bound = hostBinding[field];
    const candidate = input[field];
    if (typeof bound !== 'string' || bound !== candidate) {
      throw new ObservationRejectedError(
        'observation_identity_mismatch',
        `${field} does not match the host binding`,
      );
    }
  }
}

function isModelClaimMarker(value: string): boolean {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_') === MODEL_CLAIM_VERIFIER_REF;
}

/** Contract validation guarantees presence; this is the extra "real receipt"
 * gate: a blank ref or a self-claiming verifier is not evidence. */
function assertRealReceipt(observation: ObservationEnvelope): void {
  if (observation.verifierRef !== undefined && isModelClaimMarker(observation.verifierRef)) {
    throw new ObservationRejectedError(
      'observation_verifier_invalid',
      'a model claim marker is not a verifier',
    );
  }
  if (observation.kind !== 'settled' && observation.kind !== 'verified') return;

  const receipt = observation.receiptRef;
  if (receipt !== undefined && receipt.trim().length === 0) {
    throw new ObservationRejectedError(
      'observation_receipt_missing',
      `${observation.kind} carries a blank receipt ref`,
    );
  }
  // `unknown` legitimately has no receipt — its reasonCode is the audit anchor.
  if (observation.outcome !== 'unknown' && (receipt === undefined || receipt.length === 0)) {
    throw new ObservationRejectedError(
      'observation_receipt_missing',
      `${observation.kind}:${String(observation.outcome)} needs a receipt ref`,
    );
  }
}

/**
 * Record one observation under host-owned identity.
 *
 * Model-supplied identity that disagrees with `hostBinding` is rejected; an
 * identical replay returns `existing`; a same-id/different-body record returns
 * `conflict` (with the already-stored fact); an unwritable log throws
 * {@link ObservationWriteFailedError}. Only rejections throw.
 */
export async function appendObservation(
  userId: string,
  input: ObservationCandidate,
  deps: ObservationServiceDeps = {},
): Promise<AppendObservationResult> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ObservationRejectedError('invalid_shape', 'observation must be an object');
  }
  const { hostBinding, observationId, ...candidate } = input;

  assertHostBinding(input, hostBinding);

  const derivedId = observationIdFor({
    instanceId: input.instanceId,
    actionRef: input.actionRef,
    sequence: input.sequence,
  });
  const parsed = validateObservationEnvelope({
    ...candidate,
    observationId: observationId ?? derivedId,
  });
  if (parsed.ok === false) throw new ObservationRejectedError(parsed.code, parsed.detail);
  const observation = parsed.value;

  // The stable id is host-derived. A caller that names a different id is
  // either forging provenance or colliding with another fact; neither may be
  // recorded.
  if (observation.observationId !== derivedId) {
    throw new ObservationRejectedError(
      'observation_identity_mismatch',
      'observationId is not the host-derived identity',
    );
  }

  assertRealReceipt(observation);

  const writer = deps.writer ?? appendObservationRecord;
  try {
    const written = await writer(userId, observation);
    return { status: written.status, observation: written.observation };
  } catch (error) {
    const conflict = observationConflictOf(error);
    if (conflict) {
      log.warn('kstar observation id conflict', { observationId: conflict.observationId });
      return { status: 'conflict', observation: conflict.existing ?? observation };
    }
    if (error instanceof ObservationRejectedError) throw error;
    // Store-level validation failure is a refusal, not a durability failure.
    if (error instanceof ObservationContractError) {
      throw new ObservationRejectedError(error.code, error.detail);
    }
    log.error('kstar observation append failed', {
      observationId: observation.observationId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new ObservationWriteFailedError(observation.observationId, error);
  }
}

function summarize(observations: readonly ObservationEnvelope[]): ObservationSummary {
  let intentCount = 0;
  let settledCount = 0;
  let verifiedCount = 0;
  const latest = new Map<string, ObservationEnvelope>();
  for (const observation of observations) {
    if (observation.kind === 'intent') intentCount += 1;
    else if (observation.kind === 'settled') settledCount += 1;
    else if (observation.kind === 'verified') verifiedCount += 1;
    latest.set(observation.actionRef, observation);
  }
  // fromEntries creates own data properties, so an actionRef named
  // `__proto__` stays a key instead of mutating the prototype.
  return {
    intentCount,
    settledCount,
    verifiedCount,
    latestByAction: Object.fromEntries(latest),
  };
}

/**
 * Ordered read plus the derived summary for one instance. Facts filed under a
 * different instance are dropped (with a warn): only the instance's own log may
 * be attributed to it.
 */
export async function readInstanceObservations(
  userId: string,
  instanceId: string,
  deps: ObservationServiceDeps = {},
): Promise<InstanceObservations> {
  const reader = deps.reader ?? readObservationRecords;
  const records = await reader(userId, instanceId);
  const observations = records.filter((record) => record.instanceId === instanceId);
  if (observations.length !== records.length) {
    log.warn('dropping observations filed under another instance', {
      instanceId,
      dropped: records.length - observations.length,
    });
  }
  return { observations, summary: summarize(observations) };
}

/** Last observation for one host-assigned action, in log order. */
export function latestObservationForAction(
  observations: readonly ObservationEnvelope[],
  actionRef: string,
): ObservationEnvelope | undefined {
  for (let index = observations.length - 1; index >= 0; index -= 1) {
    if (observations[index].actionRef === actionRef) return observations[index];
  }
  return undefined;
}

/**
 * True when some action may still have produced an unaccounted side effect:
 * a settled/verified `unknown`, or an intent/started attempt with no
 * settled/verified follow-up. Callers must not report these as success.
 */
export function hasUnresolvedSideEffect(observations: readonly ObservationEnvelope[]): boolean {
  const state = new Map<string, { inFlight: boolean; unknown: boolean }>();
  for (const observation of observations) {
    const current = state.get(observation.actionRef) ?? { inFlight: false, unknown: false };
    if (observation.kind === 'intent' || observation.kind === 'started') {
      current.inFlight = true;
    } else {
      // settled/verified: the attempt now has a host-visible result. `unknown`
      // stays unresolved until a non-unknown settle/verify follows.
      current.inFlight = false;
      current.unknown = observation.outcome === 'unknown';
    }
    state.set(observation.actionRef, current);
  }
  for (const entry of state.values()) {
    if (entry.inFlight || entry.unknown) return true;
  }
  return false;
}
