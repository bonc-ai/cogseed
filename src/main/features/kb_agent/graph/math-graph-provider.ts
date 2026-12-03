/** Rank and traverse candidate / approved math graph rows for a query.
 *  Rejected and deprecated rows are never returned. Candidate rows are included
 *  only so callers can label them as unconfirmed graph context. */

import { normalized } from './lightrag-mapper';
import type {
  MathCandidateEdge,
  MathCandidateGraph,
  MathCandidateNode,
  MathGraphEvidence,
} from './math-graph-types';
import type { SqliteMathGraphStore } from './math-graph-store';

export interface RetrieveMathGraphInput {
  userId: string;
  domain: string;
  query: string;
  seedLabels?: string[];
  seedNodeIds?: string[];
  maxNodes?: number;
  maxHops?: number;
  maxEdges?: number;
  includeCandidate?: boolean;
  tokenBudget?: number;
}

function tokenEstimate(value: unknown): number {
  const text = JSON.stringify(value ?? '');
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const ascii = Math.max(0, text.length - cjk);
  return Math.max(1, Math.round(cjk * 0.75 + ascii / 4));
}

function nodeScore(node: MathCandidateNode, query: string, seedLabels: string[]): number {
  const queryText = normalized(query);
  const name = normalized(node.name);
  let score = node.status === 'approved' ? 2 : node.status === 'candidate' ? 1 : 0;
  if (name === queryText) score += 6;
  if (name.includes(queryText) && queryText.length > 1) score += 3;
  if (queryText.includes(name) && name.length > 1) score += 2;
  for (const label of seedLabels) {
    const normalizedLabel = normalized(label);
    if (!normalizedLabel) continue;
    if (name === normalizedLabel) score += 5;
    else if (name.includes(normalizedLabel)) score += 2;
  }
  for (const alias of node.aliases) {
    const normalizedAlias = normalized(alias);
    if (normalizedAlias && queryText.includes(normalizedAlias)) score += 2;
  }
  for (const token of queryText.split(' ').filter(token => token.length > 1)) {
    if (name.includes(token)) score += 1;
    if (node.statement && normalized(node.statement).includes(token)) score += 0.2;
  }
  score += node.confidence;
  return score;
}

function estimate(graph: Omit<MathCandidateGraph, 'tokenEstimate'>): number {
  return tokenEstimate({ nodes: graph.nodes, edges: graph.edges, evidence: graph.evidence });
}

