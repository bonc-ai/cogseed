import { genId12, nowIso, safeId } from "../../storage";
import type {
  WorkflowStepStatus,
  GateStatus,
  WorkflowStep,
  WorkflowRun,
  GateResult,
  SharedTaskContext,
} from '../collaboration_control/types';
import {
  appendCollaborationEvent,
  readCollaborationEvents,
  conversationLock,
  readWorkflowRun,
  readSharedTaskContext,
  readActiveWorkflowStateUnlocked,
  ensureActiveWorkflowRunUnlocked,
  writeRun,
  writeContext,
} from './workflow-storage';
import {
  assertWorkflowStepDependenciesComplete,
  sameStringArray,
  reconcileWorkflowStepBlockers,
} from './workflow-dependencies';
import { workflowAttemptEvent, finishWorkflowStepAttemptUnlocked } from './workflow-attempts';
import {
  normalizeBoundedStringArray,
  normalizeWorkflowDependencyIds,
  normalizeWorkflowDependencyInput,
  normalizeWorkflowAccessMode,
  normalizeContextDependencies,
} from './workflow-metadata';

export interface PrepareNestedDispatchStepInput {
  objective: string;
  actor_id: string | null;
  actor_name?: string;
  actor_kind?: "agent" | "anonymous_worker";
  source_tool: "dispatch_to" | "hand_off_to" | "run_worker";
  task: string;
  depends_on?: string[];
  context_dependencies?: string[];
  required_capabilities?: string[];
  access_mode?: "read" | "write";
  write_scopes?: string[];
  resume_step_id?: string;
  resume_token?: string;
  /** Durable binding to one accepted Group Chat collaboration run. */
  group_chat_run_id?: string;
}

export interface PreparedNestedDispatchStep {
  run: WorkflowRun;
  context: SharedTaskContext;
  step: WorkflowStep;
  blocked: boolean;
}

function normalizeDispatchIntent(value: unknown): string {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ");
}

function nestedStepResultStatus(input: {
  result?: string;
  error?: string;
  aborted?: boolean;
}): WorkflowStepStatus {
  if (input.aborted) return "skipped";
  return String(input.error || "").trim() ? "failed" : "completed";
}

export function nestedStepResultSummary(input: {
  result?: string;
  error?: string;
  aborted?: boolean;
}): string {
  if (input.aborted)
    return String(input.error || "").trim() || "Nested dispatch aborted.";
  return String(input.error || input.result || "").trim() || "(empty result)";
}

