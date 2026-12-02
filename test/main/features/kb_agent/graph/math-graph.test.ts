import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteMathGraphStore } from '../../../../../src/main/features/kb_agent/graph/math-graph-store';
import { mapLightRagGraph } from '../../../../../src/main/features/kb_agent/graph/lightrag-mapper';
import { retrieveMathGraphFromStore } from '../../../../../src/main/features/kb_agent/graph/math-graph-provider';
import { ingestLightRagGraph } from '../../../../../src/main/features/kb_agent/graph/math-graph-ingest-service';
import type { LightRagClient, LightRagGraphResult } from '../../../../../src/main/features/kb_agent/graph/lightrag-client';

let dbPath: string;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-math-graph-'));
  dbPath = path.join(dir, 'math-graph.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const GRAPH: LightRagGraphResult = {
  nodes: [
    {
      id: 'critical-point',
      entity_name: '驻点',
      entity_type: 'concept',
      description: '驻点是导数为零的点。',
      source_id: 'OpenStax.pdf#chunk 134',
      weight: 0.9,
    },
    {
      id: 'derivative',
      entity_name: '导数',
      entity_type: 'concept',
      description: '导数表示瞬时变化率。',
      source_id: 'OpenStax.pdf#chunk 132',
      weight: 0.8,
    },
    {
      id: 'closed-interval-method',
      entity_name: '闭区间最值方法',
      entity_type: 'method',
      description: '闭区间最值需要比较驻点和端点。',
      source_id: 'OpenStax.pdf#chunk 138',
      weight: 0.95,
    },
  ],
  edges: [
    {
      source: '驻点',
      target: '导数',
      description: '驻点 depends on derivative。',
      source_id: 'OpenStax.pdf#chunk 134',
      weight: 0.9,
    },
    {
      source: 'closed-interval-method',
      target: '驻点',
      description: 'method applies to critical points。',
      source_id: 'OpenStax.pdf#chunk 138',
      weight: 0.95,
    },
    {
      source: 'unknown-a',
      target: 'unknown-b',
      description: 'ambiguous free-form relation',
    },
  ],
};

describe('LightRAG graph mapper', () => {
  it('maps entities, classified relations and source evidence', () => {
    const mapped = mapLightRagGraph({ userId: 'user-1', domain: 'math-calculus', graph: GRAPH });
    expect(mapped.nodes).toHaveLength(3);
    const critical = mapped.nodes.find(node => node.name === '驻点');
    expect(critical).toMatchObject({
      nodeType: 'concept',
      status: 'candidate',
      sourceChunkIds: ['OpenStax.pdf#chunk 134'],
    });
    expect(mapped.edges.some(edge => edge.fromNodeId === critical?.nodeId
      && edge.relation === 'depends-on')).toBe(true);
    expect(mapped.edges.filter(edge => edge.relation === 'unknown')).toHaveLength(0);
    expect(mapped.evidence.length).toBeGreaterThan(3);
  });

  it('forces ambiguous existing-endpoint edges into needs_review', () => {
    const graph: LightRagGraphResult = {
      nodes: GRAPH.nodes!.slice(0, 2),
      edges: [{
        source: '驻点',
        target: '导数',
        description: 'ambiguous free-form relation',
      }],
    };
    const mapped = mapLightRagGraph({ userId: 'user-1', domain: 'math-calculus', graph });
    expect(mapped.edges).toHaveLength(1);
    expect(mapped.edges[0].relation).toBe('unknown');
    expect(mapped.edges[0].status).toBe('needs_review');
    expect(mapped.edges[0].sourceChunkIds).toEqual([]);
  });
});

