import { isDeepStrictEqual } from "node:util";
import * as fsp from "node:fs/promises";
import { conversationLayout } from "../../util/project-layout";
import { genId12, nowIso, readJson, readJsonlIdMatches, safeId, writeJson } from "../../storage";
import type {
  WorkflowRunStatus,
  WorkflowStepType,
  WorkflowStepStatus,
  GateStatus,
  ContextConfidence,
  ContextConflictType,
  ContextConflictStatus,
  ContextProposal,
  ContextConflict,
  OutputContract,
  WorkflowStep,
  WorkflowRun,
  ContextItem,
  DecisionItem,
  RiskItem,
  GateCheck,
  GateResult,
  SharedTaskContext,
  CollaborationEvent,
} from '../collaboration_control/types';
import {
  appendCollaborationEvent,
  readCollaborationEvents,
  conversationLock,
  collaborationPaths,
  readWorkflowRun,
  readSharedTaskContext,
  readActiveWorkflowRunUnlocked,
  readActiveWorkflowStateUnlocked,
  readActiveContextForResolutionUnlocked,
  writeRun,
  writeContext,
} from './workflow-storage';
import {
  assertWorkflowStepDependenciesComplete,
  isActiveConflict,
  reconcileWorkflowStepBlockers,
} from './workflow-dependencies';
import { finishWorkflowStepAttemptUnlocked } from './workflow-attempts';
import { type ContextItemDraft, type ContextPatch, normalizeConfidence } from './context-patch-parser';
import {
  normalizeConflictKey,
  normalizeProposalKind,
  normalizeConflictType,
  normalizeBoundedStringArray,
  normalizeStringArray,
  normalizeWorkflowDependencyInput,
  normalizeWorkflowAccessMode,
  normalizeContextDependencies,
  normalizeConflictIdArray,
  isPlainRecord,
} from './workflow-metadata';
import { nestedStepResultSummary, finishNestedDispatchStepUnlocked } from './nested-workflow';
import { buildSharedContextSummaryFromContext as buildSharedContextSummaryFromContextImpl } from './collaboration-summary';

export {
  type CollaborationPaths,
  readCollaborationEvents,
  collaborationPaths,
  readWorkflowRun,
  readSharedTaskContext,
  readReceiptWorkflowSnapshot,
  readActiveWorkflowRun,
  readActiveSharedTaskContext,
  type CreateWorkflowRunInput,
  createWorkflowRun,
  ensureActiveWorkflowRun,
} from './workflow-storage';
export {
  _setWorkflowAttemptAuditBeforeAppendForTest,
  type BeginWorkflowStepAttemptInput,
  type FinishWorkflowStepAttemptInput,
  beginWorkflowStepAttempt,
  finishWorkflowStepAttempt,
} from './workflow-attempts';
export {
  type ContextItemDraft,
  type DecisionDraft,
  type RiskDraft,
  type ArtifactRefDraft,
  type ContextPatch,
  type ExtractedContextPatchBlocks,
  extractContextPatchBlocks,
} from './context-patch-parser';
export {
  type PrepareNestedDispatchStepInput,
  type PreparedNestedDispatchStep,
  nestedStepResultSummary,
  prepareNestedDispatchStep,
  checkPreparedNestedDispatchStepDependencies,
  startPreparedNestedDispatchStep,
  finishNestedDispatchStep,
  settleNestedDispatchInfrastructureFailure,
  settleHandoffFinalizationFailure,
  settleNestedDispatchAbort,
  cancelPreparedNestedDispatchStep,
  type RecordNestedDispatchStepInput,
  recordNestedDispatchStep,
} from './nested-workflow';

export type {
  WorkflowRunKind,
  WorkflowRunStatus,
  WorkflowStepType,
  WorkflowStepStatus,
  WorkflowAttemptStatus,
  WorkflowAttemptFailureCode,
  WorkflowAttemptActorKind,
  WorkflowAttempt,
  GateStatus,
  ContextItemSource,
  ContextConfidence,
  ContextProposalKind,
  ContextProposalStatus,
  ContextConflictType,
  ContextConflictStatus,
  ContextProposal,
  ContextConflictResolution,
  ContextConflict,
  OutputContract,
  WorkflowStep,
  WorkflowRun,
  ActiveWorkflowFile,
  ContextItem,
  DecisionItem,
  RiskItem,
  ArtifactRef,
  AgentOutputSummary,
  GateCheck,
  GateReviewDecision,
  GateResult,
  SharedTaskContext,
  CollaborationEventType,
  CollaborationEvent,
} from '../collaboration_control/types';

interface PlanWorkflowStepInput {
  title: string;
  actor_id: string | null;
  type?: WorkflowStepType;
  depends_on?: string[];
  context_dependencies?: string[];
  blocked_by_conflict_ids?: string[];
  expected_output?: OutputContract;
  source_tool?: "dispatch_to" | "hand_off_to" | "run_worker";
  required_capabilities?: string[];
  access_mode?: "read" | "write";
  write_scopes?: string[];
}

async function planWorkflowStepsUnlocked(
  uid: string,
  cid: string,
  runId: string,
  steps: PlanWorkflowStepInput[],
): Promise<WorkflowRun> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  if (run.status === "blocked")
    throw new Error("workflow run is blocked by gate");
  const now = nowIso();
  const planned: WorkflowStep[] = [];
  for (const input of steps || []) {
    const title = String(input.title || "").trim();
    if (!title) continue;
    const contextDependencies = normalizeContextDependencies(
      input.context_dependencies,
    );
    const conflictIds = normalizeConflictIdArray(input.blocked_by_conflict_ids);
    const dependsOn = normalizeWorkflowDependencyInput(input.depends_on);
    const requiredCapabilities = normalizeBoundedStringArray(
      input.required_capabilities,
    );
    const accessMode = normalizeWorkflowAccessMode(input.access_mode);
    const writeScopes = normalizeBoundedStringArray(input.write_scopes);
    planned.push({
      id: `wstep-${genId12()}`,
      run_id: run.id,
      title,
      actor_id: input.actor_id || null,
      type: input.type || "dispatch",
      status: "pending",
      depends_on: dependsOn,
      ...(contextDependencies.length
        ? { context_dependencies: contextDependencies }
        : {}),
      ...(conflictIds.length ? { blocked_by_conflict_ids: conflictIds } : {}),
      expected_output: input.expected_output,
      source_tool: input.source_tool,
      ...(requiredCapabilities.length
        ? { required_capabilities: requiredCapabilities }
        : {}),
      access_mode: accessMode,
      ...(writeScopes.length ? { write_scopes: writeScopes } : {}),
    });
  }
  if (!planned.length) return run;
  run.steps.push(...planned);
  run.phase = "planned";
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    reconcileWorkflowStepBlockers(run, context);
    context.phase = run.phase;
    context.updated_at = now;
  }
  await writeRun(uid, cid, run);
  if (context) await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "workflow_planned",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: run.created_by,
    summary: `Planned ${planned.length} workflow step(s).`,
    payload: {
      step_ids: planned.map((step) => step.id),
      step_count: planned.length,
    },
  });
  return run;
}

async function startPlannedWorkflowStepUnlocked(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
): Promise<WorkflowStep> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  const reconciliation = context
    ? reconcileWorkflowStepBlockers(run, context)
    : { runChanged: false, contextChanged: false };
  const persistReconciliation = async (): Promise<void> => {
    const now = nowIso();
    if (reconciliation.runChanged) {
      run.updated_at = now;
      await writeRun(uid, cid, run);
    }
    if (context && reconciliation.contextChanged) {
      context.updated_at = now;
      await writeContext(uid, cid, context);
    }
  };
  if (run.status === "blocked") {
    await persistReconciliation();
    throw new Error("workflow run is blocked by gate");
  }
  if (
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "completed"
  ) {
    await persistReconciliation();
    throw new Error(`workflow run is not active: ${run.status}`);
  }
  const step = run.steps.find((item) => item.id === stepId);
  if (!step) {
    await persistReconciliation();
    throw new Error("workflow step not found");
  }
  if (step.status !== "pending") {
    await persistReconciliation();
    throw new Error(`workflow step is not pending: ${step.status}`);
  }
  try {
    assertWorkflowStepDependenciesComplete(run, step);
  } catch (error) {
    await persistReconciliation();
    throw error;
  }
  const now = nowIso();
  step.status = "running";
  step.started_at = now;
  run.phase = step.type;
  run.updated_at = now;
  await writeRun(uid, cid, run);
  if (context) {
    context.phase = run.phase;
    context.updated_at = now;
    await writeContext(uid, cid, context);
  }
  await appendCollaborationEvent(uid, cid, {
    type: "step_started",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: step.title,
    payload: {
      step_type: step.type,
      source_tool: step.source_tool,
      planned: true,
    },
  });
  return step;
}

