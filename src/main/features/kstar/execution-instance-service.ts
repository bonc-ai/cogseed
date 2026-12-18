import { isToolExecutionUnconfirmed, type ToolExecutionUnconfirmed } from '../tool-execution-contract';
/**
 * Execution-instance lifecycle for one runtime run (P2).
 *
 * The host (not the model) owns every identity here: task/run/instance,
 * forecast id, action ref and sequence. This module turns runtime events into:
 * - one ordinary instance at run start (an ordinary execution is still an
 *   instance — it simply carries no skill pin);
 * - a superseding instance once the first-round prediction arrives, so the
 *   frozen forecast is bound to a concrete instance before any action;
 * - append-only intent/settled observations per tool call.
 *
 * Nothing here decides the terminal state; `execution-policy.ts` advises and
 * the run loop commits. A missing/failed observation write stops NEW side
 * effects (the observation service raises `stopNewSideEffects`), never silently
 * continues.
 */

import { createLogger } from '../../logger';
import { executionStorageIdentity, executionInstanceRevisionIdentity, executionInstanceRevisionContext } from '../../util/execution-identity';
import {
  isOpaqueIdentity,
  executionMatchesHostRequest,
  observationIdFor,
  parseHostAcceptance,
  validateAssertion,
  type Assertion,
  type ExecutionForecast,
  type ExecutionInstance,
  type KnowledgeRef,
  type ObservationEnvelope,
  type SkillPin,
  type KstarExecutionOrigin,
} from './execution-contract';
import { activateExecutionInstance, readExecutionInstance } from './execution-instance-store';
import {
  appendObservation,
  ObservationRejectedError,
  ObservationWriteFailedError,
} from './observation-service';

const log = createLogger('kstar.execution-instance-service');

/** Observers surface a failed instance binding like a write failure. */
export const INSTANCE_BINDING_FAILED = 'INSTANCE_BINDING_FAILED';

/** Deterministic instance identity derived from the host request id. */
export function executionInstanceIdForRequest(requestId: unknown): string {
  if (!isOpaqueIdentity(requestId)) throw new Error('invalid execution request id');
  return executionStorageIdentity('inst-', requestId);
}

/** Deterministic run identity for a single runtime request. */
export function executionRunIdForRequest(requestId: unknown): string {
  if (!isOpaqueIdentity(requestId)) throw new Error('invalid execution request id');
  return executionStorageIdentity('run-', requestId);
}

export interface StartOrdinaryInstanceInput {
  taskId: string;
  requestId: string;
  /** Real host session, required when associating a KSTAR origin. */
  runtimeSessionId?: string;
  kstarOrigin?: KstarExecutionOrigin;
  runId?: string;
  route: 'legacy' | 'joint-v1';
  taskRevision?: string;
  acceptance?: unknown[];
  knowledgeRefs?: KnowledgeRef[];
  binding?: unknown;
  policyVersion?: string;
}

function emptyForecast(instanceId: string, frozenAtSequence = 0): ExecutionForecast {
  return {
    id: executionStorageIdentity('forecast-', instanceId),
    assertions: [],
    horizon: { kind: 'task', ref: 'task' },
    frozenAtSequence,
  };
}

/**
 * Create and activate the run's first (ordinary) instance.
 *
 * Acceptance is what the host can already state; the forecast is empty until
 * the model's first-round metadata arrives, which is an honest "no prediction
 * yet" rather than a fabricated one. The task text itself stays in the host's
 * task record (referenced by id), never copied into this contract record.
 */
