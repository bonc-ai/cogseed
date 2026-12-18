import type { BoardGroup, BoardTask } from '../api/runCenter';

const RUNNING_STATUS = new Set(['created', 'queued', 'pending', 'running']);

function safeTime(value?: string) {
  const time = new Date(String(value || '')).getTime();
  return Number.isFinite(time) ? time : 0;
}

function logicalRunKey(task: BoardTask) {
  const identifiers = [
    ['group', task?.groupId],
    ['coordination', task?.coordinationId],
    ['execution', task?.executionId],
    ['session', task?.sessionId],
    ['conversation', task?.conversationId],
    ['task', task?.taskId],
  ];
  const identifier = identifiers.find(([, value]) => String(value || '').trim());
  return identifier ? `${identifier[0]}:${String(identifier[1])}` : '';
}

export function userStateForTask(task: BoardTask, context: { hasReview?: boolean; hasConflict?: boolean } = {}) {
  const status = String(task?.status || 'created');
  const delivery = String(task?.resultDeliveryState || '');
  if (status === 'awaiting_reconciliation') return {
    kind: 'awaiting_reconciliation', attention: task.column !== 'archived', action: '', actionKey: '', priority: 2,
    stateKey: 'run_center.status_awaiting_reconciliation', reasonKey: 'run_center.recovery_awaiting_reconciliation',
  };
  if (task?.column === 'archived') return {
    kind: 'archived', attention: false, action: '', actionKey: '', priority: 20,
    stateKey: status === 'failed' ? 'run_center.user_state_failed' : 'run_center.user_state_finished',
    reasonKey: status === 'failed' ? 'run_center.user_reason_failed' : 'run_center.user_reason_finished',
  };
  if (status === 'planned') return {
    kind: 'planned', attention: false, action: 'start', actionKey: 'run_center.start_planned', priority: 9,
    stateKey: 'run_center.user_state_planned', reasonKey: 'run_center.user_reason_planned',
  };
  if (delivery === 'pending-recovery') return {
    kind: 'pending_recovery', attention: true, action: 'recover-result', actionKey: 'run_center.recover_result', priority: 4,
    stateKey: 'run_center.user_state_pending_recovery', reasonKey: 'run_center.user_reason_pending_recovery',
  };
  if (status === 'waiting_user') return {
    kind: 'waiting_user', attention: true, action: 'open-task', actionKey: 'run_center.open_task', priority: 0,
    stateKey: 'run_center.user_state_waiting_user', reasonKey: 'run_center.user_reason_waiting_user',
  };
  if (status === 'completed' && task.reviewStatus === 'waiting_confirmation') return {
    kind: 'review', attention: true, action: 'open-task', actionKey: 'run_center.open_task', priority: 1,
    stateKey: 'rendererNext.execution.review', reasonKey: 'run_center.user_reason_review',
  };
  if (context.hasReview || context.hasConflict || ['needs_review', 'blocked'].includes(status)) return {
    kind: 'review', attention: true, action: 'open-handling', actionKey: 'run_center.open_handling', priority: 1,
    stateKey: 'run_center.user_state_review',
    reasonKey: context.hasConflict ? 'run_center.user_reason_conflict' : 'run_center.user_reason_review',
  };
  if (status === 'recoverable') return {
    kind: 'recoverable', attention: true, action: 'resume', actionKey: 'run_center.resume', priority: 2,
    stateKey: 'run_center.user_state_recoverable', reasonKey: 'run_center.user_reason_recoverable',
  };
  if (status === 'failed' || task?.column === 'attention') {
    const category = failureCategory(task.errorCode);
    const configureModel = category === 'model' || category === 'provider';
    return {
      kind: status === 'failed' ? 'failed' : 'review', attention: true,
      action: configureModel ? 'configure-model' : status === 'failed' ? 'retry' : 'open-handling',
      actionKey: configureModel ? 'run_center.configure_model' : status === 'failed' ? 'run_center.retry' : 'run_center.open_handling',
      priority: status === 'failed' ? 3 : 1,
      stateKey: status === 'failed' ? 'run_center.user_state_failed' : 'run_center.user_state_review',
      reasonKey: status === 'failed' ? 'run_center.user_reason_failed' : 'run_center.user_reason_review',
    };
  }
  if (task?.column === 'running' || RUNNING_STATUS.has(status)) return {
    kind: 'running', attention: false, action: '', actionKey: '', priority: 10,
    stateKey: status === 'running' ? 'run_center.user_state_running' : 'run_center.user_state_queued',
    reasonKey: status === 'running' ? 'run_center.user_reason_running' : 'run_center.user_reason_queued',
  };
  return {
    kind: 'completed', attention: false, action: '', actionKey: '', priority: 20,
    stateKey: status === 'completed' ? 'run_center.user_state_completed' : 'run_center.user_state_finished',
    reasonKey: status === 'completed' ? 'run_center.user_reason_completed' : 'run_center.user_reason_finished',
  };
}

