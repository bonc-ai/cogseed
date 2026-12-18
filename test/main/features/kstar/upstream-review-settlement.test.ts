/** PR339 integration contracts only; no live model, approval, or reuse claim. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
let root: string, previous: string | undefined;
beforeEach(() => {
  vi.resetModules(); previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-review-settlement-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
it('upstream skip preserves inferred conclusion, attribution, scores and reusable lesson', async () => {
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const uid = 'review-settlement-user', episodeId = 'settlement-episode';
  const original = { schemaVersion: 1 as const, ownerId: uid, id: `ksr-${episodeId}`, episodeId,
    deltaR: 'unknown' as const, deltaA: 'unknown' as const, outcome: 'met_expected' as const,
    attribution: 'execution_gap' as const, reason: 'Synthetic original conclusion.', confidence: 0.9,
    lesson: 'Independently verify the original total against its component totals.',
    reviewState: 'inferred' as const, reviewStatus: 'pending' as const, needsConfirmation: false,
    evidenceRefs: [], createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' };
  await reviews.saveKstarReviewRecord(uid, original);
  const result = await reviews.settleKstarReviewForSystem(uid, (await reviews.readKstarReview(uid, episodeId))!);
  expect(result.action).toBe('skip');
  expect(await reviews.readKstarReview(uid, episodeId)).toMatchObject({ reviewStatus: 'skipped',
    needsConfirmation: false, deltaR: original.deltaR, deltaA: original.deltaA,
    outcome: original.outcome, attribution: original.attribution, confidence: original.confidence, lesson: original.lesson });
});
it('upstream waiting input preserves factual episode membership without a final review or extraction', async () => {
  const uid = 'waiting-settlement-user', cid = 'waiting-settlement-conversation';
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const task = store.createKstarTaskRecord(uid, { conversationId: cid, title: 'Waiting choice' });
  const requirement = store.createKstarRequirementRecord(uid, { taskId: task.id, conversationId: cid,
    userMessageIds: ['waiting-source'], title: 'Waiting choice', goalText: 'Wait for the user choice' });
  await store.replaceKstarTask(uid, { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
  await store.replaceKstarRequirement(uid, requirement);
  const infer = vi.fn(async (_uid: string, episode: any) => ({ review: { expectedResult: episode.t.userGoal,
    actualResult: 'Waiting for user input', deltaR: 'unknown' as const, deltaA: 'unknown' as const,
    outcome: 'unclear' as const, attribution: 'unclear' as const, reason: 'No final outcome', confidence: 0,
    evidenceRefs: episode.evidenceRefs }, reviewState: 'unknown' as const,
    inferenceMethod: 'deterministic' as const, needsConfirmation: false }));
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const result = await closure.captureGroupKstarClosure({ userId: uid, runId: 'waiting-run',
    conversationId: cid, status: 'waiting_input', taskId: task.id, requirementId: requirement.id,
    startedAtMs: Date.parse('2026-12-03T00:00:00.000Z'), finishedAtMs: Date.parse('2026-12-03T00:01:00.000Z'),
    messages: [{ id: 'waiting-source', from: 'user', text: 'Wait for the user choice', ts: '2026-12-03T00:00:01.000Z' }],
    createdAt: '2026-12-03T00:02:00.000Z', inferReview: infer });
  expect(result.episode.r.status).toBe('waiting_input');
  expect((await store.readKstarRequirement(uid, requirement.id))?.episodeIds).toContain(result.episode.id);
  expect(infer).not.toHaveBeenCalled();
  expect(result.review).toBeUndefined(); expect(result.extractionRun).toBeUndefined();
  expect(await (await import('../../../../src/main/features/kstar/review-service')).readKstarReview(uid, result.episode.id)).toBeNull();
});
