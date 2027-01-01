import { createLogger } from '../../logger';
import { logErrorSummary } from '../../util/log-redact';
import { nowIso } from '../../storage';
import { assertCogSeedTaskId, assertCogSeedUserId } from './paths';
import {
  createCogSeedTask,
  ensureCogSeedTaskLifecycleArtifact,
  readCogSeedTask,
  updateCogSeedTask,
  updateCogSeedTaskWithEvent,
} from './task-store';
import type { CogSeedTaskRecord, CogSeedTaskStatus } from './types';
export { isCogSeedTaskActiveStatus, isCogSeedTaskExecutingStatus } from './task-status';

import { STATUS_EVENT, canArchiveTask, canTransitionTask, isFinalTaskStatus } from './task-status';

const log = createLogger('cogseed-backend:lifecycle');

export async function archiveCogSeedTask(userId: string, taskId: string): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const { cogseedBrowserManager } = await import('./browser-manager');
  return updateCogSeedTaskWithEvent(userId, taskId, (task) => {
    if (task.archivedAt) return task;
    if (task.status !== 'planned' && task.status !== 'failed' && task.status !== 'completed') {
      throw new Error('Only planned, completed, or failed CogSeed tasks can be archived');
    }
    if (task.resultDeliveryState === 'pending' || task.resultDeliveryState === 'pending-recovery') {
      throw new Error('CogSeed task result must be recovered before archiving');
    }
    if (!canArchiveTask(task, 'single', cogseedBrowserManager.hasOwned(task))) {
      throw new Error('Resolve the pending review, browser or confirmation before archiving');
    }
    const archivedAt = nowIso();
    return { ...task, archivedAt, updatedAt: archivedAt };
  }, { type: 'task.archived', payload: {} });
}

export async function archiveCogSeedTasksBatch(
  userId: string,
  taskIds: string[],
): Promise<{ archivedCount: number; skippedCount: number; archivedIds: string[]; failedIds?: string[] }> {
  assertCogSeedUserId(userId);
  if (!Array.isArray(taskIds) || taskIds.length > 500) throw new Error('Invalid CogSeed taskIds (max 500)');
  const uniqueIds = [...new Set(taskIds)];
  for (const id of uniqueIds) assertCogSeedTaskId(id);

  const { cogseedBrowserManager } = await import('./browser-manager');
  const archivedIds: string[] = [];
  const failedIds: string[] = [];
  for (const taskId of uniqueIds) {
    try {
      const task = await readCogSeedTask(userId, taskId);
      if (!task || !canArchiveTask(task, 'batch', cogseedBrowserManager.hasOwned(task))) continue;
      let changed = false;
      await updateCogSeedTaskWithEvent(userId, taskId, (current) => {
        if (!canArchiveTask(current, 'batch', cogseedBrowserManager.hasOwned(current))) return current;
        const now = nowIso();
        changed = true;
        return { ...current, archivedAt: now, updatedAt: now };
      }, { type: 'task.archived', payload: {} });
      // A failed append rolls the task back. Count only committed changes.
      if (changed) archivedIds.push(taskId);
    } catch (error) {
      const reason = error instanceof Error && error.message.startsWith('malformed CogSeed event')
        ? 'malformed-event' : 'archive-failed';
      log.warn('Batch archive item failed', { taskId, reason, error: logErrorSummary(error) });
      failedIds.push(taskId);
    }
  }
  return {
    archivedCount: archivedIds.length,
    skippedCount: uniqueIds.length - archivedIds.length - failedIds.length,
    archivedIds,
    ...(failedIds.length ? { failedIds } : {}),
  };
}

function safeErrorCode(value: unknown): string | undefined {
  const code = typeof value === 'string' ? value.trim() : '';
  return code && code.length <= 120 && /^[A-Za-z0-9_.:-]+$/.test(code) ? code : undefined;
}

export async function transitionCogSeedTask(
  userId: string,
  taskId: string,
  nextStatus: CogSeedTaskStatus,
  payload: Record<string, unknown> = {},
  isCurrent?: () => boolean,
): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const errorCode = safeErrorCode(payload.errorCode);
  return updateCogSeedTaskWithEvent(userId, taskId, (task) => {
    if (task.status === nextStatus) return task;
    if (!canTransitionTask(task.status, nextStatus)) {
      throw new Error(`invalid CogSeed task transition ${task.status} -> ${nextStatus}`);
    }
    const next: CogSeedTaskRecord = {
      ...task,
      status: nextStatus,
      updatedAt: nowIso(),
      ...(nextStatus === 'running' ? { executionStartedAt: nowIso() } : {}),
      ...(isFinalTaskStatus(nextStatus) ? { terminalAt: nowIso() } : {}),
      ...(nextStatus === 'completed' && task.executionRoute === 'joint-v1'
        ? { formationCapture: { requestId: task.lastResumeRequestId ?? task.requestId, status: 'pending' as const, reasons: [] } } : {}),
    };
    if(nextStatus==='queued' && payload.nativeFormMessageId){
      if(!task.nativeFormWait || task.nativeFormWait.messageId!==payload.nativeFormMessageId || task.nativeFormWait.closedByRequestId
        || task.lastResumeRequestId!==payload.continuationRequestId)throw new Error('native form queued owner mismatch');
      next.nativeFormWait={...task.nativeFormWait,closedByRequestId:task.lastResumeRequestId};
    }
    delete next.errorCode;
    if (errorCode && (nextStatus === 'failed' || nextStatus === 'recoverable'
      || (nextStatus === 'waiting_user' && errorCode === 'browser_verification_required'))) next.errorCode = errorCode;
    return next;
  }, { type: STATUS_EVENT[nextStatus], payload }, isCurrent ? async () => {
    if (!isCurrent()) throw new Error('native admission changed');
  } : undefined, isCurrent);
}

