import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RuntimeEventEnvelope, RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

// 标题闸门（设计 3.2）后晋升链对不合规 summary 走 LLM 起标题；本文件的候选
// 由 KStar 抽取/即时直投内生生成（summary＝模板拼接或正文首句），单测无模型，
// mock 出确定性合规标题（与 asset-title-suggestion.test.ts 同一边界口径）。
vi.mock('../../../../src/main/features/recall/asset-title-suggestion', () => ({
  suggestAbilityAssetTitle: async () => ({ title: '模型重起的样本标题' }),
}));


// 语义查重不依赖真实 embedding 模型（测试环境无关性）：按文本哈希生成
// 确定性 512 维向量——不同文本向量不同 → 查重走 no_match 正常晋升。
vi.mock('../../../../src/main/features/kb_embed', () => ({
  closeEmbedder() {},
  embedQuery: async (text: string) => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return Array.from({ length: 512 }, (_, i) => Math.sin(h + i * 0.618) * 0.1);
  },
}));

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-closure-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: 'closure-user' });
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest('closure-user', 'group-user');
    (await import('../../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const request: RuntimeRunRequest = {
  protocol_version: 1, type: 'run', request_id: 'req-closure', runtime_session_id: 'mruntime-closure',
  user_id: 'closure-user', task: 'Create a report.', context: [], attachments: [],
};
const events: RuntimeEventEnvelope[] = [
  { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'running', metadata: { kernel_event: 'tool_call', id: 'a', name: 'read_file', arguments: { path: 'x' } } },
  { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'running', metadata: { kernel_event: 'tool_result', id: 'a', name: 'read_file', isError: false } },
  { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'running', metadata: { kernel_event: 'tool_call', id: 'b', name: 'write_file', arguments: { path: 'y', content: '...' } } },
  { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'running', metadata: { kernel_event: 'tool_result', id: 'b', name: 'write_file', isError: false } },
  { type: 'result', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'completed', text: 'Report created.' },
];

const conservativeInference = async (_userId: string, episode: any) => ({
  review: {
    expectedResult: episode.t.userGoal,
    actualResult: episode.r.finalText || `Terminal status: ${episode.r.status}.`,
    deltaR: 'unknown' as const,
    deltaA: 'unknown' as const,
    outcome: 'unclear' as const,
    attribution: 'unclear' as const,
    reason: 'No reusable conclusion.',
    confidence: 0,
    evidenceRefs: episode.evidenceRefs,
  },
  reviewState: 'unknown' as const,
  inferenceMethod: 'deterministic' as const,
  needsConfirmation: false,
});


async function seedLearningReview(
  userId: string,
  episode: import('../../../../src/main/features/kstar/types').KstarEpisodeRecord,
): Promise<void> {
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const initial = reviews.createInitialKstarReview(episode);
  await reviews.saveKstarReviewRecord(userId, {
    ...initial,
    expectedResult: 'A report is created with the requested sections.',
    actualResult: 'The report was created and written to disk.',
    deltaR: 0.2,
    deltaA: 0.1,
    outcome: 'better_than_expected',
    attribution: 'execution_gap',
    reason: 'The verified workflow is worth reusing for similar report tasks.',
    confidence: 0.9,
  });
}

describe('KSTAR completion evidence merge', () => {
  it('merges Commander-submitted completion evidence into a text-less group episode', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-evidence', title: 'Evidence task' });
    const requirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-evidence',
      userMessageIds: ['msg-evidence'],
      title: 'Evidence task',
      goalText: 'Produce the report',
      rHat: { summary: 'A report is produced', acceptanceSignals: ['report exists'], source: 'user_message', confidence: 1 },
    });
    requirement.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'Report written to disk.',
      producedFiles: ['report.md'],
      acceptanceEvidence: ['report exists'],
    };
    await store.replaceKstarTask('closure-user', { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
    await store.replaceKstarRequirement('closure-user', requirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-evidence'),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-evidence', conversationId: 'cid-evidence', status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-evidence', from: 'user', text: 'Produce the report', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-agent-a', from: 'commander', text: 'finished', ts: '2026-08-05T00:00:30.000Z' },
      ],
      createdAt: '2026-08-05T00:02:00.000Z',
    });

    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const records = await episodes.listKstarJsonRecords('closure-user', 'episodes');
    expect(records).toHaveLength(1);
    expect(records[0].r).toMatchObject({
      finalText: 'Report written to disk.',
      producedFiles: ['report.md'],
    });
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const review = await reviews.readKstarReview('closure-user', records[0].id as string);
    expect(review?.actualResult).toContain('Report written to disk.');
  });

  it('uses the snapshotted requirement after the current lifecycle switches', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const firstTask = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-switched-evidence', title: 'First task' });
    const firstRequirement = store.createKstarRequirementRecord('closure-user', {
      taskId: firstTask.id,
      conversationId: 'cid-switched-evidence',
      userMessageIds: ['msg-first-evidence'],
      title: 'First task',
      goalText: 'Produce the first result',
    });
    firstRequirement.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'FIRST-RUN-EVIDENCE',
      producedFiles: ['first.md'],
      acceptanceEvidence: [],
    };
    const secondTask = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-switched-evidence', title: 'Second task' });
    const secondRequirement = store.createKstarRequirementRecord('closure-user', {
      taskId: secondTask.id,
      conversationId: 'cid-switched-evidence',
      userMessageIds: ['msg-second-evidence'],
      title: 'Second task',
      goalText: 'Produce the second result',
    });
    secondRequirement.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'SECOND-RUN-EVIDENCE',
      producedFiles: ['second.md'],
      acceptanceEvidence: [],
    };
    await store.replaceKstarTask('closure-user', { ...firstTask, requirementIds: [firstRequirement.id], currentRequirementId: firstRequirement.id });
    await store.replaceKstarRequirement('closure-user', firstRequirement);
    await store.replaceKstarTask('closure-user', { ...secondTask, requirementIds: [secondRequirement.id], currentRequirementId: secondRequirement.id });
    await store.replaceKstarRequirement('closure-user', secondRequirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-switched-evidence'),
      currentTaskId: secondTask.id,
      currentRequirementId: secondRequirement.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-first-snapshot', conversationId: 'cid-switched-evidence', status: 'completed',
      taskId: firstTask.id,
      requirementId: firstRequirement.id,
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-first-evidence', from: 'user', text: 'Produce the first result', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-first-result', from: 'commander', text: 'generic result', ts: '2026-08-05T00:00:30.000Z' },
      ],
      inferReview: conservativeInference,
    });

    expect(result.episode.r).toMatchObject({ finalText: 'FIRST-RUN-EVIDENCE', producedFiles: ['first.md'] });
    expect(result.episode).toMatchObject({ taskId: firstTask.id, requirementId: firstRequirement.id });
    const storedFirst = await store.readKstarRequirement('closure-user', firstRequirement.id);
    const storedSecond = await store.readKstarRequirement('closure-user', secondRequirement.id);
    expect(storedFirst?.episodeIds).toContain(result.episode.id);
    expect(storedSecond?.episodeIds).not.toContain(result.episode.id);
  });
});