interface StartWorkflowStepInput {
  title: string;
  actor_id: string | null;
  type?: WorkflowStepType;
  depends_on?: string[];
  expected_output?: OutputContract;
  source_tool?: "dispatch_to" | "hand_off_to" | "run_worker";
}

async function startWorkflowStepUnlocked(
  uid: string,
  cid: string,
  runId: string,
  input: StartWorkflowStepInput,
): Promise<WorkflowStep> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  if (run.status === "blocked")
    throw new Error("workflow run is blocked by gate");
  if (
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "completed"
  ) {
    throw new Error(`workflow run is not active: ${run.status}`);
  }
  const now = nowIso();
  const step: WorkflowStep = {
    id: `wstep-${genId12()}`,
    run_id: run.id,
    title: String(input.title || "Agent step"),
    actor_id: input.actor_id || null,
    type: input.type || "dispatch",
    status: "running",
    depends_on: input.depends_on || [],
    expected_output: input.expected_output,
    source_tool: input.source_tool,
    started_at: now,
  };
  run.steps.push(step);
  run.phase = step.type;
  run.updated_at = now;
  await writeRun(uid, cid, run);
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    context.phase = run.phase;
    context.updated_at = now;
    await writeContext(uid, cid, context);
  }
  await appendCollaborationEvent(uid, cid, {
    type: "step_started",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: step.title,
    payload: { step_type: step.type, source_tool: step.source_tool },
  });
  return step;
}

interface CompleteWorkflowStepInput {
  status: Extract<
    WorkflowStepStatus,
    "completed" | "blocked" | "failed" | "skipped"
  >;
  result_summary?: string;
  result_ref?: string;
}

async function completeWorkflowStepUnlocked(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  input: CompleteWorkflowStepInput,
): Promise<WorkflowStep> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const step = run.steps.find((item) => item.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const now = nowIso();
  step.status = input.status;
  step.result_summary = input.result_summary;
  step.result_ref = input.result_ref;
  step.completed_at = now;
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    reconcileWorkflowStepBlockers(run, context);
    if (input.result_summary && step.actor_id) {
      context.agent_outputs[step.id] = {
        actor_id: step.actor_id,
        step_id: step.id,
        summary: input.result_summary,
        created_at: now,
      };
    }
    context.updated_at = now;
  }
  await writeRun(uid, cid, run);
  if (context) await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "step_completed",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: input.result_summary,
    payload: { status: step.status },
  });
  return step;
}

type RetryPreparationBoundary = "run" | "context" | "audit";
type RetryPreparationBoundaryHookForTest = (
  boundary: RetryPreparationBoundary,
) => void | Promise<void>;

let _retryPreparationBoundaryHookForTest:
  | RetryPreparationBoundaryHookForTest
  | null = null;

/** Main-process test seam for partial retry-preparation durability. */
export function _setRetryPreparationBoundaryHookForTest(
  hook: RetryPreparationBoundaryHookForTest | null,
): void {
  _retryPreparationBoundaryHookForTest = hook;
}

async function beforeRetryPreparationBoundaryForTest(
  boundary: RetryPreparationBoundary,
): Promise<void> {
  await _retryPreparationBoundaryHookForTest?.(boundary);
}

function retryEventAttempt(step: WorkflowStep): number {
  return (step.attempts || []).length + 1;
}

const RETRYABLE_WORKFLOW_STEP_STATUSES: ReadonlySet<WorkflowStepStatus> = new Set([
  "failed",
  "blocked",
  "skipped",
]);

/**
 * One decision for whether a workflow step may open another attempt.
 * Completed and running steps are never reopened; the caller still verifies
 * active gates, conflicts and dependencies inside the conversation lock.
 */
export function workflowStepCanBeRetried(
  step: Pick<WorkflowStep, "status">,
): boolean {
  return RETRYABLE_WORKFLOW_STEP_STATUSES.has(step.status);
}

async function appendStepRetriedEventIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  step: WorkflowStep,
): Promise<void> {
  const attempt = retryEventAttempt(step);
  const existing = (await readCollaborationEvents(uid, cid, 0)).find(
    (event) =>
      event.type === "step_retried" &&
      event.run_id === run.id &&
      event.step_id === step.id &&
      event.payload?.attempt === attempt,
  );
  if (existing) return;
  await appendCollaborationEvent(uid, cid, {
    type: "step_retried",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: step.title,
    payload: { attempt },
  });
}

async function retryWorkflowStepUnlocked(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
): Promise<WorkflowStep> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const step = run.steps.find((item) => item.id === stepId);
  if (!step) throw new Error("workflow step not found");
  if (!workflowStepCanBeRetried(step)) {
    throw new Error(
      `workflow step cannot be retried from status: ${step.status}`,
    );
  }
  const now = nowIso();
  step.status = "pending";
  delete step.started_at;
  delete step.completed_at;
  delete step.result_summary;
  delete step.result_ref;
  delete step.gate_result_id;
  run.status = "running";
  run.phase = "step_retry";
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    reconcileWorkflowStepBlockers(run, context);
    context.phase = run.phase;
    context.updated_at = now;
  }
  await beforeRetryPreparationBoundaryForTest("run");
  await writeRun(uid, cid, run);
  if (context) {
    await beforeRetryPreparationBoundaryForTest("context");
    await writeContext(uid, cid, context);
  }
  await beforeRetryPreparationBoundaryForTest("audit");
  await appendStepRetriedEventIfMissing(uid, cid, run, step);
  return step;
}

async function skipWorkflowStepUnlocked(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  reason?: string,
): Promise<WorkflowStep> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const step = run.steps.find((item) => item.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const now = nowIso();
  step.status = "skipped";
  step.completed_at = now;
  step.result_summary = reason || "Skipped.";
  run.status = run.status === "cancelled" ? run.status : "running";
  run.phase = "step_skipped";
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    reconcileWorkflowStepBlockers(run, context);
    context.phase = run.phase;
    context.updated_at = now;
  }
  await writeRun(uid, cid, run);
  if (context) await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "step_skipped",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: reason || step.title,
  });
  return step;
}

async function resumeWorkflowRunUnlocked(
  uid: string,
  cid: string,
  runId: string,
  reason?: string,
): Promise<WorkflowRun> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const now = nowIso();
  run.status = "running";
  run.phase = "resumed";
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    reconcileWorkflowStepBlockers(run, context);
    context.phase = run.phase;
    context.updated_at = now;
  }
  await writeRun(uid, cid, run);
  if (context) await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "workflow_resumed",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: "user",
    summary: reason || "Workflow resumed.",
  });
  return run;
}

async function abortWorkflowRunUnlocked(
  uid: string,
  cid: string,
  runId: string,
  reason?: string,
): Promise<WorkflowRun> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const now = nowIso();
  run.status = "cancelled";
  run.phase = "aborted";
  for (const step of run.steps) {
    if (
      step.status === "pending" ||
      step.status === "running" ||
      step.status === "blocked"
    ) {
      step.status = "skipped";
      step.completed_at = now;
      step.result_summary = reason || "Workflow aborted.";
    }
  }
  run.updated_at = now;
  await writeRun(uid, cid, run);
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    context.phase = run.phase;
    context.updated_at = now;
    await writeContext(uid, cid, context);
  }
  await appendCollaborationEvent(uid, cid, {
    type: "workflow_aborted",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: "user",
    summary: reason || "Workflow aborted.",
  });
  return run;
}

interface RecordGateResultInput {
  name: string;
  status: GateStatus;
  checks: GateCheck[];
  reason?: string;
  blocks_workflow?: boolean;
}

async function recordGateResultUnlocked(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  input: RecordGateResultInput,
): Promise<GateResult> {
  const run = await readWorkflowRun(uid, cid, runId);
  if (!run) throw new Error("workflow run not found");
  const step = run.steps.find((item) => item.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const now = nowIso();
  const gate: GateResult = {
    id: `wgate-${genId12()}`,
    run_id: run.id,
    step_id: step.id,
    name: String(input.name || "gate"),
    status: input.status,
    checks: input.checks || [],
    reason: input.reason,
    blocks_workflow: input.blocks_workflow !== false,
    created_at: now,
  };
  step.gate_result_id = gate.id;
  if (
    gate.blocks_workflow !== false &&
    (gate.status === "needs_review" || gate.status === "failed")
  ) {
    run.status = "blocked";
    run.phase =
      gate.status === "needs_review" ? "gate_needs_review" : "gate_failed";
  }
  run.updated_at = now;
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (context) {
    context.gates.push(gate);
    reconcileWorkflowStepBlockers(run, context);
    context.updated_at = now;
  }
  await writeRun(uid, cid, run);
  if (context) await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "gate_recorded",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    gate_id: gate.id,
    summary: gate.reason || gate.name,
    payload: { status: gate.status, checks_count: gate.checks.length },
  });
  return gate;
}