export async function startOrdinaryInstance(
  userId: string,
  input: StartOrdinaryInstanceInput,
): Promise<ExecutionInstance> {
  const instanceId = executionInstanceIdForRequest(input.requestId);
  const runId = input.runId || executionRunIdForRequest(input.requestId);
  let kstarOrigin: KstarExecutionOrigin | undefined;
  if (input.kstarOrigin && input.runtimeSessionId) {
    const { readCogSeedTask } = await import('../cogseed_backend/task-store');
    const { validateHostExecutionOrigin } = await import('./host-execution-origin');
    const host = await readCogSeedTask(userId, input.taskId).catch(() => null);
    if (host && host.requestId === input.requestId && host.runtimeSessionId === input.runtimeSessionId
      && await validateHostExecutionOrigin(userId, host, input.kstarOrigin)) {
      kstarOrigin = Object.freeze({ ...input.kstarOrigin });
    }
  }
  const instance: ExecutionInstance = {
    schemaVersion: 1,
    traceId: input.taskId,
    taskId: input.taskId,
    runId,
    instanceId,
    taskRevision: input.taskRevision || `${input.requestId}-1`,
    ...(kstarOrigin === undefined ? {} : { kstarOrigin }),
    binding: { kind: 'ordinary' },
    knowledgeRefs: input.knowledgeRefs ?? [],
    situationRef: `situation-${input.requestId}`,
    taskSpecRef: `task-${input.requestId}`,
    policyVersion: input.policyVersion || 'kstar-policy-1',
    budgetRef: `budget-${input.requestId}`,
    acceptance: parseHostAcceptance(input.acceptance),
    plan: { version: `plan-${input.requestId}-1`, actionsRef: `actions-${input.requestId}-0` },
    forecast: emptyForecast(instanceId),
  };
  const existing = await readExecutionInstance(userId, instanceId);
  if (existing) {
    const { kstarOrigin: _old, ...oldBody } = existing;
    const { kstarOrigin: _new, ...newBody } = instance;
    if (JSON.stringify(oldBody) === JSON.stringify(newBody)) {
      // Freeze first identity, including honest initial absence. A later bridge
      // or source revision can never silently rewrite this run's origin.
      return existing;
    }
  }
  const activated = await activateExecutionInstance(userId, { instance });
  if (activated.status === 'conflict') {
    // A second start for the same request is a caller bug; keep the first.
    log.warn('ordinary instance activation conflicted', { instanceId, taskId: input.taskId });
  }
  return instance;
}

/** A resume gets its own request/run/ledger. Only the durable backend resume
 * reservation and readable original instance establish this association. */
export async function startContinuationInstance(
  userId: string,
  input: { taskId: string; requestId: string; runtimeSessionId: string },
): Promise<ExecutionInstance> {
  const { readCogSeedTask } = await import('../cogseed_backend/task-store');
  const task = await readCogSeedTask(userId, input.taskId);
  if (!task || task.ownerId !== userId || task.runtimeSessionId !== input.runtimeSessionId
    || task.lastResumeRequestId !== input.requestId || !task.lastResumeRequestFingerprint
    || task.requestId === input.requestId) throw new Error('untrusted continuation request');
  const source = await readExecutionInstance(userId, executionInstanceIdForRequest(task.requestId), { required: true });
  if (!source || source.taskId !== task.taskId || source.continuation !== undefined
    || source.runId !== executionRunIdForRequest(task.requestId)
    || !executionMatchesHostRequest(source, { ...task, lastResumeRequestId: undefined }, task.requestId)
    || JSON.stringify(source.acceptance) !== JSON.stringify(parseHostAcceptance(task.acceptance))) {
    throw new Error('continuation source instance unavailable');
  }
  const requestId = input.requestId;
  const instanceId = executionInstanceIdForRequest(requestId);
  const instance: ExecutionInstance = {
    ...source, instanceId, runId: executionRunIdForRequest(requestId), taskRevision: `${requestId}-1`,
    continuation: { sourceRequestId: task.requestId, requestId, runtimeSessionId: task.runtimeSessionId },
    situationRef: `situation-${requestId}`, taskSpecRef: `task-${requestId}`, budgetRef: `budget-${requestId}`,
    plan: { version: `plan-${requestId}-1`, actionsRef: `actions-${requestId}-0` }, forecast: emptyForecast(instanceId),
  };
  const activated = await activateExecutionInstance(userId, { instance });
  if (activated.status === 'conflict') throw new Error('continuation execution instance conflict');
  return instance;
}

