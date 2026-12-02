/**
 * Host-bound forecast ledger (P2).
 *
 * The model may propose an expectation in its first round; it may not name its
 * own identity. This store is where the host freezes an accepted envelope under
 * ids it owns (task/request/forecast), after `prediction-envelope.ts` has
 * validated and stripped the machine block. The record is append-only in the
 * same sense as the other KSTAR records: an identical replay is idempotent, and
 * a different body for the same request is a conflict, never an overwrite.
 *
 * The ledger holds the assertion list, the horizon and the versions needed to
 * re-evaluate it later. It is not task acceptance and never a completion signal.
 */

import { createLogger } from '../../logger';
import { isOpaqueIdentity } from './execution-contract';
import { readKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { validateForecastEnvelope, type ForecastEnvelope } from './prediction-envelope';
import type { ObservationEnvelope } from './execution-contract';
import { KSTAR_SCHEMA_VERSION, type KstarJsonRecord } from './types';

const log = createLogger('kstar.prediction-store');

export const PREDICTION_COLLECTION = 'forecasts';

export interface FrozenPredictionRecord extends KstarJsonRecord {
  schemaVersion: typeof KSTAR_SCHEMA_VERSION;
  /** `fcast-<requestId>`: deterministic, host-derived, contains no user id. */
  id: string;
  taskId: string;
  requestId: string;
  runtimeSessionId?: string;
  traceId?: string;
  /** Only the joint-v1 loop produces a first-round machine block. */
  executionRoute: 'joint-v1';
  source: 'first_round_model_metadata';
  status: 'accepted';
  round: number;
  frozenAtSequence: number;
  envelope: ForecastEnvelope;
  frozenAt: string;
}

/** Host identity for a forecast. Request ids are already safe segments. */
export function predictionForecastId(requestId: unknown): string {
  if (!isOpaqueIdentity(requestId)) throw new Error('invalid prediction request id');
  return `fcast-${requestId}`;
}

export interface FreezePredictionInput {
  taskId: string;
  requestId: string;
  runtimeSessionId?: string;
  traceId?: string;
  round: number;
  frozenAtSequence: number;
  envelope: unknown;
  frozenAt?: string;
}

/**
 * Freeze one accepted envelope. A rejected envelope is refused here too: this
 * store is not a place to launder an unvalidated block into a durable record.
 */
export async function freezePrediction(
  userId: string,
  input: FreezePredictionInput,
): Promise<{ status: 'added' | 'existing'; record: FrozenPredictionRecord }> {
  if (!isOpaqueIdentity(input?.taskId) || !isOpaqueIdentity(input?.requestId)) {
    throw new Error('prediction requires a host-bound task and request id');
  }
  if (!Number.isInteger(input.round) || input.round < 0
    || !Number.isInteger(input.frozenAtSequence) || input.frozenAtSequence < 0) {
    throw new Error('prediction requires non-negative integer round/sequence');
  }
  const parsed = validateForecastEnvelope(input.envelope);
  if (parsed.status !== 'accepted' || !parsed.forecast) {
    throw new Error(`prediction envelope is not accepted: ${parsed.code ?? parsed.status}`);
  }
  const frozenAt = input.frozenAt || new Date().toISOString();
  if (Number.isNaN(Date.parse(frozenAt))) throw new Error('prediction frozenAt must be an ISO timestamp');
  const record: FrozenPredictionRecord = {
    schemaVersion: KSTAR_SCHEMA_VERSION,
    ownerId: userId,
    id: predictionForecastId(input.requestId),
    taskId: input.taskId,
    requestId: input.requestId,
    ...(input.runtimeSessionId && isOpaqueIdentity(input.runtimeSessionId)
      ? { runtimeSessionId: input.runtimeSessionId } : {}),
    ...(input.traceId && isOpaqueIdentity(input.traceId) ? { traceId: input.traceId } : {}),
    executionRoute: 'joint-v1',
    source: 'first_round_model_metadata',
    status: 'accepted',
    round: input.round,
    frozenAtSequence: input.frozenAtSequence,
    envelope: parsed.forecast,
    frozenAt,
  };
  const existing = await readKstarJsonRecord(userId, PREDICTION_COLLECTION, record.id).catch(() => null);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      // The ledger never rewrites a frozen prediction. A different body for the
      // same request is a real conflict (e.g. two rounds claiming one forecast).
      throw new Error('frozen prediction conflict');
    }
    return { status: 'existing', record: existing as FrozenPredictionRecord };
  }
  const persisted = await writeKstarJsonRecord(userId, PREDICTION_COLLECTION, record);
  return { status: 'added', record: persisted as FrozenPredictionRecord };
}

