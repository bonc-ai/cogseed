import type { CogSeedTaskRecord, CogSeedTaskStatus, CogSeedTaskEventType } from './types';
import { COGSEED_ACTIVE_TASK_STATUSES, COGSEED_TERMINAL_TASK_STATUSES } from './task-status-buckets';

const TRANSITIONS: Readonly<Record<CogSeedTaskStatus, readonly CogSeedTaskStatus[]>> = {
  planned: ['queued', 'cancelled'],
  created: ['queued', 'cancelled', 'recoverable'],
  queued: ['running', 'cancelled', 'recoverable'],
  running: ['waiting_user', 'completed', 'failed', 'cancelled', 'recoverable', 'background'],
  // Decision 1B: a promoted run keeps going outside the turn. It may finish, fail,
  // be cancelled or be recovered — it can never go back to running.
  background: ['completed', 'failed', 'cancelled', 'recoverable'],
  waiting_user: ['queued', 'cancelled', 'recoverable'],
  completed: [],
  failed: ['queued'],
  cancelled: [],
  recoverable: ['queued', 'cancelled'],
};

export const STATUS_EVENT = {
  planned: 'task.planned',
  created: 'task.created',
  queued: 'task.queued',
  running: 'task.started',
  background: 'task.background',
  waiting_user: 'task.waiting_user',
  completed: 'task.completed',
  failed: 'task.failed',
  cancelled: 'task.cancelled',
  recoverable: 'task.recoverable',
} as const satisfies Record<CogSeedTaskStatus, CogSeedTaskEventType>;

export const EVENT_STATUS: ReadonlyMap<CogSeedTaskEventType, CogSeedTaskStatus> = new Map(
  (Object.keys(STATUS_EVENT) as CogSeedTaskStatus[]).map(status => [STATUS_EVENT[status], status]),
);

export function canTransitionTask(from: CogSeedTaskStatus, to: CogSeedTaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Failed attempts can be retried. Only tasks with no outgoing edges are final. */
export function isFinalTaskStatus(status: CogSeedTaskStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export function isAttemptTerminal(status: CogSeedTaskStatus): boolean {
  return COGSEED_TERMINAL_TASK_STATUSES.includes(status);
}

export function isCogSeedTaskActiveStatus(status: CogSeedTaskStatus): boolean {
  // Decision 1B: a promoted run is still alive (it can end later), so the
  // operations view keeps counting it as active.
  return isCogSeedTaskExecutingStatus(status) || status === 'waiting_user' || status === 'background';
}

/**
 * 执行中（executing）＝真的有活在跑。区别于 isCogSeedTaskActiveStatus 的
 * 运营口径"还挂着"：`waiting_user` 表示任务已停止执行、正在等用户回话
 * （状态机 TRANSITIONS 里它只在用户再说话时回到 queued），算进运行态会让
 * 会话被判定为"正在回复"——发送按钮卡在停止态、后续消息被错排队
 * （2026-09-11 实机事故）。运行中心/看板的活跃计数仍用上面那个宽口径。
 */
export function isCogSeedTaskExecutingStatus(status: CogSeedTaskStatus): boolean {
  return COGSEED_ACTIVE_TASK_STATUSES.includes(status);
}

/** A promoted job with a durable correlation id is owned by its background
 * settler. A vanished local stream alone is not proof that the job died. */
export function needsLocalExecutor(task: Pick<CogSeedTaskRecord, 'status' | 'backgroundJobId'>): boolean {
  return isCogSeedTaskExecutingStatus(task.status) || (task.status === 'background' && !task.backgroundJobId);
}

/** A historical archive marker is not evidence that a task can be deleted.
 * Keep the same checks at projection, mutation and final removal. Standalone
 * legacy waits have no continuation binding and remain manually dismissible. */
export function isArchiveSafe(task: CogSeedTaskRecord): boolean {
  if (task.reviewStatus === 'waiting_confirmation'
    || task.resultDeliveryState === 'pending' || task.resultDeliveryState === 'pending-recovery'
    || task.nativeFormWait && !task.nativeFormWait.closedByRequestId) return false;
  switch (task.status) {
    case 'planned':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return true;
    case 'waiting_user':
    case 'recoverable':
      return !task.conversationId && !task.groupChatRunId && !task.runtimeRunId
        && !task.backgroundJobId && task.errorCode !== 'browser_verification_required';
    default:
      return false;
  }
}

export function canArchiveTask(task: CogSeedTaskRecord, mode: 'single' | 'batch', browserOwned: boolean): boolean {
  return !browserOwned && !task.archivedAt && isArchiveSafe(task)
    && (mode === 'batch' || task.status === 'planned' || task.status === 'completed' || task.status === 'failed');
}

/** Cancelled runs also appear in the archive on older installations. */
export function canPurgeTask(task: CogSeedTaskRecord, browserOwned: boolean): boolean {
  return !browserOwned && (!!task.archivedAt || task.status === 'cancelled') && isArchiveSafe(task);
}
