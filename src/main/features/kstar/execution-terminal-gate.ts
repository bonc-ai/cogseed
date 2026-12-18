/**
 * Run-terminal gate for joint-v1 tasks (P2, FK-12 wiring).
 *
 * The model's final answer is an input, not a completion proof. This gate grades
 * the host-owned acceptance assertions against the host's own observation
 * evidence and asks `execution-policy` for a terminal recommendation. It only
 * acts when the host actually supplied acceptance criteria — with none defined,
 * absence is reported rather than replaced by a fabricated success.
 *
 * Advisory + fail-closed on the two facts it can prove:
 * - acceptance defined but not met  => the run must not be reported completed;
 * - a side effect left unresolved   => the run must not be reported completed.
 * Cancellation keeps its priority and is not overridden here.
 */

import { executionMatchesHostRequest, type Assertion } from './execution-contract';
import { executionRunIdForRequest } from './execution-instance-service';
import { evaluateTaskAcceptance, type AssertionEvaluation } from './forecast-evaluator';
import { recommendTerminalDecision, type TerminalDecision } from './execution-policy';
import { ExecutionInstanceReadError, readActiveExecutionInstance, recordExecutionDecision } from './execution-instance-store';
import { buildObservationEvidence } from './observation-evidence';
import { hasUnresolvedSideEffect, readInstanceObservations } from './observation-service';
import { readRuntimeIntents, unsettledIntentActionRefs } from '../cogseed_runtime/kernel/intent-journal';

export interface RunTerminalGateInput {
  userId: string;
  requestId: string;
  runId?: string;
  taskId?: string;
  expectedInstanceId?: string;
  runtimeSessionId?: string;
  cancelAccepted: boolean;
  /** Set false for mid-loop advisory checks so execution-decisions ledger only records final outcomes. */
  persistDecision?: boolean;
}

export interface RunTerminalGateResult {
  decision: TerminalDecision;
  /** null when the authoritative instance cannot be read. */
  acceptanceDefined: boolean | null;
  acceptanceMet: boolean;
  /** Set when the host must not commit `completed` for this result. */
  override?: { code: string; error: string };
  failedAssertions?: AssertionEvaluation[];
  acceptanceReasonCodes?: string[];
  unsettledIntents?: string[];
  replanHint?: string;
}

