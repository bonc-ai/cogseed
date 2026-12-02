import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteMathGraphStore } from '../../../../../src/main/features/kb_agent/graph/math-graph-store';
import {
  listMathGraphReview,
  reviewMathGraphRow,
  mergeMathGraphNodes,
} from '../../../../../src/main/features/kb_agent/graph/math-graph-review-service';
import {
  buildApprovedGraphOntologyActions,
  syncApprovedMathGraphToOntology,
} from '../../../../../src/main/features/kb_agent/graph/math-graph-ontology-sync';
import type { MathCandidateNode } from '../../../../../src/main/features/kb_agent/graph/math-graph-types';

let dir: string;
let dbPath: string;

const node = (overrides: Record<string, unknown> = {}): MathCandidateNode => ({
  nodeId: 'node-source',
  userId: 'user-1',
  domain: 'math-calculus',
  name: '闭区间连续函数最值定理',
  normalizedName: '闭区间连续函数最值定理',
  aliases: [],
  nodeType: 'theorem',
  domainKind: 'theorem',
  statement: '闭区间上的连续函数一定取得最大值和最小值。',
  confidence: 0.9,
  status: 'approved',
  source: 'manual',
  sourceChunkIds: ['book.pdf#chunk 1'],
  evidenceRefs: ['book.pdf#chunk 1'],
  createdAt: '2026-11-24T00:00:00Z',
  updatedAt: '2026-11-24T00:00:00Z',
  ...overrides,
} as MathCandidateNode);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-graph-review-'));
  dbPath = path.join(dir, 'math-graph.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function openStore(): SqliteMathGraphStore {
  return new SqliteMathGraphStore(dbPath);
}

describe('math graph review service', () => {
  it('lists scoped graph rows and persists node review decisions', async () => {
    const store = openStore();
    await store.upsertNodes({ userId: 'user-1', domain: 'math-calculus', items: [
      node(),
      node({ nodeId: 'node-candidate', name: '候选定理', status: 'candidate' }),
    ] });
    await store.upsertEdges({ userId: 'user-1', domain: 'math-calculus', items: [{
      edgeId: 'edge-1', userId: 'user-1', domain: 'math-calculus',
      fromNodeId: 'node-source', toNodeId: 'node-candidate', relation: 'supports',
      confidence: 0.8, status: 'candidate', source: 'manual', sourceChunkIds: [],
      evidenceRefs: [], createdAt: '2026-11-24T00:00:00Z', updatedAt: '2026-11-24T00:00:00Z',
    }] });
    await store.upsertEvidence({ userId: 'user-1', domain: 'math-calculus', items: [{
      evidenceId: 'ev-1', userId: 'user-1', domain: 'math-calculus', ownerType: 'node',
      ownerId: 'node-source', kbPath: 'book.pdf', chunkIndex: 1, citation: 'book.pdf#chunk 1',
      quote: '连续函数取得最值', createdAt: '2026-11-24T00:00:00Z',
    }] });
    store.close();

    const view = await listMathGraphReview('user-1', 'math-calculus', { openStore: () => openStore() });
    expect(view.nodes).toHaveLength(2);
    expect(view.edges).toHaveLength(1);
    expect(view.evidence).toHaveLength(1);

    const review = await reviewMathGraphRow({
      userId: 'user-1', domain: 'math-calculus', ownerType: 'node', ownerId: 'node-candidate',
      action: 'approved', reviewer: 'user:user-1', reason: '正确',
    }, { openStore: () => openStore() });
    expect(review.action).toBe('approved');
    const changed = openStore();
    expect(changed.listNodes({ userId: 'user-1', domain: 'math-calculus', status: 'approved' }))
      .toHaveLength(2);
    expect(changed.listReviews({ userId: 'user-1', domain: 'math-calculus' })[0]?.reviewer)
      .toBe('user:user-1');
    changed.close();

    const forbidden = await listMathGraphReview('user-2', 'math-calculus', { openStore: () => openStore() });
    expect(forbidden.nodes).toEqual([]);
  });

  it('merges duplicate nodes, redirects edges and preserves evidence', async () => {
    const store = openStore();
    await store.upsertNodes({ userId: 'user-1', domain: 'math-calculus', items: [
      node({ nodeId: 'node-a', name: '端点', domainKind: 'concept', statement: undefined }),
      node({ nodeId: 'node-b', name: '边界点', domainKind: 'concept', aliases: ['endpoint'] }),
      node({ nodeId: 'node-c', name: '闭区间', domainKind: 'concept' }),
    ] });
    await store.upsertEdges({ userId: 'user-1', domain: 'math-calculus', items: [{
      edgeId: 'edge-a', userId: 'user-1', domain: 'math-calculus', fromNodeId: 'node-a',
      toNodeId: 'node-c', relation: 'prerequisite', confidence: 0.7, status: 'approved',
      source: 'manual', sourceChunkIds: [], evidenceRefs: [],
      createdAt: '2026-11-24T00:00:00Z', updatedAt: '2026-11-24T00:00:00Z',
    }] });
    await store.upsertEvidence({ userId: 'user-1', domain: 'math-calculus', items: [{
      evidenceId: 'ev-a', userId: 'user-1', domain: 'math-calculus', ownerType: 'node',
      ownerId: 'node-a', citation: 'book.pdf#chunk 2', createdAt: '2026-11-24T00:00:00Z',
    }] });
    store.close();

    const result = await mergeMathGraphNodes({
      userId: 'user-1', domain: 'math-calculus', sourceNodeId: 'node-a',
      targetNodeId: 'node-b', reviewer: 'user:user-1',
    }, { openStore: () => openStore() });
    expect(result.merged.nodeId).toBe('node-b');
    expect(result.merged.aliases).toContain('端点');
    const after = openStore();
    expect(after.listNodes({ userId: 'user-1', domain: 'math-calculus' })).toHaveLength(2);
    expect(after.listEdges({ userId: 'user-1', domain: 'math-calculus' })).toHaveLength(1);
    expect(after.listEvidence({ userId: 'user-1', domain: 'math-calculus' })[0]?.ownerId).toBe('node-b');
    after.close();
  });
});

