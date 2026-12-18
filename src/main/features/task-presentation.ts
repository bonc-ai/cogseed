/**
 * DS-03 task closure: read-only presentation of the original task records.
 *
 * This module only *derives* user-facing facts from durable host state:
 * execution state (10), delivery state (4 + unknown), who we are waiting for,
 * recovery entry and root/sub-step relation. It never writes, never recovers,
 * never re-delivers and never invents lineage. Execution (task-store /
 * collaboration) still owns truth; actions stay on the original owners.
 */
import type { CogSeedResultDeliveryState, CogSeedTaskRecord, CogSeedTaskStatus } from './cogseed_backend/types';

export type TaskExecutionState =
  | 'planned' | 'created' | 'queued' | 'running' | 'waiting_user'
  | 'recoverable' | 'background' | 'completed' | 'failed' | 'cancelled';

export type TaskDeliveryState = 'not-applicable' | 'pending' | 'delivered' | 'pending-recovery' | 'unknown';

export interface TaskWaitingFor {
  /** The human is the only waiting party the original records can prove. */
  who: 'user';
  what: 'form' | 'approval' | 'material' | 'input' | 'unknown';
  /** Original host entry that resolves this wait. */
  entry: 'native-form' | 'task-detail' | 'review-gate';
  taskId: string;
  formId?: string;
  messageId?: string;
  requestId?: string;
  gateId?: string;
}

export interface TaskRecoveryAdvice {
  /** No automatic retry is offered for an unverified outcome. */
  mode: 'none' | 'resume' | 'verify-receipt' | 'inspect' | 'retry-safe';
  entry?: 'resume' | 'recover-result' | 'open-task' | 'retry';
  taskId: string;
  reasonKey?: string;
}

const DELIVERY_VALUES = new Set<TaskDeliveryState>(['not-applicable', 'pending', 'delivered', 'pending-recovery', 'unknown']);

/** Execution state mirrors the original enum; `background` is only the host's
 *  own durable status. A running task is never promoted to background merely
 *  because it has a job id, and a background task is never called running
 *  without an in-flight fact. */
export function deriveExecutionState(
  task: Pick<CogSeedTaskRecord, 'status'>,
): TaskExecutionState {
  return task.status as TaskExecutionState;
}

/** Missing delivery evidence is `unknown` for anything that actually ran; only
 *  a saved plan is contractually not-applicable. Never infer `pending`. */
export function deriveDeliveryState(task: Pick<CogSeedTaskRecord, 'status' | 'resultDeliveryState'>): TaskDeliveryState {
  if (task.status === 'planned') return 'not-applicable';
  const explicit = task.resultDeliveryState as TaskDeliveryState | undefined;
  return explicit && DELIVERY_VALUES.has(explicit) ? explicit : 'unknown';
}

/** Who/what we are waiting for, only from the original durable wait record. */
export function deriveWaitingFor(task: CogSeedTaskRecord): TaskWaitingFor | undefined {
  if (task.status !== 'waiting_user') return undefined;
  const wait = task.nativeFormWait;
  if (wait && wait.taskId === task.taskId && wait.formId && wait.messageId) {
    return {
      who: 'user', what: 'form', entry: 'native-form', taskId: task.taskId,
      formId: wait.formId, messageId: wait.messageId, requestId: wait.requestId,
    };
  }
  // Approval/material waits have no separate durable descriptor on the task
  // record: report the human wait and route to the original detail, never guess.
  return { who: 'user', what: 'unknown', entry: 'task-detail', taskId: task.taskId };
}

/** Recovery entry for the original task. An existing result is verified/re-
 *  delivered first; only the native route can resume; a group-chat recoverable
 *  record cannot be resumed by the original owner. Unknown outcomes inspect the
 *  original task and are never offered a blind retry. */
