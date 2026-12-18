// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

/** A local write-ahead receipt for one terminal root. No source paths or
 * file bytes leave their owner. A missing completion remains unconfirmed
 * across restarts. Only an explicit, revision-bound user action may retry. */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { readJson, writeJson, nowIso } from '../storage';
import { fileEditLock } from '../util/locks';
import { createReadInputProof } from '../util/read-input-proof';
import { publishDashboardChange } from './cogseed_backend/event-store';
import { cogseedTaskArchiveReceiptFile, cogseedTaskFile } from './cogseed_backend/paths';
import { acquireCogSeedResultDeliveryLease } from './cogseed_backend/result-delivery-lease';
import { readCogSeedTask } from './cogseed_backend/task-store';
import type { CogSeedTaskRecord } from './cogseed_backend/types';
import type { TaskAutoArchiveInput, TaskAutoArchiveResult } from './kb_task_auto_archive';
import { captureSessionAccountGuard } from './session-account';

export type ArchiveStatus = { state: 'unconfirmed' | 'archived' | 'failed'; revision: number };
type Receipt = ArchiveStatus & {
  schemaVersion: 1;
  identity: string;
  runId: string;
  anchorMessageId?: string;
  finishedMessageId?: string;
  slug?: string;
  fingerprint?: string;
  reason?: 'source_unavailable';
};

function eligible(userId: string, task: CogSeedTaskRecord) {
  return task?.ownerId === userId && !task.parentTaskId && !task.groupChatTurnId && !task.archivedAt
    && task.status === 'completed' && task.executionKind === 'group-chat' && task.groupChatRunId && task.conversationId;
}

function identity(task: CogSeedTaskRecord) {
  return createHash('sha256').update(JSON.stringify([task.ownerId, task.taskId, task.requestId, task.sessionId,
    task.conversationId, task.groupChatRunId, task.groupChatSourceMessageId, task.agentId])).digest('hex');
}

async function readReceipt(userId: string, task: CogSeedTaskRecord): Promise<Receipt | undefined> {
  if (!eligible(userId, task)) return;
  const file = cogseedTaskArchiveReceiptFile(userId, task.taskId);
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('invalid archive receipt');
  const row = await readJson<Receipt>(file, { strict: true });
  if (row.schemaVersion !== 1 || row.identity !== identity(task) || !Number.isSafeInteger(row.revision)
    || row.runId !== task.groupChatRunId || !['unconfirmed', 'archived', 'failed'].includes(row.state)
    || (row.reason === 'source_unavailable'
      ? row.revision !== 0 || row.state !== 'unconfirmed'
      : row.reason !== undefined || row.revision < 1 || !row.slug || !/^[a-f0-9]{64}$/.test(row.fingerprint ?? ''))) {
    throw new Error('invalid archive receipt');
  }
  return row;
}

export async function archiveSummary(userId: string, task: CogSeedTaskRecord): Promise<{ libraryArchive?: ArchiveStatus }> {
  try {
    const row = await readReceipt(userId, task);
    return row ? { libraryArchive: { state: row.state, revision: row.revision } } : {};
  } catch {
    // An unreadable receipt must neither disable the task page nor enable a retry.
    return { libraryArchive: { state: 'unconfirmed', revision: 0 } };
  }
}

export interface MissingArchiveSource {
  ledger: string;
  unavailable: true;
  assertCurrent(): void;
}

export interface ArchiveBatch {
  ledger: string;
  slug: string;
  fingerprint: string;
  assertCurrent(): void;
  publish(assertCurrent: () => void): Promise<TaskAutoArchiveResult>;
}

export async function archiveWithReceipt(
  userId: string, taskId: string, request: TaskAutoArchiveInput | { revision: number },
  prepare: (input: TaskAutoArchiveInput, slug?: string) => Promise<ArchiveBatch | MissingArchiveSource | null>,
): Promise<TaskAutoArchiveResult | null> {
  const account = captureSessionAccountGuard(userId);
  const file = cogseedTaskArchiveReceiptFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    account();
    // A nonblocking acquisition that evicts a dead owner's stale lease
    // returns null. Re-enter once to claim the now-free slot. A live PID
    // always wins, even if its heartbeat was delayed.
    const acquire = () => acquireCogSeedResultDeliveryLease(userId, 'cogseed-exec-archive-' + taskId, { staleAfterMs: 100 });
    const lease = await acquire() ?? await acquire();
    if (!lease) throw new Error('archive busy');
    try {
      const proof = createReadInputProof();
      proof.file(cogseedTaskFile(userId, taskId));
      const task = await readCogSeedTask(userId, taskId);
      if (!task || task.taskId !== taskId || !eligible(userId, task)) throw new Error('archive root unavailable');
      const prior = await readReceipt(userId, task);
      const manual = 'revision' in request;
      if (prior && (!manual || prior.reason || prior.state === 'archived' || prior.revision !== request.revision)) return null;
      if (manual && !prior) throw new Error('archive receipt unavailable');
      const input: TaskAutoArchiveInput = manual ? {
        userId, conversationId: task.conversationId!, runId: prior!.runId, status: 'completed',
        anchorMessageId: prior!.anchorMessageId, finishedMessageId: prior!.finishedMessageId,
      } : request;
      if (input.userId !== userId || input.conversationId !== task.conversationId || input.runId !== task.groupChatRunId) {
        throw new Error('archive task mismatch');
      }
      const batch = await prepare(input, prior?.slug);
      if (!batch && !manual) return null;
      // Ordinary group chats use a terminal aggregate distinct from the
      // message ledger. Only the exact persisted user anchor joins them.
      // Personal form continuations reuse their ledger with a new anchor.
      if (!batch || (batch.ledger !== task.groupChatRunId
        && (!input.anchorMessageId || input.anchorMessageId !== task.groupChatSourceMessageId))) {
        throw new Error('archive source changed');
      }
      const assertCurrent = () => { account(); proof.assertCurrent(); batch.assertCurrent(); };
      const base = {
        schemaVersion: 1 as const, identity: identity(task), runId: input.runId,
        anchorMessageId: input.anchorMessageId, finishedMessageId: input.finishedMessageId,
      };
      const save = async (row: Receipt) => {
        await lease.assertOwned();
        await writeJson(file, row, () => { account(); return true; });
      };
      const notify = () => publishDashboardChange(userId, { taskId, sessionId: task.sessionId, createdAt: nowIso(), type: 'artifact' });
      assertCurrent();
      if ('unavailable' in batch) {
        // A declaration alone cannot authorize a future write. Leave the
        // original snapshot-bound receipt intact if a manual check failed.
        if (!prior) {
          await save({ ...base, state: 'unconfirmed', revision: 0, reason: 'source_unavailable' });
          notify();
        }
        throw new Error('archive source unavailable');
      }
      if (prior && prior.fingerprint !== batch.fingerprint) throw new Error('archive source changed');
      const pending: Receipt = { ...base, revision: (prior?.revision ?? 0) + 1, state: 'unconfirmed',
        slug: batch.slug, fingerprint: batch.fingerprint };
      await save(pending);
      await lease.assertOwned();
      assertCurrent();
      const result = await batch.publish(assertCurrent);
      const state = result.failed.length === 0 ? 'archived'
        : result.failed.some(item => item.error === 'archive_write_unconfirmed' || item.error === 'archive_scope_changed')
          ? 'unconfirmed' : 'failed';
      if (state !== 'unconfirmed') await save({ ...pending, state });
      notify();
      return result;
    } finally {
      await lease.release();
    }
  });
}