interface ReviewCollaborationGateInput {
  decision: "approve" | "reject";
  reviewed_by: string;
  reason?: string;
}

async function reviewCollaborationGateUnlocked(
  uid: string,
  cid: string,
  gateId: string,
  input: ReviewCollaborationGateInput,
): Promise<{
  run: WorkflowRun;
  context: SharedTaskContext;
  gate: GateResult;
  collaboration: CollaborationSnapshot | null;
}> {
  if (!safeId(gateId)) throw new Error("invalid gate id");
  const run = await readActiveWorkflowRunUnlocked(uid, cid);
  if (!run) throw new Error("workflow run not found");
  const context = await readSharedTaskContext(uid, cid, run.context_id);
  if (!context) throw new Error("shared task context not found");
  const gate = context.gates.find((item) => item.id === gateId);
  if (!gate) throw new Error("collaboration gate not found");
  const step = run.steps.find((item) => item.id === gate.step_id);
  const now = nowIso();
  const decision = input.decision;
  gate.review_decision = decision === "approve" ? "approved" : "rejected";
  gate.reviewed_by = String(input.reviewed_by || "user");
  gate.reviewed_at = now;
  gate.review_reason =
    typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim()
      : undefined;
  if (decision === "approve") {
    gate.status = "passed";
    run.status = "running";
    run.phase = "gate_approved";
  } else {
    gate.status = "failed";
    run.status = "blocked";
    run.phase = "gate_rejected";
    if (gate.review_reason) gate.reason = gate.review_reason;
  }
  reconcileWorkflowStepBlockers(run, context);
  run.updated_at = now;
  context.updated_at = now;
  await writeRun(uid, cid, run);
  await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "gate_reviewed",
    run_id: run.id,
    context_id: context.id,
    actor_id: gate.reviewed_by,
    step_id: step?.id || gate.step_id,
    gate_id: gate.id,
    summary: gate.review_reason || gate.name,
    payload: { decision: gate.review_decision, status: gate.status },
  });
  return {
    run,
    context,
    gate,
    collaboration: await readActiveCollaborationSnapshotUnlocked(uid, cid),
  };
}

export async function planWorkflowSteps(
  uid: string,
  cid: string,
  runId: string,
  steps: PlanWorkflowStepInput[],
): Promise<WorkflowRun> {
  return conversationLock(uid, cid).runExclusive(() =>
    planWorkflowStepsUnlocked(uid, cid, runId, steps),
  );
}

export async function startPlannedWorkflowStep(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    startPlannedWorkflowStepUnlocked(uid, cid, runId, stepId),
  );
}

export async function startWorkflowStep(
  uid: string,
  cid: string,
  runId: string,
  input: StartWorkflowStepInput,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    startWorkflowStepUnlocked(uid, cid, runId, input),
  );
}

export async function completeWorkflowStep(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  input: CompleteWorkflowStepInput,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    completeWorkflowStepUnlocked(uid, cid, runId, stepId, input),
  );
}

export async function retryWorkflowStep(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    retryWorkflowStepUnlocked(uid, cid, runId, stepId),
  );
}

export async function prepareWorkflowStepForRetry(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(async () => {
    const invariant = () =>
      new Error("workflow step retry lifecycle invariant");
    const active = await readActiveWorkflowRunUnlocked(uid, cid);
    const run = active
      ? await readWorkflowRun(uid, cid, active.id)
      : null;
    const step = run?.steps.find((candidate) => candidate.id === stepId);
    if (!run || !step) throw invariant();
    if (workflowStepCanBeRetried(step)) {
      try {
        await retryWorkflowStepUnlocked(uid, cid, run.id, step.id);
      } catch {
        // Reconcile from disk below. The run write may already be durable even
        // when the following context or audit boundary threw.
      }
    }

    try {
      const authoritative = await readWorkflowRun(uid, cid, run.id);
      const pending = authoritative?.steps.find(
        (candidate) => candidate.id === step.id,
      );
      if (!authoritative || !pending || pending.status !== "pending") {
        throw invariant();
      }
      const context = await readSharedTaskContext(
        uid,
        cid,
        authoritative.context_id,
      );
      if (!context) throw invariant();
      const reconciliation = reconcileWorkflowStepBlockers(
        authoritative,
        context,
      );
      if (reconciliation.runChanged || pending.status !== "pending") {
        throw invariant();
      }
      const contextPhaseChanged = context.phase !== authoritative.phase;
      if (contextPhaseChanged) context.phase = authoritative.phase;
      if (reconciliation.contextChanged || contextPhaseChanged) {
        context.updated_at = authoritative.updated_at;
        await writeContext(uid, cid, context);
      }
      await appendStepRetriedEventIfMissing(
        uid,
        cid,
        authoritative,
        pending,
      );
      const confirmed = await readWorkflowRun(uid, cid, authoritative.id);
      const confirmedStep = confirmed?.steps.find(
        (candidate) => candidate.id === pending.id,
      );
      const confirmedContext = await readSharedTaskContext(
        uid,
        cid,
        authoritative.context_id,
      );
      const retryEvent = (await readCollaborationEvents(uid, cid, 0)).find(
        (event) =>
          event.type === "step_retried" &&
          event.run_id === authoritative.id &&
          event.step_id === pending.id &&
          event.payload?.attempt === retryEventAttempt(pending),
      );
      if (
        !confirmedStep ||
        confirmedStep.status !== "pending" ||
        confirmedContext?.phase !== authoritative.phase ||
        !retryEvent
      ) {
        throw invariant();
      }
      return confirmedStep;
    } catch {
      throw invariant();
    }
  });
}

export async function skipWorkflowStep(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  reason?: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    skipWorkflowStepUnlocked(uid, cid, runId, stepId, reason),
  );
}

export async function resumeWorkflowRun(
  uid: string,
  cid: string,
  runId: string,
  reason?: string,
): Promise<WorkflowRun> {
  return conversationLock(uid, cid).runExclusive(() =>
    resumeWorkflowRunUnlocked(uid, cid, runId, reason),
  );
}

export async function abortWorkflowRun(
  uid: string,
  cid: string,
  runId: string,
  reason?: string,
): Promise<WorkflowRun> {
  return conversationLock(uid, cid).runExclusive(() =>
    abortWorkflowRunUnlocked(uid, cid, runId, reason),
  );
}

export async function recordGateResult(
  uid: string,
  cid: string,
  runId: string,
  stepId: string,
  input: RecordGateResultInput,
): Promise<GateResult> {
  return conversationLock(uid, cid).runExclusive(() =>
    recordGateResultUnlocked(uid, cid, runId, stepId, input),
  );
}

export async function reviewCollaborationGate(
  uid: string,
  cid: string,
  gateId: string,
  input: ReviewCollaborationGateInput,
): Promise<{
  run: WorkflowRun;
  context: SharedTaskContext;
  gate: GateResult;
  collaboration: CollaborationSnapshot | null;
}> {
  return conversationLock(uid, cid).runExclusive(() =>
    reviewCollaborationGateUnlocked(uid, cid, gateId, input),
  );
}

interface UpdateContextConflictStatusInput {
  status: Exclude<ContextConflictStatus, "resolved" | "dismissed">;
  updated_by: string;
  conflict_type?: ContextConflictType;
  reason?: string;
}

function validateOpenConflictStatus(
  value: unknown,
): value is UpdateContextConflictStatusInput["status"] {
  return (
    value === "detected" ||
    value === "gathering_evidence" ||
    value === "under_review" ||
    value === "awaiting_user"
  );
}

async function updateContextConflictStatusUnlocked(
  uid: string,
  cid: string,
  contextId: string,
  conflictId: string,
  input: UpdateContextConflictStatusInput,
): Promise<SharedTaskContext> {
  if (!safeId(contextId)) throw new Error("invalid workflow context id");
  if (!safeId(conflictId)) throw new Error("invalid conflict id");
  if (!validateOpenConflictStatus(input?.status))
    throw new Error("invalid context conflict status");
  const updatedBy = String(input.updated_by || "").trim();
  if (!updatedBy) throw new Error("conflict status updater is required");
  const context = await readSharedTaskContext(uid, cid, contextId);
  if (!context) throw new Error("shared task context not found");
  const conflict = context.conflicts.find((item) => item.id === conflictId);
  if (!conflict) throw new Error("context conflict not found");
  if (!isActiveConflict(conflict))
    throw new Error("context conflict is already resolved or dismissed");
  const reason =
    typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim()
      : undefined;
  const conflictType = input.conflict_type || conflict.type;
  const validConflictTypes = new Set<ContextConflictType>([
    "fact",
    "recommendation",
    "implementation",
    "quality",
    "preference",
    "safety",
  ]);
  if (!validConflictTypes.has(conflictType))
    throw new Error("invalid context conflict type");
  const now = nowIso();
  conflict.status = input.status;
  conflict.type = conflictType;
  conflict.updated_at = now;
  const run = await readWorkflowRun(uid, cid, context.run_id);
  let runChanged = false;
  if (run) {
    const reconciliation = reconcileWorkflowStepBlockers(run, context);
    runChanged = reconciliation.runChanged;
    if (runChanged) {
      run.updated_at = now;
      await writeRun(uid, cid, run);
    }
  }
  context.updated_at = now;
  const written = await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "conflict_status_updated",
    run_id: context.run_id,
    context_id: context.id,
    actor_id: updatedBy,
    summary: reason,
    payload: {
      conflict_id: conflict.id,
      status: conflict.status,
      conflict_type: conflict.type,
      reason,
      run_changed: runChanged,
    },
  });
  return written;
}

