import { nowIso, safeId } from "../../storage";
import type {
  WorkflowAttemptStatus,
  WorkflowAttemptFailureCode,
  WorkflowAttempt,
  WorkflowStep,
  WorkflowRun,
  CollaborationEvent,
} from '../collaboration_control/types';
import {
  appendCollaborationEvent,
  readCollaborationEvents,
  conversationLock,
  normalizeWorkflowActorId,
  normalizeWorkflowActorName,
  normalizeWorkflowAttemptStatus,
  normalizeWorkflowAttemptFailureCode,
  normalizeWorkflowAttemptActorKind,
  readActiveWorkflowStateUnlocked,
  writeRun,
} from './workflow-storage';

export function workflowAttemptEvent(
  events: CollaborationEvent[],
  type: "step_attempt_started" | "step_attempt_finished",
  runId: string,
  stepId: string,
  attemptNumber: number,
): CollaborationEvent | undefined {
  return events.find(
    (event) =>
      event.type === type &&
      event.run_id === runId &&
      event.step_id === stepId &&
      event.payload?.attempt === attemptNumber,
  );
}

type WorkflowAttemptAuditType =
  | "step_attempt_started"
  | "step_attempt_finished";

type WorkflowAttemptAuditBeforeAppendForTest = (
  type: WorkflowAttemptAuditType,
) => void | Promise<void>;

let _workflowAttemptAuditBeforeAppendForTest:
  | WorkflowAttemptAuditBeforeAppendForTest
  | null = null;

/** Main-process test seam for simulating an audit append failure after durability. */
export function _setWorkflowAttemptAuditBeforeAppendForTest(
  hook: WorkflowAttemptAuditBeforeAppendForTest | null,
): void {
  _workflowAttemptAuditBeforeAppendForTest = hook;
}

async function beforeWorkflowAttemptAuditAppendForTest(
  type: WorkflowAttemptAuditType,
): Promise<void> {
  await _workflowAttemptAuditBeforeAppendForTest?.(type);
}

async function appendWorkflowAttemptStartedEventIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  contextId: string,
  step: WorkflowStep,
  attempt: WorkflowAttempt,
): Promise<boolean> {
  const existing = workflowAttemptEvent(
    await readCollaborationEvents(uid, cid, 0),
    "step_attempt_started",
    run.id,
    step.id,
    attempt.attempt,
  );
  if (existing) {
    if (
      existing.actor_id !== attempt.actor_id ||
      existing.payload?.actor_kind !== attempt.actor_kind
    ) {
      throw new Error("workflow step attempt start event conflict");
    }
    return true;
  }
  await beforeWorkflowAttemptAuditAppendForTest("step_attempt_started");
  await appendCollaborationEvent(uid, cid, {
    type: "step_attempt_started",
    run_id: run.id,
    context_id: contextId,
    actor_id: attempt.actor_id,
    step_id: step.id,
    payload: { attempt: attempt.attempt, actor_kind: attempt.actor_kind },
  });
  return false;
}

async function appendWorkflowAttemptFinishedEventIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  contextId: string,
  step: WorkflowStep,
  attempt: WorkflowAttempt,
  authorize?: () => Promise<void>,
  isCurrent?: () => boolean,
): Promise<void> {
  const existing = workflowAttemptEvent(
    await readCollaborationEvents(uid, cid, 0),
    "step_attempt_finished",
    run.id,
    step.id,
    attempt.attempt,
  );
  if (existing && !authorize) {
    if (
      existing.actor_id !== attempt.actor_id ||
      existing.payload?.status !== attempt.status ||
      existing.payload?.failure_code !== attempt.failure_code
    ) {
      throw new Error("workflow step attempt finish event conflict");
    }
    return;
  }
  if (!existing) await beforeWorkflowAttemptAuditAppendForTest("step_attempt_finished");
  await appendCollaborationEvent(uid, cid, {
    type: "step_attempt_finished",
    run_id: run.id,
    context_id: contextId,
    actor_id: attempt.actor_id,
    step_id: step.id,
    payload: {
      attempt: attempt.attempt,
      status: attempt.status,
      ...(attempt.failure_code
        ? { failure_code: attempt.failure_code }
        : {}),
    },
  }, authorize, isCurrent);
}

export type BeginWorkflowStepAttemptInput =
  | {
      actor_id: string;
      actor_kind: "agent";
      actor_name?: string;
    }
  | {
      actor_id: null;
      actor_kind: "anonymous_worker";
      actor_name?: string;
    };