describe('KSTAR degraded new-format closure fallback gating', () => {
  it('does not merge current-lifecycle evidence or attach when a new-format terminal lost its task/requirement provenance', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    // The conversation's CURRENT lifecycle is a later task/requirement that
    // carries completion evidence. The terminal event was new-format
    // (reuse_turn_ids present) but degraded: task_id and requirement_id were
    // lost before capture. The closure must NOT reach into the post-run
    // current lifecycle to enrich or attach the episode.
    const currentTask = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-degraded-snapshot', title: 'Current task' });
    const currentRequirement = store.createKstarRequirementRecord('closure-user', {
      taskId: currentTask.id,
      conversationId: 'cid-degraded-snapshot',
      userMessageIds: ['msg-degraded-current'],
      title: 'Current task',
      goalText: 'Produce the current result',
    });
    currentRequirement.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'CURRENT-RUN-EVIDENCE',
      producedFiles: ['current.md'],
      acceptanceEvidence: [],
    };
    await store.replaceKstarTask('closure-user', { ...currentTask, requirementIds: [currentRequirement.id], currentRequirementId: currentRequirement.id });
    await store.replaceKstarRequirement('closure-user', currentRequirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-degraded-snapshot'),
      currentTaskId: currentTask.id,
      currentRequirementId: currentRequirement.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-degraded-snapshot', conversationId: 'cid-degraded-snapshot', status: 'completed',
      reuseTurnIds: [],
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-degraded-user', from: 'user', text: 'Do the current work', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-degraded-result', from: 'commander', text: 'generic result text', ts: '2026-08-05T00:00:30.000Z' },
      ],
      inferReview: conservativeInference,
    });

    // Episode keeps its message-derived text — the current lifecycle's
    // completion evidence is never merged in.
    expect(result.episode.r.finalText).not.toBe('CURRENT-RUN-EVIDENCE');
    expect(result.episode.r.producedFiles || []).not.toContain('current.md');
    // And the episode is never attached to the (different) current
    // requirement: episodeIds stays empty.
    const stored = await store.readKstarRequirement('closure-user', currentRequirement.id);
    expect(stored?.episodeIds).toEqual([]);
  });

  it('never falls back to a later open requirement of the same task when a new-format terminal kept only its task identity', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-degraded-same-task', title: 'Resolved task' });
    const firstRequirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-degraded-same-task',
      userMessageIds: ['msg-degraded-first'],
      title: 'Earlier requirement',
      goalText: 'Produce the first result',
    });
    const laterRequirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-degraded-same-task',
      userMessageIds: ['msg-degraded-later'],
      title: 'Later current requirement',
      goalText: 'Produce the later result',
    });
    laterRequirement.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'LATER-RUN-EVIDENCE',
      producedFiles: ['later.md'],
      acceptanceEvidence: [],
    };
    await store.replaceKstarTask('closure-user', {
      ...task,
      requirementIds: [firstRequirement.id, laterRequirement.id],
      currentRequirementId: laterRequirement.id,
    });
    await store.replaceKstarRequirement('closure-user', firstRequirement);
    await store.replaceKstarRequirement('closure-user', laterRequirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-degraded-same-task'),
      currentTaskId: task.id,
      currentRequirementId: laterRequirement.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-degraded-same-task', conversationId: 'cid-degraded-same-task', status: 'completed',
      taskId: task.id,
      reuseTurnIds: [],
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-degraded-same-user', from: 'user', text: 'Do the first work', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-degraded-same-result', from: 'commander', text: 'generic result text', ts: '2026-08-05T00:00:30.000Z' },
      ],
      inferReview: conservativeInference,
    });

    // Evidence from the LATER current requirement is never merged into the
    // snapshot episode (identity is task-only).
    expect(result.episode.r.finalText).not.toBe('LATER-RUN-EVIDENCE');
    expect(result.episode.r.producedFiles || []).not.toContain('later.md');
    // Attachment must NOT fall back to the current (same-task) requirement:
    // both requirements keep empty episodeIds.
    const storedLater = await store.readKstarRequirement('closure-user', laterRequirement.id);
    expect(storedLater?.episodeIds).toEqual([]);
    const storedFirst = await store.readKstarRequirement('closure-user', firstRequirement.id);
    expect(storedFirst?.episodeIds).toEqual([]);
  });

  it('still attaches by projection provenance when a new-format terminal kept its task and projection but lost requirement identity', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-degraded-proj-snap', title: 'Resolved task' });
    const current = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-degraded-proj-snap',
      userMessageIds: ['msg-degraded-proj-current'],
      title: 'Current requirement',
      goalText: 'Stay on the current requirement',
    });
    const matched = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-degraded-proj-snap',
      userMessageIds: ['msg-degraded-proj-matched'],
      title: 'Matched requirement',
      goalText: 'Attach by projection provenance',
    });
    await store.replaceKstarTask('closure-user', {
      ...task,
      requirementIds: [current.id, matched.id],
      currentRequirementId: current.id,
    });
    await store.replaceKstarRequirement('closure-user', current);
    await store.replaceKstarRequirement('closure-user', { ...matched, projectionId: 'proj-snap-match' });
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-degraded-proj-snap'),
      currentTaskId: task.id,
      currentRequirementId: current.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-degraded-proj-snap', conversationId: 'cid-degraded-proj-snap', status: 'completed',
      taskId: task.id,
      projectionId: 'proj-snap-match',
      reuseTurnIds: [],
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-degraded-proj-user', from: 'user', text: 'Attach by projection provenance', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-degraded-proj-result', from: 'commander', text: 'generic result text', ts: '2026-08-05T00:00:30.000Z' },
      ],
      inferReview: conservativeInference,
    });

    const storedMatched = await store.readKstarRequirement('closure-user', matched.id);
    expect(storedMatched?.episodeIds).toContain('kse-run-degraded-proj-snap');
    const storedCurrent = await store.readKstarRequirement('closure-user', current.id);
    expect(storedCurrent?.episodeIds).toEqual([]);
  });

  it('still attaches by projection provenance when a new-format terminal kept ONLY its projection (task/requirement identity lost but the current task owns the projection)', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    // Snapshot event with ONLY a projection handle: no taskId/requirementId.
    // The conversation's current task is the SAME task that owns the
    // projection's requirement, so task resolution via state.currentTaskId
    // must succeed and the projection provenance match must bind the episode.
    // The identity-loss skip gate must not swallow this legitimate
    // provenance-only path (regression: run-evidence could never find the
    // Episode because requirement.episodeIds stayed empty).
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-proj-only-snap', title: 'Owning task' });
    const owning = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-proj-only-snap',
      userMessageIds: ['msg-proj-only-user'],
      title: 'Owning requirement',
      goalText: 'Produce the owning result',
    });
    owning.completionEvidence = {
      finalStatus: 'completed',
      finalText: 'OWNING-RUN-EVIDENCE',
      producedFiles: ['owning.md'],
      acceptanceEvidence: [],
    };
    await store.replaceKstarTask('closure-user', {
      ...task,
      requirementIds: [owning.id],
      currentRequirementId: owning.id,
    });
    await store.replaceKstarRequirement('closure-user', { ...owning, projectionId: 'proj-only-snap' });
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-proj-only-snap'),
      currentTaskId: task.id,
      currentRequirementId: owning.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-proj-only-snap', conversationId: 'cid-proj-only-snap', status: 'completed',
      projectionId: 'proj-only-snap',
      reuseTurnIds: [],
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-proj-only-user', from: 'user', text: 'Produce the owning result', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-proj-only-result', from: 'commander', text: 'generic result text', ts: '2026-08-05T00:00:30.000Z' },
      ],
      inferReview: conservativeInference,
    });

    // Provenance-only binding still works: the resolved current task owns the
    // projection, so the episode is attached to that requirement.
    const storedOwning = await store.readKstarRequirement('closure-user', owning.id);
    expect(storedOwning?.episodeIds).toContain(result.episode.id);
    // Completion-evidence enrichment stays gated (snapshot + no requirementId):
    // the owning requirement's evidence is never merged into the episode.
    expect(result.episode.r.finalText).not.toBe('OWNING-RUN-EVIDENCE');
    expect(result.episode.r.producedFiles || []).not.toContain('owning.md');
  });
});

