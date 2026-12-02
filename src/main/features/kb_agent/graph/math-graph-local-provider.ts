/** Local SQLite adapter used by the unified context service. A missing graph DB
 *  is a normal degraded state; it must not create a database as a side effect of
 *  answering a question. */

import * as fs from 'node:fs';
import { SqliteMathGraphStore, type MathGraphSubgraphInput } from './math-graph-store';
import type { MathCandidateGraph } from './math-graph-types';

export interface LocalMathGraphRetrieverInput {
  userId: string;
  domain: string;
  query: string;
  seedLabels?: string[];
  seedNodeIds?: string[];
  maxNodes?: number;
  maxHops?: number;
  maxEdges?: number;
  includeCandidate?: boolean;
}

export function emptyMathGraph(input: {
  userId: string;
  domain: string;
  degradationReason: 'graph_empty' | 'graph_unavailable';
}): MathCandidateGraph {
  return {
    graphId: `math-graph:${input.userId}:${input.domain}`,
    userId: input.userId,
    domain: input.domain,
    status: 'empty',
    nodes: [],
    edges: [],
    evidence: [],
    traversal: [],
    citations: [],
    degradationReason: input.degradationReason,
    tokenEstimate: 0,
  };
}

export async function retrieveLocalMathGraph(input: LocalMathGraphRetrieverInput): Promise<MathCandidateGraph> {
  // Lazy import keeps utility/model-only tests free of the Electron path root.
  const { userMathGraphDbPath } = await import('../../../paths');
  const dbPath = userMathGraphDbPath(input.userId);
  if (!fs.existsSync(dbPath)) {
    return emptyMathGraph({ userId: input.userId, domain: input.domain, degradationReason: 'graph_unavailable' });
  }
  const store = new SqliteMathGraphStore(dbPath);
  try {
    const retrievalInput: MathGraphSubgraphInput & {
      query: string;
      seedLabels?: string[];
      includeCandidate?: boolean;
      maxEdges?: number;
    } = {
      userId: input.userId,
      domain: input.domain,
      seedNodeIds: input.seedNodeIds ?? [],
      query: input.query,
      seedLabels: input.seedLabels,
      maxHops: input.maxHops,
      maxNodes: input.maxNodes,
      maxEdges: input.maxEdges,
      includeCandidate: input.includeCandidate,
    };
    const subgraph = store.getSubgraph(retrievalInput);
    if (!subgraph.nodes.length) {
      return emptyMathGraph({ userId: input.userId, domain: input.domain, degradationReason: 'graph_empty' });
    }
    const nodeIds = new Set(subgraph.nodes.map(node => node.nodeId));
    const edgeIds = new Set(subgraph.edges.map(edge => edge.edgeId));
    const evidence = store.listEvidence({ userId: input.userId, domain: input.domain })
      .filter(row => ownerMatches(row.ownerType, row.ownerId, nodeIds, edgeIds));
    const citations = [
      ...subgraph.nodes.map(node => `mathgraph:node:${node.nodeId}`),
      ...subgraph.edges.map(edge => `mathgraph:edge:${edge.edgeId}`),
      ...evidence.map(row => row.citation).filter((citation): citation is string => Boolean(citation)),
    ];
    const text = JSON.stringify({ nodes: subgraph.nodes, edges: subgraph.edges, evidence });
    const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const ascii = Math.max(0, text.length - cjk);
    return {
      graphId: `math-graph:${input.userId}:${input.domain}`,
      userId: input.userId,
      domain: input.domain,
      status: subgraph.edges.every(edge => edge.status === 'approved')
        && subgraph.nodes.every(node => node.status === 'approved')
        ? 'confirmed'
        : subgraph.nodes.some(node => node.status === 'approved')
          || subgraph.edges.some(edge => edge.status === 'approved')
          ? 'mixed'
          : 'candidate',
      nodes: subgraph.nodes,
      edges: subgraph.edges,
      evidence,
      traversal: [],
      citations,
      tokenEstimate: Math.max(1, Math.round(cjk * 0.75 + ascii / 4)),
    };
  } finally {
    store.close();
  }
}

function ownerMatches(
  ownerType: 'node' | 'edge',
  ownerId: string,
  nodeIds: Set<string>,
  edgeIds: Set<string>,
): boolean {
  return ownerType === 'node' ? nodeIds.has(ownerId) : edgeIds.has(ownerId);
}