describe('approved math graph ontology sync', () => {
  const document = {
    schemaVersion: 1,
    ownerId: 'user-1',
    revision: 7,
    records: {},
    history: [],
    receipts: {},
  } as never;

  it('projects approved rules and entities with graph provenance', () => {
    const result = buildApprovedGraphOntologyActions(document, [
      node({ nodeId: 'theorem-1', domainKind: 'theorem' }),
      node({ nodeId: 'concept-1', nodeType: 'concept', domainKind: 'concept', name: '驻点', statement: '一阶导数为零的点。' }),
      node({ nodeId: 'candidate-1', status: 'candidate', domainKind: 'theorem' }),
      node({ nodeId: 'missing-kind-1', status: 'approved', domainKind: undefined }),
    ], { domain: 'math-calculus', moduleId: 'math', entityTypeId: 'math-concept' });
    expect(result.records).toHaveLength(2);
    const rule = result.actions[0] as any;
    expect(rule.record).toMatchObject({
      kind: 'rule', moduleId: 'math', domainKind: 'theorem', strength: 'required',
    });
    expect(rule.record.source.refs[0].kind).toBe('candidate');
    const entity = result.actions[1] as any;
    expect(entity.record).toMatchObject({
      kind: 'entity', typeId: 'math-concept', domainKind: 'concept',
    });
    expect(result.skipped).toEqual(['candidate-1', 'missing-kind-1']);
  });

  it('commits bounded ontology commands and reports skipped rows', async () => {
    const store = openStore();
    await store.upsertNodes({ userId: 'user-1', domain: 'math-calculus', items: [
      node({ nodeId: 'theorem-1' }),
      node({ nodeId: 'candidate-1', name: '候选', status: 'candidate' }),
    ] });
    await store.upsertEdges({ userId: 'user-1', domain: 'math-calculus', items: [{
      edgeId: 'edge-1', userId: 'user-1', domain: 'math-calculus', fromNodeId: 'theorem-1',
      toNodeId: 'candidate-1', relation: 'supports', confidence: 0.8, status: 'approved',
      source: 'manual', sourceChunkIds: [], evidenceRefs: [],
      createdAt: '2026-11-24T00:00:00Z', updatedAt: '2026-11-24T00:00:00Z',
    }] });
    store.close();

    const commits: Array<Record<string, unknown>> = [];
    const result = await syncApprovedMathGraphToOntology({
      userId: 'user-1', domain: 'math-calculus', moduleId: 'math',
    }, {
      store: openStore(),
      readDocument: () => document,
      commit: async (_userId, command) => {
        commits.push(command as Record<string, unknown>);
        return { receipt: { commandId: 'math-graph-sync-test', revision: 8, intent: 'math graph sync', recordedAt: '2026-11-24T00:00:00Z', changedIds: ['mgn-theorem-1'] }, duplicate: false };
      },
    });
    expect(commits).toHaveLength(1);
    expect(result.syncedRecords[0]).toMatch(/^mgn-/);
    expect(result.skippedApprovedNodes).toEqual([]);
    expect(result.approvedEdges).toBe(1);
    expect(result.commandIds).toEqual(['math-graph-sync-test']);
  });
});
