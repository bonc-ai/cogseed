// SPDX-FileCopyrightText: 2025 AI Agent Board Contributors
// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import type { CogSeedTaskRecord, CogSeedTaskStatus } from './types';

export type RendererTaskStatus = CogSeedTaskStatus | 'awaiting_reconciliation';
export interface TaskProjectionContext {
  counts: ReadonlyMap<string, number>;
  awaiting: ReadonlySet<string>;
}

export async function groupTaskUncertain(userId: string, task: CogSeedTaskRecord): Promise<boolean> {
  if (task.executionKind !== 'group-chat' || !task.conversationId) return false;
  if (task.errorCode === 'p3394_execution_uncertain') return true;
  if (!task.groupChatRunId) return false;
  const { hasRunExecutionUncertainty, readRun } = await import('../group_chat/run_store');
  return hasRunExecutionUncertainty(await readRun(userId, task.conversationId, task.groupChatRunId));
}

/** One request-local read per original failed run, shared by parent and children. */
export async function readTaskProjectionContext(userId: string, tasks: CogSeedTaskRecord[],
  countAgents: (uid: string, cid: string) => Promise<number | null>): Promise<TaskProjectionContext> {
  const counts = new Map<string, number>();
  const awaiting = new Set<string>();
  const runs = new Map<string, boolean>();
  const ids = new Set(tasks.flatMap(task => task.conversationId ? [task.conversationId] : []));
  await Promise.all([...ids].map(async cid => {
    const count = await countAgents(userId, cid).catch(() => null);
    if (count !== null) counts.set(cid, Math.max(0, count));
  }));
  for (const task of tasks) {
    if (task.executionKind !== 'group-chat' || task.status !== 'failed') continue;
    const key = JSON.stringify([task.conversationId, task.groupChatRunId ?? task.taskId]);
    if (!runs.has(key)) runs.set(key, await groupTaskUncertain(userId, task));
    if (runs.get(key) || task.errorCode === 'p3394_execution_uncertain') awaiting.add(task.taskId);
  }
  return { counts, awaiting };
}


export interface CogSeedBoardGroupProgress {
  total: number;
  completed: number;
  failed: number;
  active: number;
  attention: number;
}

/** Adapted from AI Agent Board's group status counter for CogSeed task states. */
export function computeCogSeedBoardGroupProgress(tasks: readonly { status: RendererTaskStatus }[]): CogSeedBoardGroupProgress {
  const progress: CogSeedBoardGroupProgress = {
    total: tasks.length,
    completed: 0,
    failed: 0,
    active: 0,
    attention: 0,
  };
  for (const task of tasks) {
    if (task.status === 'completed') progress.completed += 1;
    else if (task.status === 'failed' || task.status === 'cancelled') progress.failed += 1;
    else if (task.status === 'awaiting_reconciliation' || task.status === 'waiting_user' || task.status === 'recoverable') progress.attention += 1;
    else progress.active += 1;
  }
  return progress;
}
