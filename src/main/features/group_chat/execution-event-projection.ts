import type { RunKstarProvenanceResolutionV1 } from './run_store';
/** UI-side process-event projection extracted from bus (WP9). */
export interface ProjectedProcessEventInput {
  cid: string;
  agentId: string;
  turnId: string;
  kind: string;
  data?: unknown;
}

export interface ProjectedProcessEvent {
  type: 'process';
  cid: string;
  actor: string;
  turn_id: string;
  data: unknown;
}

/** Shape only; persistence/audit and state transitions stay in bus. */
export function projectProcessEventEnvelope(input: ProjectedProcessEventInput): ProjectedProcessEvent {
  if (!input.cid || !input.agentId || !input.turnId) throw new Error('invalid process event projection');
  return {
    type: 'process',
    cid: input.cid,
    actor: input.agentId,
    turn_id: input.turnId,
    data: input.data,
  };
}

/** Audit-side terminal snapshot (WP9): immutable, no UI projection semantics. */
export interface TaskTerminalAuditInput {
  kstarProvenanceResolution?: RunKstarProvenanceResolutionV1;
  runId: string;
  startedAtMs: number;
  finishedAtMs: number;
  status: string;
  anchorMessageId?: string;
  lastMessageId?: string;
  logicalRunId?: string;
  taskId?: string;
  requirementId?: string;
  executionId?: string;
  projectionId?: string;
  forecastId?: string;
  wakeRequestId?: string;
  cogseedTaskId?: string;
  reuseTurnIds?: readonly string[];
  reuseTurnIdsTruncated?: boolean;
  learningDenied?: boolean;
}

export function buildTaskTerminalAuditSnapshot<T extends TaskTerminalAuditInput>(input: T): Readonly<T> {
  const frozenReuseTurnIds = input.reuseTurnIds === undefined
    ? undefined
    : Object.freeze([...input.reuseTurnIds]);
  const provenance = input.kstarProvenanceResolution
    ? Object.freeze({ ...input.kstarProvenanceResolution }) : undefined;
  return Object.freeze({ ...input, reuseTurnIds: frozenReuseTurnIds,
    ...(provenance ? { kstarProvenanceResolution: provenance } : {}) }) as Readonly<T>;
}

export type TaskTerminalStatus =
  "completed" | "failed" | "cancelled" | "waiting_input";

export interface TaskTerminalEvent {
  kstar_provenance_resolution?: RunKstarProvenanceResolutionV1;
  cogseed_task_id?: string;
  run_id: string;
  user_id: string;
  conversation_id: string;
  status: TaskTerminalStatus;
  started_at_ms: number;
  finished_at_ms: number;
  /** First persisted user message that started this run. */
  anchor_message_id?: string;
  /** Last persisted message owned by this run when it became quiescent. */
  finished_message_id?: string;
  /** Optional execution identity used by terminal proof adapters. */
  logical_run_id?: string;
  task_id?: string;
  requirement_id?: string;
  execution_id?: string;
  projection_id?: string;
  forecast_id?: string;
  /** 本次运行里落过 ContextReuseReceipt 的轮次 id（回执键为 `turn-<id>`）。
   *  迁移证明凭这份清单找到真实加载凭证，一一对应，不做推断。 */
  reuse_turn_ids?: string[];
  /** True when reuse_turn_ids is only the newest retained suffix. */
  reuse_turn_ids_truncated?: true;
  wake_request_id?: string;
  /** True when the run was governed by learningPolicy === 'denied' (blocks legacy closure & auto-close). */
  learning_denied?: true;
}

/** Audit event fields only; persistence and listeners stay in bus. */
export function buildTaskTerminalAuditEvent(
  snapshot: TaskTerminalAuditInput & { reuseTurnIds?: readonly string[] },
  identity: { userId: string; conversationId: string },
): Record<string, unknown> {
  const provenance = snapshot.kstarProvenanceResolution
    ? Object.freeze({ ...snapshot.kstarProvenanceResolution }) : undefined;
  return Object.freeze({
    ...(provenance ? { kstar_provenance_resolution: provenance } : {}),
    ...(snapshot.cogseedTaskId ? { cogseed_task_id: snapshot.cogseedTaskId } : {}),
    run_id: snapshot.runId,
    user_id: identity.userId,
    conversation_id: identity.conversationId,
    status: snapshot.status,
    started_at_ms: snapshot.startedAtMs,
    finished_at_ms: snapshot.finishedAtMs,
    ...(snapshot.anchorMessageId ? { anchor_message_id: snapshot.anchorMessageId } : {}),
    ...(snapshot.lastMessageId ? { finished_message_id: snapshot.lastMessageId } : {}),
    logical_run_id: snapshot.logicalRunId || snapshot.taskId || snapshot.runId,
    execution_id: snapshot.executionId || snapshot.runId,
    ...(snapshot.taskId ? { task_id: snapshot.taskId } : {}),
    ...(snapshot.requirementId ? { requirement_id: snapshot.requirementId } : {}),
    ...(snapshot.projectionId ? { projection_id: snapshot.projectionId } : {}),
    ...(snapshot.forecastId ? { forecast_id: snapshot.forecastId } : {}),
    ...(snapshot.wakeRequestId ? { wake_request_id: snapshot.wakeRequestId } : {}),
    ...(snapshot.reuseTurnIds !== undefined ? { reuse_turn_ids: [...snapshot.reuseTurnIds] } : {}),
    ...(snapshot.reuseTurnIdsTruncated ? { reuse_turn_ids_truncated: true as const } : {}),
    ...(snapshot.learningDenied ? { learning_denied: true as const } : {}),
  });
}