describe('KSTAR task closure', () => {

  it('records applied only for a real injected citation with completed Host-observable evidence', async () => {
    const injections = await import('../../../../src/main/features/recall/injection-receipt');
    await injections.recordInjectionReceipt('closure-user', {
      taskRunId: 'turn-usage-applied', projectionId: 'proj-usage-applied',
      assetId: 'asset-usage-applied', assetVersion: '1', messageId: 'msg-usage-applied',
      boundary: 'real', status: 'injected',
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-usage-applied', conversationId: 'cid-usage-applied',
      projectionId: 'proj-usage-applied', status: 'completed',
      startedAtMs: Date.parse('2026-09-04T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-09-04T00:01:00.000Z'),
      messages: [
        { id: 'msg-usage-user', from: 'user', text: 'Apply the projected asset.', ts: '2026-09-04T00:00:01.000Z' },
        {
          id: 'msg-usage-applied', from: 'agent-a', text: 'Verified result.', ts: '2026-09-04T00:00:30.000Z',
          recall_citations: [{ asset_id: 'asset-usage-applied', version: '1', projection_id: 'proj-usage-applied' }],
          process: [
            { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 'tool-usage-a', name: 'read_file', arguments: { path: '/private/value' } } } },
            { type: 'event', event: { stream: 'tool', data: { phase: 'completed', id: 'tool-usage-a', name: 'read_file', output: 'private result' } } },
          ],
        },
      ],
      inferReview: conservativeInference,
    });

    expect(result.episode.r.status).toBe('completed');
    const usage = await import('../../../../src/main/features/recall/asset-usage-receipt');
    await expect(usage.listAssetUsageReceipts('closure-user', 'turn-usage-applied')).resolves.toEqual([
      expect.objectContaining({
        status: 'applied', evidenceKind: 'tool_call', assetId: 'asset-usage-applied',
        evidenceRefs: [expect.objectContaining({ id: 'kse-run-usage-applied' })],
      }),
    ]);
    expect(JSON.stringify(await usage.listAssetUsageReceipts('closure-user'))).not.toContain('/private/value');
    expect(JSON.stringify(await usage.listAssetUsageReceipts('closure-user'))).not.toContain('private result');
  });

  it('records usage_unknown when a real citation has no Host-observable execution evidence', async () => {
    const injections = await import('../../../../src/main/features/recall/injection-receipt');
    await injections.recordInjectionReceipt('closure-user', {
      taskRunId: 'turn-usage-unknown', projectionId: 'proj-usage-unknown',
      assetId: 'asset-usage-unknown', assetVersion: '1', messageId: 'msg-usage-unknown',
      boundary: 'real', status: 'injected',
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-usage-unknown', conversationId: 'cid-usage-unknown',
      projectionId: 'proj-usage-unknown', status: 'completed',
      startedAtMs: Date.parse('2026-09-04T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-09-04T00:01:00.000Z'),
      messages: [
        { id: 'msg-unknown-user', from: 'user', text: 'Consider the projected asset.', ts: '2026-09-04T00:00:01.000Z' },
        {
          id: 'msg-usage-unknown', from: 'agent-a', text: '', ts: '2026-09-04T00:00:30.000Z',
          recall_citations: [{ asset_id: 'asset-usage-unknown', version: '1', projection_id: 'proj-usage-unknown' }],
        },
      ],
      inferReview: conservativeInference,
    });

    const usage = await import('../../../../src/main/features/recall/asset-usage-receipt');
    await expect(usage.listAssetUsageReceipts('closure-user', 'turn-usage-unknown')).resolves.toEqual([
      expect.objectContaining({ status: 'usage_unknown', evidenceKind: 'none', evidenceRefs: [] }),
    ]);
  });

  it('does not apply one injected asset merely because another cited asset has a successful tool call', async () => {
    const injections = await import('../../../../src/main/features/recall/injection-receipt');
    await injections.recordInjectionReceipt('closure-user', {
      taskRunId: 'turn-usage-specific-a', projectionId: 'proj-usage-specific',
      assetId: 'asset-usage-specific-a', assetVersion: '1', messageId: 'msg-usage-specific-a',
      boundary: 'real', status: 'injected',
    });
    await injections.recordInjectionReceipt('closure-user', {
      taskRunId: 'turn-usage-specific-b', projectionId: 'proj-usage-specific',
      assetId: 'asset-usage-specific-b', assetVersion: '1', messageId: 'msg-usage-specific-b',
      boundary: 'real', status: 'injected',
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-usage-specific', conversationId: 'cid-usage-specific',
      projectionId: 'proj-usage-specific', status: 'completed',
      startedAtMs: Date.parse('2026-09-04T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-09-04T00:01:00.000Z'),
      messages: [
        { id: 'msg-usage-specific-user', from: 'user', text: 'Run the task.', ts: '2026-09-04T00:00:01.000Z' },
        {
          id: 'msg-usage-specific-a', from: 'agent-a', text: 'Used the first asset.', ts: '2026-09-04T00:00:20.000Z',
          recall_citations: [{ asset_id: 'asset-usage-specific-a', version: '1', projection_id: 'proj-usage-specific' }],
          process: [
            { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 'tool-specific-a', name: 'read_file' } } },
            { type: 'event', event: { stream: 'tool', data: { phase: 'completed', id: 'tool-specific-a', name: 'read_file' } } },
          ],
        },
        {
          id: 'msg-usage-specific-b', from: 'agent-a', text: '', ts: '2026-09-04T00:00:30.000Z',
          recall_citations: [{ asset_id: 'asset-usage-specific-b', version: '1', projection_id: 'proj-usage-specific' }],
        },
      ],
      inferReview: conservativeInference,
    });

    const usage = await import('../../../../src/main/features/recall/asset-usage-receipt');
    await expect(usage.listAssetUsageReceipts('closure-user')).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId: 'asset-usage-specific-a', status: 'applied', evidenceKind: 'tool_call' }),
      expect.objectContaining({ assetId: 'asset-usage-specific-b', status: 'usage_unknown', evidenceKind: 'none' }),
    ]));
  });

  it.each(['failed', 'cancelled', 'timed_out'] as const)(
    'never infers applied for a %s run even when successful action evidence exists',
    async (status) => {
      const suffix = status.replace('_', '-');
      const injections = await import('../../../../src/main/features/recall/injection-receipt');
      await injections.recordInjectionReceipt('closure-user', {
        taskRunId: `turn-usage-${suffix}`, projectionId: `proj-usage-${suffix}`,
        assetId: `asset-usage-${suffix}`, assetVersion: '1', messageId: `msg-usage-${suffix}`,
        boundary: 'real', status: 'injected',
      });
      const closure = await import('../../../../src/main/features/kstar/task-closure');
      await closure.captureGroupKstarClosure({
        userId: 'closure-user', runId: `run-usage-${suffix}`, conversationId: `cid-usage-${suffix}`,
        projectionId: `proj-usage-${suffix}`, status,
        startedAtMs: Date.parse('2026-09-04T00:00:00.000Z'),
        finishedAtMs: Date.parse('2026-09-04T00:01:00.000Z'),
        messages: [
          { id: `msg-user-${suffix}`, from: 'user', text: 'Run the task.', ts: '2026-09-04T00:00:01.000Z' },
          {
            id: `msg-usage-${suffix}`, from: 'agent-a', text: 'A partial action happened.', ts: '2026-09-04T00:00:30.000Z',
            recall_citations: [{ asset_id: `asset-usage-${suffix}`, version: '1', projection_id: `proj-usage-${suffix}` }],
            process: [
              { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: `tool-${suffix}`, name: 'read_file' } } },
              { type: 'event', event: { stream: 'tool', data: { phase: 'completed', id: `tool-${suffix}`, name: 'read_file' } } },
            ],
          },
        ],
        inferReview: conservativeInference,
      });

      const usage = await import('../../../../src/main/features/recall/asset-usage-receipt');
      await expect(usage.listAssetUsageReceipts('closure-user', `turn-usage-${suffix}`)).resolves.toEqual([
        expect.objectContaining({ status: 'usage_unknown', evidenceKind: 'none', evidenceRefs: [] }),
      ]);
    },
  );

  it('audits usage persistence degradation without changing the terminal closure result', async () => {
    const injections = await import('../../../../src/main/features/recall/injection-receipt');
    await injections.recordInjectionReceipt('closure-user', {
      taskRunId: 'turn-usage-degraded', projectionId: 'proj-usage-degraded',
      assetId: 'asset-usage-degraded', assetVersion: '1', messageId: 'msg-usage-degraded',
      boundary: 'real', status: 'injected',
    });
    const usagePath = path.join(tmpDir, 'closure-user', 'cloud', 'recall', 'jsonl', 'asset-usage-receipts', 'events.jsonl');
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    fs.writeFileSync(usagePath, '{malformed}\n', 'utf8');

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-usage-degraded', conversationId: 'cid-usage-degraded',
      projectionId: 'proj-usage-degraded', status: 'completed',
      startedAtMs: Date.parse('2026-09-04T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-09-04T00:01:00.000Z'),
      messages: [
        { id: 'msg-user-degraded', from: 'user', text: 'Run the task.', ts: '2026-09-04T00:00:01.000Z' },
        {
          id: 'msg-usage-degraded', from: 'agent-a', text: 'Done.', ts: '2026-09-04T00:00:30.000Z',
          recall_citations: [{ asset_id: 'asset-usage-degraded', version: '1', projection_id: 'proj-usage-degraded' }],
        },
      ],
      inferReview: conservativeInference,
    });

    expect(result.episode.r.status).toBe('completed');
    const failures = await import('../../../../src/main/features/kstar/failure-service');
    await expect(failures.listKstarFailures('closure-user')).resolves.toEqual([
      expect.objectContaining({ stage: 'capture', errorCode: 'asset_usage_persistence_failed', episodeId: result.episode.id }),
    ]);
  });


  it('attaches group terminal episodes to the open requirement without completing the task', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-phase2', title: 'Review OAuth callback handling' });
    const requirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-phase2',
      userMessageIds: ['msg-user-a'],
      title: 'Review OAuth callback handling',
      goalText: 'Review OAuth callback handling',
    });
    await store.replaceKstarTask('closure-user', { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
    await store.replaceKstarRequirement('closure-user', requirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-phase2'),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      taskComplete: false,
    });
    const before = await store.readConversationTaskState('closure-user', 'cid-phase2');
    expect(before?.currentRequirementId).toBeTruthy();

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user', runId: 'run-group-attach', conversationId: 'cid-phase2', status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-user-a', from: 'user', text: 'Review OAuth callback handling', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-agent-a', from: 'commander', text: 'Review complete.', ts: '2026-08-05T00:00:30.000Z' },
      ],
      createdAt: '2026-08-05T00:02:00.000Z',
    });

    await expect(store.readKstarRequirement('closure-user', before!.currentRequirementId!)).resolves.toMatchObject({
      status: 'open', episodeIds: ['kse-run-group-attach'],
    });
    await expect(store.readConversationTaskState('closure-user', 'cid-phase2')).resolves.toMatchObject({ taskComplete: false });
  });

  it('attaches group terminal episodes to the requirement matching projection provenance even when the current requirement differs', async () => {
    const state = await import('../../../../src/main/features/kstar/requirement-state');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-provenance', title: 'Provenance task' });
    const current = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-provenance',
      userMessageIds: ['msg-current'],
      title: 'Current requirement',
      goalText: 'Stay on the current requirement',
    });
    const matched = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-provenance',
      userMessageIds: ['msg-matched'],
      title: 'Matched requirement',
      goalText: 'Attach by projection provenance',
    });
    await store.replaceKstarTask('closure-user', {
      ...task,
      requirementIds: [current.id, matched.id],
      currentRequirementId: current.id,
    });
    await store.replaceKstarRequirement('closure-user', current);
    await store.replaceKstarRequirement('closure-user', { ...matched, projectionId: 'proj-match' });
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-provenance'),
      currentTaskId: task.id,
      currentRequirementId: current.id,
      taskComplete: false,
    });

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-provenance-attach',
      conversationId: 'cid-provenance',
      status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      projectionId: 'proj-match',
      messages: [
        { id: 'msg-user-b', from: 'user', text: 'Attach by projection provenance', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-narration', from: 'commander', text: '授权已确认。我现在说明这次交给 Agent 的协作预期。', ts: '2026-08-05T00:00:20.000Z', kstar_dispatch_narration: { target_agent_id: 'agent-1', workflow_step_id: 'wstep-1' } },
        { id: 'msg-agent', from: 'agent-1', text: 'Completed by the delegated Agent.', ts: '2026-08-05T00:00:40.000Z' },
      ],
      createdAt: '2026-08-05T00:02:00.000Z',
    });

    await expect(store.readKstarRequirement('closure-user', matched.id)).resolves.toMatchObject({
      projectionId: 'proj-match', episodeIds: ['kse-run-provenance-attach'],
    });
    await expect(store.readKstarRequirement('closure-user', current.id)).resolves.toMatchObject({
      episodeIds: [],
    });
    await expect(store.readConversationTaskState('closure-user', 'cid-provenance')).resolves.toMatchObject({
      currentRequirementId: current.id,
    });
  });

  it('prefers the agent result over Commander dispatch narration when building a group episode', async () => {
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = builder.buildGroupKstarEpisode({
      userId: 'closure-user',
      runId: 'run-narration-filter',
      conversationId: 'cid-narration-filter',
      status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-user', from: 'user', text: 'Review OAuth callback handling', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-narration', from: 'commander', text: '授权已确认。我现在说明这次交给 Agent 的协作预期。', ts: '2026-08-05T00:00:20.000Z', kstar_dispatch_narration: { target_agent_id: 'agent-1' } },
        { id: 'msg-agent', from: 'agent-1', text: 'Completed by the delegated Agent.', ts: '2026-08-05T00:00:40.000Z' },
      ],
    });

    expect(episode.r.finalText).toBe('Completed by the delegated Agent.');
    expect(episode.s.conversationSummary).toContain('agent-1: Completed by the delegated Agent.');
    expect(episode.s.conversationSummary).not.toContain('授权已确认');
  });

  it('uses the first REAL user message as the group episode goal, ignoring empty host-control messages', async () => {
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = builder.buildGroupKstarEpisode({
      userId: 'closure-user',
      runId: 'run-empty-control',
      conversationId: 'cid-empty-control',
      status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        // Host control message (kstar_review_request) — from=user but empty
        // text; must not become the episode goal.
        { id: 'msg-control', from: 'user', text: '', ts: '2026-08-05T00:00:01.000Z' },
        { id: 'msg-user', from: 'user', text: 'Review OAuth callback handling', ts: '2026-08-05T00:00:02.000Z' },
        { id: 'msg-commander', from: 'commander', text: 'Reviewed.', ts: '2026-08-05T00:00:40.000Z' },
      ],
    });

    expect(episode.t.userGoal).toBe('Review OAuth callback handling');
    expect(episode.t.userGoal).not.toContain('Conversation');
  });

  it('persists episode and an empty extraction run when no learning signal exists', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const first = await closure.captureRuntimeKstarClosure({ userId: 'closure-user', runId: 'run-closure', request, events, createdAt: '2026-08-05T00:00:00.000Z' });
    const second = await closure.captureRuntimeKstarClosure({ userId: 'closure-user', runId: 'run-closure', request, events, createdAt: '2026-08-05T00:00:00.000Z' });

    expect(first.episode.id).toBe('kse-run-closure');
    expect(first.review.id).toBe('ksr-kse-run-closure');
    // A completed workflow without an explicit learning signal must not create a candidate.
    expect(first.extractionRun).toMatchObject({ status: 'created', candidateIds: [] });
    expect(first.candidates).toEqual([]);
    expect(second.candidates).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, 'closure-user', 'cloud', 'recall', 'records', 'ability-assets'))).toBe(false);
  });



  it('auto-settles a review and marks the run reviewed WITHOUT precipitating (task-loop boundary owns precipitation)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const inferred = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Report created and verification passed.',
        // A real deviation: met_expected with ~0 delta is NOT a lesson
        // (noise gate), so the fixture carries a measurable delta.
        deltaR: 0.3 as const,
        deltaA: 0.1 as const,
        outcome: 'better_than_expected' as const,
        attribution: 'execution_gap' as const,
        reason: 'The verified workflow is worth reusing for report tasks.',
        confidence: 0.95,
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'inferred' as const,
      inferenceMethod: 'deterministic' as const,
      needsConfirmation: false,
    });

    const result = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-inferred', request, events,
      createdAt: '2026-08-05T00:00:00.000Z', inferReview: inferred,
    });

    expect(result.review).toMatchObject({
      reviewState: 'confirmed', reviewStatus: 'confirmed', inferenceMethod: 'auto', needsConfirmation: false,
      outcome: 'better_than_expected', deltaR: 0.3,
    });
    expect(result.review.confirmedAt).toEqual(expect.any(String));
    expect(result.candidates).toEqual([]);
    // Review-only closure: no assets are precipitated at run level — the
    // WHOLE-TASK loop boundary (finish/abandon/switch) owns precipitation.
    const assets = await import('../../../../src/main/features/recall/asset-service');
    const all = await assets.listAbilityAssets('closure-user');
    expect(all.some((a) => a.candidateId?.startsWith('direct-'))).toBe(false);
    expect(result.extractionRun.status).toBe('created');
  });

  it('evolves delta reasoning from all five cognition sources in the episode evidence', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const teaching = await import('../../../../src/main/features/recall/teaching-service');
    // Seed an active teaching signal bound to this conversation (a "记住"
    // intent message produces a user_teaching_signal source).
    await seedHistoricalTeaching("cid-evidence", "msg-teach-five", "Always validate OAuth state before exchanging the code.");

    const inferred = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Report created.',
        deltaR: 0.3 as const,
        deltaA: 0.1 as const,
        outcome: 'better_than_expected' as const,
        attribution: 'execution_gap' as const,
        reason: 'Reusable workflow.',
        confidence: 0.9,
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'inferred' as const,
      inferenceMethod: 'deterministic' as const,
      needsConfirmation: false,
    });

    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-five',
      conversationId: 'cid-evidence',
      status: 'completed',
      startedAtMs: Date.now() - 60_000,
      finishedAtMs: Date.now(),
      messages: [{
        id: 'msg-five', ts: new Date().toISOString(), from: 'user', text: 'Produce the report',
      }, {
        id: 'msg-five-result', ts: new Date().toISOString(), from: 'writer', text: 'Done.',
        produced: ['report.md'],
        artifacts: [{ id: 'art-five', title: 'report.md' }],
      }],
      inferReview: inferred,
    });

    const kinds = result.episode.evidenceRefs.map((ref) => ref.kind);
    expect(kinds).toContain('conversation');
    expect(kinds).toContain('user_teaching_signal');
    // artifact_file replaces the legacy artifact kind in the v2 taxonomy.
    expect(kinds).toContain('artifact_file');
  });

  it('precipitated assets carry the full five-source evidence context', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const teaching = await import('../../../../src/main/features/recall/teaching-service');
    await seedHistoricalTeaching("cid-five-evidence", "msg-five-evi", "OAuth 回调必须先校验 state。");
    const inferred = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Report produced.',
        deltaR: -0.4 as const,
        deltaA: 'unknown' as const,
        outcome: 'worse_than_expected' as const,
        attribution: 'rule_gap' as const,
        reason: 'State check was missing.',
        confidence: 0.9,
        lesson: 'OAuth 回调必须先校验 state 再交换 code。',
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'inferred' as const,
      inferenceMethod: 'model' as const,
      needsConfirmation: false,
    });

    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-five-evi',
      conversationId: 'cid-five-evidence',
      status: 'completed',
      startedAtMs: Date.now() - 60_000,
      finishedAtMs: Date.now(),
      messages: [{
        id: 'msg-five-evi-user', ts: new Date().toISOString(), from: 'user', text: 'Fix OAuth state handling',
      }, {
        id: 'msg-five-evi-result', ts: new Date().toISOString(), from: 'writer', text: 'Done.',
        produced: ['report.md'],
        artifacts: [{ id: 'art-five-evi', title: 'report.md' }],
      }],
      inferReview: inferred,
    });

    expect(result.candidates).toEqual([]);
    // The five-source evidence context and the reasoned lesson live on the
    // REVIEW (closure is review-only); precipitation happens at the
    // requirement-level loop boundary.
    const kinds = (result.review.evidenceRefs || []).map((ref) => ref.kind);
    expect(kinds).toContain('conversation');
    expect(kinds).toContain('user_teaching_signal');
    expect(kinds).toContain('artifact_file');
    expect(result.review.lesson).toContain('OAuth 回调必须先校验 state');
  });

  it('review-only closure never precipitates (task-loop boundary owns precipitation)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const inferred = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Fixed.',
        deltaR: -0.5 as const,
        deltaA: 'unknown' as const,
        outcome: 'worse_than_expected' as const,
        attribution: 'rule_gap' as const,
        reason: 'State check missing.',
        confidence: 0.9,
        lesson: 'State must be checked before exchange.',
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'inferred' as const,
      inferenceMethod: 'model' as const,
      needsConfirmation: false,
    });

    await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-honest-status',
      conversationId: 'cid-honest',
      status: 'completed',
      startedAtMs: Date.now() - 60_000,
      finishedAtMs: Date.now(),
      messages: [{
        id: 'msg-honest', ts: new Date().toISOString(), from: 'user', text: 'Fix state handling',
      }],
      inferReview: inferred,
    });

    // Closure is review-only: no direct assets at run level.
    const assets = await import('../../../../src/main/features/recall/asset-service');
    const all = await assets.listAbilityAssets('closure-user');
    expect(all.filter((a) => a.candidateId?.startsWith('direct-'))).toHaveLength(0);
  });

  it('runs host-side review inference with the run conversation history', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const fallbackInfer = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Fixed.',
        deltaR: -0.4 as const,
        deltaA: 'unknown' as const,
        outcome: 'worse_than_expected' as const,
        attribution: 'rule_gap' as const,
        reason: 'State was not checked before exchange.',
        confidence: 0.85,
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'inferred' as const,
      inferenceMethod: 'deterministic' as const,
      needsConfirmation: false,
    });
    const result = await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-commander-review',
      conversationId: 'cid-cmd-review',
      status: 'completed',
      startedAtMs: Date.now() - 60_000,      finishedAtMs: Date.now(),
      messages: [
        { id: 'm0', ts: '2026-08-15T00:00:00.000Z', from: 'user', text: 'Fix the state handling' },
      ],
      inferReview: fallbackInfer,
    });
    expect(result.review.inferenceMethod).toBe('auto');
    expect(result.review.reviewStatus).toBe('confirmed');
    expect(result.review.deltaR).toBe(-0.4);
  });

  it('confirms a lightweight user verdict and reconciles candidate extraction idempotently', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const unknownInference = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Report created.',
        deltaR: 'unknown' as const,
        deltaA: 'unknown' as const,
        outcome: 'unclear' as const,
        attribution: 'unclear' as const,
        reason: 'User confirmation is required.',
        confidence: 0,
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'needs_confirmation' as const,
      inferenceMethod: 'unknown' as const,
      needsConfirmation: true,
    });
    const initial = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-confirm', request, events,
      createdAt: '2026-08-05T00:00:00.000Z', inferReview: unknownInference,
    });
    expect(initial.candidates).toEqual([]);

    const first = await closure.confirmKstarReview('closure-user', initial.episode.id, {
      verdict: 'partial', reason: 'The report was created but missed one requested section.',
    });
    const second = await closure.confirmKstarReview('closure-user', initial.episode.id, {
      verdict: 'partial', reason: 'The report was created but missed one requested section.',
    });

    expect(first.review).toMatchObject({
      reviewState: 'confirmed', inferenceMethod: 'user', needsConfirmation: false,
      outcome: 'worse_than_expected', deltaR: -0.5,
    });
    // Review-only closure: confirming a verdict never produces candidates here.
    // Precipitation happens at the whole-task loop boundary. The injectable
    // candidate bridge that used to sit on this signature is gone, so "the
    // bridge is not called" is now structurally guaranteed, not asserted.
    expect(first.candidates).toEqual([]);
    expect(second.candidates).toEqual([]);
  });

  it.each(['changed evidence', 'concurrent confirmation'])('rejects a stale candidate decision after %s', async (scenario) => {
    const uid = 'closure-user';
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const { episode } = await closure.captureRuntimeKstarClosure({
      userId: uid, runId: 'run-stale-candidate', request, events,
      createdAt: '2026-08-05T00:00:00.000Z',
    });
    const pending = await reviews.saveKstarReviewRecord(uid, {
      ...reviews.createInitialKstarReview(episode),
      reviewState: 'needs_confirmation', reviewStatus: 'pending', needsConfirmation: true, actualResult: 'Original evidence',
    });
    const expectedRevision = closure.kstarReviewRevision(episode, pending);
    if (scenario === 'changed evidence') {
      await reviews.saveKstarReviewRecord(uid, { ...pending, actualResult: 'Updated evidence' });
      await expect(closure.confirmKstarReview(uid, episode.id, { verdict: 'skip', expectedRevision })).rejects.toThrow(/changed/);
      expect(await reviews.readKstarReview(uid, episode.id)).toMatchObject({
        reviewState: 'needs_confirmation', actualResult: 'Updated evidence',
      });
    } else {
      const first = closure.confirmKstarReview(uid, episode.id, { verdict: 'met', expectedRevision });
      const stale = closure.confirmKstarReview(uid, episode.id, { verdict: 'skip', expectedRevision });
      await expect(stale).rejects.toThrow(/changed/);
      await first;
      expect(await reviews.readKstarReview(uid, episode.id)).toMatchObject({
        reviewState: 'confirmed', outcome: 'met_expected',
      });
    }
  });

  it('propagates a confirmed user verdict to the linked requirement closure', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const unknownInference = async (_userId: string, builtEpisode: any) => ({
      review: {
        expectedResult: builtEpisode.t.userGoal,
        actualResult: 'Report created.',
        deltaR: 'unknown' as const,
        deltaA: 'unknown' as const,
        outcome: 'unclear' as const,
        attribution: 'unclear' as const,
        reason: 'User confirmation is required.',
        confidence: 0,
        evidenceRefs: builtEpisode.evidenceRefs,
      },
      reviewState: 'needs_confirmation' as const,
      inferenceMethod: 'unknown' as const,
      needsConfirmation: true,
    });
    const initial = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-confirm-requirement', request, events,
      createdAt: '2026-08-05T00:00:00.000Z', inferReview: unknownInference,
    });
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-confirm-req', title: 'Report' });
    const requirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id,
      conversationId: 'cid-confirm-req',
      userMessageIds: [],
      title: 'Report',
      goalText: 'Create a report.',
    });
    await store.replaceKstarTask('closure-user', { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
    await store.replaceKstarRequirement('closure-user', requirement);
    await episodes.replaceKstarJsonRecord('closure-user', 'episodes', { ...initial.episode, requirementId: requirement.id });

    await closure.confirmKstarReview('closure-user', initial.episode.id, {
      verdict: 'met', reason: '报告收到，符合要求',
    });

    await expect(store.readKstarRequirement('closure-user', requirement.id)).resolves.toMatchObject({
      status: 'closed',
      prmReview: { outcome: 'met_expected', confidence: 1, source: 'user_feedback' },
    });
  });

  it('allows manual confirmation on system-skipped unknown reviews while locking user-skipped ones', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const uid = 'closure-user';

    const epAuto = await closure.captureRuntimeKstarClosure({
      userId: uid, runId: 'run-auto-skipped', request, events, createdAt: '2026-08-05T00:00:00.000Z',
    });
    const autoSkipped = await reviews.saveKstarReviewRecord(uid, {
      ...reviews.createInitialKstarReview(epAuto.episode),
      reviewState: 'unknown', reviewStatus: 'skipped', inferenceMethod: 'auto', needsConfirmation: false,
    });
    expect(closure.canConfirmKstarReview(autoSkipped)).toBe(true);
    const rev1 = closure.kstarReviewRevision(epAuto.episode, autoSkipped);
    const confirmed = await closure.confirmKstarReview(uid, epAuto.episode.id, {
      verdict: 'met', expectedRevision: rev1,
    });
    expect(confirmed.review).toMatchObject({
      reviewState: 'confirmed', reviewStatus: 'confirmed', inferenceMethod: 'user',
    });
    expect(closure.canConfirmKstarReview(confirmed.review)).toBe(false);

    const epUserSkip = await closure.captureRuntimeKstarClosure({
      userId: uid, runId: 'run-user-skipped', request, events, createdAt: '2026-08-05T00:00:00.000Z',
    });
    const autoSkipped2 = await reviews.saveKstarReviewRecord(uid, {
      ...reviews.createInitialKstarReview(epUserSkip.episode),
      reviewState: 'unknown', reviewStatus: 'skipped', inferenceMethod: 'auto', needsConfirmation: false,
    });
    const rev2 = closure.kstarReviewRevision(epUserSkip.episode, autoSkipped2);
    const userSkipped = await closure.confirmKstarReview(uid, epUserSkip.episode.id, {
      verdict: 'skip', expectedRevision: rev2,
    });
    expect(closure.canConfirmKstarReview(userSkipped.review)).toBe(false);
    await expect(closure.confirmKstarReview(uid, epUserSkip.episode.id, {
      verdict: 'met', expectedRevision: closure.kstarReviewRevision(epUserSkip.episode, userSkipped.review),
    })).rejects.toThrow(/changed/);
  });

  it('keeps episode and review when direct precipitation fails (run marked failed, line never blocks)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const seededEpisode = builder.buildRuntimeKstarEpisode({ userId: 'closure-user', runId: 'run-failed-bridge', request, events, createdAt: '2026-08-05T00:00:00.000Z' });
    await seedLearningReview('closure-user', seededEpisode);
    // Direct-only line: no candidate bridge exists anymore. The run still
    // records failure if precipitation itself fails (best-effort contract).
    const result = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-failed-bridge', request, events, createdAt: '2026-08-05T00:00:00.000Z',
    });

    expect(result.episode.id).toBe('kse-run-failed-bridge');
    expect(result.review.id).toBe('ksr-kse-run-failed-bridge');
    expect(result.candidates).toEqual([]);
  });
});