export interface SupersedeWithForecastInput {
  current: ExecutionInstance;
  forecast: unknown;
  runId?: string;
  binding?: { pin: SkillPin } | null;
}

/**
 * Supersede the current instance with one that carries the validated forecast.
 *
 * The new instance keeps the task acceptance and knowledge refs; it changes the
 * forecast/plan identity and nothing else, so a stale prediction can never
 * redefine the goal. CAS on the current instance makes a concurrent supersede a
 * conflict instead of a silent switch.
 */
const FORBIDDEN_FORECAST_FIELDS = new Set([
  'taskId', 'runId', 'instanceId', 'traceId', 'forecastId', 'taskRevision', 'policyVersion',
]);

function validateSupersedeForecast(raw: unknown): {
  status: 'accepted' | 'invalid';
  code?: string;
  forecast?: { assertions: Assertion[]; horizon: ExecutionForecast['horizon'] };
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'invalid', code: 'not_an_object' };
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1) return { status: 'invalid', code: 'unsupported_schema_version' };
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_FORECAST_FIELDS.has(key)) return { status: 'invalid', code: 'identity_self_report' };
    if (!['schemaVersion', 'expectedActions', 'assertions', 'horizon'].includes(key)) {
      return { status: 'invalid', code: 'unknown_field' };
    }
  }
  if (record.expectedActions !== undefined && !Array.isArray(record.expectedActions)) {
    return { status: 'invalid', code: 'expected_actions_invalid' };
  }
  const assertions: Assertion[] = [];
  if (record.assertions !== undefined) {
    if (!Array.isArray(record.assertions) || record.assertions.length > 16) {
      return { status: 'invalid', code: 'assertions_invalid' };
    }
    const seen = new Set<string>();
    for (const item of record.assertions) {
      const parsed = validateAssertion(item);
      if (!parsed.ok || seen.has(parsed.value.id)) {
        return { status: 'invalid', code: 'assertions_invalid' };
      }
      seen.add(parsed.value.id);
      assertions.push(parsed.value);
    }
  }
  const horizon = record.horizon as Record<string, unknown> | undefined;
  if (
    !horizon || typeof horizon !== 'object' || Array.isArray(horizon)
    || !['action', 'milestone', 'task'].includes(String(horizon.kind))
    || typeof horizon.ref !== 'string' || !horizon.ref.trim()
  ) {
    return { status: 'invalid', code: 'horizon_invalid' };
  }
  return {
    status: 'accepted',
    forecast: {
      assertions,
      horizon: { kind: horizon.kind as ExecutionForecast['horizon']['kind'], ref: horizon.ref },
    },
  };
}

export async function supersedeWithForecast(
  userId: string,
  input: SupersedeWithForecastInput,
): Promise<ExecutionInstance> {
  const parsed = validateSupersedeForecast(input.forecast);
  if (parsed.status !== 'accepted' || !parsed.forecast) {
    throw new Error(`forecast is not accepted: ${parsed.code ?? parsed.status}`);
  }
  const current = input.current;
  // Keep the raw initial base in taskRevision even once storage ids project.
  // A raw request suffix is never a revision without a predecessor.
  const context = current.supersedesInstanceId
    ? executionInstanceRevisionContext(current.taskRevision) : null;
  if (current.supersedesInstanceId && !context) throw new Error('invalid execution instance revision context');
  const baseId = context ? context.baseId : current.instanceId;
  const nextRevision = context ? context.revision + 1n : 1n;
  const instanceId = executionInstanceRevisionIdentity(baseId, nextRevision);
  const instance: ExecutionInstance = {
    ...current,
    instanceId,
    taskRevision: `${baseId}-rev-${nextRevision}`,
    supersedesInstanceId: current.instanceId,
    ...(input.binding ? { binding: { kind: 'skill_reuse', pin: Object.freeze({ ...input.binding.pin }) } } : {}),
    plan: {
      version: `${current.plan.version}-r${nextRevision}`,
      actionsRef: `${current.plan.actionsRef}-r${nextRevision}`,
    },
    forecast: {
      id: executionStorageIdentity('forecast-', instanceId),
      assertions: parsed.forecast.assertions,
      horizon: parsed.forecast.horizon,
      frozenAtSequence: 0,
    },
  };
  const activated = await activateExecutionInstance(userId, {
    instance,
    expectedActiveInstanceId: current.instanceId,
  });
  if (activated.status === 'conflict') {
    throw new Error(`execution instance supersede conflict: ${activated.detail ?? 'active instance changed'}`);
  }
  return instance;
}