async function prepareNestedDispatchStepUnlocked(
  uid: string,
  cid: string,
  input: PrepareNestedDispatchStepInput,
): Promise<PreparedNestedDispatchStep> {
  const objective =
    normalizeDispatchIntent(input.objective) || "Multi-agent collaboration";
  const task = normalizeDispatchIntent(input.task);
  if (!task) throw new Error("nested dispatch task is required");
  if (input.group_chat_run_id !== undefined && !safeId(input.group_chat_run_id)) {
    throw new Error("invalid collaboration run id");
  }
  const dependencies = normalizeContextDependencies(input.context_dependencies);
  const workflowDependencies = normalizeWorkflowDependencyInput(input.depends_on);
  const requiredCapabilities = normalizeBoundedStringArray(
    input.required_capabilities,
  );
  const accessMode = normalizeWorkflowAccessMode(input.access_mode);
  const writeScopes = normalizeBoundedStringArray(input.write_scopes);
  const active = await ensureActiveWorkflowRunUnlocked(uid, cid, {
    objective,
    kind: "custom",
    created_by: "commander",
  });
  const run = active.run;
  const context = active.context;
  let step: WorkflowStep | undefined;
  let changed = false;
  if (input.resume_step_id) {
    if (!safeId(input.resume_step_id))
      throw new Error("invalid resume workflow step id");
    if (!input.resume_token || !safeId(input.resume_token))
      throw new Error("resume workflow capability is required");
    step = run.steps.find((candidate) => candidate.id === input.resume_step_id);
    if (!step) throw new Error("resume workflow step not found");
    if (!step.resume_token || step.resume_token !== input.resume_token)
      throw new Error("resume workflow capability mismatch");
    if (step.run_id !== run.id)
      throw new Error("resume workflow step belongs to another run");
    const expectedActorKind =
      input.actor_kind || (input.actor_id ? "agent" : "anonymous_worker");
    const storedActorKind =
      step.actor_kind || (step.actor_id ? "agent" : "anonymous_worker");
    if (storedActorKind !== expectedActorKind)
      throw new Error("resume workflow step actor kind mismatch");
    if (
      expectedActorKind !== "anonymous_worker" &&
      (step.actor_id || null) !== (input.actor_id || null)
    )
      throw new Error("resume workflow step actor mismatch");
    if (step.source_tool !== input.source_tool)
      throw new Error("resume workflow step source tool mismatch");
    if ((step.group_chat_run_id || undefined) !== (input.group_chat_run_id || undefined))
      throw new Error("resume workflow step collaboration run mismatch");
    if (normalizeDispatchIntent(step.dispatch_intent) !== task)
      throw new Error("resume workflow step task mismatch");
    if (
      !sameStringArray(
        normalizeContextDependencies(step.context_dependencies),
        dependencies,
      )
    ) {
      throw new Error("resume workflow step context dependencies mismatch");
    }
    const contractMatches =
      sameStringArray(
        normalizeWorkflowDependencyIds(step.depends_on),
        workflowDependencies,
      ) &&
      sameStringArray(
        step.required_capabilities || [],
        requiredCapabilities,
      ) &&
      (step.access_mode || "write") === accessMode &&
      sameStringArray(step.write_scopes || [], writeScopes);
    if (!contractMatches)
      throw new Error("resume workflow step access contract mismatch");
    if (step.status !== "pending" && step.status !== "blocked") {
      throw new Error(
        `resume workflow step cannot be reused from ${step.status}`,
      );
    }
  } else {
    const now = nowIso();
    step = {
      id: `wstep-${genId12()}`,
      run_id: run.id,
      ...(input.group_chat_run_id ? { group_chat_run_id: input.group_chat_run_id } : {}),
      title: `${input.source_tool}: ${input.actor_name || input.actor_id || "worker"}`,
      actor_id: input.actor_id || null,
      ...(input.actor_name ? { actor_name: input.actor_name } : {}),
      actor_kind:
        input.actor_kind || (input.actor_id ? "agent" : "anonymous_worker"),
      resume_token: `wcap-${genId12()}`,
      type: "dispatch",
      status: "pending",
      depends_on: workflowDependencies,
      ...(dependencies.length ? { context_dependencies: dependencies } : {}),
      source_tool: input.source_tool,
      dispatch_intent: task,
      objective,
      ...(requiredCapabilities.length
        ? { required_capabilities: requiredCapabilities }
        : {}),
      access_mode: accessMode,
      ...(writeScopes.length ? { write_scopes: writeScopes } : {}),
    };
    run.steps.push(step);
    run.phase = "planned";
    run.updated_at = now;
    changed = true;
  }

  const reconciliation = reconcileWorkflowStepBlockers(run, context);
  changed =
    changed || reconciliation.runChanged || reconciliation.contextChanged;
  if (changed) {
    run.updated_at = nowIso();
    context.updated_at = run.updated_at;
    await writeRun(uid, cid, run);
    await writeContext(uid, cid, context);
  }
  return { run, context, step, blocked: step.status === "blocked" };
}

export async function prepareNestedDispatchStep(
  uid: string,
  cid: string,
  input: PrepareNestedDispatchStepInput,
): Promise<PreparedNestedDispatchStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    prepareNestedDispatchStepUnlocked(uid, cid, input),
  );
}

async function checkPreparedNestedDispatchStepDependenciesUnlocked(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const step = active.run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  assertWorkflowStepDependenciesComplete(active.run, step);
  return step;
}

export async function checkPreparedNestedDispatchStepDependencies(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    checkPreparedNestedDispatchStepDependenciesUnlocked(uid, cid, stepId),
  );
}

async function appendPreparedNestedStepStartedEventIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  step: WorkflowStep,
): Promise<void> {
  const existing = (await readCollaborationEvents(uid, cid, 0)).some(
    (event) => event.type === "step_started" && event.step_id === step.id,
  );
  if (existing) return;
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
      prepared: true,
    },
  });
}

async function startPreparedNestedDispatchStepUnlocked(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const { run, context } = active;
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  if (step.status === "running") {
    await appendPreparedNestedStepStartedEventIfMissing(uid, cid, run, step);
    return step;
  }
  if (step.status !== "pending")
    throw new Error(`workflow step cannot start from ${step.status}`);
  assertWorkflowStepDependenciesComplete(run, step);
  const reconciliation = reconcileWorkflowStepBlockers(run, context);
  if (reconciliation.runChanged || reconciliation.contextChanged) {
    run.updated_at = nowIso();
    context.updated_at = run.updated_at;
    await writeRun(uid, cid, run);
    await writeContext(uid, cid, context);
  }
  if ((step.blocked_by_conflict_ids || []).length) {
    throw new Error("workflow step is blocked by conflict");
  }
  const now = nowIso();
  step.status = "running";
  step.started_at = now;
  run.phase = "dispatch";
  run.updated_at = now;
  context.phase = run.phase;
  context.updated_at = now;
  await writeRun(uid, cid, run);
  await writeContext(uid, cid, context);
  await appendPreparedNestedStepStartedEventIfMissing(uid, cid, run, step);
  return step;
}

export async function startPreparedNestedDispatchStep(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    startPreparedNestedDispatchStepUnlocked(uid, cid, stepId),
  );
}

function nestedDispatchGateId(stepId: string): string {
  return `wgate-${stepId}`;
}

async function appendNestedCompletionEventsIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  step: WorkflowStep,
  gate: GateResult,
  input: { aborted?: boolean },
  authorize?: () => Promise<void>,
  isCurrent?: () => boolean,
): Promise<void> {
  const events = await readCollaborationEvents(uid, cid, 0);
  if (
    authorize || !events.some(
      (event) => event.type === "gate_recorded" && event.gate_id === gate.id,
    )
  ) {
    await appendCollaborationEvent(uid, cid, {
      type: "gate_recorded",
      run_id: run.id,
      context_id: run.context_id,
      actor_id: step.actor_id,
      step_id: step.id,
      gate_id: gate.id,
      summary: gate.reason || gate.name,
      payload: {
        status: gate.status,
        checks_count: gate.checks.length,
        nested: true,
      },
    }, authorize, isCurrent);
  }
  if (
    authorize || !events.some(
      (event) => event.type === "step_completed" && event.step_id === step.id,
    )
  ) {
    await appendCollaborationEvent(uid, cid, {
      type: "step_completed",
      run_id: run.id,
      context_id: run.context_id,
      actor_id: step.actor_id,
      step_id: step.id,
      summary: step.result_summary,
      payload: {
        status: step.status,
        nested: true,
        aborted: input.aborted === true,
      },
    }, authorize, isCurrent);
  }
}

