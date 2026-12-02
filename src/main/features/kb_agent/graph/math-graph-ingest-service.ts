/** G1 ingest service: import a LightRAG subgraph into CogSeed's candidate graph
 *  store. LightRAG's answer text is deliberately ignored; only entities,
 *  relationships and source evidence enter CogSeed. */

import type { LightRagClient, LightRagGraphResult } from './lightrag-client';
import { mapLightRagGraph } from './lightrag-mapper';
import type { SqliteMathGraphStore } from './math-graph-store';

export interface IngestLightRagGraphInput {
  userId: string;
  domain: string;
  label: string;
  maxDepth?: number;
  maxNodes?: number;
  dryRun?: boolean;
  status?: 'candidate' | 'needs_review';
}

export interface IngestLightRagGraphResult {
  graphId: string;
  source: 'lightrag';
  label: string;
  status: 'dry-run' | 'imported' | 'failed';
  importedNodes: number;
  importedEdges: number;
  importedEvidence: number;
  duplicateNodes: number;
  rejectedEdges: number;
  missingEvidenceEdges: number;
}

export async function ingestLightRagGraph(
  client: LightRagClient,
  store: SqliteMathGraphStore,
  input: IngestLightRagGraphInput,
): Promise<IngestLightRagGraphResult> {
  const graph: LightRagGraphResult = await client.getGraph({
    label: input.label,
    maxDepth: input.maxDepth ?? 2,
    maxNodes: input.maxNodes ?? 200,
  });
  const mapped = mapLightRagGraph({
    userId: input.userId,
    domain: input.domain,
    graph,
    status: input.status ?? 'candidate',
  });
  const duplicateNodes = mapped.nodes.length
    - new Set(mapped.nodes.map(node => node.normalizedName)).size;
  const missingEvidenceEdges = mapped.edges.filter(edge => edge.sourceChunkIds.length === 0).length;
  const result: IngestLightRagGraphResult = {
    graphId: `lightrag:${input.userId}:${input.domain}:${input.label}`,
    source: 'lightrag',
    label: input.label,
    status: input.dryRun ? 'dry-run' : 'imported',
    importedNodes: mapped.nodes.length,
    importedEdges: mapped.edges.length,
    importedEvidence: mapped.evidence.length,
    duplicateNodes,
    rejectedEdges: mapped.edges.filter(edge => edge.relation === 'unknown').length,
    missingEvidenceEdges,
  };
  if (input.dryRun) return result;
  await store.upsertNodes({ userId: input.userId, domain: input.domain, items: mapped.nodes });
  await store.upsertEdges({ userId: input.userId, domain: input.domain, items: mapped.edges });
  await store.upsertEvidence({ userId: input.userId, domain: input.domain, items: mapped.evidence });
  return result;
}
