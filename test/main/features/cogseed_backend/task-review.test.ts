// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const uid = 'review-owner';
const cid = 'review-conversation';
const runId = 'run-review';
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cogseed-review-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { recordGroupChatReview } = await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge');
  const { createCogSeedIpcService } = await import('../../../../src/main/features/cogseed_backend/ipc-service');
  const service = createCogSeedIpcService({ isConversationAvailable: async () => true, countConversationAgents: async () => 1 });
  const { task: { taskId } } = await store.createCogSeedTask(uid, {
    task: 'Synthetic review', requestId: 'req-review-root', executionKind: 'group-chat',
    conversationId: cid, groupChatRunId: runId,
  });
  const action = { taskId, action: 'acknowledge-review', reviewVersion: 1, requestId: 'req-first' };
  return { store, recordGroupChatReview, service, taskId, action };
}

it('serializes competing readers, preserves the receipt on replay, and reopens only for new findings', async () => {
  const { store, recordGroupChatReview, service, taskId, action } = await fixture();
  const record = (reason: 'incomplete_output' | 'missing_evidence') => recordGroupChatReview(uid, cid, runId, taskId, reason);
  await record('incomplete_output');
  await store.updateCogSeedTask(uid, taskId, row => ({ ...row, status: 'completed', resultDeliveryState: 'pending-recovery' }));
  expect(await service.read(uid, { taskId })).toMatchObject({ reviewReason: 'incomplete_output', reviewVersion: 1 });
  await expect(service.action(uid, { ...action, reviewVersion: '1' })).rejects.toThrow(/reviewVersion/);
  await expect(service.action(uid, { ...action, requestId: undefined })).rejects.toThrow(/requestId/);
  const clients = [action, { ...action, requestId: 'req-second' }];
  const results = await Promise.all(clients.map(request => service.action(uid, request)));
  expect(results.map(result => result.reviewOutcome).sort()).toEqual(['applied', 'conflict']);
  const winner = clients[results.findIndex(result => result.reviewOutcome === 'applied')];
  const receipt = await store.readCogSeedTask(uid, taskId);
  expect(receipt).toMatchObject({ reviewStatus: 'acknowledged', reviewVersion: 2, status: 'completed',
    resultDeliveryState: 'pending-recovery', reviewReceipt: { requestId: winner.requestId } });
  expect(receipt?.archivedAt).toBeUndefined();
  vi.resetModules();
  const restarted = await fixture();
  expect(restarted.taskId).toBe(taskId);
  await restarted.recordGroupChatReview(uid, cid, runId, taskId, 'incomplete_output');
  const replay = await restarted.service.action(uid, winner);
  expect(replay.reviewOutcome).toBe('duplicate');
  expect(replay.task).not.toHaveProperty('reviewReceipt');
  expect(await restarted.store.readCogSeedTask(uid, taskId)).toEqual(receipt);
  await record('missing_evidence');
  const stale = await service.action(uid, winner);
  expect(stale.reviewOutcome).toBe('conflict');
  expect(stale.task).toMatchObject({ reviewStatus: 'waiting_confirmation', reviewVersion: 3, reviewReasons: ['missing_evidence'] });
  expect((await service.action(uid, { ...action, requestId: 'req-fresh', reviewVersion: 3 })).reviewOutcome).toBe('applied');
  await record('incomplete_output');
  expect(await service.read(uid, { taskId })).toMatchObject({ reviewStatus: 'acknowledged', reviewVersion: 4 });
});

it('keeps form waits and archives intact and supports legacy roots without inventing a reason', async () => {
  const { store, service, taskId, action } = await fixture();
  await store.updateCogSeedTask(uid, taskId, row => ({ ...row, status: 'waiting_user', reviewStatus: 'waiting_confirmation' }));
  expect((await service.action(uid, action)).reviewOutcome).toBe('conflict');
  expect((await store.readCogSeedTask(uid, taskId))?.status).toBe('waiting_user');
  await store.updateCogSeedTask(uid, taskId, row => ({ ...row, status: 'completed' }));
  expect(await service.read(uid, { taskId })).toMatchObject({ reviewVersion: 1, reviewReason: 'legacy' });
  await store.updateCogSeedTask(uid, taskId, row => ({ ...row, archivedAt: row.updatedAt }));
  expect((await service.action(uid, action)).reviewOutcome).toBe('conflict');
  expect(await store.readCogSeedTask(uid, taskId)).toMatchObject({ reviewStatus: 'waiting_confirmation' });
});