export async function finishNestedDispatchStepUnlocked(
  uid: string,
  cid: string,
  stepId: string,
  input: { result?: string; error?: string; aborted?: boolean },
  authorize?:()=>Promise<void>,
  isCurrent?: () => boolean,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const { run, context } = active;
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  const status = nestedStepResultStatus(input);
  const summary = nestedStepResultSummary(input);
  const terminal =
    step.status === "completed" ||
    step.status === "failed" ||
    step.status === "skipped";
  if (terminal && (step.status !== status || step.result_summary !== summary)) {
    throw new Error(`workflow step already settled as ${step.status}`);
  }

  const now = step.completed_at || nowIso();
  step.status = status;
  step.result_summary = summary;
  step.completed_at = now;
  const resultText = String(input.result || "").trim();
  const errorText = String(input.error || "").trim();
  const gateStatus: GateStatus = errorText
    ? "failed"
    : resultText
      ? "passed"
      : "needs_review";
  const gateId = nestedDispatchGateId(step.id);
  const gate: GateResult = {
    id: gateId,
    run_id: run.id,
    step_id: step.id,
    name: "dispatch_result_present",
    status: gateStatus,
    checks: [
      {
        name: "result_summary_present",
        status: resultText || errorText ? "passed" : "needs_review",
      },
    ],
    ...(errorText ||
    (!resultText ? "Nested dispatch returned an empty result." : "")
      ? { reason: errorText || "Nested dispatch returned an empty result." }
      : {}),
    blocks_workflow: false,
    created_at: now,
  };
  step.gate_result_id = gateId;
  run.updated_at = nowIso();
  reconcileWorkflowStepBlockers(run, context);

  if (resultText && step.actor_id) {
    context.agent_outputs[step.id] = {
      actor_id: step.actor_id,
      step_id: step.id,
      summary: resultText,
      created_at: now,
    };
  }
  const gateIndex = context.gates.findIndex(
    (candidate) => candidate.id === gateId,
  );
  if (gateIndex >= 0) context.gates[gateIndex] = gate;
  else context.gates.push(gate);
  context.updated_at = run.updated_at;

  // Each retry rewrites both documents and then repairs append-only events.
  // A partial prior attempt therefore converges instead of early-returning.
  await authorize?.();
  await writeRun(uid, cid, run, isCurrent);
  await authorize?.();
  await writeContext(uid, cid, context, isCurrent);
  await authorize?.();
  await appendNestedCompletionEventsIfMissing(uid, cid, run, step, gate, input, authorize, isCurrent);
  return step;
}

export async function finishNestedDispatchStep(
  uid: string,
  cid: string,
  stepId: string,
  input: { result?: string; error?: string; aborted?: boolean },
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    finishNestedDispatchStepUnlocked(uid, cid, stepId, input),
  );
}

const NESTED_INFRASTRUCTURE_FAILURE_REASON =
  "Nested dispatch infrastructure failed.";

async function settleNestedDispatchInfrastructureFailureUnlocked(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  const invariant = () =>
    new Error("nested dispatch infrastructure settlement invariant");
  if (!safeId(stepId)) throw invariant();

  for (let repair = 0; repair < 3; repair += 1) {
    let active = await readActiveWorkflowStateUnlocked(uid, cid);
    let step = active?.run.steps.find((candidate) => candidate.id === stepId);
    if (!active || !step) throw invariant();

    const latest = (step.attempts || []).at(-1);
    if (latest?.status === "running" || latest?.status === "failed") {
      try {
        await finishWorkflowStepAttemptUnlocked(uid, cid, stepId, {
          status: "failed",
          failure_code: latest.failure_code || "runtime_failed",
        });
      } catch {
        // Re-read and repair below; the attempt row or audit may be durable.
      }
    }

    active = await readActiveWorkflowStateUnlocked(uid, cid);
    step = active?.run.steps.find((candidate) => candidate.id === stepId);
    if (!active || !step) throw invariant();
    try {
      if (step.started_at) {
        await appendPreparedNestedStepStartedEventIfMissing(
          uid,
          cid,
          active.run,
          step,
        );
      }
      if (step.status === "completed") {
        await finishNestedDispatchStepUnlocked(uid, cid, stepId, {
          result: step.result_summary,
        });
      } else {
        await finishNestedDispatchStepUnlocked(uid, cid, stepId, {
          error:
            step.status === "failed"
              ? step.result_summary || NESTED_INFRASTRUCTURE_FAILURE_REASON
              : NESTED_INFRASTRUCTURE_FAILURE_REASON,
        });
      }
    } catch {
      // Re-read and retry: run/context/events may have partially committed.
    }

    active = await readActiveWorkflowStateUnlocked(uid, cid);
    step = active?.run.steps.find((candidate) => candidate.id === stepId);
    if (!active || !step) throw invariant();
    const events = await readCollaborationEvents(uid, cid, 0);
    const gate = active.context.gates.find(
      (candidate) => candidate.id === nestedDispatchGateId(stepId),
    );
    const startedEvent = events.find(
      (event) => event.type === "step_started" && event.step_id === stepId,
    );
    const completionEvent = events.find(
      (event) => event.type === "step_completed" && event.step_id === stepId,
    );
    const gateEvent = events.find(
      (event) => event.type === "gate_recorded" && event.step_id === stepId,
    );
    const repairedAttempt = (step.attempts || []).at(-1);
    const attemptEvent = repairedAttempt
      ? workflowAttemptEvent(
          events,
          "step_attempt_finished",
          active.run.id,
          stepId,
          repairedAttempt.attempt,
        )
      : undefined;
    const attemptTerminal =
      !repairedAttempt ||
      (repairedAttempt.status !== "running" &&
        (repairedAttempt.status !== "failed" || !!attemptEvent));
    if (
      (step.status === "failed" || step.status === "completed") &&
      !!step.completed_at &&
      !!gate &&
      !!completionEvent &&
      !!gateEvent &&
      (!step.started_at || !!startedEvent) &&
      attemptTerminal
    ) {
      return step;
    }
  }
  throw invariant();
}