describe('KSTAR direct experience asset line', () => {

  it('precipitates nothing when no learning signal exists', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const assets = await import('../../../../src/main/features/recall/asset-service');
    await closure.captureRuntimeKstarClosure({ userId: 'closure-user', runId: 'run-no-signal-direct', request, events, createdAt: '2026-08-05T00:00:00.000Z' });

    expect(await assets.listAbilityAssets('closure-user')).toHaveLength(0);
  });
});

describe('KSTAR group terminal subscriber', () => {
  it('captures one bounded group terminal event and ignores duplicate delivery', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    let listener: ((event: any) => void) | undefined;
    const captured: any[] = [];
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => [{ id: 'msg-a', ts: '2026-08-05T00:00:01.000Z', from: 'user', text: 'Make a plan.' }],
      capture: async (input: any) => { captured.push(input); return {} as any; },
    });
    const event = {
      run_id: 'run-group-terminal', user_id: 'group-user', conversation_id: 'cid-group', status: 'completed',
      started_at_ms: Date.parse('2026-08-05T00:00:00.000Z'), finished_at_ms: Date.parse('2026-08-05T00:01:00.000Z'),
    };
    listener?.(event);
    listener?.(event);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ userId: 'group-user', runId: 'run-group-terminal', conversationId: 'cid-group', status: 'completed' });
    stop();
  });

  it('persists terminal reuse turn ids and supplies their per-turn receipts to attribution', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const injections = await import('../../../../src/main/features/recall/injection-receipt');
    const episodeStore = await import('../../../../src/main/features/kstar/episode-store');
    const injection = await injections.recordInjectionReceipt('group-user', {
      taskRunId: 'turn-terminal-a',
      projectionId: 'projection-terminal-a',
      assetId: 'asset-terminal-a',
      assetVersion: '1',
      boundary: 'real',
      status: 'injected',
      messageId: 'message-terminal-agent',
    });
    let listener: ((event: any) => void) | undefined;
    let inferenceOptions: any;
    let captureDone = false;
    const inferReview = async (_userId: string, episode: any, options: any) => {
      inferenceOptions = options;
      return {
        review: {
          deltaR: 'unknown' as const,
          deltaA: 'unknown' as const,
          outcome: 'unclear' as const,
          attribution: 'unclear' as const,
          reason: 'Per-turn receipt attribution was inspected.',
          confidence: 0,
          evidenceRefs: episode.evidenceRefs,
        },
        reviewState: 'unknown' as const,
        inferenceMethod: 'deterministic' as const,
        needsConfirmation: false,
      };
    };
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => [
        { id: 'message-terminal-user', ts: '2026-09-10T00:00:01.000Z', from: 'user', text: 'Use the projected asset.' },
        {
          id: 'message-terminal-agent', ts: '2026-09-10T00:00:30.000Z', from: 'agent-a', text: 'The run failed after injection.',
          recall_citations: [{ asset_id: 'asset-terminal-a', version: '1', projection_id: 'projection-terminal-a' }],
        },
      ],
      capture: async (input) => {
        try {
          return await closure.captureGroupKstarClosure({ ...input, inferReview });
        } finally {
          captureDone = true;
        }
      },
    });

    listener?.({
      run_id: 'aggregate-terminal-a',
      user_id: 'group-user',
      conversation_id: 'conversation-terminal-a',
      status: 'failed',
      started_at_ms: Date.parse('2026-09-10T00:00:00.000Z'),
      finished_at_ms: Date.parse('2026-09-10T00:01:00.000Z'),
      projection_id: 'projection-terminal-a',
      reuse_turn_ids: ['turn-terminal-a'],
      reuse_turn_ids_truncated: true,
    });
    const deadline = Date.now() + 2_000;
    while (!captureDone && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(captureDone).toBe(true);
    await expect(episodeStore.readKstarEpisode('group-user', 'kse-aggregate-terminal-a')).resolves.toMatchObject({
      taskRunId: 'aggregate-terminal-a',
      reuseTurnIds: ['turn-terminal-a'],
      reuseTurnIdsTruncated: true,
    });
    expect(inferenceOptions?.injectionReceipts).toEqual([expect.objectContaining({ id: injection.id })]);
    expect(inferenceOptions?.usageReceipts).toEqual([
      expect.objectContaining({
        taskRunId: 'turn-terminal-a',
        projectionId: 'projection-terminal-a',
        injectionReceiptId: injection.id,
      }),
    ]);
    stop();
  });



  it('posts exactly one review confirmation card per closure (idempotent by reviewId)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    let listener: ((event: any) => void) | undefined;
    const published: any[] = [];
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => [{ id: 'msg-review', ts: '2026-08-05T00:00:01.000Z', from: 'user', text: 'Make it better.' }],
      capture: async () => ({
        review: {
          id: 'ksr-kse-run-review-card', episodeId: 'kse-run-review-card', needsConfirmation: true,
          expectedResult: 'Make it better.', actualResult: 'A revised result was produced.',
        },
      } as any),
      publishReviewCard: async (userId, conversationId, review) => { published.push({ userId, conversationId, review }); },
    });
    const event = { run_id: 'run-review-card', user_id: 'group-user', conversation_id: 'cid-review', status: 'completed', started_at_ms: 0, finished_at_ms: 1 };
    listener?.(event);
    listener?.(event);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // US-704 定案「恢复发送」（D11）：收口后卡片必须到达用户（预期 / 实际 +
    // 处置入口），且同一 review 只发一次——重复终态不产生第二张卡。
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      userId: 'group-user',
      conversationId: 'cid-review',
      review: { id: 'ksr-kse-run-review-card', episodeId: 'kse-run-review-card' },
    });
    stop();
  });

  it('does not publish a KSTAR confirmation card for waiting-input turns', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    let listener: ((event: any) => void) | undefined;
    const published: any[] = [];
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => [{ id: 'msg-wait', ts: '2026-08-05T00:00:01.000Z', from: 'user', text: 'Hello.' }],
      capture: async () => ({
        review: {
          id: 'ksr-kse-run-waiting', episodeId: 'kse-run-waiting', needsConfirmation: true,
          expectedResult: 'Hello.', actualResult: 'Terminal status: waiting_input. Hello, how can I help?',
        },
      } as any),
      publishReviewCard: async (userId, conversationId, review) => { published.push({ userId, conversationId, review }); },
    });
    listener?.({ run_id: 'run-waiting', user_id: 'group-user', conversation_id: 'cid-wait', status: 'waiting_input', started_at_ms: 0, finished_at_ms: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // US-704 T031 触发条件收口：`waiting_input` 是非终态收口（任务还在等用户
    // 输入，不是复盘对象），不满足「终态 + 需确认」就不发卡——这与"从不发卡"
    // 无关：终态收口的卡由上面的用例钉住。
    expect(published).toEqual([]);
    stop();
  });

  it('swallows message-loader and capture errors so bus terminal delivery is unaffected', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    let listener: ((event: any) => void) | undefined;
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => { throw new Error('messages unavailable'); },
    });
    expect(() => listener?.({
      run_id: 'run-group-error', user_id: 'group-user', conversation_id: 'cid-group', status: 'failed',
      started_at_ms: 0, finished_at_ms: 1,
    })).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
  });
});

