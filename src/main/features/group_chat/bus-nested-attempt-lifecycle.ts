import { createLogger } from "../../logger";
import { logErrorRef, maskId } from "../../util/log-redact";
import {
  beginWorkflowStepAttempt, finishWorkflowStepAttempt, settleNestedDispatchAbort,
  type WorkflowStep, type FinishWorkflowStepAttemptInput, type WorkflowAttemptFailureCode,
} from "./collaboration";
import type { Actor } from "./state";
import type { CidState } from "./bus-runtime-types";
import type { NestedDispatchOutcome } from "./bus-turn-types";
import {
  abortSourceFromSignal, buildNestedAbortOutcome, buildWorkerErrorPayload,
  completeNestedDispatchOutcome, nestedAbortMessage,
} from "./bus-nested-outcomes";
import { reconcileNestedDispatchAttempt, workflowAttemptInputForActor } from "./bus-nested-attempt-ledger";

const log = createLogger('group_chat.bus.nested-lifecycle');

export interface NestedAttemptLifecycleHooks {
  begin?: typeof beginWorkflowStepAttempt;
  execute?: () => Promise<NestedDispatchOutcome>;
  finish?: typeof finishWorkflowStepAttempt;
  settleAbort?: typeof settleNestedDispatchAbort;
  beforeRetry?: () => void | Promise<void>;
  afterRetryPreparation?: () => void | Promise<void>;
}

function workflowAttemptFailureCode(
  outcome: Extract<NestedDispatchOutcome, { ok: false }>,
): WorkflowAttemptFailureCode {
  if (
    outcome.failureCode === "coordinator_tool_idle" ||
    outcome.failureCode === "coordinator_agent_idle"
  ) {
    return outcome.failureCode;
  }
  if (
    outcome.failureCode === "missing_cli" ||
    outcome.failureCode === "agent_unavailable"
  ) {
    return "dependency_failed";
  }
  return "runtime_failed";
}

export function nestedDispatchLifecycleFailureOutcome(
  actor: Actor,
  workflowStepId: string,
): NestedDispatchOutcome {
  const message = "Nested dispatch lifecycle failed.";
  return {
    ok: false,
    actor,
    workflowStepId,
    text: "",
    produced: [],
    failureCode: "runtime_failed",
    retryable: false,
    payload: buildWorkerErrorPayload(actor.name || actor.id, message, {
      workflowStepId,
      aborted: false,
      failureCode: "runtime_failed",
      retryable: false,
    }),
  };
}

export function workflowAttemptFinishForOutcome(
  outcome: NestedDispatchOutcome,
): FinishWorkflowStepAttemptInput {
  if (outcome.ok === true) return { status: "completed" };
  const failedOutcome: Extract<NestedDispatchOutcome, { ok: false }> = outcome;
  const cancelled =
    failedOutcome.abortSource === "group_abort" ||
    failedOutcome.abortSource === "parent_abort";
  return cancelled
    ? { status: "cancelled" }
    : {
        status: "failed",
        failure_code: workflowAttemptFailureCode(failedOutcome),
      };
}

export interface NestedDispatchAttemptLifecycleResult {
  outcome: NestedDispatchOutcome;
  finishedStep: WorkflowStep | null;
  settlement:
    | "external_pending"
    | "terminal_confirmed"
    | "infrastructure_failure"
    | "unrecoverable";
}