export async function settleNestedDispatchInfrastructureFailure(
  userId: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(userId, cid).runExclusive(() =>
    settleNestedDispatchInfrastructureFailureUnlocked(userId, cid, stepId),
  );
}

const HANDOFF_FINALIZATION_FAILURE_REASON = "Handoff finalization failed.";

async function appendHandoffFinalizationFailedEventIfMissing(
  uid: string,
  cid: string,
  run: WorkflowRun,
  step: WorkflowStep,
): Promise<void> {
  const events = await readCollaborationEvents(uid, cid, 0);
  if (
    events.some(
      (event) =>
        event.type === "handoff_finalization_failed" &&
        event.step_id === step.id,
    )
  ) {
    return;
  }
  await appendCollaborationEvent(uid, cid, {
    type: "handoff_finalization_failed",
    run_id: run.id,
    context_id: run.context_id,
    actor_id: step.actor_id,
    step_id: step.id,
    summary: HANDOFF_FINALIZATION_FAILURE_REASON,
    payload: { failure_code: "handoff_finalization_failed" },
  });
}

async function settleHandoffFinalizationFailureUnlocked(
  uid: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  const invariant = () =>
    new Error("handoff finalization settlement invariant");
  if (!safeId(stepId)) throw invariant();

  for (let repair = 0; repair < 3; repair += 1) {
    let active = await readActiveWorkflowStateUnlocked(uid, cid);
    let step = active?.run.steps.find((candidate) => candidate.id === stepId);
    if (!active || !step || step.source_tool !== "hand_off_to") {
      throw invariant();
    }
    if (
      step.status !== "completed" &&
      !(
        step.status === "failed" &&
        step.result_summary === HANDOFF_FINALIZATION_FAILURE_REASON
      )
    ) {
      throw invariant();
    }

    const now = nowIso();
    step.status = "failed";
    step.result_summary = HANDOFF_FINALIZATION_FAILURE_REASON;
    step.completed_at = step.completed_at || now;
    delete step.result_ref;
    active.run.status = "failed";
    active.run.phase = "handoff_finalization_failed";
    active.run.updated_at = now;
    delete active.context.agent_outputs[step.id];
    const gateId = step.gate_result_id || nestedDispatchGateId(step.id);
    step.gate_result_id = gateId;
    const existingGate = active.context.gates.find(
      (candidate) => candidate.id === gateId,
    );
    const gate: GateResult = {
      id: gateId,
      run_id: active.run.id,
      step_id: step.id,
      name: existingGate?.name || "dispatch_result_present",
      status: "failed",
      checks: [
        {
          name: "handoff_finalization_committed",
          status: "failed",
          reason: HANDOFF_FINALIZATION_FAILURE_REASON,
        },
      ],
      reason: HANDOFF_FINALIZATION_FAILURE_REASON,
      blocks_workflow: false,
      created_at: existingGate?.created_at || step.completed_at,
    };
    const gateIndex = active.context.gates.findIndex(
      (candidate) => candidate.id === gateId,
    );
    if (gateIndex >= 0) active.context.gates[gateIndex] = gate;
    else active.context.gates.push(gate);
    active.context.phase = "handoff_finalization_failed";
    active.context.updated_at = now;

    try {
      await writeRun(uid, cid, active.run);
      await writeContext(uid, cid, active.context);
      await appendHandoffFinalizationFailedEventIfMissing(
        uid,
        cid,
        active.run,
        step,
      );
    } catch {
      // Re-read and converge run/context/audit after any partial write.
    }

    active = await readActiveWorkflowStateUnlocked(uid, cid);
    step = active?.run.steps.find((candidate) => candidate.id === stepId);
    if (!active || !step) throw invariant();
    const repairedGate = active.context.gates.find(
      (candidate) => candidate.id === step?.gate_result_id,
    );
    const events = await readCollaborationEvents(uid, cid, 0);
    const audit = events.find(
      (event) =>
        event.type === "handoff_finalization_failed" &&
        event.step_id === stepId,
    );
    if (
      step.status === "failed" &&
      step.result_summary === HANDOFF_FINALIZATION_FAILURE_REASON &&
      active.run.status === "failed" &&
      active.run.phase === "handoff_finalization_failed" &&
      active.context.phase === "handoff_finalization_failed" &&
      !active.context.agent_outputs[stepId] &&
      repairedGate?.status === "failed" &&
      repairedGate.reason === HANDOFF_FINALIZATION_FAILURE_REASON &&
      !!audit
    ) {
      return step;
    }
  }
  throw invariant();
}

