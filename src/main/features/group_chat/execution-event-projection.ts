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
}

export function buildTaskTerminalAuditSnapshot<T extends TaskTerminalAuditInput>(input: T): Readonly<T> {
  const frozenReuseTurnIds = input.reuseTurnIds === undefined
    ? undefined
    : Object.freeze([...input.reuseTurnIds]);
  return Object.freeze({ ...input, reuseTurnIds: frozenReuseTurnIds }) as Readonly<T>;
}

/** Audit event fields only; persistence and listeners stay in bus. */
export function buildTaskTerminalAuditEvent(
  snapshot: TaskTerminalAuditInput & { reuseTurnIds?: readonly string[] },
  identity: { userId: string; conversationId: string },
): Record<string, unknown> {
  return Object.freeze({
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
  });
}