export async function evaluateRunTerminalGate(
  input: RunTerminalGateInput,
): Promise<RunTerminalGateResult | null> {
  const runId = input.runId || executionRunIdForRequest(input.requestId);
  let active: Awaited<ReturnType<typeof readActiveExecutionInstance>>;
  try {
    active = await readActiveExecutionInstance(input.userId, runId, { required: true });
    if (!active || (input.taskId && active.instance.taskId !== input.taskId)
      || (input.expectedInstanceId && active.instance.instanceId !== input.expectedInstanceId)) {
      throw new ExecutionInstanceReadError('binding_mismatch');
    }
    if (active.instance.continuation || input.runtimeSessionId) {
      const { readCogSeedTask } = await import('../cogseed_backend/task-store');
      const host = await readCogSeedTask(input.userId, active.instance.taskId);
      if (!host || (input.runtimeSessionId && host.runtimeSessionId !== input.runtimeSessionId)
        || !executionMatchesHostRequest(active.instance, host, input.requestId)) {
        throw new ExecutionInstanceReadError('binding_mismatch');
      }
    }
  } catch (error) {
    // This entry is joint-v1 only. Losing an instance after startup cannot
    // turn the run into a legacy/no-gate run. A user cancel still wins.
    return {
      decision: {
        decision: input.cancelAccepted ? 'cancel' : 'historical_only',
        reasonCodes: input.cancelAccepted ? ['cancel_accepted'] : ['no_active_instance'],
        mayCreateNewSession: false, resetsBudget: false, modelMayCommit: false, preserveWaitingToken: false,
      },
      acceptanceDefined: null,
      acceptanceMet: false,
      ...(!input.cancelAccepted ? { override: {
        code: 'kstar_execution_instance_unavailable',
        error: `The authoritative execution instance cannot be verified (${error instanceof ExecutionInstanceReadError ? error.reason : 'read_failed'}).`,
      } } : {}),
    };
  }
  const instance = active.instance;
  const acceptance = instance.acceptance as Assertion[];
  const acceptanceDefined = Array.isArray(acceptance) && acceptance.length > 0;

  // Distinguish a readable empty ledger (real: no actions, zero errors) from an
  // UNREADABLE one. Converting a read failure into `[]` let the evidence builder
  // produce authoritative zeros, which turned "unknown" into "acceptance met"
  // and allowed completion without verifiable evidence (recheck R-01).
  let observations: Awaited<ReturnType<typeof readInstanceObservations>>['observations'] | null = null;
  try {
    observations = (await readInstanceObservations(input.userId, instance.instanceId)).observations;
  } catch {
    observations = null;
  }
  const evidenceUnavailable = observations === null;
  // The worker's own durable intent journal is the producer side of the
  // pre-action barrier; the host ledger is the consumer side. An intent with no
  // closing receipt means the side effect's outcome is unknown, even when the
  // observation ledger itself is readable.
  let unsettledIntents: string[] = [];
  let intentJournalUnreadable = false;
  try {
    const intents = await readRuntimeIntents(input.userId, input.requestId);
    const runtimeSessionId = input.runtimeSessionId ?? instance.continuation?.runtimeSessionId;
    if (runtimeSessionId && intents.some(intent => intent.runtime_session_id !== runtimeSessionId)) {
      throw new Error('foreign runtime intent session');
    }
    const settledRefs = (observations ?? [])
      .filter(item => item.kind === 'settled' || item.kind === 'verified')
      .map(item => item.actionRef);
    unsettledIntents = unsettledIntentActionRefs(intents, settledRefs);
  } catch {
    intentJournalUnreadable = true;
  }
  const unresolved = evidenceUnavailable || intentJournalUnreadable || unsettledIntents.length > 0
    || (observations !== null && hasUnresolvedSideEffect(observations));
  const evidence = evidenceUnavailable ? new Map() : buildObservationEvidence(observations);
  const acceptanceVerdict = acceptanceDefined && !evidenceUnavailable
    ? evaluateTaskAcceptance({ criteriaSource: 'host', acceptance, evidence })
    : null;
  const acceptanceMet = acceptanceVerdict?.accepted === true;
  const failedAssertions = (acceptanceVerdict?.perAssertion ?? []).filter(
    (entry) => entry.outcome !== 'met' || !entry.authoritative,
  );
  const acceptanceReasonCodes = acceptanceVerdict?.reasonCodes ?? [];
  const hintParts: string[] = [];
  if (unsettledIntents.length) {
    hintParts.push(`Unsettled side effects (${unsettledIntents.length}): ${unsettledIntents.slice(0, 5).join(', ')}`);
  }
  if (failedAssertions.length) {
    const summary = failedAssertions
      .slice(0, 6)
      .map((item) => `${item.selector}[${item.operator}] -> ${item.outcome} (${item.reasonCode})`)
      .join('; ');
    hintParts.push(`Unmet acceptance assertions: ${summary}`);
  }
  const replanHint = hintParts.length ? hintParts.join(' | ') : undefined;
  const diag = {
    ...(failedAssertions.length ? { failedAssertions } : {}),
    ...(acceptanceReasonCodes.length ? { acceptanceReasonCodes } : {}),
    ...(unsettledIntents.length ? { unsettledIntents } : {}),
    ...(replanHint ? { replanHint } : {}),
  };
  const decision = recommendTerminalDecision({
    hasActiveInstance: true,
    instanceId: instance.instanceId,
    activeInstanceId: instance.instanceId,
    taskRevision: instance.taskRevision,
    activeTaskRevision: instance.taskRevision,
    route: 'joint-v1',
    activeRoute: 'joint-v1',
    cancelAccepted: input.cancelAccepted,
    sideEffectState: unresolved ? 'unresolved' : (observations && observations.length) ? 'succeeded' : 'none',
    permissionValid: true,
    acceptanceMet,
    needsInput: false,
    budgetExhausted: false,
    breakerExhausted: false,
    waitingTokenPresent: false,
  });

  if (input.persistDecision !== false) {
    try {
      await recordExecutionDecision(input.userId, {
        requestId: input.requestId,
        runId,
        instanceId: instance.instanceId,
        decision: decision.decision,
        reasonCodes: decision.reasonCodes,
        acceptanceDefined,
        acceptanceMet,
      });
    } catch {
      // The decision ledger is observability; a write failure must not mask the
      // gate's own verdict.
    }
  }

  if (decision.decision === 'cancel') return { decision, acceptanceDefined, acceptanceMet, ...diag };
  if (evidenceUnavailable || intentJournalUnreadable) {
    // Fail closed: without a readable ledger neither acceptance nor the
    // side-effect state can be proven.
    return {
      decision,
      acceptanceDefined,
      acceptanceMet: false,
      ...diag,
      override: {
        code: (evidenceUnavailable && acceptanceDefined)
          ? 'kstar_acceptance_evidence_unavailable'
          : 'kstar_side_effects_unknown',
        error: 'The execution evidence ledger could not be read; completion cannot be verified.',
      },
    };
  }
  if (unsettledIntents.length) {
    return {
      decision,
      acceptanceDefined,
      acceptanceMet: false,
      ...diag,
      override: {
        code: 'kstar_side_effects_unresolved',
        error: 'A recorded intent has no closing receipt; its side effect remains unknown.',
      },
    };
  }
  if (decision.decision === 'unresolved_side_effects') {
    return {
      decision,
      acceptanceDefined,
      acceptanceMet,
      ...diag,
      override: {
        code: 'kstar_side_effects_unresolved',
        error: 'A side effect has no durable receipt; the run cannot be reported completed.',
      },
    };
  }
  if (acceptanceDefined && !acceptanceMet) {
    return {
      decision,
      acceptanceDefined,
      acceptanceMet,
      ...diag,
      override: {
        code: 'kstar_acceptance_not_met',
        error: 'The host acceptance criteria were not met by the recorded evidence.',
      },
    };
  }
  return { decision, acceptanceDefined, acceptanceMet, ...diag };
}