/** Invalidate a successful Agent attempt whose user-facing hand-off state could
 * not be finalized. The attempt remains completed; the step/output does not. */
export async function settleHandoffFinalizationFailure(
  userId: string,
  cid: string,
  stepId: string,
): Promise<WorkflowStep> {
  return conversationLock(userId, cid).runExclusive(() =>
    settleHandoffFinalizationFailureUnlocked(userId, cid, stepId),
  );
}

async function settleNestedDispatchAbortUnlocked(
  uid: string,
  cid: string,
  stepId: string,
  reason: string,
): Promise<WorkflowStep> {
  const invariant = () =>
    new Error("nested dispatch abort settlement invariant");
  if (!safeId(stepId)) throw invariant();
  let active = await readActiveWorkflowStateUnlocked(uid, cid);
  let step = active?.run.steps.find((candidate) => candidate.id === stepId);
  if (!active || !step) throw invariant();

  const latest = (step.attempts || []).at(-1);
  if (latest?.status === "running" || latest?.status === "cancelled") {
    let attemptConfirmed = false;
    for (let repair = 0; repair < 2 && !attemptConfirmed; repair += 1) {
      try {
        await finishWorkflowStepAttemptUnlocked(uid, cid, stepId, {
          status: "cancelled",
        });
      } catch {
        // Re-read below: the attempt row or audit append may already be durable.
      }
      active = await readActiveWorkflowStateUnlocked(uid, cid);
      step = active?.run.steps.find((candidate) => candidate.id === stepId);
      const repairedAttempt = (step?.attempts || []).at(-1);
      const finishedEvent = active
        ? workflowAttemptEvent(
            await readCollaborationEvents(uid, cid, 0),
            "step_attempt_finished",
            active.run.id,
            stepId,
            repairedAttempt?.attempt || 0,
          )
        : undefined;
      attemptConfirmed =
        repairedAttempt?.status === "cancelled" && !!finishedEvent;
    }
    if (!attemptConfirmed) throw invariant();
  }

  active = await readActiveWorkflowStateUnlocked(uid, cid);
  step = active?.run.steps.find((candidate) => candidate.id === stepId);
  if (!active || !step) throw invariant();
  if (step.status === "completed" || step.status === "failed") return step;

  const stableReason = String(
    step.status === "skipped"
      ? step.result_summary || "Nested dispatch aborted."
      : reason || "Nested dispatch aborted.",
  ).trim();
  for (let repair = 0; repair < 2; repair += 1) {
    try {
      await finishNestedDispatchStepUnlocked(uid, cid, stepId, {
        aborted: true,
        error: stableReason,
      });
    } catch {
      // Re-read and retry: run/context/events may have partially committed.
    }
    active = await readActiveWorkflowStateUnlocked(uid, cid);
    step = active?.run.steps.find((candidate) => candidate.id === stepId);
    const events = active
      ? await readCollaborationEvents(uid, cid, 0)
      : [];
    const contextGate = active?.context.gates.find(
      (candidate) => candidate.id === nestedDispatchGateId(stepId),
    );
    const completionEvent = events.find(
      (event) => event.type === "step_completed" && event.step_id === stepId,
    );
    const gateEvent = events.find(
      (event) => event.type === "gate_recorded" && event.step_id === stepId,
    );
    if (
      step?.status === "skipped" &&
      !!step.completed_at &&
      !!contextGate &&
      !!completionEvent &&
      !!gateEvent
    ) {
      return step;
    }
  }
  throw invariant();
}