export async function runNestedDispatchAttemptLifecycle(input: {
  state: CidState;
  actor: Actor;
  stepId: string;
  parentSignal?: AbortSignal;
  execute: () => Promise<NestedDispatchOutcome>;
}, hooks: NestedAttemptLifecycleHooks | null): Promise<NestedDispatchAttemptLifecycleResult> {
  const runtimeFailure = () =>
    nestedDispatchLifecycleFailureOutcome(input.actor, input.stepId);
  let begunStep: WorkflowStep;
  try {
    begunStep = await (
      hooks?.begin || beginWorkflowStepAttempt
    )(
      input.state.uid,
      input.state.cid,
      input.stepId,
      workflowAttemptInputForActor(input.actor),
    );
  } catch {
    const reconciled = await reconcileNestedDispatchAttempt({
      uid: input.state.uid,
      cid: input.state.cid,
      stepId: input.stepId,
      actor: input.actor,
      finish: { status: "failed", failure_code: "runtime_failed" },
      repairStart: true,
    });
    if (!reconciled) {
      log.warn("nested dispatch attempt lifecycle invariant", {
        cid: maskId(input.state.cid),
        step_id: maskId(input.stepId),
        actor_id: maskId(input.actor.kind === "worker" ? "anonymous" : input.actor.id),
        phase: "begin",
      });
    }
    return {
      outcome: runtimeFailure(),
      finishedStep: reconciled,
      settlement: reconciled ? "infrastructure_failure" : "unrecoverable",
    };
  }

  const attempts = begunStep.attempts || [];
  const attemptNumber = attempts[attempts.length - 1]?.attempt;
  let outcome: NestedDispatchOutcome;
  let infrastructureFailure = false;
  const signalled = input.parentSignal?.aborted
    ? abortSourceFromSignal(input.parentSignal) || ({ kind: "parent_abort" } as const)
    : null;
  if (signalled && signalled.kind !== "coordinator") {
    outcome = completeNestedDispatchOutcome(
      buildNestedAbortOutcome({
        actor: input.actor,
        workflowStepId: input.stepId,
        source: signalled,
      }),
    );
    try {
      const settledStep = await (
        hooks?.settleAbort ||
        settleNestedDispatchAbort
      )(
        input.state.uid,
        input.state.cid,
        input.stepId,
        nestedAbortMessage(signalled, ""),
      );
      return {
        outcome,
        finishedStep: settledStep,
        settlement: "terminal_confirmed",
      };
    } catch {
      log.warn("nested abort settlement failed", {
        cid: maskId(input.state.cid),
        step_id: maskId(input.stepId),
        phase: "after_durable_begin",
        failure_code: "abort_settlement_failed",
        error: logErrorRef(new Error("Nested abort settlement failed.")),
      });
      return { outcome, finishedStep: null, settlement: "unrecoverable" };
    }
  } else {
    try {
      outcome = await (hooks?.execute || input.execute)();
    } catch {
      outcome = runtimeFailure();
      infrastructureFailure = true;
    }
  }
  infrastructureFailure ||=
    outcome.ok === false && outcome.infrastructureFailure === true;
  if(outcome.ok && outcome.originalAcceptancePending)return {outcome,finishedStep:begunStep,settlement:'external_pending'};
  if(outcome.ok && outcome.form) {
    const formId=outcome.form.form_id;
    const runId=begunStep.group_chat_run_id;
    const run=runId ? await (await import('./run_store')).readRun(input.state.uid,input.state.cid,runId) : null;
    if(run?.execution_ledger?.executions.some(e=>e.owner.workflowStepId===input.stepId && e.nativeForm?.formId===formId))
      return {outcome,finishedStep:begunStep,settlement:'external_pending'};
  }
  const finish = workflowAttemptFinishForOutcome(outcome);
  let finishedStep: WorkflowStep | null = null;
  try {
    finishedStep = await (
      hooks?.finish || finishWorkflowStepAttempt
    )(input.state.uid, input.state.cid, input.stepId, finish);
  } catch {
    infrastructureFailure = true;
    finishedStep = await reconcileNestedDispatchAttempt({
      uid: input.state.uid,
      cid: input.state.cid,
      stepId: input.stepId,
      actor: input.actor,
      finish,
      repairStart: false,
      attemptNumber,
    });
  }
  if (!finishedStep) {
    outcome = runtimeFailure();
    log.warn("nested dispatch attempt lifecycle invariant", {
      cid: maskId(input.state.cid),
      step_id: maskId(input.stepId),
      actor_id: maskId(input.actor.kind === "worker" ? "anonymous" : input.actor.id),
      phase: "finish",
    });
    return {
      outcome,
      finishedStep: null,
      settlement: "unrecoverable",
    };
  }
  return {
    outcome,
    finishedStep,
    settlement: infrastructureFailure
      ? "infrastructure_failure"
      : "terminal_confirmed",
  };
}
