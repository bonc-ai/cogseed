import { reconcileStepBlockers as reconcileControlPlaneStepBlockers } from '../collaboration_control/dependency-reconciler';
import type { ContextConflict, WorkflowStep, WorkflowRun, SharedTaskContext } from '../collaboration_control/types';

function incompleteWorkflowStepDependencies(
  run: WorkflowRun,
  step: WorkflowStep,
): string[] {
  const groupChatRunId = step.group_chat_run_id;
  const terminal = new Set(
    run.steps
      .filter(
        (candidate) =>
          (candidate.status === "completed" || candidate.status === "skipped") &&
          (!groupChatRunId || candidate.group_chat_run_id === groupChatRunId),
      )
      .map((candidate) => candidate.id),
  );
  return (step.depends_on || []).filter(
    (dependency) => !terminal.has(dependency),
  );
}

export function assertWorkflowStepDependenciesComplete(
  run: WorkflowRun,
  step: WorkflowStep,
): void {
  const missing = incompleteWorkflowStepDependencies(run, step);
  if (!missing.length) return;
  throw new Error(
    `workflow step dependencies incomplete: ${missing.join(", ")}`,
  );
}

export function sameStringArray(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

export function isActiveConflict(conflict: ContextConflict): boolean {
  return conflict.status !== "resolved" && conflict.status !== "dismissed";
}

interface WorkflowStepBlockerReconciliation {
  runChanged: boolean;
  contextChanged: boolean;
}

export function reconcileWorkflowStepBlockers(
  run: WorkflowRun,
  context: SharedTaskContext,
): WorkflowStepBlockerReconciliation {
  const reconciled = reconcileControlPlaneStepBlockers(run, context);
  run.status = reconciled.run.status;
  run.phase = reconciled.run.phase;
  for (const nextStep of reconciled.run.steps) {
    const currentStep = run.steps.find((step) => step.id === nextStep.id);
    if (!currentStep) continue;
    for (const key of Object.keys(currentStep) as Array<keyof WorkflowStep>) {
      if (!(key in nextStep)) delete (currentStep as any)[key];
    }
    Object.assign(currentStep, nextStep);
  }
  for (const nextConflict of reconciled.context.conflicts) {
    const currentConflict = context.conflicts.find((conflict) => conflict.id === nextConflict.id);
    if (currentConflict) Object.assign(currentConflict, nextConflict);
  }
  return {
    runChanged: reconciled.runChanged,
    contextChanged: reconciled.contextChanged,
  };
}
