import * as path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Mutex } from "async-mutex";
import { conversationLayout } from "../../util/project-layout";
import { appendJsonlAtomic, genId12, nowIso, readJson, readJsonl, safeId, writeJson } from "../../storage";
import type {
  WorkflowRunKind,
  WorkflowAttemptStatus,
  WorkflowAttemptFailureCode,
  WorkflowAttemptActorKind,
  WorkflowAttempt,
  WorkflowRun,
  ActiveWorkflowFile,
  SharedTaskContext,
  CollaborationEvent,
} from '../collaboration_control/types';
import {
  hasInvalidStoredAccessMetadata,
  hasInvalidWorkflowDependencyIds,
  normalizeWorkflowDependencyIds,
  normalizeContextDependencies,
  normalizeConflictIdArray,
  isPlainRecord,
} from './workflow-metadata';

export interface CollaborationPaths {
  rootDir: string;
  runsDir: string;
  contextsDir: string;
  activeFile: string;
  eventsFile: string;
  runFile(runId: string): string;
  contextFile(contextId: string): string;
}

export async function appendCollaborationEvent(
  uid: string,
  cid: string,
  event: Omit<CollaborationEvent, "version" | "id" | "cid" | "created_at">,
  authorize?: () => Promise<void>,
  isCurrent?: () => boolean,
): Promise<CollaborationEvent> {
  const original = JSON.parse(JSON.stringify(event)) as typeof event;
  const record: CollaborationEvent = {
    version: 1,
    id: authorize ? `wevt-${createHash('sha256').update(JSON.stringify([uid,cid,event.type,event.run_id,event.context_id,event.step_id,event.gate_id,event.payload?.attempt])).digest('hex').slice(0,32)}` : `wevt-${genId12()}`,
    cid,
    created_at: nowIso(),
    ...event,
  };
  const findExisting = authorize ? (rows: readonly unknown[]): number | undefined => {
    const matches: number[] = [];
    rows.forEach((value,index) => {
      if (!value || typeof value !== 'object') throw new Error('original workflow audit malformed');
      const row = value as CollaborationEvent;
      if (row.id === record.id || row.type === event.type && (
        event.step_id !== undefined && row.step_id === event.step_id || row.run_id === event.run_id && !row.step_id
        || event.gate_id && row.gate_id === event.gate_id)) {
        // Current deterministic IDs must reach strict content/duplicate checks
        // below, even when a corrupted payload claims to be an older attempt.
        // Only a DIFFERENT ID can qualify as earlier-attempt history.
        if (row.id !== record.id && event.type === 'step_attempt_finished' && row.step_id === event.step_id
          && Number.isInteger(row.payload?.attempt) && Number(row.payload.attempt) > 0
          && Number(row.payload.attempt) < Number(event.payload?.attempt)) return;
        matches.push(index);
      }
    });
    if (!matches.length) return undefined;
    const index = matches[0], row = rows[index] as CollaborationEvent;
    if (matches.length !== 1 || !safeId(row.id) || typeof row.created_at !== 'string' || !row.created_at
      || !isDeepStrictEqual(row,{version:1,id:row.id,cid,created_at:row.created_at,...original})) throw new Error('original workflow audit identity/content conflict');
    return index;
  } : undefined;
  const appended = await appendJsonlAtomic(collaborationPaths(uid, cid).eventsFile, record, {authorize,findExisting,isCurrent});
  return appended.record;
}

export async function readCollaborationEvents(
  uid: string,
  cid: string,
  limit = 50,
): Promise<CollaborationEvent[]> {
  const rows = await readJsonl<unknown>(
    collaborationPaths(uid, cid).eventsFile,
    limit,
  );
  return rows.filter((row): row is CollaborationEvent => {
    const item = row as Partial<CollaborationEvent>;
    return (
      item?.version === 1 &&
      safeId(item.id || "") &&
      typeof item.type === "string" &&
      typeof item.run_id === "string"
    );
  });
}

const _conversationLocks = new Map<string, Mutex>();