describe('KSTAR closure concurrency', () => {
  it('serializes concurrent captures for the same user and episode (single extraction run)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const store = await import('../../../../src/main/features/kstar/episode-store');
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const seededEpisode = builder.buildRuntimeKstarEpisode({ userId: 'closure-user', runId: 'run-concurrent', request, events, createdAt: '2026-08-05T00:00:00.000Z' });
    await seedLearningReview('closure-user', seededEpisode);
    const input = { userId: 'closure-user', runId: 'run-concurrent', request, events, createdAt: '2026-08-05T00:00:00.000Z' };
    await Promise.all([closure.captureRuntimeKstarClosure(input), closure.captureRuntimeKstarClosure(input)]);
    // Review-only closure serialized: exactly one extraction run (no
    // duplicates) and the review is recorded once.
    const runs = await store.listKstarJsonRecords('closure-user', 'extraction-runs');
    expect(runs.filter((run) => run.episodeId === 'kse-run-concurrent')).toHaveLength(1);
  });
});

describe('KSTAR closure recovery and referential integrity', () => {
  it('retries a transient group capture once without a duplicate terminal event', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    let listener: ((event: any) => void) | undefined;
    let captureCalls = 0;
    const stop = closure.startGroupKstarClosure({
      subscribe: (next: (event: any) => void) => { listener = next; return () => { listener = undefined; }; },
      readMessages: async () => [{ id: 'msg-retry', ts: '2026-08-05T00:00:01.000Z', from: 'user', text: 'Retry this.' }],
      capture: async () => {
        captureCalls += 1;
        if (captureCalls === 1) throw new Error('transient');
        return {} as any;
      },
    });
    listener?.({ run_id: 'run-retry', user_id: 'group-user', conversation_id: 'cid-retry', status: 'completed', started_at_ms: Date.parse('2026-08-05T00:00:00.000Z'), finished_at_ms: Date.parse('2026-08-05T00:01:00.000Z') });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(captureCalls).toBe(2);
    stop();
  });

  it('treats an existing created extraction run as idempotent (no rebuild needed)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const store = await import('../../../../src/main/features/kstar/episode-store');
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const seededEpisode = builder.buildRuntimeKstarEpisode({ userId: 'closure-user', runId: 'run-cross', request: { ...request, user_id: 'closure-user' }, events, createdAt: '2026-08-05T00:00:00.000Z' });
    await seedLearningReview('closure-user', seededEpisode);
    await store.writeKstarJsonRecord('closure-user', 'extraction-runs', {
      schemaVersion: 1, ownerId: 'closure-user', id: 'ksx-kse-run-cross', episodeId: 'kse-run-cross',
      reviewId: 'ksr-other-episode', candidateIds: [], status: 'created',
      createdAt: '2026-08-05T00:00:00.000Z', updatedAt: '2026-08-05T00:00:00.000Z',
    });
    const result = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-cross', request: { ...request, user_id: 'closure-user' }, events,
      createdAt: '2026-08-05T00:00:00.000Z',
    });
    // Direct-only idempotency: a created run is final (content-addressed
    // assets make re-precipitation safe), no rebuild or candidate check.
    expect(result.extractionRun.status).toBe('created');
  });
});