export async function updateContextConflictStatus(
  uid: string,
  cid: string,
  contextId: string,
  conflictId: string,
  input: UpdateContextConflictStatusInput,
): Promise<SharedTaskContext> {
  return conversationLock(uid, cid).runExclusive(() =>
    updateContextConflictStatusUnlocked(uid, cid, contextId, conflictId, input),
  );
}

async function updateActiveContextConflictStatusForActorUnlocked(
  uid: string,
  cid: string,
  conflictId: string,
  input: Omit<UpdateContextConflictStatusInput, "updated_by">,
  updatedBy: string,
): Promise<{
  context: SharedTaskContext;
  collaboration: CollaborationSnapshot | null;
}> {
  const context = await readActiveContextForResolutionUnlocked(uid, cid);
  const updatedContext = await updateContextConflictStatusUnlocked(
    uid,
    cid,
    context.id,
    conflictId,
    { ...input, updated_by: updatedBy },
  );
  const active = await readActiveCollaborationStateUnlocked(uid, cid);
  return {
    context: updatedContext,
    collaboration: active?.snapshot || null,
  };
}

export async function updateActiveContextConflictStatusForActor(
  uid: string,
  cid: string,
  conflictId: string,
  input: Omit<UpdateContextConflictStatusInput, "updated_by">,
  updatedBy: string,
): Promise<{
  context: SharedTaskContext;
  collaboration: CollaborationSnapshot | null;
}> {
  return conversationLock(uid, cid).runExclusive(() =>
    updateActiveContextConflictStatusForActorUnlocked(
      uid,
      cid,
      conflictId,
      input,
      updatedBy,
    ),
  );
}

interface ResolveContextConflictByIdInput {
  decision: "accept" | "reject" | "merge";
  selected_proposal_ids: string[];
  text: string;
  reason?: string;
  resolved_by: string;
}

export type ResolveContextConflictSelectionInput = Omit<
  ResolveContextConflictByIdInput,
  "resolved_by"
>;

interface ResolveContextConflictInput {
  decision: "accept" | "reject" | "merge";
  text: string;
  resolved_by: string;
  reason?: string;
  obsolete_item_ids?: string[];
}

function normalizeResolutionSelection(value: unknown): string[] {
  if (!Array.isArray(value))
    throw new Error("selected proposal ids are required");
  const selected = value.map((item) =>
    typeof item === "string" ? item.trim() : "",
  );
  if (selected.some((item) => !item || !safeId(item)))
    throw new Error("invalid selected proposal id");
  if (new Set(selected).size !== selected.length)
    throw new Error("selected proposal ids must be unique");
  return selected;
}

function normalizeResolutionText(value: unknown): string {
  const text = String(value || "").trim();
  if (!text) throw new Error("conflict resolution text is required");
  return text;
}

function validateResolutionDecision(
  value: unknown,
): value is ResolveContextConflictByIdInput["decision"] {
  return value === "accept" || value === "reject" || value === "merge";
}

async function resolveContextConflictByIdUnlocked(
  uid: string,
  cid: string,
  contextId: string,
  conflictId: string,
  input: ResolveContextConflictByIdInput,
): Promise<SharedTaskContext> {
  if (!safeId(contextId)) throw new Error("invalid workflow context id");
  if (!safeId(conflictId)) throw new Error("invalid conflict id");
  if (!isPlainRecord(input))
    throw new Error("invalid conflict resolution input");
  if (!validateResolutionDecision(input.decision))
    throw new Error("invalid conflict resolution decision");
  const selectedProposalIds = normalizeResolutionSelection(
    input.selected_proposal_ids,
  );
  const text = normalizeResolutionText(input.text);
  const resolvedBy = String(input.resolved_by || "").trim();
  if (!resolvedBy) throw new Error("conflict resolver is required");
  const reason =
    typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim()
      : undefined;

  const context = await readSharedTaskContext(uid, cid, contextId);
  if (!context) throw new Error("shared task context not found");
  const conflict = context.conflicts.find((item) => item.id === conflictId);
  if (!conflict) throw new Error("context conflict not found");
  if (!isActiveConflict(conflict))
    throw new Error("context conflict is already resolved or dismissed");

  const conflictProposalIds = normalizeStringArray(conflict.proposal_ids);
  const conflictProposalIdSet = new Set(conflictProposalIds);
  if (
    selectedProposalIds.some(
      (proposalId) => !conflictProposalIdSet.has(proposalId),
    )
  ) {
    throw new Error("selected proposal does not belong to conflict");
  }
  const proposals = conflictProposalIds.map((proposalId) =>
    context.proposals.find((item) => item.id === proposalId),
  );
  if (proposals.some((proposal): proposal is undefined => !proposal)) {
    throw new Error("context conflict references a missing proposal");
  }
  if (proposals.some((proposal) => proposal.status !== "pending")) {
    throw new Error("context conflict proposals are not pending");
  }

  if (input.decision === "accept" && selectedProposalIds.length !== 1) {
    throw new Error("accept requires exactly one proposal");
  }
  if (input.decision === "merge" && selectedProposalIds.length < 2) {
    throw new Error("merge requires at least two proposals");
  }
  if (input.decision === "reject" && selectedProposalIds.length !== 0) {
    throw new Error("reject requires no selected proposals");
  }

  const now = nowIso();
  const selectedSet = new Set(selectedProposalIds);
  const selectedProposals = proposals.filter((proposal) =>
    selectedSet.has(proposal.id),
  );
  for (const proposal of proposals) {
    proposal.status = selectedSet.has(proposal.id)
      ? input.decision === "accept"
        ? "accepted"
        : "superseded"
      : "rejected";
    proposal.resolved_at = now;
  }

  if (input.decision !== "reject") {
    const decision: DecisionItem = {
      id: `witem-${genId12()}`,
      text,
      source: "user",
      source_ref: `conflict:${conflict.id};proposals:${selectedProposalIds.join(",")}`,
      confidence: selectedProposals.reduce<ContextConfidence>(
        (highest, proposal) => {
          if (proposal.confidence === "high" || highest === "high")
            return "high";
          if (proposal.confidence === "medium" || highest === "medium")
            return "medium";
          return "low";
        },
        "low",
      ),
      added_by: resolvedBy,
      created_at: now,
      ...(reason ? { reason } : {}),
    };
    context.decisions.push(decision);
  }

  conflict.status = input.decision === "reject" ? "dismissed" : "resolved";
  conflict.resolution = {
    decision: input.decision,
    selected_proposal_ids: [...selectedProposalIds],
    text,
    ...(reason ? { reason } : {}),
    resolved_by: resolvedBy,
    resolved_at: now,
  };
  conflict.updated_at = now;

  const run = await readWorkflowRun(uid, cid, context.run_id);
  let runChanged = false;
  if (run) {
    const reconciliation = reconcileWorkflowStepBlockers(run, context);
    runChanged = reconciliation.runChanged;
    if (runChanged) {
      run.updated_at = now;
      await writeRun(uid, cid, run);
    }
  }
  context.updated_at = now;
  const written = await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "conflict_resolved",
    run_id: context.run_id,
    context_id: context.id,
    actor_id: resolvedBy,
    summary: text,
    payload: {
      conflict_id: conflict.id,
      decision: input.decision,
      selected_proposal_ids: [...selectedProposalIds],
      proposal_count: proposals.length,
      resolved_by: resolvedBy,
      resolved_at: now,
      status: conflict.status,
      run_changed: runChanged,
    },
  });
  return written;
}

export async function resolveContextConflictById(
  uid: string,
  cid: string,
  contextId: string,
  conflictId: string,
  input: ResolveContextConflictByIdInput,
): Promise<SharedTaskContext> {
  return conversationLock(uid, cid).runExclusive(() =>
    resolveContextConflictByIdUnlocked(uid, cid, contextId, conflictId, input),
  );
}

