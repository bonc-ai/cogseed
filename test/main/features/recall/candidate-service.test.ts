import { createNightlyCandidateFixture, prepareNightlyCandidateInput, markFixtureCaptureReady } from '../../../helpers/nightly-formation-fixture';
import { seedStoredAbilityAsset } from '../../../helpers/stored-ability-asset';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

// 即时直投（ingestImmediateKnowledge）的 summary 兜底＝正文首句，天然过不了
// 标题闸门；晋升链对不合规标题调用模型。单测无模型，mock 出确定性合规
// 标题并记录调用（与 asset-title-suggestion.test.ts 的模型 mock 同一边界口径）。
const titleSuggest = vi.hoisted(() => ({
  calls: [] as Array<{ userId: string; input: Record<string, unknown> }>,
  gate: null as Promise<void> | null,
}));
vi.mock('../../../../src/main/features/recall/asset-title-suggestion', () => ({
  suggestAbilityAssetTitle: async (userId: string, input: Record<string, unknown>) => {
    titleSuggest.calls.push({ userId, input });
    if (titleSuggest.gate) await titleSuggest.gate;
    return { title: '模型重起的样本标题' };
  },
}));

// 语义查重不依赖真实 embedding 模型（测试环境无关性）：按文本哈希生成
// 确定性 512 维向量——不同文本向量不同 → 查重走 no_match 正常晋升。
vi.mock('../../../../src/main/features/kb_embed', () => ({
  closeEmbedder: vi.fn(),
  embedQuery: async (text: string) => {
    const digest = createHash('sha256').update(text).digest();
    return Array.from({ length: 512 }, (_, i) => (digest[i % 32] / 255 - 0.5) * 0.2);
  },
}));