export interface InstanceObserver {
  readonly instance: ExecutionInstance;
  observeToolCall(call: { id: string; name?: string; at?: string }): Promise<void>;
  observeToolResult(result: { id: string; name?: string; isError?: boolean; execution?: ToolExecutionUnconfirmed; at?: string }): Promise<void>;
}

/**
 * Event-driven observer for one run. It is deliberately small: the runtime loop
 * decides when to call it, and every failure is either a rejected fact (logged,
 * run continues) or a write failure that must stop new side effects (rethrown).
 */
export function createInstanceObserver(
  userId: string,
  instance: ExecutionInstance,
  options: { now?: () => string; startSequence?: number } = {},
): InstanceObserver {
  let current = instance;
  let sequence = options.startSequence ?? 0;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER) {
    throw new Error('invalid execution observation sequence');
  }
  const now = options.now ?? (() => new Date().toISOString());

  function envelope(kind: ObservationEnvelope['kind'], actionRef: string, extra: {
    at?: string;
    outcome?: ObservationEnvelope['outcome'];
    receiptRef?: string;
    reasonCode?: string;
    toolName?: string;
  }): ObservationEnvelope {
    sequence += 1;
    return {
      schemaVersion: 1,
      observationId: observationIdFor({
        instanceId: current.instanceId,
        actionRef,
        sequence,
      }),
      traceId: current.traceId,
      taskId: current.taskId,
      runId: current.runId,
      instanceId: current.instanceId,
      actionRef,
      kind,
      sequence,
      at: extra.at || now(),
      ...(extra.outcome ? { outcome: extra.outcome } : {}),
      ...(extra.receiptRef ? { receiptRef: extra.receiptRef } : {}),
      ...(extra.reasonCode ? { reasonCode: extra.reasonCode } : {}),
      ...(extra.toolName ? { evidenceRefs: [`tool:${extra.toolName.toLowerCase()}`] } : {}),
    };
  }

  async function append(candidate: ObservationEnvelope): Promise<void> {
    try {
      await appendObservation(userId, {
        ...candidate,
        hostBinding: {
          traceId: current.traceId,
          taskId: current.taskId,
          runId: current.runId,
          instanceId: current.instanceId,
          actionRef: candidate.actionRef,
        },
      });
    } catch (error) {
      if (error instanceof ObservationWriteFailedError) throw error;
      if (error instanceof ObservationRejectedError) {
        // A rejected fact is reported, never upgraded to success.
        log.warn('observation rejected', {
          instanceId: current.instanceId,
          actionRef: candidate.actionRef,
          code: (error as ObservationRejectedError).code,
        });
        return;
      }
      throw error;
    }
  }

  return {
    get instance() {
      return current;
    },
    async observeToolCall(call) {
      if (!call?.id || !isOpaqueIdentity(call.id)) return;
      await append(envelope('intent', call.id, { at: call.at, toolName: call.name }));
    },
    async observeToolResult(result) {
      if (!result?.id || !isOpaqueIdentity(result.id)) return;
      await append(envelope('settled', result.id, {
        at: result.at,
        ...(isToolExecutionUnconfirmed(result.execution)
          ? { outcome: 'unknown' as const, reasonCode: result.execution.reasonCode }
          : { outcome: result.isError ? 'error' as const : 'ok' as const, receiptRef: `tool:${result.id}` }),
        toolName: result.name,
      }));
    },
  };
}