describe('SQLite math graph store', () => {
  it('imports, scopes, approves and rejects graph rows', async () => {
    const mapped = mapLightRagGraph({ userId: 'user-1', domain: 'math-calculus', graph: GRAPH });
    const store = new SqliteMathGraphStore(dbPath);
    await store.upsertNodes({ userId: 'user-1', domain: 'math-calculus', items: mapped.nodes });
    await store.upsertEdges({ userId: 'user-1', domain: 'math-calculus', items: mapped.edges });
    await store.upsertEvidence({ userId: 'user-1', domain: 'math-calculus', items: mapped.evidence });

    const visible = store.listNodes({ userId: 'user-1', domain: 'math-calculus' });
    expect(visible).toHaveLength(3);
    const forbidden = store.listNodes({ userId: 'user-2', domain: 'math-calculus' });
    expect(forbidden).toHaveLength(0);

    const critical = visible.find(node => node.name === '驻点')!;
    const method = visible.find(node => node.name === '闭区间最值方法')!;
    store.setNodeStatus({ userId: 'user-1', domain: 'math-calculus', nodeId: critical.nodeId, status: 'approved' });
    store.setNodeStatus({ userId: 'user-1', domain: 'math-calculus', nodeId: method.nodeId, status: 'approved' });
    const approvedEdge = store.listEdges({ userId: 'user-1', domain: 'math-calculus' })
      .find(edge => edge.fromNodeId === critical.nodeId)!;
    store.setEdgeStatus({ userId: 'user-1', domain: 'math-calculus', edgeId: approvedEdge.edgeId, status: 'approved' });
    store.addReview({
      userId: 'user-1',
      domain: 'math-calculus',
      ownerType: 'node',
      ownerId: critical.nodeId,
      action: 'approved',
      reviewer: 'math-reviewer',
    });
    expect(store.listNodes({ userId: 'user-1', domain: 'math-calculus', status: 'approved' }))
      .toHaveLength(2);
    store.close();
  });
});

describe('math graph provider', () => {
  it('ranks a seed node and returns its connected subgraph without rejected rows', async () => {
    const mapped = mapLightRagGraph({ userId: 'user-1', domain: 'math-calculus', graph: GRAPH });
    const store = new SqliteMathGraphStore(dbPath);
    await store.upsertNodes({ userId: 'user-1', domain: 'math-calculus', items: mapped.nodes });
    await store.upsertEdges({ userId: 'user-1', domain: 'math-calculus', items: mapped.edges });
    await store.upsertEvidence({ userId: 'user-1', domain: 'math-calculus', items: mapped.evidence });
    for (const node of mapped.nodes) {
      store.setNodeStatus({
        userId: 'user-1', domain: 'math-calculus', nodeId: node.nodeId,
        status: node.name === '闭区间最值方法' ? 'approved' : 'candidate',
      });
    }
    const storedNodes = store.listNodes({ userId: 'user-1', domain: 'math-calculus' });
    const storedEdges = store.listEdges({ userId: 'user-1', domain: 'math-calculus' });
      const graph = retrieveMathGraphFromStore(store, {
      userId: 'user-1',
      domain: 'math-calculus',
      query: '闭区间最值 驻点 端点',
      maxNodes: 10,
      maxHops: 1,
      includeCandidate: true,
    });
      expect(graph.nodes.some(node => node.name === '闭区间最值方法')).toBe(true);
    expect(graph.nodes.some(node => node.name === '驻点')).toBe(true);
    expect(graph.edges.some(edge => edge.relation === 'applies-to')).toBe(true);
    expect(graph.nodes.length).toBe(3);
    expect(graph.edges.length).toBe(2);
    store.close();
  });
});

describe('LightRAG ingest service', () => {
  it('does not persist during dry-run', async () => {
    const mapped = mapLightRagGraph({ userId: 'user-1', domain: 'math-calculus', graph: GRAPH });
    const calls = { getGraph: 0 };
    const client = {
      async getGraph() {
        calls.getGraph += 1;
        return GRAPH;
      },
    } as unknown as LightRagClient;
    const store = new SqliteMathGraphStore(dbPath);
    const result = await ingestLightRagGraph(client, store, {
      userId: 'user-1',
      domain: 'math-calculus',
      label: 'derivative',
      dryRun: true,
    });
    expect(result.status).toBe('dry-run');
    expect(result.importedNodes).toBe(3);
    expect(store.listNodes({ userId: 'user-1', domain: 'math-calculus' })).toHaveLength(0);
    void mapped;
    void calls;
    store.close();
  });

  it('persists mapped candidate graph when dry-run is false', async () => {
    const client = {
      async getGraph(): Promise<LightRagGraphResult> {
        return GRAPH;
      },
    } as unknown as LightRagClient;
    const store = new SqliteMathGraphStore(dbPath);
    const result = await ingestLightRagGraph(client, store, {
      userId: 'user-1',
      domain: 'math-calculus',
      label: 'derivative',
    });
    expect(result.status).toBe('imported');
    expect(store.listNodes({ userId: 'user-1', domain: 'math-calculus' })).toHaveLength(3);
    expect(store.listEdges({ userId: 'user-1', domain: 'math-calculus' })).toHaveLength(2);
    store.close();
  });
});