let tmpDir: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  titleSuggest.calls.length = 0;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-recall-candidates-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest('user-a', 'user-b');
  } finally {
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function service() {
  return import('../../../../src/main/features/recall/candidate-service');
}

describe('Recall candidate governance', () => {
  it('rejects manual creation without nightly formation evidence', async () => {
    const candidates = await service();
    await expect(candidates.saveRecallCandidate('user-a', {
      judgment: 'Reusable meeting checklist: a goal, three actions and one risk.',
      summary: 'Meeting preparation framework', suggestedType: 'template', suggestedScope: 'general',
      suggestedAction: 'create', sourceRefs: [], manual: true,
    })).rejects.toThrow(/nightly capture formation evidence is required|retired candidate producer/);
    expect(await candidates.listRecallCandidates('user-a')).toEqual([]);
  });

  it('rejects evidence-free automatic creation before it can become an editable candidate', async () => {
    const candidates = await service();
    await expect(candidates.saveRecallCandidate('user-a', {
      judgment: 'Reusable meeting checklist: a goal, three actions and one risk.',
      suggestedType: 'template', suggestedScope: 'general', suggestedAction: 'create', sourceRefs: [],
    })).rejects.toThrow(/nightly capture formation evidence is required/);
    expect(await candidates.listRecallCandidates('user-a')).toEqual([]);
  });

  it('saves deduplicated candidates with normalized evidence and allows reject（defer/resume 已删）', async () => {
    const candidates = await service();
    const input = {
      judgment: '  Prefer concise answers for product decisions. ',
      summary: 'Concise decisions',
      suggestedType: 'rule' as const,
      suggestedScope: 'product',
      sourceRefs: [
        { kind: 'memory' as const, id: 'mem-a' },
        { kind: 'memory' as const, id: 'mem-a' },
        { kind: 'execution' as const, id: 'exec-a', degraded: true, reason: 'archived' },
      ],
    };

    const first = await createNightlyCandidateFixture('user-a', input);
    const duplicate = await createNightlyCandidateFixture('user-a', input);
    expect(duplicate.id).toBe(first.id);
    expect(first.sourceRefs).toHaveLength(4);
    expect(first.sourceRefs).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'mem-a' }), expect.objectContaining({ id: 'exec-a' })]));
    expect(first.status).toBe('pending_review');

    const edited = await candidates.updateRecallCandidate('user-a', first.id, {
      ...input, sourceRefs: first.sourceRefs, evidenceRefs: first.evidenceRefs,
      judgment: 'Prefer concise answers with explicit decision evidence.',
      suggestedScope: 'product,review',
    });
    expect(edited.judgment).toContain('explicit decision evidence');
    expect(edited.suggestedScope).toBe('product,review');

    // deferred 用于语义复核的系统保留态；用户侧处置为确认或拒绝。
    const rejected = await candidates.rejectRecallCandidate('user-a', first.id, 'not durable');
    expect(rejected.status).toBe('rejected');
  });

  it('旧本体转入功能已删除，不再绕过夜间形成路径', async () => {
    const candidates = await service();
    expect((candidates as Record<string, unknown>).importPersonalOntologyCandidate).toBeUndefined();
  });

  it('does not persist source body text or absolute paths on a new candidate', async () => {
    const candidates = await service();
    const candidate = await createNightlyCandidateFixture('user-a', {
      judgment: 'Keep source references metadata-only.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{
        kind: 'artifact_file',
        subtype: 'context_file',
        id: 'ctx-a',
        title: 'C:\\private\\context.md',
        excerpt: 'private context body',
      }],
    });

    expect(candidate.sourceRefs[0]).toMatchObject({ kind: 'artifact_file', subtype: 'context_file', id: 'ctx-a' });
    expect(candidate.sourceRefs[0]).not.toHaveProperty('title');
    expect(candidate.sourceRefs[0]).not.toHaveProperty('excerpt');
  });

  it('uses the capture key as the retry idempotency boundary', async () => {
    const candidates = await service();
    const first = await createNightlyCandidateFixture('user-a', {
      judgment: 'Keep the original extracted decision.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'message', id: 'msg-a' }],
      captureKey: 'capture-rcap-a-0',
    });
    const retried = await createNightlyCandidateFixture('user-a', {
      judgment: 'A retry returned slightly different wording.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'message', id: 'msg-a' }],
      captureKey: 'capture-rcap-a-0',
    });

    expect(retried.id).toBe(first.id);
    expect(retried.judgment).toBe('Keep the original extracted decision.');
    expect(retried.status).toBe('pending_review');
  });





  it('keeps automatic application as a candidate of a high-risk candidate without consuming its manual review gate', async () => {
    const candidates = await service();
    const candidate = await createNightlyCandidateFixture('user-a', {
      judgment: 'Run the production rollback workflow before every deployment.',
      value: 'Make high-impact production changes recoverable.',
      summary: 'Production rollback workflow',
      suggestedType: 'skill_method',
      suggestedScope: 'project',
      suggestedAction: 'create',
      risk: 'high',
      sourceRefs: [{ kind: 'conversation', id: 'conv-auto-high-risk' }],
    });

    expect(candidate).toMatchObject({ status: 'pending_review', risk: 'high' });
    await expect(candidates.autoApplyRecallCandidate('user-a', candidate.id))
      .resolves.toMatchObject({ candidate: { id: candidate.id, status: 'pending_review' } });
    await expect(candidates.readRecallCandidate('user-a', candidate.id))
      .resolves.toMatchObject({ status: 'pending_review', risk: 'high' });
    await expect((await import('../../../../src/main/features/recall/asset-service')).listAbilityAssets('user-a'))
      .resolves.toEqual([]);
    await expect((await import('../../../../src/main/features/cognition/review-decision'))
      .listReviewDecisions('user-a', `recall_candidate:${candidate.id}`)).resolves.toEqual([]);
  });

  it('自动建议不能替用户决定拒绝或保留，候选与决定日志保持原状', async () => {
    const candidates = await service();
    const rejected = await createNightlyCandidateFixture('user-a', {
      judgment: 'Do not retain this one-time deployment note.',
      value: 'It only applies to an already-completed rollout.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'deployment',
      suggestedAction: 'reject',
      sourceRefs: [{ kind: 'conversation', id: 'conv-auto-reject' }],
    });
    const keptCurrent = await createNightlyCandidateFixture('user-a', {
      judgment: 'Keep the existing incident response rule unchanged.',
      value: 'The proposed wording does not improve the established rule.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'operations',
      suggestedAction: 'keep_current',
      sourceRefs: [{ kind: 'conversation', id: 'conv-auto-keep-current' }],
    });

    const rejectedResult = await candidates.autoApplyRecallCandidate('user-a', rejected.id);
    const keptCurrentResult = await candidates.autoApplyRecallCandidate('user-a', keptCurrent.id);

    expect(rejectedResult).toMatchObject({ candidate: { id: rejected.id, status: rejected.status } });
    expect(rejectedResult.asset).toBeUndefined();
    expect(keptCurrentResult).toMatchObject({ candidate: { id: keptCurrent.id, status: keptCurrent.status } });
    expect(keptCurrentResult.asset).toBeUndefined();

    const review = await import('../../../../src/main/features/cognition/review-decision');
    await expect(review.listReviewDecisions('user-a', `recall_candidate:${rejected.id}`)).resolves.toEqual([]);
    await expect(review.listReviewDecisions('user-a', `recall_candidate:${keptCurrent.id}`)).resolves.toEqual([]);
    await expect((await import('../../../../src/main/features/recall/asset-service')).listAbilityAssets('user-a'))
      .resolves.toEqual([]);
  });

  it('rejects retired KSTAR producer fields even alongside genuine nightly formation', async () => {
    const candidates = await service();
    const input = await prepareNightlyCandidateInput('user-a', {
      judgment: 'Verify the acceptance criteria before finalizing.', summary: 'Acceptance criteria habit',
      suggestedType: 'rule', suggestedScope: 'project', sourceRefs: [{ kind: 'execution', id: 'kse-a' }],
    });
    await expect(candidates.saveRecallCandidate('user-a', { ...input, manual: true }))
      .rejects.toThrow(/KSTAR source requires its single owning formation proof/);
    await expect(candidates.saveRecallCandidate('user-a', { ...input, learningProvenance: {
      projectionId: 'proj-a', forecastId: 'wf-a', episodeId: 'kse-a', ruleRefs: ['rule:asset-a:1'], attribution: 'rule_gap',
    } })).rejects.toThrow(/KSTAR source requires its single owning formation proof/);
    await expect(candidates.saveRecallCandidate('user-a', { ...input, learningSignal: {
      deltaR: 'unknown', deltaA: 'unknown', outcome: 'unclear', confidence: 0.5, source: 'review',
    } })).rejects.toThrow(/KSTAR source requires its single owning formation proof/);
    expect(await candidates.listRecallCandidates('user-a')).toEqual([]);
  });

  it('rejects malformed learning provenance before persisting a candidate', async () => {
    const candidates = await service();
    await expect(createNightlyCandidateFixture('user-a', {
      judgment: 'Do not trust incomplete lineage.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'execution', id: 'kse-a' }],
      learningProvenance: {
        projectionId: '../proj-a', forecastId: 'wf-a', episodeId: 'kse-a',
        ruleRefs: [], attribution: 'rule_gap',
      },
    } as any)).rejects.toThrow(/KSTAR source requires its single owning formation proof/i);
  });





  it('clears a previous retryable promotion failure when the candidate is edited', async () => {
    const candidates = await service();
    const candidate = await createNightlyCandidateFixture('user-a', {
      judgment: 'Keep a retryable confirmation candidate.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'message', id: 'msg-retry' }],
    });
    const store = await import('../../../../src/main/features/recall/store');
    await store.updateRecallJsonRecord('user-a', 'candidates', candidate.id, (current) => ({
      ...current!,
      failureCode: 'asset_write_failed',
      failureMessage: 'disk unavailable',
      failedAt: '2026-08-11T00:00:00.000Z',
    }));

    const edited = await candidates.updateRecallCandidate('user-a', candidate.id, {
      judgment: 'Keep a retryable confirmation candidate with evidence.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: candidate.sourceRefs, evidenceRefs: candidate.evidenceRefs,
    });

    expect(edited.failureCode).toBeUndefined();
    expect(edited.failureMessage).toBeUndefined();
    expect(edited.failedAt).toBeUndefined();
  });

  it('rejects incomplete extraction without formation evidence instead of creating a user task', async () => {
    const candidates = await service();
    await expect(candidates.saveRecallCandidate('user-a', {
      judgment: 'Possible reusable rule without enough provenance.', value: '', suggestedType: 'rule',
      suggestedScope: 'project', sourceRefs: [],
    })).rejects.toThrow(/nightly capture formation evidence is required/);
    expect(await candidates.listRecallCandidates('user-a')).toEqual([]);
  });

  it('honors the extraction quality gate even when the candidate contract is otherwise complete', async () => {
    const candidates = await service();
    const weak = await createNightlyCandidateFixture('user-a', {
      judgment: 'Always keep architecture decisions traceable.',
      value: 'Makes later reviews auditable without reconstructing context.',
      summary: 'Traceable architecture decisions',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      suggestedAction: 'create',
      sourceRefs: [{ kind: 'message', id: 'msg-quality-gate' }],
      forceWeakObservation: true,
    });

    expect(weak.status).toBe('weak_observation');
  });


  it('存量用户-defer 候选被一次性迁移回待确认；语义复核保留态不动', async () => {
    const candidates = await service();
    const userDeferred = await createNightlyCandidateFixture('user-a', {
      judgment: '用户点过稍后处理的存量候选。',
      value: '退役迁移应把它拉回待确认。',
      suggestedType: 'rule',
      applicableWhen: ['正式评审时'],
      forbiddenWhen: ['闲聊'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'conversation', id: 'conv-retire-user' }],
    });
    const systemHeld = await createNightlyCandidateFixture('user-a', {
      judgment: '语义复核拦下的系统保留候选。',
      value: '应保持 deferred 等用户确认或拒绝。',
      suggestedType: 'rule',
      applicableWhen: ['正式评审时'],
      forbiddenWhen: ['闲聊'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'conversation', id: 'conv-retire-sys' }],
    });
    const store = await import('../../../../src/main/features/recall/store');
    await store.updateRecallJsonRecord('user-a', 'candidates', userDeferred.id, (current) => ({
      ...current!, status: 'deferred', cooldownUntil: '2099-01-01T00:00:00.000Z',
    }));
    await store.updateRecallJsonRecord('user-a', 'candidates', systemHeld.id, (current) => ({
      ...current!, status: 'deferred', failureCode: 'semantic_review_flagged',
    }));

    // 启动期维护只退役旧标记时间点之前的推迟；这里用一个晚于候选 updatedAt
    // 的标记模拟“旧存量”，语义复核保留态仍不动。
    await store.writeRecallJsonRecord('user-a', 'candidate-migrations', 'user-defer-retired-20261002', {
      schemaVersion: 1,
      ownerId: 'user-a',
      id: 'user-defer-retired-20261002',
      at: '2099-01-01T00:00:00.000Z',
    });

    await candidates.runCandidateRecordMigrations('user-a');
    expect(await candidates.readRecallCandidate('user-a', userDeferred.id)).toMatchObject({ status: 'pending_review' });
    expect(await candidates.readRecallCandidate('user-a', systemHeld.id)).toMatchObject({ status: 'deferred' });
  });

  it('merges exact duplicate evidence within the same nightly capture', async () => {
    const input = await prepareNightlyCandidateInput('user-a', {
      judgment: 'Verify source freshness before using a fact.', value: 'Avoid stale decisions.',
      suggestedType: 'rule', suggestedScope: 'project', suggestedAction: 'create',
      sourceRefs: [{ kind: 'conversation', id: 'conv-a' }],
    });
    const first = await createNightlyCandidateFixture('user-a', input);
    const extra = { kind: 'execution_evaluation' as const, id: 'run-a' };
    const second = await createNightlyCandidateFixture('user-a', { ...input,
      sourceRefs: [...input.sourceRefs, extra], evidenceRefs: [...input.evidenceRefs!, extra] });
    expect(second.id).toBe(first.id);
    expect(second.evidenceRefs).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'conv-a' }), expect.objectContaining({ id: 'run-a' })]));
    expect(second.captureProvenance).toEqual(first.captureProvenance);
  });

  it('serializes concurrent duplicate saves into one candidate', async () => {
    const candidates = await service();
    const input = {
      judgment: 'Verify source freshness before reusing a project fact.',
      value: 'Avoid stale project decisions.',
      suggestedType: 'rule' as const,
      suggestedScope: 'project',
      suggestedAction: 'create' as const,
      sourceRefs: [{ kind: 'conversation' as const, id: 'conv-concurrent-save' }],
    };

    const prepared = await prepareNightlyCandidateInput('user-a', input);
    const saved = await Promise.all(Array.from({ length: 8 }, () => (
      candidates.saveRecallCandidate('user-a', prepared)
    )));
    await markFixtureCaptureReady('user-a', saved[0]);

    expect(new Set(saved.map((candidate) => candidate.id))).toHaveLength(1);
    expect(await candidates.listRecallCandidates('user-a')).toHaveLength(1);
  });










  it('creates a fresh review candidate when rejected content receives new evidence', async () => {
    const candidates = await service();
    const base = {
      judgment: 'Check source freshness before using project facts.',
      value: 'Avoid stale project decisions.',
      suggestedType: 'rule' as const,
      suggestedScope: 'project',
      suggestedAction: 'create' as const,
    };
    const first = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'conversation', id: 'conv-rejected-old' }],
    });
    await candidates.rejectRecallCandidate('user-a', first.id, 'not enough evidence');

    const unchanged = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'conversation', id: 'conv-rejected-old' }],
    });
    expect(unchanged).toMatchObject({ id: first.id, status: 'rejected' });

    const reconsidered = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'execution_evaluation', id: 'run-rejected-new' }],
    });
    expect(reconsidered.id).not.toBe(first.id);
    expect(reconsidered.status).toBe('pending_review');
  });

  it('keeps another capture independent of a deferred candidate', async () => {
    const candidates = await service();
    const base = {
      judgment: 'Keep confirmation evidence traceable.',
      value: 'Make future review decisions auditable.',
      suggestedType: 'rule' as const,
      suggestedScope: 'project',
      suggestedAction: 'create' as const,
    };
    const first = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'conversation', id: 'conv-deferred-old' }],
    });
    // deferred 现为系统保留态（语义复核专用）：不带 semantic_review_flagged 的
    // 存量会被一次性退役迁移拉回 pending，测不了重开——按系统态造数。
    const store2 = await import('../../../../src/main/features/recall/store');
    await store2.updateRecallJsonRecord('user-a', 'candidates', first.id, (current) => ({
      ...current!, status: 'deferred', failureCode: 'semantic_review_flagged',
    }));

    const unchanged = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'conversation', id: 'conv-deferred-old' }],
    });
    expect(unchanged).toMatchObject({ id: first.id, status: 'deferred' });

    const reopened = await createNightlyCandidateFixture('user-a', {
      ...base,
      sourceRefs: [{ kind: 'execution_evaluation', id: 'run-deferred-new' }],
    });
    expect(reopened).toMatchObject({ status: 'pending_review' });
    expect(reopened.id).not.toBe(first.id);
    expect((await candidates.readRecallCandidate('user-a', first.id)).status).toBe('deferred');
    expect(reopened.cooldownUntil).toBeUndefined();
  });

  it('rejects an evidence-free producer instead of granting it synthetic review authority', async () => {
    const candidates = await service();
    await expect(candidates.saveRecallCandidate('user-a', {
      judgment: 'Use a source check before changing architecture.', value: 'Avoid unsupported architecture changes.',
      suggestedType: 'rule', suggestedScope: 'architecture', suggestedAction: 'create', sourceRefs: [],
    })).rejects.toThrow(/nightly capture formation evidence is required/);
    expect(await candidates.listRecallCandidates('user-a')).toEqual([]);
  });

  it('serializes rejection and confirmation so only one decision can win', async () => {
    const candidates = await service();
    const candidate = await createNightlyCandidateFixture('user-a', {
      judgment: 'Require evidence before changing architecture.',
      value: 'Avoid unsupported architectural changes.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'architecture',
      suggestedAction: 'create',
      sourceRefs: [{ kind: 'execution_evaluation', id: 'run-concurrent-review' }],
    });

    const outcomes = await Promise.allSettled([
      candidates.rejectRecallCandidate('user-a', candidate.id, 'not durable'),
      candidates.promoteRecallCandidate('user-a', candidate.id, { actor: 'user' }),
    ]);
    const finalCandidate = await candidates.readRecallCandidate('user-a', candidate.id);
    const review = await import('../../../../src/main/features/cognition/review-decision');
    const decisions = await review.listReviewDecisions('user-a', `recall_candidate:${candidate.id}`);

    expect(['rejected', 'confirmed']).toContain(finalCandidate.status);
    expect(decisions.map((decision) => decision.decision_type)).toEqual(
      finalCandidate.status === 'rejected' ? ['reject'] : ['accept'],
    );
    expect(outcomes.some((outcome) => outcome.status === 'fulfilled')).toBe(true);
  });

  it('records ignore without creating a formal asset', async () => {
    const candidates = await service();
    const candidate = await createNightlyCandidateFixture('user-a', {
      judgment: 'Do not retain this project-only wording.',
      suggestedType: 'rule',
      applicableWhen: ['正式评审与架构决策时'],
      forbiddenWhen: ['内部快速对齐'],
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'conversation', id: 'conv-a' }],
    });
    expect(await candidates.ignoreRecallCandidate('user-a', candidate.id, 'not reusable'))
      .toMatchObject({ status: 'ignored' });
    expect((await (await import('../../../../src/main/features/recall/asset-service')).listAbilityAssets('user-a'))).toEqual([]);
  });














  it('rejects L3 credentials from candidates', async () => {
    const candidates = await service();
    await expect(createNightlyCandidateFixture('user-a', {
      judgment: 'Use api_key=sk-123456789012345678901234 for requests.',
      suggestedType: 'rule', suggestedScope: 'project', sourceRefs: [{ kind: 'conversation', id: 'conv-secret' }],
    })).rejects.toThrow(/forbidden to persist/i);
  });

  it('rejects GitLab access tokens and credentials hidden in learning signals', async () => {
    const candidates = await service();
    await expect(createNightlyCandidateFixture('user-a', {
      judgment: 'Reuse glpat-0123456789abcdefTEST for GitLab requests.',
      suggestedType: 'rule', suggestedScope: 'project', sourceRefs: [{ kind: 'conversation', id: 'conv-gitlab-secret' }],
    })).rejects.toThrow(/forbidden to persist/i);

    await expect(createNightlyCandidateFixture('user-a', {
      judgment: 'Compare the expected and actual integration result.',
      suggestedType: 'rule', suggestedScope: 'project', sourceRefs: [{ kind: 'conversation', id: 'conv-signal-secret' }],
      learningSignal: {
        expectedResult: 'Call with api_key=sk-123456789012345678901234',
        actualResult: 'Request completed.',
        deltaR: 'unknown',
        deltaA: 'unknown',
        outcome: 'met_expected',
        confidence: 0.8,
        source: 'review',
      },
    })).rejects.toThrow(/KSTAR source requires its single owning formation proof/i);
  });


  it('replaces a failed ReviewDecision outcome when the same handoff succeeds on retry', async () => {
    const review = await import('../../../../src/main/features/cognition/review-decision');
    const targetRef = 'recall_candidate:cand-retry-outcome';
    const decision = await review.writeReviewDecision('user-a', {
      targetRef,
      decisionType: 'accept',
      decision: 'accept',
      antecedentRef: 'cand-retry-outcome',
      idempotencyKey: 'cand-retry-outcome:accept',
    });

    await expect(review.recordReviewDecisionOutcome('user-a', targetRef, decision.decision_id, {
      failureCode: 'asset_write_failed',
    })).resolves.toMatchObject({ outcome: 'asset_failed', failure_code: 'asset_write_failed' });

    const succeeded = await review.recordReviewDecisionOutcome('user-a', targetRef, decision.decision_id, {
      assetId: 'aa-retry-outcome',
    });
    expect(succeeded).toMatchObject({ outcome: 'asset_created', asset_id: 'aa-retry-outcome' });
    expect(succeeded.failure_code).toBeUndefined();
    await expect(review.listReviewDecisions('user-a', targetRef)).resolves.toEqual([succeeded]);
  });
});