export function conversationLock(uid: string, cid: string): Mutex {
  const key = `${uid}::${cid}`;
  let lock = _conversationLocks.get(key);
  if (!lock) {
    lock = new Mutex();
    _conversationLocks.set(key, lock);
  }
  return lock;
}

export function collaborationPaths(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): CollaborationPaths {
  const groupDir = conversationLayout(uid, cid, projectIdHint).groupDir;
  const rootDir = path.join(groupDir, "collaboration");
  const runsDir = path.join(rootDir, "workflow_runs");
  const contextsDir = path.join(rootDir, "workflow_contexts");
  return {
    rootDir,
    runsDir,
    contextsDir,
    activeFile: path.join(rootDir, "active.json"),
    eventsFile: path.join(rootDir, "events.jsonl"),
    runFile(runId: string) {
      if (!safeId(runId)) throw new Error("invalid workflow run id");
      return path.join(runsDir, `${runId}.json`);
    },
    contextFile(contextId: string) {
      if (!safeId(contextId)) throw new Error("invalid workflow context id");
      return path.join(contextsDir, `${contextId}.json`);
    },
  };
}

export function validActiveFile(value: unknown): value is ActiveWorkflowFile {
  const item = value as Partial<ActiveWorkflowFile>;
  return item?.version === 1 && safeId(item.run_id) && safeId(item.context_id);
}

export function validRun(value: unknown): value is WorkflowRun {
  const item = value as Partial<WorkflowRun>;
  return (
    item?.version === 1 &&
    safeId(item.id) &&
    typeof item.cid === "string" &&
    safeId(item.context_id) &&
    Array.isArray(item.steps)
  );
}

export function normalizeWorkflowActorId(
  value: unknown,
): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const actorId = value.trim();
  return safeId(actorId) ? actorId : undefined;
}

export function normalizeWorkflowActorName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const actorName = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return actorName || undefined;
}

export function normalizeWorkflowAttemptStatus(
  value: unknown,
): WorkflowAttemptStatus | undefined {
  return value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
    ? value
    : undefined;
}

export function normalizeWorkflowAttemptFailureCode(
  value: unknown,
): WorkflowAttemptFailureCode | undefined {
  return value === "coordinator_tool_idle" ||
    value === "coordinator_agent_idle" ||
    value === "runtime_failed" ||
    value === "dependency_failed"
    ? value
    : undefined;
}

export function normalizeWorkflowAttemptActorKind(
  value: unknown,
): WorkflowAttemptActorKind | undefined {
  return value === "agent" || value === "anonymous_worker"
    ? value
    : undefined;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const timestamp = value.trim();
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?$/.test(
      timestamp,
    )
  ) {
    return undefined;
  }
  return Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined;
}

function normalizeWorkflowAttempt(value: unknown): WorkflowAttempt | null {
  if (!isPlainRecord(value)) return null;
  const attempt = value.attempt;
  if (
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    attempt > 4
  ) {
    return null;
  }
  const actorId = normalizeWorkflowActorId(value.actor_id);
  const actorKind = normalizeWorkflowAttemptActorKind(value.actor_kind);
  const status = normalizeWorkflowAttemptStatus(value.status);
  const startedAt = normalizeIsoTimestamp(value.started_at);
  if (
    actorId === undefined ||
    !actorKind ||
    !status ||
    !startedAt ||
    (actorKind === "agent" && actorId === null) ||
    (actorKind === "anonymous_worker" && actorId !== null)
  ) {
    return null;
  }
  const actorName = normalizeWorkflowActorName(value.actor_name);
  if (status === "running") {
    return {
      attempt,
      actor_id: actorId,
      actor_kind: actorKind,
      ...(actorName ? { actor_name: actorName } : {}),
      status,
      started_at: startedAt,
    };
  }
  const completedAt = normalizeIsoTimestamp(value.completed_at);
  if (!completedAt) return null;
  const failureCode = normalizeWorkflowAttemptFailureCode(value.failure_code);
  return {
    attempt,
    actor_id: actorId,
    actor_kind: actorKind,
    ...(actorName ? { actor_name: actorName } : {}),
    status,
    ...(failureCode ? { failure_code: failureCode } : {}),
    started_at: startedAt,
    completed_at: completedAt,
  };
}