export async function readFrozenPrediction(
  userId: string,
  forecastId: string,
): Promise<FrozenPredictionRecord | null> {
  try {
    const record = await readKstarJsonRecord(userId, PREDICTION_COLLECTION, forecastId);
    return (record as FrozenPredictionRecord | null) ?? null;
  } catch (error) {
    log.warn('frozen prediction unreadable', {
      forecastId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Runtime-event adapter used by the host loop. Best-effort by design: a
 * prediction that cannot be persisted must never fail the user's task, but it
 * is logged so a silent loss is visible.
 */
export async function freezeForecastFromRuntimeEvent(
  userId: string,
  taskId: string,
  event: {
    metadata?: Record<string, unknown>;
    requestId?: string;
    runtimeSessionId?: string;
  },
): Promise<FrozenPredictionRecord | null> {
  const meta = event.metadata ?? {};
  if (meta.kernel_event !== 'forecast' || meta.status !== 'accepted' || !meta.forecast) return null;
  const requestId = typeof meta.executionRef === 'string' ? meta.executionRef : event.requestId;
  const round = typeof meta.round === 'number' ? meta.round : 0;
  if (!requestId) return null;
  try {
    const frozen = await freezePrediction(userId, {
      taskId,
      requestId,
      ...(event.runtimeSessionId ? { runtimeSessionId: event.runtimeSessionId } : {}),
      round,
      frozenAtSequence: 0,
      envelope: meta.forecast,
    });
    return frozen.record;
  } catch (error) {
    log.warn('runtime forecast persistence failed', {
      taskId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ── Post-action forecast evaluation (P2) ─────────────────────────────────

export const FORECAST_EVALUATION_COLLECTION = 'forecast-evaluations';

export interface ForecastEvaluationRecord extends KstarJsonRecord {
  schemaVersion: typeof KSTAR_SCHEMA_VERSION;
  id: string;
  forecastId: string;
  requestId: string;
  quality: string;
  met: number;
  missed: number;
  unknown: number;
  /** Per-assertion outcomes; ids only, never tool output. */
  outcomes: Array<{ id: string; selector: string; outcome: string; reasonCode: string }>;
  evaluatedAt: string;
}

/**
 * Persist the post-action grading of a frozen forecast.
 *
 * The grading is independent from the task's terminal status (FK-12): a
 * correct prediction with a failed task stays a failed task, and a successful
 * task with a wrong prediction keeps `quality: inaccurate`. Writing is
 * idempotent per request: an existing evaluation is returned, never rewritten,
 * so a replay cannot change a past verdict.
 */
export async function recordForecastEvaluation(
  userId: string,
  input: {
    forecastId: string;
    requestId: string;
    verdict: {
      quality: string;
      met: number;
      missed: number;
      unknown: number;
      perAssertion: Array<{ id: string; selector: string; outcome: string; reasonCode: string }>;
    };
    evaluatedAt?: string;
  },
): Promise<{ status: 'added' | 'existing'; record: ForecastEvaluationRecord }> {
  if (!isOpaqueIdentity(input?.forecastId) || !isOpaqueIdentity(input?.requestId)) {
    throw new Error('forecast evaluation requires host ids');
  }
  const evaluatedAt = input.evaluatedAt || new Date().toISOString();
  if (Number.isNaN(Date.parse(evaluatedAt))) throw new Error('invalid evaluation time');
  const recordId = `feval-${input.requestId}`;
  const record: ForecastEvaluationRecord = {
    schemaVersion: KSTAR_SCHEMA_VERSION,
    ownerId: userId,
    id: recordId,
    forecastId: input.forecastId,
    requestId: input.requestId,
    quality: input.verdict.quality,
    met: input.verdict.met,
    missed: input.verdict.missed,
    unknown: input.verdict.unknown,
    outcomes: input.verdict.perAssertion.slice(0, 32).map(item => ({
      id: item.id,
      selector: item.selector,
      outcome: item.outcome,
      reasonCode: item.reasonCode,
    })),
    evaluatedAt,
  };
  const existing = await readKstarJsonRecord(userId, FORECAST_EVALUATION_COLLECTION, recordId)
    .catch(() => null);
  if (existing) return { status: 'existing', record: existing as ForecastEvaluationRecord };
  const persisted = await writeKstarJsonRecord(userId, FORECAST_EVALUATION_COLLECTION, record);
  return { status: 'added', record: persisted as ForecastEvaluationRecord };
}

/**
 * Run-terminal helper: evaluate the run's frozen forecast from the host's own
 * observation ledger. Returns null when the run had no accepted prediction or
 * no forecast ledger entry — absence is reported, never invented.
 */
export async function evaluateFrozenForecastForRun(
  userId: string,
  input: { requestId: string; observations: readonly ObservationEnvelope[] | null | undefined },
): Promise<ForecastEvaluationRecord | null> {
  const frozen = await readFrozenPrediction(userId, predictionForecastId(input.requestId));
  if (!frozen) return null;
  const { evaluateForecast } = await import('./forecast-evaluator');
  const { buildObservationEvidence } = await import('./observation-evidence');
  const verdict = evaluateForecast({
    forecast: { id: frozen.id, assertions: frozen.envelope.assertions },
    evidence: buildObservationEvidence(input.observations),
  });
  try {
    const recorded = await recordForecastEvaluation(userId, {
      forecastId: frozen.id,
      requestId: input.requestId,
      verdict,
    });
    return recorded.record;
  } catch (error) {
    log.warn('forecast evaluation persistence failed', {
      requestId: input.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