describe('Recall candidate/asset › 空间归属（spaceId）管线', () => {








  it('derives legacy origins on historical read while new nightly records use capture origin', async () => {
    const candidates = await service();
    const store = await import('../../../../src/main/features/recall/store');
    const now = new Date().toISOString();
    for (const [id, captureKey, expected] of [['legacy-kstar-origin', 'kstar-ksreq-test-0', 'kstar'],
      ['legacy-teaching-origin', 'teaching-teach-origin-1', 'teaching']] as const) {
      await store.writeRecallJsonRecord('user-origin', 'candidates', id, {
        schemaVersion: 2, ownerId: 'user-origin', id, status: 'pending_review', captureKey,
        judgment: 'Historical provenance remains readable.', value: 'Historical source attribution.', summary: 'Historical origin',
        suggestedType: 'personal', suggestedScope: 'personal', suggestedAction: 'create',
        sourceRefs: [{ kind: 'conversation', id: 'conv-legacy-origin' }], createdAt: now, updatedAt: now,
      });
      expect((await candidates.readRecallCandidate('user-origin', id)).origin).toBe(expected);
      expect((await store.readRecallJsonRecord('user-origin', 'candidates', id))?.origin).toBeUndefined();
      await expect(candidates.promoteRecallCandidate('user-origin', id, { actor: 'user' })).rejects.toThrow(/资产库已退役|formation evidence/);
    }
    await store.writeRecallJsonRecord('user-origin', 'candidates', 'legacy-stock-origin', {
      schemaVersion: 2, ownerId: 'user-origin', id: 'legacy-stock-origin', status: 'ignored', origin: 'stock_organization',
      judgment: 'Historical stock candidate remains readable.', value: 'Historical reconciliation.',
      summary: 'Historical stock origin', suggestedType: 'cognition', suggestedScope: 'general', suggestedAction: 'create',
      sourceRefs: [], evidenceRefs: [], stockOrganizationProvenance: { version: 1 }, createdAt: now, updatedAt: now,
    });
    expect(await candidates.readRecallCandidate('user-origin', 'legacy-stock-origin')).toMatchObject({
      id: 'legacy-stock-origin', status: 'ignored', origin: 'capture',
    });
    const nightly = await createNightlyCandidateFixture('user-origin', { judgment: 'Keep reusable user requirements traceable.',
      summary: 'Traceable user requirements', suggestedType: 'personal', suggestedScope: 'personal',
      sourceRefs: [{ kind: 'execution', id: 'execution-supplement' }], captureKey: 'capture-nightly-retry-id' });
    expect(nightly.origin).toBe('capture');
  });

  it('移除即时直投与旧记忆导入写入出口', async () => {
    const candidates = await service();
    expect((candidates as Record<string, unknown>).ingestImmediateKnowledge).toBeUndefined();
    expect((candidates as Record<string, unknown>).ingestLegacyMemoryKnowledge).toBeUndefined();
  });

  async function seedUpdateProposal(
    uid: string,
    texts: { asset: string; proposal: string },
    ids: { source: string; run: string; dedupeKey: string },
  ) {
    const candidates = await service();
    const seed = await createNightlyCandidateFixture(uid, {
      judgment: texts.asset,
      summary: '种子资产基线',
      suggestedType: 'rule',
      suggestedScope: 'project',
      sourceRefs: [{ kind: 'execution', id: ids.source }],
    });
    const asset = (await candidates.promoteRecallCandidate(uid, seed.id, { actor: 'user' })).asset;
    const input = {
      judgment: texts.proposal,
      suggestedType: 'rule' as const,
      suggestedScope: 'project',
      suggestedAction: 'update' as const,
      targetAssetId: asset.id,
      targetVersionUsed: '1',
      captureKey: ids.dedupeKey,
      sourceRefs: [{ kind: 'execution_evaluation', id: ids.run }],
    };
    return { asset, input, proposal: await createNightlyCandidateFixture(uid, input) };
  }



});