function normalizeWorkflowAttempts(value: unknown): WorkflowAttempt[] {
  if (!Array.isArray(value)) return [];
  const valid = value
    .map(normalizeWorkflowAttempt)
    .filter((attempt): attempt is WorkflowAttempt => !!attempt);
  const terminal = valid.filter((attempt) => attempt.status !== "running");
  const last = valid[valid.length - 1];
  const canonical = [
    ...terminal,
    ...(last?.status === "running" ? [last] : []),
  ].slice(-4);
  return canonical.map((attempt, index) => ({
    ...attempt,
    attempt: index + 1,
  }));
}

function normalizeWorkflowRun(value: unknown): WorkflowRun | null {
  if (!validRun(value)) return null;
  const run = value as WorkflowRun;
  if (run.steps.some((step) => !isPlainRecord(step))) return null;
  if (
    run.steps.some(
      (step) =>
        hasInvalidWorkflowDependencyIds(step.depends_on) ||
        hasInvalidStoredAccessMetadata(step),
    )
  ) {
    return null;
  }
  return {
    ...run,
    steps: run.steps.map((step) => {
      const normalized = { ...step };
      const workflowDependencies = normalizeWorkflowDependencyIds(
        step.depends_on,
      );
      const contextDependencies = normalizeContextDependencies(
        step.context_dependencies,
      );
      const conflictIds = normalizeConflictIdArray(
        step.blocked_by_conflict_ids,
      );
      const originalActorId = normalizeWorkflowActorId(
        step.original_actor_id,
      );
      const currentActorId = normalizeWorkflowActorId(step.current_actor_id);
      const groupChatRunId = typeof step.group_chat_run_id === "string"
        && safeId(step.group_chat_run_id)
        ? step.group_chat_run_id
        : undefined;
      const requiredCapabilities = step.required_capabilities;
      const writeScopes = step.write_scopes;
      const attempts = normalizeWorkflowAttempts(step.attempts);
      normalized.depends_on = workflowDependencies;
      if (contextDependencies.length)
        normalized.context_dependencies = contextDependencies;
      else delete normalized.context_dependencies;
      if (conflictIds.length) normalized.blocked_by_conflict_ids = conflictIds;
      else delete normalized.blocked_by_conflict_ids;
      if (originalActorId !== undefined)
        normalized.original_actor_id = originalActorId;
      else delete normalized.original_actor_id;
      if (currentActorId !== undefined)
        normalized.current_actor_id = currentActorId;
      else delete normalized.current_actor_id;
      if (groupChatRunId !== undefined)
        normalized.group_chat_run_id = groupChatRunId;
      else delete normalized.group_chat_run_id;
      if (requiredCapabilities !== undefined)
        normalized.required_capabilities = [...requiredCapabilities];
      else delete normalized.required_capabilities;
      if (step.access_mode !== undefined)
        normalized.access_mode = step.access_mode;
      else delete normalized.access_mode;
      if (writeScopes !== undefined)
        normalized.write_scopes = [...writeScopes];
      else delete normalized.write_scopes;
      if (attempts.length) normalized.attempts = attempts;
      else delete normalized.attempts;
      return normalized;
    }),
  };
}

export function validContext(value: unknown): value is SharedTaskContext {
  const item = value as Partial<SharedTaskContext>;
  return (
    item?.version === 1 &&
    safeId(item.id) &&
    typeof item.cid === "string" &&
    safeId(item.run_id) &&
    Array.isArray(item.facts)
  );
}

