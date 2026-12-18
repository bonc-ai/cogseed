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
});