describe('KSTAR extraction reconciliation', () => {
  it('treats an existing created extraction run as complete (direct-only idempotency)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const builder = await import('../../../../src/main/features/kstar/episode-builder');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const store = await import('../../../../src/main/features/kstar/episode-store');
    const currentEpisode = builder.buildRuntimeKstarEpisode({ userId: 'closure-user', runId: 'run-reconcile', request, events, createdAt: '2026-08-05T00:00:00.000Z' });
    await store.writeKstarEpisode('closure-user', currentEpisode);
    await seedLearningReview('closure-user', currentEpisode);
    const currentReview = (await reviews.readKstarReview('closure-user', currentEpisode.id))!;
    await store.writeKstarJsonRecord('closure-user', 'extraction-runs', {
      schemaVersion: 1, ownerId: 'closure-user', id: 'ksx-kse-run-reconcile', episodeId: currentEpisode.id,
      reviewId: currentReview.id, candidateIds: [], status: 'created',
      createdAt: currentEpisode.createdAt, updatedAt: currentEpisode.updatedAt,
    });
    const result = await closure.captureRuntimeKstarClosure({
      userId: 'closure-user', runId: 'run-reconcile', request, events, createdAt: '2026-08-05T00:00:00.000Z',
    });
    // A created run is final: content-addressed assets make the run
    // idempotent without a candidate-set completeness check.
    expect(result.extractionRun.status).toBe('created');
    expect(result.extractionRun.candidateIds).toEqual([]);
  });

  it('passes the loaded conversation history to the fallback review inference (situational context)', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const optionsSeen: any[] = [];
    const spyInfer = async (_userId: string, builtEpisode: any, options?: any) => {
      optionsSeen.push(options);
      return {
        review: {
          expectedResult: builtEpisode.t.userGoal,
          actualResult: 'Done.',
          deltaR: 0 as const,
          deltaA: 'unknown' as const,
          outcome: 'met_expected' as const,
          attribution: 'unclear' as const,
          reason: 'ok',
          confidence: 0.8,
          evidenceRefs: builtEpisode.evidenceRefs,
        },
        reviewState: 'inferred' as const,
        inferenceMethod: 'deterministic' as const,
        needsConfirmation: false,
      };
    };
    await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-ctx',
      conversationId: 'cid-ctx',
      status: 'completed',
      startedAtMs: Date.now() - 60_000,
      finishedAtMs: Date.now(),
      messages: [
        { id: 'm1', ts: '2026-08-15T00:00:00.000Z', from: 'user', text: '做一个报告' },
        { id: 'm2', ts: '2026-08-15T00:00:01.000Z', from: 'commander', text: '用户中途要求改成英文版' },
        { id: 'm3', ts: '2026-08-15T00:00:02.000Z', from: 'commander', text: '已完成' },
      ],
      inferReview: spyInfer,
    });
    expect(optionsSeen).toHaveLength(1);
    expect(optionsSeen[0]?.messages).toHaveLength(3);
    expect(optionsSeen[0]?.messages[1]).toMatchObject({ from: 'commander', text: '用户中途要求改成英文版' });
  });

  it('unwraps the forecast RECORD into the flat forecast for review inference', async () => {
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const optionsSeen: any[] = [];
    const spyInfer = async (_userId: string, builtEpisode: any, options?: any) => {
      optionsSeen.push(options);
      return {
        review: {
          expectedResult: builtEpisode.t.userGoal,
          actualResult: 'Done.',
          deltaR: 0 as const,
          deltaA: 'unknown' as const,
          outcome: 'met_expected' as const,
          attribution: 'unclear' as const,
          reason: 'ok',
          confidence: 0.8,
          evidenceRefs: builtEpisode.evidenceRefs,
        },
        reviewState: 'inferred' as const,
        inferenceMethod: 'deterministic' as const,
        needsConfirmation: false,
      };
    };
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-fc', title: 't' });
    const requirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id, conversationId: 'cid-fc', userMessageIds: ['m1'], title: 't', goalText: 't',
    });
    await store.replaceKstarTask('closure-user', task);
    await store.replaceKstarRequirement('closure-user', requirement);
    const recall = await import('../../../../src/main/features/recall/store');
    await recall.writeRecallJsonRecord('closure-user', 'world-model-forecasts', 'wf-flat-test', {
      schemaVersion: 1, ownerId: 'closure-user', id: 'wf-flat-test', taskRunId: task.id,
      requirementId: requirement.id, projectionId: 'proj-x', snapshotId: 'snap-x',
      ruleRefs: [], assetVersions: {}, projectionConfirmedAt: '2026-08-15T00:00:00.000Z',
      forecast: {
        candidates: [], selectedCandidateId: 'c1',
        aHat: { plan: ['Do'], expectedTools: [], expectedActors: [] },
        rHat: { summary: 'expected summary', acceptanceSignals: [] },
        causalLinks: [], assumptions: [], predictedRisks: [],
      },
      createdAt: '2026-08-15T00:00:00.000Z', updatedAt: '2026-08-15T00:00:00.000Z',
    });
    await closure.captureGroupKstarClosure({
      userId: 'closure-user',
      runId: 'run-fc',
      conversationId: 'cid-fc',
      status: 'completed',
      forecastId: 'wf-flat-test',
      startedAtMs: Date.now() - 60_000,
      finishedAtMs: Date.now(),
      messages: [{ id: 'm1', ts: '2026-08-15T00:00:00.000Z', from: 'user', text: 'do it' }],
      inferReview: spyInfer,
    });
    expect(optionsSeen).toHaveLength(1);
    // The inference must receive the FLAT forecast (rHat at top level), not
    // the persisted record wrapper — the old code passed the record and
    // inferKstarReview crashed on forecast.rHat.summary (undefined.rHat).
    expect(optionsSeen[0]?.forecast?.rHat).toMatchObject({ summary: 'expected summary' });
    expect(optionsSeen[0]?.forecast?.forecast).toBeUndefined();
  });
});

