// SPDX-FileCopyrightText: 2025 AI Agent Board Contributors
// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import type { CogSeedTaskRecord, CogSeedTaskStatus } from './types';

export type RendererTaskStatus = CogSeedTaskStatus | 'awaiting_reconciliation';
export interface TaskProjectionContext {
  counts: ReadonlyMap<string, number>;
  awaiting: ReadonlySet<string>;
  runTitles?: ReadonlyMap<string, string>;
}

const GENERIC_GROUP_TASK_TITLES = new Set([
  'Conversation task',
  'Agent conversation',
  'Group Chat run',
  'CogSeed task',
  'Local CLI task',
  'Commander turn',
  'Agent turn',
  'Worker turn',
]);

export function runTitleKey(conversationId: string, runId: string): string {
  return `${conversationId}\u0000${runId}`;
}

export async function groupTaskUncertain(userId: string, task: CogSeedTaskRecord): Promise<boolean> {
  if (task.executionKind !== 'group-chat' || !task.conversationId) return false;
  if (task.errorCode === 'p3394_execution_uncertain') return true;
  if (!task.groupChatRunId) return false;
  const { hasRunExecutionUncertainty, readRun } = await import('../group_chat/run_store');
  return hasRunExecutionUncertainty(await readRun(userId, task.conversationId, task.groupChatRunId));
}

/** One request-local read per conversation run, shared by uncertainty check and
 *  read-time display title projection without copying chat text into task-store. */
export async function readTaskProjectionContext(userId: string, tasks: CogSeedTaskRecord[],
  countAgents: (uid: string, cid: string) => Promise<number | null>): Promise<TaskProjectionContext> {
  const counts = new Map<string, number>();
  const awaiting = new Set<string>();
  const runTitles = new Map<string, string>();
  const ids = new Set(tasks.flatMap(task => task.conversationId ? [task.conversationId] : []));
  await Promise.all([...ids].map(async cid => {
    const count = await countAgents(userId, cid).catch(() => null);
    if (count !== null) counts.set(cid, Math.max(0, count));
  }));

  const runKeys = new Map<string, { cid: string; runId: string }>();
  for (const task of tasks) {
    if (task.executionKind !== 'group-chat' || !task.conversationId || !task.groupChatRunId) continue;
    const needsUncertainty = task.status === 'failed' && task.errorCode !== 'p3394_execution_uncertain';
    const rawTitle = task.task?.trim() ?? '';
    const needsTitle = !rawTitle || GENERIC_GROUP_TASK_TITLES.has(rawTitle);
    if (!needsUncertainty && !needsTitle) continue;
    const key = runTitleKey(task.conversationId, task.groupChatRunId);
    if (!runKeys.has(key)) runKeys.set(key, { cid: task.conversationId, runId: task.groupChatRunId });
  }

  const runRecords = new Map<string, Awaited<ReturnType<typeof import('../group_chat/run_store').readRun>>>();
  if (runKeys.size > 0) {
    const { hasRunExecutionUncertainty, readRun } = await import('../group_chat/run_store');
    await Promise.all([...runKeys.entries()].map(async ([key, { cid, runId }]) => {
      const run = await readRun(userId, cid, runId).catch(() => null);
      runRecords.set(key, run);
      const submitted = run?.input_snapshot?.submitted_text?.trim();
      if (submitted) runTitles.set(key, submitted);
    }));
    for (const task of tasks) {
      if (task.executionKind !== 'group-chat' || task.status !== 'failed') continue;
      if (task.errorCode === 'p3394_execution_uncertain') {
        awaiting.add(task.taskId);
        continue;
      }
      if (!task.conversationId || !task.groupChatRunId) continue;
      const run = runRecords.get(runTitleKey(task.conversationId, task.groupChatRunId));
      if (hasRunExecutionUncertainty(run ?? null)) awaiting.add(task.taskId);
    }
  } else {
    for (const task of tasks) {
      if (task.executionKind === 'group-chat' && task.status === 'failed' && task.errorCode === 'p3394_execution_uncertain') {
        awaiting.add(task.taskId);
      }
    }
  }
  return { counts, awaiting, runTitles };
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
    else if (task.status === 'awaiting_reconciliation' || task.status === 'background' || task.status === 'waiting_user' || task.status === 'recoverable') progress.attention += 1;
    else progress.active += 1;
  }
  return progress;
}