export async function resolveContextConflictForActor(
  uid: string,
  cid: string,
  contextId: string,
  conflictId: string,
  input: ResolveContextConflictSelectionInput,
  resolvedBy: string,
): Promise<SharedTaskContext> {
  return resolveContextConflictById(uid, cid, contextId, conflictId, {
    ...input,
    resolved_by: resolvedBy,
  });
}

async function resolveActiveContextConflictForActorUnlocked(
  uid: string,
  cid: string,
  conflictId: string,
  input: ResolveContextConflictSelectionInput,
  resolvedBy: string,
): Promise<{
  context: SharedTaskContext;
  collaboration: CollaborationSnapshot | null;
}> {
  const context = await readActiveContextForResolutionUnlocked(uid, cid);
  const resolvedContext = await resolveContextConflictByIdUnlocked(
    uid,
    cid,
    context.id,
    conflictId,
    {
      ...input,
      resolved_by: resolvedBy,
    },
  );
  const active = await readActiveCollaborationStateUnlocked(uid, cid);
  return {
    context: resolvedContext,
    collaboration: active?.snapshot || null,
  };
}

export async function resolveActiveContextConflictForActor(
  uid: string,
  cid: string,
  conflictId: string,
  input: ResolveContextConflictSelectionInput,
  resolvedBy: string,
): Promise<{
  context: SharedTaskContext;
  collaboration: CollaborationSnapshot | null;
}> {
  return conversationLock(uid, cid).runExclusive(() =>
    resolveActiveContextConflictForActorUnlocked(
      uid,
      cid,
      conflictId,
      input,
      resolvedBy,
    ),
  );
}

async function resolveContextConflictLegacyUnlocked(
  uid: string,
  cid: string,
  contextId: string,
  input: ResolveContextConflictInput,
): Promise<SharedTaskContext> {
  const context = await readSharedTaskContext(uid, cid, contextId);
  if (!context) throw new Error("shared task context not found");
  const text = String(input.text || "").trim();
  if (!text) throw new Error("conflict resolution text is required");
  const now = nowIso();
  const resolvedBy = String(input.resolved_by || "user");
  if (input.decision === "accept" || input.decision === "merge") {
    if (!hasText(context.decisions, text)) {
      context.decisions.push({
        id: `witem-${genId12()}`,
        text,
        source: "user",
        confidence: "high",
        added_by: resolvedBy,
        created_at: now,
        reason: input.reason,
      });
    }
  }
  const obsolete = new Set(input.obsolete_item_ids || []);
  context.open_questions = context.open_questions.filter((item) => {
    if (obsolete.has(item.id)) return false;
    if (item.text.includes(text)) return false;
    if (
      item.text.startsWith("Conflicting decision proposed:") &&
      input.decision !== "reject"
    )
      return false;
    return true;
  });
  if (obsolete.size) {
    context.facts = context.facts.filter((item) => !obsolete.has(item.id));
    context.decisions = context.decisions.filter(
      (item) => !obsolete.has(item.id) || item.text === text,
    );
    context.risks = context.risks.filter((item) => !obsolete.has(item.id));
  }
  const run = await readWorkflowRun(uid, cid, context.run_id);
  if (run) {
    const reconciliation = reconcileWorkflowStepBlockers(run, context);
    if (reconciliation.runChanged) {
      run.updated_at = now;
      await writeRun(uid, cid, run);
    }
  }
  context.updated_at = now;
  const written = await writeContext(uid, cid, context);
  await appendCollaborationEvent(uid, cid, {
    type: "conflict_resolved",
    run_id: context.run_id,
    context_id: context.id,
    actor_id: resolvedBy,
    summary: text,
    payload: { decision: input.decision, obsolete_count: obsolete.size },
  });
  return written;
}

export async function resolveContextConflict(
  uid: string,
  cid: string,
  contextId: string,
  input: ResolveContextConflictInput,
): Promise<SharedTaskContext> {
  return conversationLock(uid, cid).runExclusive(() =>
    resolveContextConflictLegacyUnlocked(uid, cid, contextId, input),
  );
}

interface CollaborationEventReplay {
  total_events: number;
  by_type: Record<string, number>;
  latest_run_id?: string;
  latest_context_id?: string;
  blocking_gate_id?: string;
}

export async function replayCollaborationEvents(
  uid: string,
  cid: string,
): Promise<CollaborationEventReplay> {
  const events = await readCollaborationEvents(uid, cid, 0);
  const byType: Record<string, number> = {};
  const replay: CollaborationEventReplay = {
    total_events: events.length,
    by_type: byType,
  };
  for (const event of events) {
    byType[event.type] = (byType[event.type] || 0) + 1;
    if (event.run_id) replay.latest_run_id = event.run_id;
    if (event.context_id) replay.latest_context_id = event.context_id;
    if (event.type === "gate_recorded" && event.gate_id)
      replay.blocking_gate_id = event.gate_id;
    if (
      event.type === "gate_reviewed" &&
      event.gate_id &&
      event.gate_id === replay.blocking_gate_id
    ) {
      replay.blocking_gate_id = undefined;
    }
  }
  await appendCollaborationEvent(uid, cid, {
    type: "events_replayed",
    run_id: replay.latest_run_id || "none",
    context_id: replay.latest_context_id,
    actor_id: "system",
    summary: `Replayed ${events.length} collaboration event(s).`,
    payload: { by_type: byType },
  }).catch(() => undefined);
  return replay;
}

function contextItemFromDraft(
  draft: ContextItemDraft,
  addedBy: string,
): ContextItem {
  return {
    id: `witem-${genId12()}`,
    text: String(draft.text || "").trim(),
    source: draft.source || "agent",
    source_ref: draft.source_ref,
    confidence: draft.confidence || "medium",
    added_by: addedBy,
    created_at: nowIso(),
  };
}

function hasText(items: Array<{ text: string }>, text: string): boolean {
  return items.some(
    (item) => item.text.trim().toLowerCase() === text.trim().toLowerCase(),
  );
}

function normalizedProposalText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function pendingLifecycleProposals(
  context: SharedTaskContext,
  conflictKey: string,
): ContextProposal[] {
  const terminalProposalIds = new Set(
    context.conflicts
      .filter((conflict) => !isActiveConflict(conflict))
      .flatMap((conflict) => conflict.proposal_ids),
  );
  const distinct = new Map<string, ContextProposal>();
  for (const proposal of context.proposals) {
    if (
      proposal.conflict_key !== conflictKey ||
      proposal.status !== "pending" ||
      terminalProposalIds.has(proposal.id)
    )
      continue;
    const normalizedText = normalizedProposalText(proposal.text);
    if (normalizedText && !distinct.has(normalizedText))
      distinct.set(normalizedText, proposal);
  }
  return Array.from(distinct.values());
}