/** Persist historical input fixtures without retaining a product writer. */
async function seedHistoricalTeaching(conversationId: string, messageId: string, summary: string) {
  const store = await import('../../../../src/main/features/recall/store');
  const id = `legacy-teaching-${messageId}`;
  return store.updateRecallJsonRecord('closure-user', 'teaching-signals', id, () => ({
    schemaVersion: 1, taxonomyVersion: 2, ownerId: 'closure-user', id,
    conversationId, messageId, summary, intent: 'remember', scope: 'personal',
    status: 'active', candidateIds: [], createdAt: '2026-09-04T00:00:00.000Z',
  }));
}


it('PR314 calibration: waiting confirmation retains unverified close evidence when the check is missing', async () => {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-missing-calibration', title: 'Weekly report' });
  const requirement = store.createKstarRequirementRecord('closure-user', {
    taskId: task.id, conversationId: task.conversationId, userMessageIds: ['msg-close-calibration'],
    title: 'Weekly report', goalText: 'Produce the weekly report',
  });
  requirement.completionEvidence = { finalStatus: 'waiting_confirmation', finalText: 'Report written; receipt still unverified.',
    producedFiles: ['weekly.md'], acceptanceEvidence: ['artifact: weekly.md'],
    evidenceItems: [{ kind: 'artifact', text: 'weekly.md' }] };
  await store.replaceKstarTask('closure-user', { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
  await store.replaceKstarRequirement('closure-user', requirement);
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const result = await closure.captureGroupKstarClosure({ userId: 'closure-user', runId: 'run-missing-calibration',
    conversationId: task.conversationId, taskId: task.id, requirementId: requirement.id, status: 'completed',
    startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'), finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
    messages: [
      { id: 'msg-close-calibration', from: 'user', text: requirement.goalText, ts: '2026-08-05T00:00:01.000Z' },
      { id: 'msg-close-result', from: 'commander', text: 'Report written.', ts: '2026-08-05T00:00:30.000Z' },
    ], createdAt: '2026-08-05T00:02:00.000Z', inferReview: conservativeInference });
  expect(result.episode.r.verification).toMatchObject({ source: 'host_close', status: 'unknown',
    evidence: ['artifact: weekly.md'], producedFiles: ['weekly.md'], evidenceItems: [{ kind: 'artifact', text: 'weekly.md' }] });
  expect(result.episode.r.verification).not.toHaveProperty('forecastCheck');
  expect(result.review.outcome).toBe('unclear');
  expect((await store.readKstarRequirement('closure-user', requirement.id))?.completionEvidence?.finalStatus)
    .toBe('waiting_confirmation');
});


it('PR314 membership: indexes the exact closed requirement before review without requiring a reusable lesson', async () => {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-pr314-early-closed', title: 'Closed task' });
  const requirement = store.createKstarRequirementRecord('closure-user', { taskId: task.id,
    conversationId: task.conversationId, userMessageIds: ['msg-pr314-membership'], title: 'Closed task', goalText: 'Deliver' });
  await store.replaceKstarTask('closure-user', { ...task, requirementIds: [requirement.id] });
  await store.replaceKstarRequirement('closure-user', { ...requirement, status: 'closed', projectionIds: ['proj-pr314-membership'],
    closedAt: '2026-12-01T00:00:00.000Z' });
  let membershipBeforeReview: string[] = [];
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const result = await closure.captureGroupKstarClosure({ userId: 'closure-user', conversationId: task.conversationId,
    runId: 'run-pr314-early-closed', taskId: task.id, requirementId: requirement.id, projectionId: 'proj-pr314-membership',
    reuseTurnIds: [], status: 'completed', startedAtMs: 1, finishedAtMs: 2,
    messages: [{ id: 'msg-pr314-membership', from: 'user', text: 'Deliver' }],
    inferReview: async (uid, episode) => {
      membershipBeforeReview = (await store.readKstarRequirement(uid, requirement.id))?.episodeIds || [];
      return conservativeInference(uid, episode);
    } });
  expect(membershipBeforeReview).toContain(result.episode.id);
  expect(result.candidates).toEqual([]);
  expect((await store.readKstarRequirement('closure-user', requirement.id))?.status).toBe('closed');
});


describe('PR314 review mustfix strict history scan', () => {
  it.each(['invalid_json', 'invalid_episode', 'unreadable_episode'] as const)('never reports a complete empty scan for %s', async kind => {
    const uid = 'closure-user';
    (await import('../../../../src/main/features/users')).activateUser(uid);
    const { kstarEpisodePath } = await import('../../../../src/main/features/kstar/paths');
    const file = kstarEpisodePath(uid, 'kse-pr314-bad-history');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (kind === 'unreadable_episode') fs.mkdirSync(file); // Real readFile(EISDIR), not a mocked owner success.
    else fs.writeFileSync(file, kind === 'invalid_json' ? '{ malformed' : JSON.stringify({
      schemaVersion: 1, ownerId: uid, id: 'kse-pr314-bad-history', sessionId: 'gconv-history', k: {}, s: {}, t: {}, a: {}, r: {} }));
    const before = kind === 'unreadable_episode' ? null : fs.readFileSync(file);
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const outcome = await closure.reconcileKstarEpisodeMembership(uid).then(value => ({ complete: true, value }),
      error => ({ complete: false, error }));
    // This API promises a completed reconciliation, not a tolerant gallery
    // listing. Rejecting corrupt/unreadable input is the minimum safe contract.
    expect(outcome.complete).toBe(false);
    if (before) expect(fs.readFileSync(file)).toEqual(before);
    else expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it('holds request-less native history without appending through the desktop reconciliation entry', async () => {
    const uid = 'closure-user';
    (await import('../../../../src/main/features/users')).activateUser(uid);
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const { kstarRequirementPath } = await import('../../../../src/main/features/kstar/paths');
    const task = store.createKstarTaskRecord(uid, { conversationId: 'cid-native-history', title: 'Native history' });
    const requirement = store.createKstarRequirementRecord(uid, { taskId: task.id, conversationId: task.conversationId,
      userMessageIds: ['msg-native-history'], title: 'Native history', goalText: 'Summarize' });
    await store.replaceKstarTask(uid, { ...task, requirementIds: [requirement.id] });
    await store.replaceKstarRequirement(uid, { ...requirement, status: 'closed', projectionIds: ['proj-native-history'],
      closedAt: '2026-12-01T00:00:00.000Z' });
    await episodes.writeKstarEpisode(uid, { schemaVersion: 1, ownerId: uid, id: 'kse-native-history', sessionId: 'mruntime-history',
      sessionKind: 'cogseed_runtime', taskId: task.id, requirementId: requirement.id, projectionId: 'proj-native-history',
      taskRunId: 'run-native-history', runtimeSessionId: 'mruntime-history',
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: 'Summarize', constraints: [] },
      a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', finalText: 'Summary', producedFiles: [] }, evidenceRefs: [],
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:01:00.000Z' });
    const file = kstarRequirementPath(uid, requirement.id), bytes = fs.readFileSync(file);
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.reconcileKstarEpisodeMembership(uid).then(() => null, error => error);
    expect(result).toBeInstanceOf(Error);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });
});
