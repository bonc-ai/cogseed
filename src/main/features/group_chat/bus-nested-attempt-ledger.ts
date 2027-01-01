import type { Actor } from "./state";
import type { WorkflowStep, FinishWorkflowStepAttemptInput } from "./collaboration";
import { beginWorkflowStepAttempt, finishWorkflowStepAttempt, readActiveWorkflowRun } from "./collaboration";

export function workflowAttemptInputForActor(actor: Actor) {
  return actor.kind === "worker"
    ? {
        actor_id: null,
        actor_kind: "anonymous_worker" as const,
        actor_name: actor.name,
      }
    : {
        actor_id: actor.id,
        actor_kind: "agent" as const,
        actor_name: actor.name,
      };
}

function latestWorkflowAttemptStep(
  run: Awaited<ReturnType<typeof readActiveWorkflowRun>>,
  stepId: string,
): WorkflowStep | null {
  return run?.steps.find((candidate) => candidate.id === stepId) || null;
}

function workflowAttemptMatchesActor(
  step: WorkflowStep | null,
  actor: Actor,
  attemptNumber?: number,
): boolean {
  const attempts = step?.attempts || [];
  const latest = attempts[attempts.length - 1];
  if (!latest || (attemptNumber && latest.attempt !== attemptNumber)) return false;
  return actor.kind === "worker"
    ? latest.actor_kind === "anonymous_worker" && latest.actor_id === null
    : latest.actor_kind === "agent" && latest.actor_id === actor.id;
}

function terminalWorkflowAttemptInput(
  step: WorkflowStep,
): FinishWorkflowStepAttemptInput | null {
  const attempts = step.attempts || [];
  const latest = attempts[attempts.length - 1];
  if (!latest || latest.status === "running") return null;
  return {
    status: latest.status,
    ...(latest.failure_code ? { failure_code: latest.failure_code } : {}),
  };
}

export async function readLifecycleAttemptStep(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep | null> {
  return latestWorkflowAttemptStep(await readActiveWorkflowRun(uid, cid), stepId);
}

export async function reconcileNestedDispatchAttempt(input: {
  uid: string;
  cid: string;
  stepId: string;
  actor: Actor;
  finish: FinishWorkflowStepAttemptInput;
  repairStart: boolean;
  attemptNumber?: number;
}): Promise<WorkflowStep | null> {
  let step: WorkflowStep | null = null;
  try {
    step = await readLifecycleAttemptStep(input.uid, input.cid, input.stepId);
  } catch {
    return null;
  }
  if (!workflowAttemptMatchesActor(step, input.actor, input.attemptNumber)) {
    return null;
  }
  let terminal = step && terminalWorkflowAttemptInput(step);
  if (terminal) {
    try {
      await finishWorkflowStepAttempt(
        input.uid,
        input.cid,
        input.stepId,
        terminal,
      );
    } catch {
      // The durable terminal row is authoritative; this call only repairs audit.
    }
  } else {
    if (input.repairStart) {
      try {
        await beginWorkflowStepAttempt(
          input.uid,
          input.cid,
          input.stepId,
          workflowAttemptInputForActor(input.actor),
        );
      } catch {
        // An existing start audit makes begin reject; the running row still proves it.
      }
    }
    try {
      await finishWorkflowStepAttempt(
        input.uid,
        input.cid,
        input.stepId,
        input.finish,
      );
    } catch {
      // Re-read below: finish may have committed before its audit append failed.
    }
  }
  try {
    step = await readLifecycleAttemptStep(input.uid, input.cid, input.stepId);
  } catch {
    return null;
  }
  if (!workflowAttemptMatchesActor(step, input.actor, input.attemptNumber)) {
    return null;
  }
  terminal = step && terminalWorkflowAttemptInput(step);
  return terminal ? step : null;
}