export function deriveRecoveryAdvice(
  task: Pick<CogSeedTaskRecord, 'taskId' | 'status' | 'resultDeliveryState' | 'executionKind'>,
): TaskRecoveryAdvice {
  const delivery = deriveDeliveryState(task as CogSeedTaskRecord);
  // Only the native route has the original result-receipt re-delivery entry.
  // Group Chat has no such entry, so it must never claim "verify/re-deliver".
  if (task.executionKind !== 'group-chat'
      && (delivery === 'pending' || delivery === 'pending-recovery')
      && (task.status === 'completed' || task.status === 'failed' || task.status === 'recoverable')) {
    return { mode: 'verify-receipt', entry: 'recover-result', taskId: task.taskId, reasonKey: 'run_center.recovery_verify_receipt' };
  }
  if (task.status === 'recoverable') {
    // Group Chat explicitly rejects Dashboard resume; the original owner only
    // lets the user inspect/settle that record.
    if (task.executionKind === 'group-chat') {
      return { mode: 'inspect', entry: 'open-task', taskId: task.taskId, reasonKey: 'run_center.recovery_open_task' };
    }
    return { mode: 'resume', entry: 'resume', taskId: task.taskId, reasonKey: 'run_center.recovery_resume_available' };
  }
  if (task.status === 'failed') {
    return { mode: 'inspect', entry: 'open-task', taskId: task.taskId, reasonKey: 'run_center.recovery_open_task' };
  }
  return { mode: 'none', taskId: task.taskId };
}

export type TaskPresentedExecutionState = TaskExecutionState | 'needs-verification' | 'waiting-collaborator';

export interface TaskPresentationHints {
  /** Live evidence from the original background owner; the persisted status
   *  alone never proves a residual background run is still in flight. */
  backgroundInFlight?: boolean;
  /** A workflow step currently running on another actor. */
  waitingCollaborator?: boolean;
  /** A gate/step/conflict that blocks the selected task. */
  blockedBy?: 'gate' | 'step' | 'conflict';
}

/** Presentation state derived from host facts. `unknown` is not an execution
 *  terminal: a residual background run without live evidence is explicitly
 *  "needs verification", and a running step on another actor is "waiting for a
 *  collaborator" rather than "running here". */
export function derivePresentedExecutionState(
  task: Pick<CogSeedTaskRecord, 'status'>,
  hints: TaskPresentationHints = {},
): TaskPresentedExecutionState {
  if (task.status === 'background') {
    return hints.backgroundInFlight === true ? 'background' : 'needs-verification';
  }
  if (task.status === 'running' && hints.waitingCollaborator) return 'waiting-collaborator';
  return task.status as TaskExecutionState;
}

/** Current business root. A trusted current task wins; otherwise root tasks
 *  (no parent link) win over children; within the chosen pool the newest row
 *  wins. `planned` is a legitimate current plan and is never demoted merely by
 *  its enum; a newer child cannot steal the root from an older root. */
export function selectCurrentBusinessTask(
  tasks: ReadonlyArray<Pick<CogSeedTaskRecord, 'status' | 'updatedAt' | 'archivedAt' | 'parentTaskId' | 'taskId'>>,
  options: { currentTaskId?: string } = {},
): number {
  if (options.currentTaskId) {
    const current = tasks.findIndex((task) => !task.archivedAt && task.taskId === options.currentTaskId);
    if (current >= 0) {
      let index = current;
      const seen = new Set<string>();
      while (tasks[index].parentTaskId) {
        if (seen.has(tasks[index].taskId)) return -1;
        seen.add(tasks[index].taskId);
        const parent = tasks.findIndex(task => !task.archivedAt && task.taskId === tasks[index].parentTaskId);
        if (parent < 0) return -1;
        index = parent;
      }
      return index;
    }
  }
  const visible = tasks.map((task, index) => ({ task, index })).filter((entry) => !entry.task.archivedAt);
  if (!visible.length) return -1;
  const roots = visible.filter((entry) => !entry.task.parentTaskId);
  const pool = roots.length ? roots : visible;
  return pool.reduce((best, entry) => (
    Date.parse(entry.task.updatedAt || '') > Date.parse(best.task.updatedAt || '') ? entry : best
  )).index;
}