async function applyContextPatchUnlocked(
  uid: string,
  cid: string,
  contextId: string,
  patch: ContextPatch,
): Promise<SharedTaskContext> {
  const context = await readSharedTaskContext(uid, cid, contextId);
  if (!context) throw new Error("shared task context not found");
  const addedBy = String(patch.added_by || "agent");
  const now = nowIso();
  const currentRevision = context.revision;
  const hasBaseRevision =
    Number.isSafeInteger(patch.base_context_revision) &&
    (patch.base_context_revision as number) >= 0;
  const revisionMismatch =
    hasBaseRevision && patch.base_context_revision !== currentRevision;
  const proposalEvents: Array<{ proposal_id: string }> = [];
  const conflictDetectedEvents: Array<{
    conflict_id: string;
    proposal_ids: string[];
    proposal_count: number;
  }> = [];
  const before = {
    facts: context.facts.length,
    decisions: context.decisions.length,
    risks: context.risks.length,
    open_questions: context.open_questions.length,
    artifacts: context.artifacts.length,
  };

  for (const draft of patch.facts_add || []) {
    const item = contextItemFromDraft(draft, addedBy);
    if (item.text && !hasText(context.facts, item.text))
      context.facts.push(item);
  }

  for (const draft of patch.decisions_proposed || []) {
    const text = String(draft.text || "").trim();
    if (!text) continue;
    const conflictKey = normalizeConflictKey(draft.conflict_key);
    if (conflictKey) {
      const currentProposals = pendingLifecycleProposals(context, conflictKey);
      const normalizedText = normalizedProposalText(text);
      if (
        currentProposals.some(
          (proposal) =>
            normalizedProposalText(proposal.text) === normalizedText,
        )
      )
        continue;
      const proposal: ContextProposal = {
        id: `wproposal-${genId12()}`,
        conflict_key: conflictKey,
        kind: normalizeProposalKind(draft.proposal_kind),
        text,
        reason:
          typeof draft.reason === "string" && draft.reason.trim()
            ? draft.reason.trim()
            : undefined,
        evidence_refs: normalizeStringArray(draft.evidence_refs),
        confidence: normalizeConfidence(draft.confidence) || "medium",
        proposed_by: addedBy,
        status: "pending",
        created_at: now,
      };
      context.proposals.push(proposal);
      proposalEvents.push({ proposal_id: proposal.id });

      const pending = pendingLifecycleProposals(context, conflictKey);
      if (pending.length >= 2) {
        const activeConflict = context.conflicts.find(
          (conflict) =>
            conflict.conflict_key === conflictKey && isActiveConflict(conflict),
        );
        if (activeConflict) {
          activeConflict.proposal_ids = pending.map((item) => item.id);
          activeConflict.updated_at = now;
        } else {
          const conflict: ContextConflict = {
            id: `wconflict-${genId12()}`,
            conflict_key: conflictKey,
            type: normalizeConflictType(draft.conflict_type),
            status: "detected",
            proposal_ids: pending.map((item) => item.id),
            affected_step_ids: [],
            created_at: now,
            updated_at: now,
          };
          context.conflicts.push(conflict);
          conflictDetectedEvents.push({
            conflict_id: conflict.id,
            proposal_ids: [...conflict.proposal_ids],
            proposal_count: conflict.proposal_ids.length,
          });
        }
      }
      continue;
    }

    const conflicts = (draft.conflicts_with || []).filter((value) =>
      hasText(context.decisions, value),
    );
    if (conflicts.length > 0) {
      context.open_questions.push({
        id: `witem-${genId12()}`,
        text: `Conflicting decision proposed: ${text}`,
        source: draft.source || "agent",
        source_ref: draft.source_ref,
        confidence: draft.confidence || "medium",
        added_by: addedBy,
        created_at: now,
      });
      continue;
    }
    if (!hasText(context.decisions, text)) {
      const base = contextItemFromDraft(draft, addedBy);
      context.decisions.push({ ...base, reason: draft.reason });
    }
  }

  for (const draft of patch.risks_add || []) {
    const base = contextItemFromDraft(draft, addedBy);
    if (base.text && !hasText(context.risks, base.text)) {
      context.risks.push({ ...base, severity: draft.severity || "medium" });
    }
  }

  for (const draft of patch.open_questions_add || []) {
    const item = contextItemFromDraft(draft, addedBy);
    if (item.text && !hasText(context.open_questions, item.text))
      context.open_questions.push(item);
  }

  for (const draft of patch.artifacts_add || []) {
    const id = String(draft.id || `wartifact-${genId12()}`).trim();
    if (!id || context.artifacts.some((item) => item.id === id)) continue;
    context.artifacts.push({
      id,
      type: String(draft.type || "artifact"),
      path: draft.path,
      summary: draft.summary,
      added_by: addedBy,
      created_at: now,
    });
  }

  const obsoleteIds = revisionMismatch ? [] : patch.obsolete_item_ids || [];
  if (obsoleteIds.length > 0) {
    const obsolete = new Set(obsoleteIds);
    context.facts = context.facts.filter((item) => !obsolete.has(item.id));
    context.decisions = context.decisions.filter(
      (item) => !obsolete.has(item.id),
    );
    context.risks = context.risks.filter((item) => !obsolete.has(item.id));
    context.open_questions = context.open_questions.filter(
      (item) => !obsolete.has(item.id),
    );
  }

  const run = await readWorkflowRun(uid, cid, context.run_id);
  if (run) {
    const reconciliation = reconcileWorkflowStepBlockers(run, context);
    if (reconciliation.runChanged) {
      run.updated_at = now;
      await writeRun(uid, cid, run);
    }
  }
  context.updated_at = now;
  const written = await writeContext(uid, cid, context);
  if (revisionMismatch) {
    await appendCollaborationEvent(uid, cid, {
      type: "context_revision_mismatch",
      run_id: context.run_id,
      context_id: context.id,
      actor_id: addedBy,
      payload: {
        base_context_revision: patch.base_context_revision,
        current_context_revision: currentRevision,
        obsolete_count_ignored: Array.isArray(patch.obsolete_item_ids)
          ? patch.obsolete_item_ids.length
          : 0,
      },
    });
  }
  for (const event of proposalEvents) {
    await appendCollaborationEvent(uid, cid, {
      type: "proposal_recorded",
      run_id: context.run_id,
      context_id: context.id,
      actor_id: addedBy,
      payload: event,
    });
  }
  for (const event of conflictDetectedEvents) {
    await appendCollaborationEvent(uid, cid, {
      type: "conflict_detected",
      run_id: context.run_id,
      context_id: context.id,
      actor_id: addedBy,
      payload: event,
    });
  }
  await appendCollaborationEvent(uid, cid, {
    type: "context_patch_applied",
    run_id: context.run_id,
    context_id: context.id,
    actor_id: addedBy,
    summary: patch.summary,
    payload: {
      facts_added: Math.max(0, context.facts.length - before.facts),
      decisions_added: Math.max(0, context.decisions.length - before.decisions),
      risks_added: Math.max(0, context.risks.length - before.risks),
      open_questions_added: Math.max(
        0,
        context.open_questions.length - before.open_questions,
      ),
      artifacts_added: Math.max(0, context.artifacts.length - before.artifacts),
      obsolete_count: obsoleteIds.length,
    },
  });
  return written;
}

export async function applyContextPatch(
  uid: string,
  cid: string,
  contextId: string,
  patch: ContextPatch,
): Promise<SharedTaskContext> {
  return conversationLock(uid, cid).runExclusive(() =>
    applyContextPatchUnlocked(uid, cid, contextId, patch),
  );
}

export async function applyActiveContextPatches(
  uid: string,
  cid: string,
  patches: ContextPatch[],
): Promise<SharedTaskContext | null> {
  return conversationLock(uid, cid).runExclusive(async () => {
    const active = await readActiveWorkflowStateUnlocked(uid, cid);
    if (!active) return null;
    let context = active.context;
    for (const patch of patches || []) {
      context = await applyContextPatchUnlocked(uid, cid, context.id, patch);
    }
    return context;
  });
}

interface CollaborationSnapshotItem {
  id: string;
  text: string;
  added_by: string;
  confidence?: ContextConfidence;
  created_at: string;
  reason?: string;
  severity?: "low" | "medium" | "high";
}

interface CollaborationSnapshotArtifact {
  id: string;
  type: string;
  path?: string;
  summary?: string;
  added_by: string;
  created_at: string;
}

export interface CollaborationSnapshot {
  run_id: string;
  context_id: string;
  objective: string;
  status: WorkflowRunStatus;
  phase: string;
  steps: Array<
    Pick<
      WorkflowStep,
      | "id"
      | "group_chat_run_id"
      | "title"
      | "actor_id"
      | "type"
      | "status"
      | "source_tool"
      | "started_at"
      | "completed_at"
      | "result_summary"
      | "gate_result_id"
    >
  >;
  context_revision: number;
  facts_count: number;
  decisions_count: number;
  risks_count: number;
  open_questions_count: number;
  artifacts_count: number;
  facts_preview: CollaborationSnapshotItem[];
  decisions_preview: CollaborationSnapshotItem[];
  risks_preview: CollaborationSnapshotItem[];
  open_questions_preview: CollaborationSnapshotItem[];
  artifacts_preview: CollaborationSnapshotArtifact[];
  gates: GateResult[];
  active_conflicts: ContextConflict[];
  resolved_conflicts_count: number;
  blocking_gate?: GateResult;
  recent_events: CollaborationEvent[];
  updated_at: string;
}

/** Resolve the blocking gate that belongs to one accepted Group Chat run.
 * Legacy workflow steps without an explicit collaboration-run binding remain
 * conversation-wide, but a gate attached to another bound run is never an
 * authority for the current queue item. */
export function blockingGateForGroupChatRun(
  snapshot: CollaborationSnapshot | null,
  groupChatRunId?: string,
): GateResult | undefined {
  if (!groupChatRunId) return snapshot?.blocking_gate;
  const blockingGates = (snapshot?.gates || []).filter(
    (gate) =>
      gate.blocks_workflow !== false &&
      (gate.status === "needs_review" || gate.status === "failed"),
  );
  const stepById = new Map(
    (snapshot?.steps || []).map((step) => [step.id, step]),
  );
  const matchingGate = blockingGates.find(
    (gate) =>
      stepById.get(gate.step_id)?.group_chat_run_id === groupChatRunId,
  );
  if (matchingGate) return matchingGate;
  return blockingGates.find((gate) => {
    const step = stepById.get(gate.step_id);
    return !!step && !step.group_chat_run_id;
  });
}