export async function markCogSeedTaskRecoverable(userId: string, taskId: string, errorCode: string): Promise<CogSeedTaskRecord> {
  return transitionCogSeedTask(userId, taskId, 'recoverable', { errorCode });
}

/** Apply a terminal result that was durably retained before a process exit.
 * The retained record is proof that execution finished, so recovery must not
 * fabricate queued/running transitions merely to satisfy the live state
 * machine. The caller validates the retained execution binding first. */
export async function finalizeCogSeedTaskFromRetainedResult(
  userId: string,
  taskId: string,
  nextStatus: 'completed' | 'failed',
  payload: { outputChars?: number; errorCode?: string } = {},
): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const errorCode = safeErrorCode(payload.errorCode);
  const eventPayload = nextStatus === 'completed'
    ? { outputChars: Math.max(0, Math.floor(Number(payload.outputChars) || 0)) }
    : { ...(errorCode ? { errorCode } : {}) };
  const current = await readCogSeedTask(userId, taskId);
  if (!current) throw new Error('CogSeed task not found');
  if (current.status === nextStatus) {
    const updated = current.resultDeliveryState === 'pending-recovery' || current.resultDeliveryState === 'delivered'
      ? current
      : await updateCogSeedTask(userId, taskId, (task) => ({
        ...task,
        resultDeliveryState: 'pending-recovery',
        updatedAt: nowIso(),
      }));
    await ensureCogSeedTaskLifecycleArtifact(userId, taskId, eventPayload);
    return updated;
  }
  if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') {
    throw new Error(`conflicting CogSeed retained result for ${current.status} task`);
  }
  return updateCogSeedTaskWithEvent(userId, taskId, (task) => {
    if (task.status === nextStatus) return task;
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      throw new Error(`conflicting CogSeed retained result for ${task.status} task`);
    }
    const timestamp = nowIso();
    const next: CogSeedTaskRecord = {
      ...task,
      status: nextStatus,
      resultDeliveryState: 'pending-recovery',
      updatedAt: timestamp,
      terminalAt: timestamp,
      ...(nextStatus === 'completed' && task.executionRoute === 'joint-v1'
        ? { formationCapture: { requestId: task.lastResumeRequestId ?? task.requestId, status: 'pending' as const, reasons: [] } } : {}),
    };
    delete next.errorCode;
    if (nextStatus === 'failed' && errorCode) next.errorCode = errorCode;
    return next;
  }, { type: nextStatus === 'completed' ? 'task.completed' : 'task.failed', payload: eventPayload });
}

export async function retryCogSeedTask(userId: string, taskId: string, requestId: string): Promise<CogSeedTaskRecord> {
  const previous = await readCogSeedTask(userId, taskId);
  if (!previous) throw new Error('CogSeed task not found');
  if (previous.executionKind === 'group-chat') throw new Error('Group Chat tasks must be retried through Group Chat');
  if (previous.status !== 'recoverable' && previous.status !== 'failed') {
    throw new Error('CogSeed task is not retryable');
  }
  return (await createCogSeedTask(userId, {
    requestId,
    task: previous.task,
    sessionId: previous.sessionId,
    ...(previous.conversationId ? { conversationId: previous.conversationId } : {}),
    ...(previous.agentId ? { agentId: previous.agentId } : {}),
    ...(previous.executionKind ? { executionKind: previous.executionKind } : {}),
    ...(previous.executionRoute ? { executionRoute: previous.executionRoute } : {}),
    ...(previous.acceptance ? { acceptance: previous.acceptance } : {}),
    ...(previous.milestones ? { milestones: previous.milestones } : {}),
    ...(previous.allowedSkillIds !== undefined ? { allowedSkillIds: previous.allowedSkillIds } : {}),
    ...(previous.skillVersionPins !== undefined ? { skillVersionPins: previous.skillVersionPins } : {}),
    ...(previous.skillVersionPinStatus ? { skillVersionPinStatus: previous.skillVersionPinStatus } : {}),
    preserveSkillVersionPins: true,
    ...(previous.localCli ? { localCli: previous.localCli } : {}),
    ...(previous.profileId ? { profileId: previous.profileId } : {}),
    ...(previous.abilityAssetIds ? { abilityAssetIds: previous.abilityAssetIds } : {}),
    ...(previous.workingDir ? { workingDir: previous.workingDir } : {}),
    retryOfTaskId: previous.taskId,
    ...(previous.coordinationId ? { coordinationId: previous.coordinationId } : {}),
    ...(previous.parentTaskId ? { parentTaskId: previous.parentTaskId } : {}),
    ...(previous.coordinationDepth !== undefined ? { coordinationDepth: previous.coordinationDepth } : {}),
  })).task;
}