export function retrieveMathGraphFromStore(
  store: SqliteMathGraphStore,
  input: RetrieveMathGraphInput,
): MathCandidateGraph {
  if (!input.query?.trim()) throw new Error('query is required');
  const includeCandidate = input.includeCandidate ?? true;
  const statusFilter: MathCandidateNode['status'][] = ['approved'];
  if (includeCandidate) statusFilter.push('candidate', 'needs_review');

  const allNodes = store.listNodes({
    userId: input.userId,
    domain: input.domain,
    limit: 5_000,
  }).filter(node => statusFilter.includes(node.status));
  if (!allNodes.length) {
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
      degradationReason: 'graph_empty',
      tokenEstimate: 0,
    };
  }

  const seedLabels = [
    ...(input.seedLabels ?? []),
    ...(input.query ? [input.query] : []),
  ];
  const scoredNodes = allNodes
    .map(node => ({ node, score: nodeScore(node, input.query, seedLabels) }))
    .filter(row => row.score > 1)
    .sort((left, right) => right.score - left.score
      || right.node.confidence - left.node.confidence
      || left.node.name.localeCompare(right.node.name));

  const explicitSeeds: MathCandidateNode[] = (input.seedNodeIds ?? [])
    .map(id => allNodes.find(node => node.nodeId === id))
    .filter((node): node is MathCandidateNode => Boolean(node));
  const seedNodes: MathCandidateNode[] = [...explicitSeeds, ...scoredNodes.map(row => row.node).slice(0, Math.max(1, input.maxNodes ?? 24))]
    .filter((node, index, rows) => rows.findIndex(row => row.nodeId === node.nodeId) === index)
    .slice(0, Math.max(1, input.maxNodes ?? 24));

  const allEdges = store.listEdges({
    userId: input.userId,
    domain: input.domain,
    limit: 10_000,
  }).filter(edge => statusFilter.includes(edge.status));

  const nodesById = new Map(allNodes.map(node => [node.nodeId, node]));
  const selectedNodeIds = new Set(seedNodes.map(node => node.nodeId));
  const adjacency = new Map<string, MathCandidateEdge[]>();
  for (const edge of allEdges) {
    if (!nodesById.has(edge.fromNodeId) || !nodesById.has(edge.toNodeId)) continue;
    adjacency.set(edge.fromNodeId, [...(adjacency.get(edge.fromNodeId) ?? []), edge]);
    adjacency.set(edge.toNodeId, [...(adjacency.get(edge.toNodeId) ?? []), edge]);
  }

  const selectedEdges = new Map<string, MathCandidateEdge>();
  const traversal: MathCandidateGraph['traversal'] = [];
  const queue = seedNodes.map(node => ({ nodeId: node.nodeId, hop: 0 }));
  const maxHops = Math.min(Math.max(input.maxHops ?? 1, 0), 3);
  const maxEdges = Math.min(Math.max(input.maxEdges ?? 60, 0), 500);
  const visited = new Set(seedNodes.map(node => node.nodeId));

  while (queue.length && selectedEdges.size < maxEdges) {
    const current = queue.shift()!;
    if (current.hop >= maxHops) continue;
    const edges = adjacency.get(current.nodeId) ?? [];
    edges.sort((left, right) => right.confidence - left.confidence);
    for (const edge of edges) {
      if (selectedEdges.has(edge.edgeId)) continue;
      const nextId = edge.fromNodeId === current.nodeId ? edge.toNodeId : edge.fromNodeId;
      const nextNode = nodesById.get(nextId);
      if (!nextNode || visited.has(nextId)) continue;
      selectedEdges.set(edge.edgeId, edge);
      selectedNodeIds.add(edge.fromNodeId);
      selectedNodeIds.add(edge.toNodeId);
      traversal.push({
        fromNodeId: edge.fromNodeId,
        relation: edge.relation,
        toNodeId: edge.toNodeId,
        hop: current.hop + 1,
      });
      visited.add(nextId);
      queue.push({ nodeId: nextId, hop: current.hop + 1 });
      if (selectedEdges.size >= maxEdges) break;
    }
  }

  const selectedNodes = seedNodes
    .concat(allNodes.filter(node => selectedNodeIds.has(node.nodeId) && !seedNodes.some(seed => seed.nodeId === node.nodeId)))
    .filter((node, index, rows) => rows.findIndex(row => row.nodeId === node.nodeId) === index)
    .slice(0, Math.max(1, input.maxNodes ?? 24));
  // Include edges already between selected seeds; BFS only discovers unvisited
  // neighbors, so a fully-connected seed set would otherwise drop its edges.
  for (const edge of allEdges) {
    if (selectedEdges.size >= maxEdges) break;
    if (selectedNodeIds.has(edge.fromNodeId) && selectedNodeIds.has(edge.toNodeId)) {
      selectedEdges.set(edge.edgeId, edge);
    }
  }
  const selectedEdgeList = [...selectedEdges.values()];
  const selectedNodeIdsFinal = new Set(selectedNodes.flatMap(node => [node.nodeId]));
  const finalEdges = selectedEdgeList.filter(edge => selectedNodeIdsFinal.has(edge.fromNodeId)
    && selectedNodeIdsFinal.has(edge.toNodeId));
  const allEvidence = store.listEvidence({ userId: input.userId, domain: input.domain });
  const ownerIds = new Set([
    ...selectedNodes.map(node => node.nodeId),
    ...finalEdges.map(edge => edge.edgeId),
  ]);
  const evidence = allEvidence.filter(row => ownerIds.has(`${row.ownerType}:${row.ownerId}`));
  const graph: Omit<MathCandidateGraph, 'tokenEstimate'> = {
    graphId: `math-graph:${input.userId}:${input.domain}`,
    userId: input.userId,
    domain: input.domain,
    status: finalEdges.every(edge => edge.status === 'approved') && selectedNodes.every(node => node.status === 'approved')
      ? 'confirmed'
      : selectedNodes.some(node => node.status === 'approved') || finalEdges.some(edge => edge.status === 'approved')
        ? 'mixed'
        : 'candidate',
    nodes: selectedNodes,
    edges: finalEdges,
    evidence,
    traversal,
    citations: [
      ...selectedNodes.map(node => `mathgraph:node:${node.nodeId}`),
      ...finalEdges.map(edge => `mathgraph:edge:${edge.edgeId}`),
      ...evidence.map(row => row.citation).filter((citation): citation is string => Boolean(citation)),
    ],
    degradationReason: selectedNodes.length ? undefined : 'no_seed_match',
  };
  return { ...graph, tokenEstimate: estimate(graph) };
}