function contextItemPreview(
  item: ContextItem | DecisionItem | RiskItem,
): CollaborationSnapshotItem {
  const decision = item as DecisionItem;
  const risk = item as RiskItem;
  return {
    id: item.id,
    text: item.text,
    added_by: item.added_by,
    confidence: item.confidence,
    created_at: item.created_at,
    reason: decision.reason,
    severity: risk.severity,
  };
}

async function buildCollaborationSnapshotUnlocked(
  uid: string,
  cid: string,
  run: WorkflowRun,
  context: SharedTaskContext,
): Promise<CollaborationSnapshot> {
  const recentEvents = await readCollaborationEvents(uid, cid, 20);
  const blockingGate = context.gates.find(
    (gate) =>
      gate.blocks_workflow !== false &&
      (gate.status === "needs_review" || gate.status === "failed"),
  );
  return {
    run_id: run.id,
    context_id: context.id,
    objective: run.objective,
    status: run.status,
    phase: run.phase,
    steps: run.steps.map((step) => ({
      id: step.id,
      group_chat_run_id: step.group_chat_run_id,
      title: step.title,
      actor_id: step.actor_id,
      type: step.type,
      status: step.status,
      source_tool: step.source_tool,
      started_at: step.started_at,
      completed_at: step.completed_at,
      result_summary: step.result_summary,
      gate_result_id: step.gate_result_id,
    })),
    context_revision: context.revision,
    facts_count: context.facts.length,
    decisions_count: context.decisions.length,
    risks_count: context.risks.length,
    open_questions_count: context.open_questions.length,
    artifacts_count: context.artifacts.length,
    facts_preview: context.facts.slice(-5).map(contextItemPreview),
    decisions_preview: context.decisions.slice(-5).map(contextItemPreview),
    risks_preview: context.risks.slice(-5).map(contextItemPreview),
    open_questions_preview: context.open_questions
      .slice(-5)
      .map(contextItemPreview),
    artifacts_preview: context.artifacts.slice(-5).map((item) => ({
      id: item.id,
      type: item.type,
      path: item.path,
      summary: item.summary,
      added_by: item.added_by,
      created_at: item.created_at,
    })),
    gates: context.gates,
    active_conflicts: context.conflicts.filter(isActiveConflict).slice(-5),
    resolved_conflicts_count: context.conflicts.filter((conflict) => !isActiveConflict(conflict)).length,
    ...(blockingGate ? { blocking_gate: blockingGate } : {}),
    recent_events: recentEvents,
    updated_at:
      context.updated_at > run.updated_at ? context.updated_at : run.updated_at,
  };
}

interface ActiveCollaborationState {
  run: WorkflowRun;
  context: SharedTaskContext;
  snapshot: CollaborationSnapshot;
}

/** A nested result is not root delivery. Only an unambiguous, single-Run
 * workflow can converge from the owning Run's durable final-delivery receipt.
 * Used by both live bus settlement and reopen/read recovery; never executes work. */
async function reconcileCompletedRootWorkflowUnlocked(
  uid: string,
  cid: string,
  active: { run: WorkflowRun; context: SharedTaskContext },
  expectedRunId?: string,
  projectIdHint?: string | null,
): Promise<void> {
  const { run, context } = active;
  if (!['running', 'completed'].includes(run.status) || !run.steps.length
    || run.cid !== cid || context.cid !== cid || context.run_id !== run.id
    || context.gates.some(gate => gate.run_id !== run.id || gate.status !== 'passed')
    || context.conflicts.some(isActiveConflict)) return;
  const runId = run.steps[0].group_chat_run_id;
  if (!runId || expectedRunId && expectedRunId !== runId
    || run.steps.some(step => step.run_id !== run.id || step.group_chat_run_id !== runId
      || step.status !== 'completed' || step.attempts?.length && step.attempts.at(-1)?.status !== 'completed'
      || !step.gate_result_id || context.gates.filter(gate => gate.id === step.gate_result_id
        && gate.step_id === step.id).length !== 1)) return;
  if (run.status === 'completed' && run.phase === 'completed' && context.phase === 'completed'
    && (await readCollaborationEvents(uid, cid, 0)).some(event => event.type === 'workflow_completed'
      && event.run_id === run.id && event.context_id === context.id && event.payload?.group_chat_run_id === runId)) return;

  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const account = captureSessionAccountGuard(uid);
  const { createReadInputProof } = await import('../../util/read-input-proof');
  const proof = createReadInputProof();
  const paths = collaborationPaths(uid, cid, projectIdHint);
  const { readRun, runFileOf, hasRunExecutionUncertainty } = await import('./run_store');
  proof.file(paths.activeFile);
  proof.file(runFileOf(uid, cid, runId, projectIdHint));
  const ownerRun = await readRun(uid, cid, runId, projectIdHint);
  const ownerId = ownerRun?.input_snapshot.personal_bot_owner_id;
  if (!ownerRun || ownerRun.cid !== cid || ownerRun.run_id !== runId || ownerRun.status !== 'completed'
    || !ownerRun.input_snapshot.personal_bot_root || !ownerId || !ownerRun.owner_final_delivery_step_id
    || ownerRun.interruption_reason || hasRunExecutionUncertainty(ownerRun)
    || !ownerRun.actors.length || ownerRun.actors.some(actor => actor.terminal !== 'done')
    || ownerRun.execution_ledger?.continuations.some(claim => claim.state === 'owed')
    || ownerRun.execution_ledger?.executions.some(execution => execution.nativeForm
      ? !execution.nativeForm.receipt : !execution.settlement)) return;

  const { capturePersonalBotCollaborationAccess } = await import('../personal_bot_collaboration');
  const access = await capturePersonalBotCollaborationAccess(uid, cid, ownerRun, [ownerId]);
  const { listCogSeedTasks, readCogSeedTask } = await import('../cogseed_backend/task-store');
  const { cogseedTaskFile, cogseedTasksDirectory } = await import('../cogseed_backend/paths');
  proof.directory(cogseedTasksDirectory(uid));
  const scopedTasks = (await listCogSeedTasks(uid)).filter(task => task.ownerId === uid
    && task.conversationId === cid && task.groupChatRunId === runId && !task.archivedAt);
  const roots = scopedTasks.filter(task => task.executionKind === 'group-chat' && !task.parentTaskId);
  if (roots.length !== 1 || roots[0].status !== 'completed'
    || scopedTasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))) return;
  for (const task of scopedTasks) {
    proof.file(cogseedTaskFile(uid, task.taskId));
    if (!isDeepStrictEqual(task, await readCogSeedTask(uid, task.taskId))) return;
  }
  const messageFile = conversationLayout(uid, cid, projectIdHint).messageFile;
  proof.file(messageFile);
  const deliveries = await readJsonlIdMatches<import('./visibility').GroupMessage>(
    messageFile, ownerRun.owner_final_delivery_step_id,
  );
  const delivery = deliveries[0];
  const owner = ownerRun.actors.find(actor => actor.agent_id === ownerId);
  if (deliveries.length !== 1 || delivery.run_id !== runId || delivery.from !== ownerId
    || !delivery.to.includes('user') || !delivery.turn_end || !delivery.turn_id
    || !owner?.dispatched.includes(delivery.turn_id) || delivery.deleted_at || delivery.form
    || delivery.failure_kind || delivery.failure_code
    || delivery.terminal_status && delivery.terminal_status !== 'completed') return;
  if (await (await import('./form-continuation')).hasPendingFormContinuation(uid, cid, runId)) return;
  const protection = await (await import('../p3394_bridge/background-recovery')).readOriginalBackgroundProtection(uid, cid, runId);
  if (protection.taskIds.length || protection.actorIds.length || protection.claimIds.length) return;
  const isCurrent = () => { account(); access(); proof.assertCurrent(); protection.isCurrent(); return true; };
  isCurrent();
  const now = nowIso();
  // Context first: a failed second write leaves a retryable running aggregate.
  // A read retry repairs either partial generation without touching steps.
  if (context.phase !== 'completed') {
    context.phase = 'completed'; context.updated_at = now;
    context.revision += 1;
    await writeJson(paths.contextFile(context.id), context, isCurrent);
  }
  if (run.status !== 'completed' || run.phase !== 'completed') {
    run.status = 'completed'; run.phase = 'completed'; run.updated_at = now;
    await writeJson(paths.runFile(run.id), run, isCurrent);
  }
  // Deterministic audit identity + exact existing-record comparison repair
  // before/after-append failures, including already completed document pairs.
  await appendCollaborationEvent(uid, cid, {
    type: 'workflow_completed', run_id: run.id, context_id: context.id, actor_id: ownerId,
    summary: 'Root final delivery completed.',
    payload: { group_chat_run_id: runId, root_task_id: roots[0].taskId, delivery_message_id: delivery.id },
  }, async () => { isCurrent(); }, isCurrent);
}