describe('夜间自动确认需要明确授权', () => {
  it('保留单一晋升出口，显式开关生成独立授权', async () => {
    const candidates = await service();
    expect((candidates as Record<string, unknown>).approveNewNightlyRecallCandidate).toBeUndefined();
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await expect(settings.updateRecallCaptureSettings('user-a', { autoApproval: true })).rejects.toThrow(/retired/);
  });
});

describe('candidate formation recovery boundaries', () => {
  async function seed() {
    const candidates = await service();
    const input = {
      judgment: 'Keep deployment evidence and the rollback plan with release decisions.',
      summary: 'Release decision evidence', value: 'Future reviewers can trace and reverse the decision.',
      suggestedType: 'rule' as const, suggestedScope: 'project', suggestedAction: 'create' as const,
      sourceRefs: [{ kind: 'conversation' as const, id: 'conv-formation-recovery' }],
    };
    const candidate = await createNightlyCandidateFixture('user-a', input);
    const result = await candidates.promoteRecallCandidate('user-a', candidate.id, { actor: 'user' });
    return { candidates, input, candidate, result };
  }

  async function removeReceipt(candidateId: string) {
    const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths');
    const dir = path.dirname(recallJsonRecordPath('user-a', 'asset-handoff-receipts', 'placeholder'));
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
      if (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).candidateId === candidateId) fs.unlinkSync(path.join(dir, name));
    }
  }








  it('keeps partial ontology commits exclusively in the ontology continuation flow', async () => {
    const candidates = await service();
    const input = {
      judgment: 'Record the canonical project owner in the project ontology.',
      summary: 'Project owner record', value: 'Future work can resolve the canonical owner.',
      suggestedType: 'rule' as const, suggestedScope: 'project', sourceRefs: [],
    };
    const candidate = await createNightlyCandidateFixture('user-a', input);
    const handoff = {
      commandId: 'ontology-formation-command', moduleIds: ['module-project'], recordIds: ['owner-record'],
      ontologyRevision: 2, committedAt: new Date().toISOString(),
    };
    await candidates.recordRecallCandidateOntologyProgress('user-a', candidate.id, handoff);
    for (const action of [
      () => candidates.updateRecallCandidate('user-a', candidate.id, input),
      () => candidates.rejectRecallCandidate('user-a', candidate.id),
      () => candidates.ignoreRecallCandidate('user-a', candidate.id),
      () => candidates.keepCurrentRecallCandidate('user-a', candidate.id),
    ]) await expect(action()).rejects.toMatchObject({ code: 'recall_candidate_handoff_incomplete' });
    await expect(candidates.promoteRecallCandidate('user-a', candidate.id, { actor: 'user' })).rejects.toThrow(/资产库已退役/);
    expect((await candidates.readRecallCandidate('user-a', candidate.id)).ontologyHandoff).toMatchObject({ status: 'in_progress', recordIds: ['owner-record'] });
    expect(await candidates.markRecallCandidateIntegrated('user-a', candidate.id, { ...handoff, status: 'integrated' }))
      .toMatchObject({ status: 'integrated', ontologyHandoff: { status: 'integrated' } });
  });
});