/** Settle an abort between preparation/begin and nested model execution. */
export async function settleNestedDispatchAbort(
  userId: string,
  cid: string,
  stepId: string,
  reason = "Nested dispatch aborted.",
): Promise<WorkflowStep> {
  return conversationLock(userId, cid).runExclusive(() =>
    settleNestedDispatchAbortUnlocked(userId, cid, stepId, reason),
  );
}

async function cancelPreparedNestedDispatchStepUnlocked(
  uid: string,
  cid: string,
  stepId: string,
  reason?: string,
): Promise<WorkflowStep> {
  if (!safeId(stepId)) throw new Error("invalid workflow step id");
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  const step = active.run.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error("workflow step not found");
  if (
    step.status === "completed" ||
    step.status === "failed" ||
    step.status === "skipped"
  ) {
    return step;
  }
  if (step.status === "running")
    throw new Error(`workflow step cannot be cancelled from ${step.status}`);
  return finishNestedDispatchStepUnlocked(uid, cid, stepId, {
    aborted: true,
    error: String(reason || "Nested dispatch cancelled before start.").trim(),
  });
}

export async function cancelPreparedNestedDispatchStep(
  uid: string,
  cid: string,
  stepId: string,
  reason?: string,
): Promise<WorkflowStep> {
  return conversationLock(uid, cid).runExclusive(() =>
    cancelPreparedNestedDispatchStepUnlocked(uid, cid, stepId, reason),
  );
}

export interface RecordNestedDispatchStepInput {
  objective: string;
  actor_id: string | null;
  actor_name?: string;
  source_tool: "dispatch_to" | "hand_off_to" | "run_worker";
  task: string;
  context_dependencies?: string[];
  result?: string;
  error?: string;
}

async function recordNestedDispatchStepUnlocked(
  uid: string,
  cid: string,
  input: RecordNestedDispatchStepInput,
): Promise<{
  run: WorkflowRun;
  context: SharedTaskContext;
  step: WorkflowStep;
  gate: GateResult;
}> {
  const prepared = await prepareNestedDispatchStepUnlocked(uid, cid, input);
  if (prepared.blocked) throw new Error("workflow step is blocked by conflict");
  await startPreparedNestedDispatchStepUnlocked(uid, cid, prepared.step.id);
  const completed = await finishNestedDispatchStepUnlocked(
    uid,
    cid,
    prepared.step.id,
    input,
  );
  const repairedContext = await readSharedTaskContext(
    uid,
    cid,
    prepared.context.id,
  );
  const gate = repairedContext?.gates.find(
    (candidate) => candidate.id === completed.gate_result_id,
  );
  if (!gate) throw new Error("nested dispatch gate repair failed");
  const run = await readWorkflowRun(uid, cid, prepared.run.id);
  const context = await readSharedTaskContext(uid, cid, prepared.context.id);
  if (!run || !context)
    throw new Error(
      "workflow record disappeared after nested dispatch recording",
    );
  return { run, context, step: completed, gate };
}

export async function recordNestedDispatchStep(
  uid: string,
  cid: string,
  input: RecordNestedDispatchStepInput,
): Promise<{
  run: WorkflowRun;
  context: SharedTaskContext;
  step: WorkflowStep;
  gate: GateResult;
}> {
  return conversationLock(uid, cid).runExclusive(() =>
    recordNestedDispatchStepUnlocked(uid, cid, input),
  );
}