export async function reconcileCompletedRootWorkflow(uid: string, cid: string, runId?: string): Promise<void> {
  await conversationLock(uid, cid).runExclusive(async () => {
    const active = await readActiveWorkflowStateUnlocked(uid, cid);
    if (active) await reconcileCompletedRootWorkflowUnlocked(uid, cid, active, runId);
  });
}

async function readActiveCollaborationStateUnlocked(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<ActiveCollaborationState | null> {
  const active = await readActiveWorkflowStateUnlocked(uid, cid, projectIdHint);
  if (!active) return null;
  await reconcileCompletedRootWorkflowUnlocked(uid, cid, active, undefined, projectIdHint);
  return {
    ...active,
    snapshot: await buildCollaborationSnapshotUnlocked(
      uid,
      cid,
      active.run,
      active.context,
    ),
  };
}

export async function readActiveCollaborationState(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<ActiveCollaborationState | null> {
  return conversationLock(uid, cid).runExclusive(() =>
    readActiveCollaborationStateUnlocked(uid, cid, projectIdHint),
  );
}

async function readActiveCollaborationSnapshotUnlocked(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<CollaborationSnapshot | null> {
  return (
    (await readActiveCollaborationStateUnlocked(uid, cid, projectIdHint))?.snapshot || null
  );
}

export async function readCollaborationSnapshot(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<CollaborationSnapshot | null> {
  return conversationLock(uid, cid).runExclusive(() =>
    readActiveCollaborationSnapshotUnlocked(uid, cid, projectIdHint),
  );
}

export async function readActiveCollaborationSnapshot(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<CollaborationSnapshot | null> {
  return conversationLock(uid, cid).runExclusive(() =>
    readActiveCollaborationSnapshotUnlocked(uid, cid, projectIdHint),
  );
}

/** Remove only the active pointer when a message edit invalidates the current
 * workflow. Historical run/context files remain available for audit, while
 * subsequent turns cannot inherit an obsolete shared-task context. */
export async function clearActiveCollaborationState(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<void> {
  await conversationLock(uid, cid).runExclusive(async () => {
    const activeFile = collaborationPaths(uid, cid, projectIdHint).activeFile;
    try {
      await fsp.unlink(activeFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  });
}


export function buildSharedContextSummaryFromContext(context: SharedTaskContext): string {
  return buildSharedContextSummaryFromContextImpl(context);
}

export async function buildSharedContextSummary(
  uid: string,
  cid: string,
  contextId: string,
): Promise<string> {
  const context = await readSharedTaskContext(uid, cid, contextId);
  return context ? buildSharedContextSummaryFromContext(context) : "";
}

interface RecordDiscussionRoundInput {
  title: string;
  actor_id: string;
  opinion: string;
  critiques?: string[];
  revision?: string;
}

async function recordDiscussionRoundUnlocked(
  uid: string,
  cid: string,
  runId: string,
  input: RecordDiscussionRoundInput,
): Promise<WorkflowStep> {
  const step = await startWorkflowStepUnlocked(uid, cid, runId, {
    title: input.title || "Discussion round",
    actor_id: input.actor_id,
    type: "discussion_round",
    expected_output: {
      kind: "discussion_opinion",
      required_fields: ["opinion"],
      optional_fields: ["critiques", "revision"],
    },
  });
  const summary = [
    input.opinion,
    ...(input.critiques || []),
    input.revision || "",
  ]
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .join("\n");
  const completed = await completeWorkflowStepUnlocked(
    uid,
    cid,
    runId,
    step.id,
    {
      status: "completed",
      result_summary: summary || "Discussion round completed.",
    },
  );
  const run = await readWorkflowRun(uid, cid, runId);
  await appendCollaborationEvent(uid, cid, {
    type: "discussion_recorded",
    run_id: runId,
    context_id: run?.context_id,
    actor_id: input.actor_id,
    step_id: step.id,
    summary: input.opinion,
    payload: {
      critiques_count: Array.isArray(input.critiques)
        ? input.critiques.length
        : 0,
      has_revision: !!input.revision,
    },
  });
  return completed;
}

export async function recordDiscussionRound(
  uid: string,
  cid: string,
  runId: string,
  input: RecordDiscussionRoundInput,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    recordDiscussionRoundUnlocked(uid, cid, runId, input),
  );
}


/** Passive original settlement owns the SAME conversation workflow lock as
 * retry/start/finish. No caller idle override, no latest-at-read-then-finish. */
export async function settleOriginalExternalWorkflow<T>(uid: string,cid: string,owner: {workflowRunId:string;workflowStepId:string;workflowAttempt:number;actorId:string;runId:string},
  input: {result?:string;error?:string}, authorize:()=>Promise<void>, project:()=>Promise<T>): Promise<T> {
  return conversationLock(uid,cid).runExclusive(async()=>{
    const check=async()=>{
      await authorize();
      const active=await readActiveWorkflowStateUnlocked(uid,cid);
      const raw=await readJson<WorkflowRun>(collaborationPaths(uid,cid).runFile(owner.workflowRunId),{strict:true});
      const steps=raw.steps?.filter(s=>s.id===owner.workflowStepId);const latest=steps?.[0]?.attempts?.at(-1);
      if(active?.run.id!==owner.workflowRunId || steps?.length!==1 || steps[0].group_chat_run_id!==owner.runId
        || !steps[0].attempts?.every((a,i)=>a.attempt===i+1 && (a.status!=='running'||i===steps[0].attempts!.length-1))
        || latest?.attempt!==owner.workflowAttempt || latest.actor_id!==owner.actorId
        || !['running',input.error?'failed':'completed'].includes(latest.status)) throw new Error('original workflow attempt superseded');
      await authorize();
    };
    await check();const result=await project();await check();
    await finishNestedDispatchStepUnlocked(uid,cid,owner.workflowStepId,input,authorize);await check();
    await finishWorkflowStepAttemptUnlocked(uid,cid,owner.workflowStepId,{status:input.error?'failed':'completed',...(input.error?{failure_code:'runtime_failed' as const}:{})},authorize);
    await check();return result;
  });
}

/** Native form lifecycle stays on the original conversation lock/attempt.
 * The caller proves the original form and rechecks its synchronous fence at
 * every durable boundary. No generic owner proof is relaxed. */
export async function withNativeFormWorkflow<T>(uid: string, cid: string,
  owner: import('./execution-receipts').ExecutionOwner,
  result: {text: string; status: 'completed' | 'failed'} | undefined,
  authorize: () => Promise<() => void>, project: () => Promise<T>): Promise<T> {
  return conversationLock(uid,cid).runExclusive(async () => {
    let fence: (()=>void) | undefined;
    const check=async()=>{
      fence=await authorize(); fence();
      const active=await readActiveWorkflowStateUnlocked(uid,cid);
      const raw=await readJson<WorkflowRun>(collaborationPaths(uid,cid).runFile(owner.workflowRunId),{strict:true});
      const steps=raw.steps.filter(s=>s.id===owner.workflowStepId), step=steps[0], latest=step?.attempts?.at(-1);
      if(active?.run.id!==owner.workflowRunId || steps.length!==1 || step.group_chat_run_id!==owner.runId
        || step.actor_id!==owner.actorId || latest?.actor_id!==owner.actorId || latest.attempt!==owner.workflowAttempt
        || !step.attempts?.every((a,i)=>a.attempt===i+1&&(a.status!=='running'||i===step.attempts!.length-1))
        || !['running',...(result?[result.status]:[])].includes(latest.status)
        || !['running','blocked',...(result?[result.status]:[])].includes(step.status)) throw new Error('original native form workflow superseded');
      fence(); return active;
    };
    const current=()=>{if(!fence)throw new Error('native form fence missing');fence();return true;};
    let active=await check();
    if(!result){
      const step=active.run.steps.find(s=>s.id===owner.workflowStepId)!;
      step.status='blocked';delete step.completed_at;delete step.result_summary;
      active.run.updated_at=nowIso();current();await writeRun(uid,cid,active.run,current);
    }else{
      // The generic helper encodes failure through non-empty error text.
      // Preserve the host's explicit failed status for an empty raw body;
      // normalize only the adapter signal, never the durable source message.
      await finishNestedDispatchStepUnlocked(uid,cid,owner.workflowStepId,
        result.status==='failed'?{error:nestedStepResultSummary({error:result.text})}:{result:result.text},async()=>{await check();},current);
      await finishWorkflowStepAttemptUnlocked(uid,cid,owner.workflowStepId,
        {status:result.status,...(result.status==='failed'?{failure_code:'runtime_failed' as const}:{})},async()=>{await check();},current);
    }
    await check();const value=await project();await check();return value;
  });
}