function normalizeSharedTaskContext(value: unknown): SharedTaskContext | null {
  if (!validContext(value)) return null;
  const context = value as SharedTaskContext;
  return {
    ...context,
    revision:
      Number.isSafeInteger(context.revision) && context.revision >= 0
        ? context.revision
        : 0,
    proposals: Array.isArray(context.proposals) ? context.proposals : [],
    conflicts: Array.isArray(context.conflicts) ? context.conflicts : [],
  };
}

export async function readWorkflowRun(
  uid: string,
  cid: string,
  runId: string,
  projectIdHint?: string | null,
): Promise<WorkflowRun | null> {
  if (!safeId(runId)) return null;
  const raw = await readJson<unknown>(
    collaborationPaths(uid, cid, projectIdHint).runFile(runId),
  );
  return normalizeWorkflowRun(raw);
}

export async function readSharedTaskContext(
  uid: string,
  cid: string,
  contextId: string,
  projectIdHint?: string | null,
): Promise<SharedTaskContext | null> {
  if (!safeId(contextId)) return null;
  const raw = await readJson<unknown>(
    collaborationPaths(uid, cid, projectIdHint).contextFile(contextId),
  );
  return normalizeSharedTaskContext(raw);
}

export async function readActiveWorkflowRunUnlocked(
  uid: string,
  cid: string,
): Promise<WorkflowRun | null> {
  const active = await readJson<unknown>(
    collaborationPaths(uid, cid).activeFile,
  );
  if (!validActiveFile(active)) return null;
  return readWorkflowRun(uid, cid, active.run_id);
}

/**
 * Receipt checks can already hold the run record lock. A native form holds
 * the conversation lock while writing that record, so never acquire it here.
 * Bracket one atomic run read with the active pointer and derive both views
 * from the same bytes. A switched workflow cannot authorize a receipt.
 */
export async function readReceiptWorkflowSnapshot(
  uid: string,
  cid: string,
  runId: string,
): Promise<{ workflow: WorkflowRun; rawWorkflow: unknown }> {
  const paths = collaborationPaths(uid, cid);
  const active = await readJson<unknown>(paths.activeFile, { strict: true });
  if (!validActiveFile(active) || active.run_id !== runId)
    throw new Error("original active workflow changed");
  const rawWorkflow = await readJson<unknown>(paths.runFile(runId), { strict: true });
  const current = await readJson<unknown>(paths.activeFile, { strict: true });
  const workflow = normalizeWorkflowRun(rawWorkflow);
  if (!isDeepStrictEqual(active, current) || !workflow || workflow.cid !== cid
    || workflow.id !== runId || workflow.context_id !== active.context_id)
    throw new Error("original active workflow changed");
  return { workflow, rawWorkflow };
}

export async function readActiveWorkflowRun(
  uid: string,
  cid: string,
): Promise<WorkflowRun | null> {
  return conversationLock(uid, cid).runExclusive(() =>
    readActiveWorkflowRunUnlocked(uid, cid),
  );
}

async function readActiveSharedTaskContextUnlocked(
  uid: string,
  cid: string,
): Promise<SharedTaskContext | null> {
  return (await readActiveWorkflowStateUnlocked(uid, cid))?.context || null;
}

export async function readActiveSharedTaskContext(
  uid: string,
  cid: string,
): Promise<SharedTaskContext | null> {
  return conversationLock(uid, cid).runExclusive(() =>
    readActiveSharedTaskContextUnlocked(uid, cid),
  );
}

