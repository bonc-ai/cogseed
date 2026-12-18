// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import type { TaskReviewReason } from '../../../shared/task-review';

export function outputReviewReason(error?: string) {
  return error === 'E_OUTPUT_UNVERIFIED' ? 'unverified_output' : 'incomplete_output';
}

/** Keep the original root and failed projections until terminal delivery.
 * A successful retry of one reason does not suppress later distinct findings. */
export function createTurnReview(userId: string, cid: string, runId?: string, rootTaskId?: string) {
  const pending = new Set<TaskReviewReason>();
  const recorded = new Set<TaskReviewReason>();
  async function requireReview(reason: TaskReviewReason) {
    if (!runId || !rootTaskId || recorded.has(reason)) return;
    pending.add(reason);
    const { recordGroupChatReview } = await import('../cogseed_backend/task-review');
    await recordGroupChatReview(userId, cid, runId, rootTaskId, reason);
    recorded.add(reason);
    pending.delete(reason);
  }
  return {
    requireReview,
    async finish(outputError?: string) {
      if (outputError) pending.add(outputReviewReason(outputError));
      for (const reason of pending) await requireReview(reason);
    },
  };
}
