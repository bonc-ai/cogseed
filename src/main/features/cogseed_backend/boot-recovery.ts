// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';
import { recoverCogSeedTasks, type CogSeedRecoveryReport } from './recovery';
import { reconcileCogSeedPendingResult } from './result-delivery-reconciler';
import { cogseedResultDeliveryStore } from './result-delivery-store';
import { closeStaleRunActorsAtBoot } from '../group_chat/run_recovery';
import {
  ensureCogSeedTaskCreationArtifacts,
  ensureCogSeedTaskLifecycleArtifact,
  listCogSeedTasks,
} from './task-store';

const log = createLogger('cogseed-backend:boot-recovery');

export interface CogSeedBootRecoveryReport extends CogSeedRecoveryReport {
  retainedResultsRecovered: number;
  retainedResultsPending: number;
  retainedResultsQuarantined: number;
  /** Run actors left `pending` by a previous process and closed at boot. */
  closedRunActors: number;
}

/**
 * Reconcile work left by the previous main-process instance before the first
 * BrowserWindow is created. Each Outbox entry is an independent recovery unit:
 * malformed data, binding conflicts, and quarantine failures never abort the
 * remaining entries.
 */
export async function recoverCogSeedTasksAtBoot(userId: string): Promise<CogSeedBootRecoveryReport> {
  const tasks = await listCogSeedTasks(userId);
  for (const task of tasks) {
    await ensureCogSeedTaskCreationArtifacts(userId, task);
  }

  let retainedResultsRecovered = 0;
  let retainedResultsPending = 0;
  let retainedResultsQuarantined = 0;
  const pendingFiles = await cogseedResultDeliveryStore.listPendingFiles(userId);
  for (const pendingFile of pendingFiles) {
    try {
      const outcome = await reconcileCogSeedPendingResult(userId, pendingFile, {
        allowInactiveExecutionRecovery: true,
        isExecutionActive: () => false,
        // Boot-time recovery has no interactive latency to protect: give the
        // group-chat projection a generous budget (default is 1s, which CI and
        // first-boot cold starts can exceed → false "pending" until next boot).
        projectionTimeoutMs: 5_000,
      });
      if (outcome.status === 'delivered' || outcome.status === 'cleaned') retainedResultsRecovered += 1;
      else if (outcome.status === 'quarantined') retainedResultsQuarantined += 1;
      else if (outcome.status === 'pending' || outcome.status === 'lease-busy') retainedResultsPending += 1;
    } catch (error) {
      retainedResultsPending += 1;
      log.warn('CogSeed boot retained-result recovery isolated one failure', {
        error: logErrorRef(error),
      });
    }
  }

  await (await import('./direct-native-form')).recoverDirectNativeFormWaits(userId);
  for (const task of await listCogSeedTasks(userId)) {
    // A direct form's queued slot belongs to its confirmed-source repair.
    // A generic empty event would destroy its continuation receipt identity.
    if (task.status === 'queued' && task.nativeFormWait?.closedByRequestId) continue;
    if (await nativeFormOwnsTerminalArtifact(userId, task)) continue;
    await ensureCogSeedTaskLifecycleArtifact(userId, task.taskId);
  }
  const {readOriginalBackgroundProtection,retainExpiredOriginalBackgrounds}=await import('../p3394_bridge/background-recovery');
  await retainExpiredOriginalBackgrounds(userId);
  const taskRecovery = await recoverCogSeedTasks(userId, { activeTaskIds: [],isTaskActive:async task=>{
    if (task.status === 'queued' && task.nativeFormWait?.closedByRequestId) {
      const w = task.nativeFormWait;
      const event = await (await import('./event-store')).findCogSeedTaskEvent(userId, task.taskId,
        e => e.type === 'task.queued' && e.sessionId === task.sessionId && e.agentId === task.agentId
          && e.conversationId === task.conversationId && e.runId === task.groupChatRunId
          && e.payload.nativeFormMessageId === w.messageId && e.payload.continuationRequestId === w.closedByRequestId);
      if (!event) return true; // Hold uncertainty; no model is started at boot.
    }
    if(!task.conversationId||!task.groupChatRunId)return false;
    const proof=await readOriginalBackgroundProtection(userId,task.conversationId,task.groupChatRunId);
    proof.isCurrent();return proof.taskIds.includes(task.taskId);
  } });

  // Card/worker side of the same story: a run actor left `pending` by a previous
  // process has no live worker behind it, so the card would read as "running"
  // forever. Closing it here is what makes the UI honest after a crash or a
  // killed turn (task state alone could not tell the user that).
  const runActorRecovery = await closeStaleRunActorsAtBoot(userId,async(cid,runId,actorId)=>{
    const proof=await readOriginalBackgroundProtection(userId,cid,runId);proof.isCurrent();return proof.actorIds.includes(actorId);
  });

  const { reconcileProductionFormationCapture } = await import('../kstar/formation-recovery');
  for (const task of await listCogSeedTasks(userId)) {
    await reconcileProductionFormationCapture(userId, task.taskId);
  }

  log.info('CogSeed retained-result boot recovery completed', {
    recovered: retainedResultsRecovered,
    pending: retainedResultsPending,
    quarantined: retainedResultsQuarantined,
    closedRunActors: runActorRecovery.closedActors,
  });
  return {
    ...taskRecovery,
    retainedResultsRecovered,
    retainedResultsPending,
    retainedResultsQuarantined,
    closedRunActors: runActorRecovery.closedActors,
  };
}


/** Classification only: never authorize a native result or write its event at
 * boot. Its explicit owning entry must repair/read back source+formRequestId.
 * Do not condition deferral on current access: a revoked form still owns this
 * event slot and a generic {} repair would poison a later authorized retry.
 * Ordinary and external tasks retain the existing generic boot path. */
async function nativeFormOwnsTerminalArtifact(
  userId: string, task: import('./types').CogSeedTaskRecord,
): Promise<boolean> {
  if (task.ownerId !== userId || task.executionKind !== 'group-chat'
    || !task.conversationId || !task.groupChatRunId || !['completed','failed'].includes(task.status)) return false;
  const run = await (await import('../group_chat/run_store')).readRun(userId, task.conversationId, task.groupChatRunId);
  if (!run?.input_snapshot.personal_bot_owner_id) return false;
  return !!run.execution_ledger?.executions.some(({kind,owner,nativeForm}) => kind === 'native' && !!nativeForm?.admission
    && owner.uid === userId && owner.cid === task.conversationId && owner.runId === task.groupChatRunId
    && owner.observedTaskId === task.taskId && owner.rootTaskId === task.parentTaskId && owner.actorId === task.agentId
    && owner.sourceMessageId === task.groupChatSourceMessageId && nativeForm.admission.turnId === task.groupChatTurnId
    && owner.workflowRunId === task.groupChatWorkflowRunId && owner.workflowStepId === task.groupChatWorkflowStepId);
}
