import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MathCandidateNode } from '../../../../../src/main/features/kb_agent/graph/math-graph-types';
import { SqliteMathGraphStore } from '../../../../../src/main/features/kb_agent/graph/math-graph-store';
import {
  listMathGraphReview,
  reviewMathGraphRow,
  mergeMathGraphNodes,
} from '../../../../../src/main/features/kb_agent/graph/math-graph-review-service';

let dir: string;
let dbPath: string;

const node = (overrides: Record<string, unknown> = {}) => ({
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