export async function readActiveWorkflowStateUnlocked(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<{ run: WorkflowRun; context: SharedTaskContext } | null> {
  const active = await readJson<unknown>(
    collaborationPaths(uid, cid, projectIdHint).activeFile,
  );
  if (!validActiveFile(active)) return null;
  const run = await readWorkflowRun(uid, cid, active.run_id, projectIdHint);
  if (!run || run.context_id !== active.context_id) return null;
  const context = await readSharedTaskContext(uid, cid, active.context_id, projectIdHint);
  if (!context || context.run_id !== run.id) return null;
  return { run, context };
}

export async function readActiveContextForResolutionUnlocked(
  uid: string,
  cid: string,
): Promise<SharedTaskContext> {
  const active = await readActiveWorkflowStateUnlocked(uid, cid);
  if (!active) throw new Error("active workflow context not found");
  return active.context;
}

export interface CreateWorkflowRunInput {
  objective: string;
  kind?: WorkflowRunKind;
  created_by: string;
}

async function createWorkflowRunUnlocked(
  uid: string,
  cid: string,
  input: CreateWorkflowRunInput,
): Promise<{ run: WorkflowRun; context: SharedTaskContext }> {
  const now = nowIso();
  const runId = `wf-${genId12()}`;
  const contextId = `wctx-${genId12()}`;
  const objective =
    String(input.objective || "").trim() || "Multi-agent collaboration";
  const run: WorkflowRun = {
    version: 1,
    id: runId,
    cid,
    objective,
    kind: input.kind || "custom",
    status: "running",
    phase: "created",
    steps: [],
    context_id: contextId,
    created_by: String(input.created_by || "commander"),
    created_at: now,
    updated_at: now,
  };
  const context: SharedTaskContext = {
    version: 1,
    id: contextId,
    cid,
    run_id: runId,
    objective,
    phase: run.phase,
    revision: 1,
    constraints: [],
    facts: [],
    decisions: [],
    open_questions: [],
    risks: [],
    artifacts: [],
    agent_outputs: {},
    gates: [],
    proposals: [],
    conflicts: [],
    updated_at: now,
  };
  const paths = collaborationPaths(uid, cid);
  await writeJson(paths.runFile(runId), run);
  await writeJson(paths.contextFile(contextId), context);
  await writeJson(paths.activeFile, {
    version: 1,
    run_id: runId,
    context_id: contextId,
    updated_at: now,
  } satisfies ActiveWorkflowFile);
  await appendCollaborationEvent(uid, cid, {
    type: "workflow_created",
    run_id: runId,
    context_id: contextId,
    actor_id: run.created_by,
    summary: objective,
    payload: { kind: run.kind },
  });
  return { run, context };
}

export async function createWorkflowRun(
  uid: string,
  cid: string,
  input: CreateWorkflowRunInput,
): Promise<{ run: WorkflowRun; context: SharedTaskContext }> {
  return conversationLock(uid, cid).runExclusive(() =>
    createWorkflowRunUnlocked(uid, cid, input),
  );
}

export async function ensureActiveWorkflowRunUnlocked(
  uid: string,
  cid: string,
  input: CreateWorkflowRunInput,
): Promise<{ run: WorkflowRun; context: SharedTaskContext }> {
  const run = await readActiveWorkflowRunUnlocked(uid, cid);
  if (run && run.status === "running") {
    const context = await readSharedTaskContext(uid, cid, run.context_id);
    if (context) return { run, context };
  }
  return createWorkflowRunUnlocked(uid, cid, input);
}

export async function ensureActiveWorkflowRun(
  uid: string,
  cid: string,
  input: CreateWorkflowRunInput,
): Promise<{ run: WorkflowRun; context: SharedTaskContext }> {
  return conversationLock(uid, cid).runExclusive(() =>
    ensureActiveWorkflowRunUnlocked(uid, cid, input),
  );
}

export async function writeRun(
  uid: string,
  cid: string,
  run: WorkflowRun,
  isCurrent?: () => boolean,
): Promise<WorkflowRun> {
  await writeJson(collaborationPaths(uid, cid).runFile(run.id), run, isCurrent);
  return run;
}

export async function writeContext(
  uid: string,
  cid: string,
  context: SharedTaskContext,
  isCurrent?: () => boolean,
): Promise<SharedTaskContext> {
  const previousRevision =
    Number.isSafeInteger(context.revision) && context.revision >= 0
      ? context.revision
      : 0;
  context.revision = previousRevision + 1;
  try {
    await writeJson(
      collaborationPaths(uid, cid).contextFile(context.id),
      context,
      isCurrent,
    );
    return context;
  } catch (err) {
    context.revision = previousRevision;
    throw err;
  }
}