async function beginWorkflowStepAttemptUnlocked(
  uid: string,
  cid: string,
  stepId: string,
  input: BeginWorkflowStepAttemptInput,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const actorKind = normalizeWorkflowAttemptActorKind(input.actor_kind);
  if (!actorKind) throw new Error("invalid workflow step attempt actor kind");
  if (
    (actorKind === "agent" && input.actor_id === null) ||
    (actorKind === "anonymous_worker" && input.actor_id !== null)
  ) {
    throw new Error("workflow step attempt actor kind/id mismatch");
  }
  const actorId = normalizeWorkflowActorId(input.actor_id);
  if (actorId === undefined)
    throw new Error("invalid workflow step attempt actor id");
  const actorName = normalizeWorkflowActorName(input.actor_name);
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const step = active.run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const attempts = step.attempts || [];
  const latest = attempts[attempts.length - 1];
  if (latest?.status === "running") {
    if (latest.actor_id !== actorId || latest.actor_kind !== actorKind) {
      throw new Error("workflow step already has a running attempt");
    }
    const eventAlreadyExists =
      await appendWorkflowAttemptStartedEventIfMissing(
        uid,
        cid,
        active.run,
        active.context.id,
        step,
        latest,
      );
    if (eventAlreadyExists) {
      throw new Error("workflow step attempt already started");
    }
    return step;
  }
  if (attempts.length >= 4)
    throw new Error("workflow step attempt limit reached");
  const now = nowIso();
  if (step.original_actor_id === undefined)
    step.original_actor_id = normalizeWorkflowActorId(step.actor_id) ?? null;
  step.current_actor_id = actorId;
  step.actor_id = actorId;
  step.actor_kind = actorKind;
  if (actorName) step.actor_name = actorName;
  else delete step.actor_name;
  const attempt: WorkflowAttempt = {
    attempt: attempts.length + 1,
    actor_id: actorId,
    actor_kind: actorKind,
    ...(actorName ? { actor_name: actorName } : {}),
    status: "running",
    started_at: now,
  };
  step.attempts = [...attempts, attempt];
  active.run.updated_at = now;
  await writeRun(uid, cid, active.run);
  await appendWorkflowAttemptStartedEventIfMissing(
    uid,
    cid,
    active.run,
    active.context.id,
    step,
    attempt,
  );
  return step;
}

export interface FinishWorkflowStepAttemptInput {
  status: Exclude<WorkflowAttemptStatus, "running">;
  failure_code?: WorkflowAttemptFailureCode;
}

export async function finishWorkflowStepAttemptUnlocked(
  uid: string,
  cid: string,
  stepId: string,
  input: FinishWorkflowStepAttemptInput,
  authorize?:()=>Promise<void>,
  isCurrent?: () => boolean,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const status = normalizeWorkflowAttemptStatus(input.status);
  if (!status || status === "running")
    throw new Error("invalid workflow step attempt status");
  const failureCode = normalizeWorkflowAttemptFailureCode(input.failure_code);
  if (input.failure_code !== undefined && !failureCode) {
    throw new Error("invalid workflow step attempt failure code");
  }
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const step = active.run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const attempts = step.attempts || [];
  const latest = attempts[attempts.length - 1];
  if (!latest) throw new Error("workflow step has no running attempt");
  if (latest.status !== "running") {
    if (latest.status !== status || latest.failure_code !== failureCode) {
      throw new Error(`workflow step attempt already finished as ${latest.status}`);
    }
    await authorize?.();
    await appendWorkflowAttemptFinishedEventIfMissing(
      uid,
      cid,
      active.run,
      active.context.id,
      step,
      latest,
      authorize,
      isCurrent,
    );
    return step;
  }
  const now = nowIso();
  latest.status = status;
  latest.completed_at = now;
  if (failureCode) latest.failure_code = failureCode;
  else delete latest.failure_code;
  active.run.updated_at = now;
  await authorize?.();
  await writeRun(uid, cid, active.run, isCurrent);
  await authorize?.();
  await appendWorkflowAttemptFinishedEventIfMissing(
    uid,
    cid,
    active.run,
    active.context.id,
    step,
    latest,
    authorize,
    isCurrent,
  );
  return step;
}

export async function beginWorkflowStepAttempt(
  uid: string,
  cid: string,
  stepId: string,
  input: BeginWorkflowStepAttemptInput,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    beginWorkflowStepAttemptUnlocked(uid, cid, stepId, input),
  );
}

export async function finishWorkflowStepAttempt(
  uid: string,
  cid: string,
  stepId: string,
  input: FinishWorkflowStepAttemptInput,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    finishWorkflowStepAttemptUnlocked(uid, cid, stepId, input),
  );
}
