// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import type { TaskReviewReason } from '../../../shared/task-review';
import { nowIso } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { cogseedResultDeliveryLeaseFile } from './paths';
import { acquireCogSeedResultDeliveryLease } from './result-delivery-lease';
import { TASK_UNCHANGED, updateCogSeedTask } from './task-store';
import type { CogSeedTaskRecord } from './types';

export type ReviewOutcome = 'applied' | 'duplicate' | 'conflict';

function isRunRoot(task: CogSeedTaskRecord) {
  // A bound personal BOT and its observed turn both have actor kind "agent".
  // Only the observed turn has parent/turn links.
  return task.executionKind === 'group-chat' && task.groupChatRunId && task.conversationId
    && !task.parentTaskId && !task.groupChatTurnId;
}

// Legacy roots have a single reasonless flag. Read them without a migration,
// then persist the first versioned receipt on acknowledgement.
function reasonsOf(task: CogSeedTaskRecord): TaskReviewReason[] {
  return task.reviewReasons ?? (task.reviewStatus ? ['legacy'] : []);
}

export function reviewSummary(task: CogSeedTaskRecord) {
  if (task.status !== 'completed' || !task.reviewStatus || !isRunRoot(task)) return {};
  const reasons = reasonsOf(task);
  return {
    reviewStatus: task.reviewStatus,
    reviewVersion: task.reviewVersion ?? 1,
    reviewReason: reasons.at(-1),
    reviewReasons: reasons.slice(task.reviewStatus === 'acknowledged' ? task.reviewReceipt?.previousCount ?? 0 : task.reviewReceipt?.count ?? 0),
    canAcknowledgeReview: task.reviewStatus === 'waiting_confirmation' && !task.archivedAt,
  };
}

// Serialize local contenders and use a distinct lease identity for other
// desktop processes. Contention never permits a write from stale state.
async function mutateReview(userId: string, taskId: string,
  mutate: (task: CogSeedTaskRecord) => CogSeedTaskRecord | typeof TASK_UNCHANGED) {
  const key = 'cogseed-exec-review-' + createHash('sha256').update(taskId).digest('hex');
  return fileEditLock(cogseedResultDeliveryLeaseFile(userId, key)).runExclusive(async () => {
    const lease = await acquireCogSeedResultDeliveryLease(userId, key);
    if (!lease) return false;
    try {
      await updateCogSeedTask(userId, taskId, async current => {
        await lease.assertOwned();
        return mutate(current);
      });
      return true;
    } finally {
      await lease.release();
    }
  });
}

/** A root may receive several distinct host findings. Keep the bounded set
 * across acknowledgements so a delayed finish replay cannot resurrect one. */
export async function recordGroupChatReview(userId: string, cid: string, runId: string, rootTaskId: string,
  reason: TaskReviewReason = 'legacy') {
  const saved = await mutateReview(userId, rootTaskId, current => {
    if (current.ownerId !== userId || current.conversationId !== cid || current.groupChatRunId !== runId
      || !isRunRoot(current)) throw new Error('Task review scope changed');
    const reasons = reasonsOf(current);
    if (reasons.includes(reason) || current.status === 'cancelled' || current.status === 'failed'
      || current.archivedAt) return TASK_UNCHANGED;
    return { ...current, reviewStatus: 'waiting_confirmation', reviewReasons: [...reasons, reason],
      reviewVersion: (current.reviewVersion ?? reasons.length) + 1, updatedAt: nowIso() };
  });
  if (!saved) throw new Error('Task review is busy');
}

export async function acknowledgeTaskReview(userId: string, taskId: string, version: number, requestId: string): Promise<ReviewOutcome> {
  let outcome: ReviewOutcome = 'conflict';
  await mutateReview(userId, taskId, current => {
    if (current.ownerId !== userId || !isRunRoot(current) || current.status !== 'completed'
      || current.archivedAt || !current.reviewStatus) return TASK_UNCHANGED;
    const receipt = current.reviewReceipt;
    if (receipt?.requestId === requestId) {
      if (current.reviewStatus === 'acknowledged' && current.reviewVersion === version + 1) outcome = 'duplicate';
      return TASK_UNCHANGED;
    }
    if (current.reviewStatus !== 'waiting_confirmation' || (current.reviewVersion ?? 1) !== version) return TASK_UNCHANGED;
    const reviewReasons = reasonsOf(current);
    const updatedAt = nowIso();
    outcome = 'applied';
    return { ...current, reviewStatus: 'acknowledged', reviewReasons, reviewVersion: version + 1, updatedAt,
      reviewReceipt: { requestId, acknowledgedAt: updatedAt, previousCount: receipt?.count ?? 0, count: reviewReasons.length } };
  });
  return outcome;
}
