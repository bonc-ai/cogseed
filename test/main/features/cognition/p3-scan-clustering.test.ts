import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-p3-scan-cluster';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3-scan-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('P3-2 Scan Asset Clustering, NLI Contradiction Pre-screener, and Exponential Activity Decay', () => {
  it('clusters with 0.70/0.85 dual thresholds, deterministic lexical fallback, pluggable NLI vs heuristic contradiction, and exponential decay', async () => {
    const {
      CLUSTER_RELATED_THRESHOLD,
      CLUSTER_DUPLICATE_THRESHOLD,
      clusterScanAssetsSync,
      clusterScanAssets,
      heuristicNliScore,
      screenClusterContradictionsSync,
      screenClusterContradictions,
      computeDecayedActivityScore,
    } = await import('../../../../src/main/features/cognition/scan/clustering');

    expect(CLUSTER_RELATED_THRESHOLD).toBe(0.70);
    expect(CLUSTER_DUPLICATE_THRESHOLD).toBe(0.85);

    const assets = [
      { id: 'a1', kind: 'ontology' as const, title: '周报格式要求', matchText: '周五必须发送团队周报并附进度表格' },
      { id: 'a2', kind: 'ontology' as const, title: '周报格式要求', matchText: '周五必须发送团队周报并附进度表格说明' },
      { id: 'a3', kind: 'ontology' as const, title: '日报格式规范', matchText: '每日提交简短工作进展摘要' },
      { id: 'a4', kind: 'ontology' as const, title: '禁止自动发送周报', matchText: '禁止发送周报，必须等待手工确认' },
    ];
    const vectors = new Map<string, number[]>([
      ['a1', [1.0, 0.0, 0.0]],
      ['a2', [0.99, 0.14, 0.0]], // cosine ~0.99 >= 0.85 (duplicate)
      ['a3', [0.76, 0.65, 0.0]], // cosine ~0.76 in [0.70, 0.85) (related)
      ['a4', [0.75, -0.66, 0.0]], // cosine ~0.75 with a1 (related, potential contradiction)
    ]);

    const vecResult = clusterScanAssetsSync(assets, { vectors });
    expect(vecResult.usedFallback).toBe(false);
    expect(vecResult.duplicatePairs.some((p) => p.leftId === 'a1' && p.rightId === 'a2' && p.method === 'vector')).toBe(true);
    expect(vecResult.relatedPairs.some((p) => (p.leftId === 'a1' && p.rightId === 'a3') || (p.leftId === 'a3' && p.rightId === 'a1'))).toBe(true);

    // Deterministic lexical fallback without vectors or failing embedder
    const fallbackSync = clusterScanAssetsSync(assets);
    expect(fallbackSync.usedFallback).toBe(true);
    expect(fallbackSync.duplicatePairs.some((p) => p.leftId === 'a1' && p.rightId === 'a2' && p.method === 'lexical_fallback')).toBe(true);

    const fallbackAsync = await clusterScanAssets(assets, {
      embedTexts: async () => { throw new Error('no local embedder'); },
    });
    expect(fallbackAsync.usedFallback).toBe(true);

    // Contradiction screening: deterministic heuristic detects opposite polarity ("必须发送周报" vs "禁止发送周报")
    const heur = heuristicNliScore('周五必须发送团队周报', '禁止发送周报，必须等待手工确认');
    expect(heur.label).toBe('contradiction');
    expect(heur.contradiction).toBeGreaterThanOrEqual(0.55);

    const syncConflicts = screenClusterContradictionsSync(assets, vecResult.clusters);
    expect(syncConflicts.some((c) => (c.leftId === 'a1' && c.rightId === 'a4') || (c.leftId === 'a4' && c.rightId === 'a1'))).toBe(true);

    // Pluggable NLI scorer overrides heuristic cleanly
    const mockNli = vi.fn(async () => ({ entailment: 0.05, neutral: 0.05, contradiction: 0.9, label: 'contradiction' as const }));
    const pluggedConflicts = await screenClusterContradictions(assets, vecResult.clusters, { nliScorer: mockNli });
    expect(mockNli).toHaveBeenCalled();
    expect(pluggedConflicts.length).toBeGreaterThan(0);

    // Exponential half-life time decay activity scoring
    const fresh = computeDecayedActivityScore({ citationCount: 5, daysSinceLastCitation: 0, positiveReviewCount: 1 });
    const halfLife = computeDecayedActivityScore({ citationCount: 5, daysSinceLastCitation: 30, positiveReviewCount: 0 });
    const staleOld = computeDecayedActivityScore({ citationCount: 0, daysSinceLastCitation: 90, overrideCount: 2 });
    expect(halfLife.decayFactor).toBeCloseTo(0.5, 4);
    expect(fresh.score).toBeGreaterThan(halfLife.score);
    expect(staleOld.stale).toBe(true);
    expect(fresh.stale).toBe(false);
  });

  it('integrates with snapshot.ts and work-orders.ts when flag is on, and preserves exact baseline when flag is off', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const { buildCognitionWorkOrders } = await import('../../../../src/main/features/cognition/scan/work-orders');

    await createOntologyMd(UID, { id: 'personal', title: '聚类基线', scope: 'personal', access: 'task' });
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '发布前检查报告',
      body: '每次上线前必须运行并检查报告。',
    });
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '禁止运行检查报告',
      body: '禁止运行检查报告，直接上线即可。',
    });

    // Flag OFF: baseline snapshot has no p3Clustering and no activityScore
    const baselineSnap = await readCognitionAssetSnapshot(UID, { p3Flags: { scanVectorClustering: false } });
    expect(baselineSnap.p3Clustering).toBeUndefined();
    expect(baselineSnap.entries.every((e) => e.activityScore === undefined)).toBe(true);

    const baselinePlan = buildCognitionWorkOrders({
      userId: UID,
      runId: 'scan-base',
      at: '2026-12-14T00:00:00.000Z',
      assets: baselineSnap.entries,
      conversations: [],
      previousProposals: [],
      ontologyDocs: baselineSnap.ontologyDocs,
      p3Flags: { scanVectorClustering: false },
    });
    expect(baselinePlan.workOrders.some((w) => w.reason === 'cluster_contradiction_detected')).toBe(false);

    // Flag ON: snapshot computes activityScore + p3Clustering and work-orders attaches cluster_contradiction issue keys
    const vectors = new Map<string, number[]>(
      baselineSnap.entries.map((e, idx) => [`${e.ref.kind}:${e.ref.id}`, idx === 0 ? [1, 0] : [0.98, 0.2]]),
    );
    const p3Snap = await readCognitionAssetSnapshot(UID, {
      p3Flags: { scanVectorClustering: true },
      vectors,
    });
    expect(p3Snap.p3Clustering).toBeDefined();
    expect(p3Snap.p3Clustering!.clusters.length).toBeGreaterThan(0);
    expect(p3Snap.entries.every((e) => typeof e.activityScore === 'number')).toBe(true);

    const p3Plan = buildCognitionWorkOrders({
      userId: UID,
      runId: 'scan-p3',
      at: '2026-12-14T00:00:00.000Z',
      assets: p3Snap.entries,
      conversations: [],
      previousProposals: [],
      ontologyDocs: p3Snap.ontologyDocs,
      p3Flags: { scanVectorClustering: true },
      vectors,
    });
    expect(p3Plan.workOrders.some((w) => w.reason === 'cluster_contradiction_detected')).toBe(true);
    expect(p3Plan.workOrders.some((w) => w.evidence.structuralIssueKeys.some((k) => k.startsWith('cluster_contradiction:')))).toBe(true);
  });

  it('mines repeated cross-session user corrections, suppresses one-off transient chatter, and boosts create work orders by default under scanVectorClustering', async () => {
    const {
      mineRepeatedCorrections,
      rankCreateOrdersByInfoGain,
    } = await import('../../../../src/main/features/cognition/scan/correction-miner');
    const { selectSemanticCreateOrders } = await import('../../../../src/main/features/cognition/scan/semantic');

    const conversations = [
      { id: 'c-transient', title: '临时查询', messages: ['就这一次，帮我查一下今天上海天气'] },
      { id: 'c-single', title: '普通讨论', messages: ['聊一下周末去哪玩'] },
      { id: 'c-recur-1', title: '日报格式纠偏1', messages: ['以后日报统一用 Markdown 表格并标注风险项'] },
      { id: 'c-recur-2', title: '日报格式纠偏2', messages: ['记住不要再写纯文本，日报必须用 Markdown 表格且标明风险项'] },
    ];

    const mining = mineRepeatedCorrections(conversations);
    expect(mining.suppressedConversationIds.has('c-transient')).toBe(true);
    expect(mining.boostedConversationIds.has('c-recur-1')).toBe(true);
    expect(mining.boostedConversationIds.has('c-recur-2')).toBe(true);

    const makeOrder = (cid: string) => ({
      id: `cwo-${cid}`,
      asset: null,
      conclusion: 'no_change' as const,
      reason: 'conversation_pending_semantic_extraction',
      evidence: { conversationIds: [cid], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      at: '2026-12-14T00:00:00.000Z',
    });

    const orders = [makeOrder('c-transient'), makeOrder('c-single'), makeOrder('c-recur-1')];
    const ranked = rankCreateOrdersByInfoGain(orders, conversations);
    expect(ranked.some((o) => o.evidence.conversationIds.includes('c-transient'))).toBe(false);
    expect(ranked[0].evidence.conversationIds).toEqual(['c-recur-1']);

    // Default (scanVectorClustering=true) prioritizes recurring corrections and suppresses transient chatter
    const defaultPicked = selectSemanticCreateOrders(orders, 1, undefined, { conversations });
    expect(defaultPicked[0].evidence.conversationIds).toEqual(['c-recur-1']);

    // Explicit flag OFF restores baseline order
    const basePicked = selectSemanticCreateOrders(orders, 1, undefined, {
      p3Flags: { scanVectorClustering: false },
      conversations,
    });
    expect(basePicked[0].evidence.conversationIds).toEqual(['c-transient']);
  });

  it('merges closed non-denied BotTaskKstarEnvelope review evidence into asset snapshots, deduplicates legacy episodes, and refreshes activity scores', async () => {
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { writeKstarJsonRecord } = await import('../../../../src/main/features/kstar/record-store');
    const { createCustomSkillForUser } = await import('../../../../src/main/features/skills');
    const { markSkillCognitionForUser } = await import('../../../../src/main/features/cognition/skill-home');

    await createOntologyMd(UID, {
      id: 'personal',
      title: '个人本体',
      scope: 'personal',
      access: 'task',
      actor: 'user',
    });
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '汇报必须带结论',
      body: '所有周报开头先给结论再展开细节。',
    });
    const rule = readOntologyMd(UID, 'personal')!.parsed.rules[0];
    expect(rule?.anchorId).toBeTruthy();

    await createCustomSkillForUser(UID, 'weekly-brief', 'Generate concise weekly briefs');
    await markSkillCognitionForUser(UID, 'weekly-brief', 'manual');

    // Legacy review for ep-dup (should deduplicate envelope carrying legacyEpisodeId: 'ep-dup')
    await writeKstarJsonRecord(UID, 'reviews', {
      schemaVersion: 1,
      id: 'ksr-ep-dup',
      ownerId: UID,
      createdAt: '2026-12-23T09:00:00.000Z',
      episodeId: 'ep-dup',
      outcome: 'as_expected',
      attribution: 'none',
      confidence: 0.9,
      lesson: '旧复盘记录',
      reason: '旧版已存在',
      knowledgeAudit: { ontologyRead: [rule.anchorId] },
    } as never);

    // 1. Active closed BOT envelope linked by anchorId + skillId with missed confirmation
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-bot-active',
      botId: 'bot-a',
      spaceId: 'sp-alpha',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: '生成本周汇报',
      goalText: '输出结构化周报',
      knowledge: {
        l1RuleIds: [rule.anchorId!],
        invokedSkills: [{ skillId: 'weekly-brief', version: '1', status: 'ok', at: '2026-12-23T10:00:00.000Z' }],
      },
    });
    await updateBotKstarEnvelope(UID, 'env-bot-active', (env) => ({
      ...env,
      phase: 'closed',
      closedAt: '2026-12-23T10:05:00.000Z',
      userConfirmation: { status: 'missed', note: '开头没先写结论', decidedAt: '2026-12-23T10:06:00.000Z' },
      review: {
        status: 'completed',
        outcome: 'worse_than_expected',
        attribution: 'rule_gap',
        confidence: 0.85,
        reason: '未遵守结论前置规则',
        lesson: '需强化首段结论约束',
      },
    }));

    // 2. Denied envelope must be ignored
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-bot-denied',
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'denied',
      title: '服务轮次',
      goalText: '免学习测试',
      knowledge: {
        l1RuleIds: [rule.anchorId!],
        invokedSkills: [{ skillId: 'weekly-brief', version: '1', status: 'ok', at: '2026-12-23T10:00:00.000Z' }],
      },
    });
    await updateBotKstarEnvelope(UID, 'env-bot-denied', (env) => ({
      ...env,
      phase: 'closed',
      closedAt: '2026-12-23T10:05:00.000Z',
      userConfirmation: { status: 'missed', note: '不应进入扫描', decidedAt: '2026-12-23T10:06:00.000Z' },
    }));

    // 3. Duplicate envelope carrying legacyEpisodeId: 'ep-dup' must not double-count
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-bot-dup',
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: '重复任务',
      goalText: '已有旧复盘',
      knowledge: { l1RuleIds: [rule.anchorId!] },
    });
    await updateBotKstarEnvelope(UID, 'env-bot-dup', (env) => ({
      ...env,
      phase: 'closed',
      legacyEpisodeId: 'ep-dup',
      closedAt: '2026-12-23T10:05:00.000Z',
      userConfirmation: { status: 'met', decidedAt: '2026-12-23T10:06:00.000Z' },
    }));

    const snap = await readCognitionAssetSnapshot(UID, {
      p3Flags: { scanVectorClustering: true },
      now: new Date('2026-12-24T00:00:00.000Z'),
    });

    expect(snap.reviews['env-bot-active']).toMatchObject({
      id: 'env-bot-active',
      outcome: 'worse_than_expected',
      attribution: 'rule_gap',
      lesson: '需强化首段结论约束',
    });
    expect(snap.reviews['env-bot-denied']).toBeUndefined();
    // Single-rail envelope snapshot: legacy reviews/ksr-ep-dup is no longer read directly;
    // the envelope itself is the sole review record without double-counting.
    expect(snap.reviews['ksr-ep-dup']).toBeUndefined();
    expect(snap.reviews['env-bot-dup']).toMatchObject({ id: 'env-bot-dup', outcome: 'as_expected' });

    const ruleEntry = snap.entries.find((e) => e.ref.kind === 'ontology' && e.anchorId === rule.anchorId);
    expect(ruleEntry?.reviewIds).toContain('env-bot-active');
    expect(ruleEntry?.reviewIds).not.toContain('env-bot-denied');
    expect(ruleEntry?.reviewIds).not.toContain('ksr-ep-dup');
    expect(ruleEntry?.reviewIds).toContain('env-bot-dup');
    expect(typeof ruleEntry?.activityScore).toBe('number');

    const skillEntry = snap.entries.find((e) => e.ref.kind === 'skill' && e.ref.id === 'weekly-brief');
    expect(skillEntry?.reviewIds).toContain('env-bot-active');
    expect(skillEntry?.reviewIds).not.toContain('env-bot-denied');
  });

  it('isolates workspace-scoped conversation extraction, hides unrelated workspace ontologies, routes to the conversation workspace ontology, and tags sourceSpaceId', async () => {
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { extractKnowledgeFromConversation } = await import('../../../../src/main/features/cognition/scan/semantic');

    await createOntologyMd(UID, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await createOntologyMd(UID, { id: 'ws-signal', title: '信号处理空间', scope: 'workspace', scopeId: 'sp-signal', access: 'task' });
    await createOntologyMd(UID, { id: 'ws-finance', title: '财务空间', scope: 'workspace', scopeId: 'sp-finance', access: 'task' });

    let capturedPayload: Record<string, unknown> | null = null;
    const outcome = await extractKnowledgeFromConversation({
      userId: UID,
      order: {
        id: 'cwo-dft',
        asset: null,
        conclusion: 'no_change',
        reason: 'conversation_pending_semantic_extraction',
        evidence: { conversationIds: ['conv-dft'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
        at: '2026-12-24T00:00:00.000Z',
      },
      conversation: {
        id: 'conv-dft',
        title: '信号处理讨论',
        spaceId: 'sp-signal',
        messages: ['我总是分不清 DFT 和 DTFT，请帮我记住两者的频域离散性差别'],
      },
      existing: new Map(),
      at: '2026-12-24T00:00:00.000Z',
    }, async ({ message }) => {
      capturedPayload = JSON.parse(message) as Record<string, unknown>;
      return JSON.stringify({
        decision: 'create',
        reason: '记录用户在信号处理空间内总结的 DFT 与 DTFT 频域区分概念',
        evidence: ['conversation:conv-dft'],
        mutation: {
          kind: 'upsertConcept',
          name: 'DFT vs DTFT',
          description: 'DTFT 频域连续，DFT 是 DTFT 在频域上的等间隔采样。',
          boundary: '仅适用于离散时间信号频谱分析。',
        },
      });
    });

    expect(capturedPayload).toBeTruthy();
    const ontologies = (capturedPayload as unknown as { ontologies: Array<{ id: string }>; preferredOntologyId?: string; conversation: { spaceId?: string } }).ontologies;
    expect(ontologies.map((o) => o.id)).toContain('ws-signal');
    expect(ontologies.map((o) => o.id)).toContain('personal');
    expect(ontologies.map((o) => o.id)).not.toContain('ws-finance');
    expect((capturedPayload as unknown as { preferredOntologyId?: string }).preferredOntologyId).toBe('ws-signal');
    expect((capturedPayload as unknown as { conversation: { spaceId?: string } }).conversation.spaceId).toBe('sp-signal');

    expect(outcome.proposal).toMatchObject({
      action: 'create',
      sourceSpaceId: 'sp-signal',
      ontologyMdPatch: {
        ontologyId: 'ws-signal',
      },
    });
  });
});
