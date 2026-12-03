/** Candidate / confirmed math knowledge graph contracts.
 *  GraphRAG output is never authoritative until a node or edge is approved. */

export type MathGraphNodeType =
  | 'concept'
  | 'definition'
  | 'theorem'
  | 'formula'
  | 'method'
  | 'example'
  | 'exercise'
  | 'mistake';

export type MathGraphStatus =
  | 'candidate'
  | 'needs_review'
  | 'approved'
  | 'rejected'
  | 'deprecated';

export type MathGraphRelation =
  | 'prerequisite'
  | 'depends-on'
  | 'applies-to'
  | 'example-of'
  | 'common-mistake-of'
  | 'supports'
  | 'contradicts'
  | 'same-as'
  | 'mentions'
  | 'unknown';

export interface MathCandidateNode {
  nodeId: string;
  userId: string;
  domain: string;
  name: string;
  normalizedName: string;
  aliases: string[];
  nodeType: MathGraphNodeType;
  domainKind?: 'theorem' | 'formula' | 'method' | 'mistake-rule' | 'concept' | 'example' | 'exercise' | 'fact';
  statement?: string;
  latex?: string[];
  confidence: number;
  status: MathGraphStatus;
  source: 'lightrag' | 'manual' | 'custom-extractor';
  sourceChunkIds: string[];
  evidenceRefs: string[];
  rawSource?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MathCandidateEdge {
  edgeId: string;
  userId: string;
  domain: string;
  fromNodeId: string;
  toNodeId: string;
  relation: MathGraphRelation;
  confidence: number;
  status: MathGraphStatus;
  source: 'lightrag' | 'manual' | 'custom-extractor';
  explanation?: string;
  sourceChunkIds: string[];
  evidenceRefs: string[];
  rawSource?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MathGraphEvidence {
  evidenceId: string;
  userId: string;
  domain: string;
  ownerType: 'node' | 'edge';
  ownerId: string;
  kbPath?: string;
  chunkIndex?: number;
  citation?: string;
  quote?: string;
  createdAt: string;
}

export interface MathGraphReview {
  schemaVersion: 1;
  id: string;
  reviewId: string;
  userId: string;
  domain: string;
  ownerType: 'node' | 'edge';
  ownerId: string;
  action: 'approved' | 'rejected';
  reviewer: string;
  reason?: string;
  createdAt: string;
}

export interface MathGraphTraversalStep {
  fromNodeId: string;
  relation: MathGraphRelation;
  toNodeId: string;
  hop: number;
}

export interface MathCandidateGraph {
  graphId: string;
  userId: string;
  domain: string;
  status: 'candidate' | 'mixed' | 'confirmed' | 'empty';
  nodes: MathCandidateNode[];
  edges: MathCandidateEdge[];
  evidence: MathGraphEvidence[];
  traversal: MathGraphTraversalStep[];
  citations: string[];
  degradationReason?:
    | 'graph_empty'
    | 'no_seed_match'
    | 'permission_filtered'
    | 'graphrag_unavailable'
    | 'graph_unavailable'
    | 'token_budget_exceeded';
  tokenEstimate: number;
}