/** Sub-steps all completing never proves the root result was delivered. */
export function subStepsCompletedWithoutRootDelivery(
  root: Pick<CogSeedTaskRecord, 'resultDeliveryState'> | null | undefined,
  steps: ReadonlyArray<Pick<CogSeedTaskRecord, 'status'>>,
): boolean {
  if (!root || root.resultDeliveryState === 'delivered') return false;
  return steps.length > 0 && steps.every((step) => step.status === 'completed');
}

export function isSubStep(task: Pick<CogSeedTaskRecord, 'parentTaskId'>): boolean {
  return !!task.parentTaskId;
}

/** No ordinary native retry is safe under the current original protocol.
 *
 * A failure code (including `model_preflight`) does not prove this task never
 * started or that no tool side effect happened: the native producer writes
 * `running`/`executionStartedAt` before a model turn can fail, and a later
 * per-turn failure cannot prove earlier turns had no side effects. Until an
 * owning execution path persists an attempt-bound no-side-effect proof, the
 * Main action boundary refuses ordinary retry and keeps only the original
 * resume / result-receipt recovery entries. */
export function isRetrySafe(_task: Pick<CogSeedTaskRecord, 'status' | 'errorCode'>): boolean {
  return false;
}

export interface SnapshotPresentation {
  executionState: TaskExecutionState;
  presentedState: TaskPresentedExecutionState;
  deliveryState: TaskDeliveryState;
  blockedBy?: 'gate' | 'step' | 'conflict';
  waitingFor?: TaskWaitingFor;
  recovery: TaskRecoveryAdvice;
  rootDeliveryConfirmed: boolean;
  substepsCompletedWithoutRootDelivery: boolean;
}

/** Presentation for the collaboration snapshot: selected task plus its real
 *  sub-steps. Sub-step completion never implies the root result was delivered. */
export interface SnapshotWorkflowHints {
  backgroundInFlight?: boolean;
  waitingCollaborator?: boolean;
  blockedBy?: 'gate' | 'step' | 'conflict';
  /** A pending review gate on the original workflow. */
  pendingGate?: { gateId?: string };
}

export function deriveSnapshotPresentation(
  selected: Pick<CogSeedTaskRecord, 'taskId' | 'status' | 'resultDeliveryState' | 'nativeFormWait' | 'executionKind'>,
  related: ReadonlyArray<Pick<CogSeedTaskRecord, 'taskId' | 'status' | 'parentTaskId'>>,
  hints: SnapshotWorkflowHints = {},
): SnapshotPresentation {
  const steps = related.filter((task) => task.parentTaskId);
  const deliveryState = deriveDeliveryState(selected as CogSeedTaskRecord);
  const baseWaiting = deriveWaitingFor(selected as CogSeedTaskRecord);
  const approvalWait = hints.pendingGate?.gateId && ['running', 'queued', 'waiting_user', 'background', 'recoverable'].includes(selected.status);
  const waitingFor: TaskWaitingFor | undefined = baseWaiting?.entry === 'native-form' ? baseWaiting
    : approvalWait ? { who: 'user', what: 'approval', entry: 'review-gate', taskId: selected.taskId, gateId: hints.pendingGate!.gateId }
      : baseWaiting;
  return {
    executionState: deriveExecutionState(selected),
    presentedState: derivePresentedExecutionState(selected, hints),
    deliveryState,
    ...(waitingFor ? { waitingFor } : {}),
    recovery: deriveRecoveryAdvice(selected as CogSeedTaskRecord),
    rootDeliveryConfirmed: deliveryState === 'delivered',
    substepsCompletedWithoutRootDelivery: subStepsCompletedWithoutRootDelivery(selected as CogSeedTaskRecord, steps),
    ...(hints.blockedBy ? { blockedBy: hints.blockedBy } : {}),
  };
}

export const TASK_EXECUTION_STATES: ReadonlyArray<TaskExecutionState> = [
  'planned', 'created', 'queued', 'running', 'waiting_user',
  'recoverable', 'background', 'completed', 'failed', 'cancelled',
];

export type { CogSeedResultDeliveryState, CogSeedTaskStatus };