// Only grouping and attempt details are consumed by the React board. The
// backend remains the sole authority for allowed actions and execution state.
export function buildRunModels({ tasks, groups }: { tasks: BoardTask[]; groups: BoardGroup[] }) {
  const runs = new Map<string, BoardTask[]>();
  const parents = new Set(groups.map(group => group.parentTaskId));
  tasks.forEach((task, index) => {
    const key = logicalRunKey(task) || `unidentified:${index}`;
    const members = runs.get(key) ?? [];
    members.push(task);
    runs.set(key, members);
  });
  return Array.from(runs, ([key, members]) => ({
    key, members, representative: [...members].sort((a, b) => Number(parents.has(b.taskId)) - Number(parents.has(a.taskId))
      || b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId))[0],
  }));
}

function attemptKeyForTask(task: BoardTask, fallbackIndex: number) {
  const executionId = String(task?.executionId || '').trim();
  const taskId = String(task?.taskId || '').trim();
  return executionId ? `execution:${executionId}` : `task:${taskId || fallbackIndex}`;
}

function attemptStateTask(members: BoardTask[]) {
  const priority = ['awaiting_reconciliation', 'failed', 'recoverable', 'waiting_user', 'needs_review', 'blocked', 'running', 'queued', 'pending', 'completed', 'cancelled', 'skipped', 'created'];
  return priority.map((status) => members
    .filter((task) => task.status === status)
    .sort((left, right) => safeTime(right.updatedAt) - safeTime(left.updatedAt))[0])
    .find(Boolean) || members[0];
}

function attemptTargetTask(members: BoardTask[], parentTaskIds: Set<string | undefined>) {
  return [...members].sort((left, right) => {
    const leftParent = parentTaskIds.has(left.taskId) || !left.parentTaskId;
    const rightParent = parentTaskIds.has(right.taskId) || !right.parentTaskId;
    return Number(rightParent) - Number(leftParent)
      || safeTime(right.updatedAt) - safeTime(left.updatedAt)
      || String(left.taskId || '').localeCompare(String(right.taskId || ''));
  })[0];
}

export function buildAttemptModels({ members }: { members: BoardTask[] }) {
  const parentTaskIds = new Set(members.map((task) => task.parentTaskId).filter(Boolean));
  const grouped = new Map<string, BoardTask[]>();
  members.forEach((task, index) => {
    const key = attemptKeyForTask(task, index);
    const attemptMembers = grouped.get(key) || [];
    attemptMembers.push(task);
    grouped.set(key, attemptMembers);
  });
  return Array.from(grouped.entries()).map(([key, attemptMembers]) => {
    const orderedMembers = [...attemptMembers].sort((left, right) =>
      safeTime(right.updatedAt) - safeTime(left.updatedAt)
      || String(left.taskId || '').localeCompare(String(right.taskId || '')));
    const target = attemptTargetTask(orderedMembers, parentTaskIds);
    const stateTask = attemptStateTask(orderedMembers) || target;
    const createdTimes = orderedMembers.map((task) => safeTime(task.createdAt)).filter(Boolean);
    const updatedTimes = orderedMembers.map((task) => safeTime(task.updatedAt)).filter(Boolean);
    return {
      key,
      members: orderedMembers,
      representative: target,
      status: stateTask?.status || target?.status || 'created',
      ...(stateTask?.status === 'completed' && (target?.reviewStatus || stateTask.reviewStatus)
        ? { reviewStatus: target?.reviewStatus ?? stateTask.reviewStatus } : {}),
      createdAt: createdTimes.length ? new Date(Math.min(...createdTimes)).toISOString() : '',
      updatedAt: updatedTimes.length ? new Date(Math.max(...updatedTimes)).toISOString() : '',
    };
  }).sort((left, right) => safeTime(right.updatedAt) - safeTime(left.updatedAt)
    || safeTime(right.createdAt) - safeTime(left.createdAt)
    || left.key.localeCompare(right.key));
}

export function failureCategory(code: unknown) {
  if (!code) return 'none';
  switch (code) {
    case 'model_preflight': return 'model';
    case 'provider_error': return 'provider';
    case 'group_chat_run_failed': return 'collaboration';
    default: return 'other';
  }
}

export function reconcileAttemptSelection(run: { members: BoardTask[] }, key: string, taskId: string) {
  const attempts = buildAttemptModels(run);
  const selected = attempts.find(attempt => attempt.key === key)
    ?? attempts.find(attempt => attempt.members.some(task => task.taskId === taskId))
    ?? attempts[0] ?? null;
  return { attempts, selected, index: selected ? attempts.indexOf(selected) : -1, task: selected?.representative ?? null };
}

// Session and conversation ids can span unrelated runs. Reopen only within
// an explicit group owned by the same assistant in the same workspace.
export function replacementAttempt(previous: BoardTask, tasks: BoardTask[]) {
  if (!(previous.groupId?.trim() || previous.coordinationId?.trim())) return null;
  const members = tasks.filter(task =>
    task.agentId === previous.agentId && task.spaceId === previous.spaceId
    && task.conversationId === previous.conversationId && task.sourceKind === previous.sourceKind
    && task.groupId === previous.groupId && task.coordinationId === previous.coordinationId
    && task.column !== 'archived');
  return reconcileAttemptSelection({ members }, attemptKeyForTask(previous, 0), previous.taskId).task;
}
