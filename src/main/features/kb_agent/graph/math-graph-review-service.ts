/** User-facing graph review service. The IPC layer never opens SQLite directly;
 * every action is scoped by the authenticated userId and leaves a review row. */

import * as fs from 'node:fs';
import { userMathGraphDbPath } from '../../../paths';
import { safeId } from '../../../storage';
import { SqliteMathGraphStore } from './math-graph-store';
import type {
  MathCandidateEdge,
  MathCandidateNode,
  MathGraphEvidence,
  MathGraphReview,
  MathGraphStatus,
} from './math-graph-types';

export interface MathGraphReviewStoreDeps {
  openStore?: (userId: string) => Pick<SqliteMathGraphStore, 'listNodes' | 'listEdges' | 'listEvidence' | 'listReviews'
    | 'setNodeStatus' | 'setEdgeStatus' | 'addReview' | 'mergeNodes' | 'close'>;
}

export interface MathGraphReviewView {
  userId: string;
  domain: string;
  nodes: MathCandidateNode[];
  edges: MathCandidateEdge[];
  evidence: MathGraphEvidence[];
  reviews: MathGraphReview[];
}

export interface MathGraphReviewActionInput {
  userId: string;
  domain: string;
  ownerType: 'node' | 'edge';
  ownerId: string;
  action: Extract<MathGraphStatus, 'approved' | 'rejected'>;
  reviewer: string;
  reason?: string;
}

export interface MathGraphMergeNodesInput {
  userId: string;
  domain: string;
  sourceNodeId: string;
  targetNodeId: string;
  reviewer: string;
  reason?: string;
}

function requireScope(userId: string, domain: string): void {
  if (!safeId(userId) || !safeId(domain)) throw new Error('invalid math graph review scope');
}

export function localMathGraphStore(userId: string): SqliteMathGraphStore {
  const dbPath = userMathGraphDbPath(userId);
  if (!fs.existsSync(dbPath)) throw new Error('math graph database unavailable');
  return new SqliteMathGraphStore(dbPath);
}

export async function listMathGraphReview(
  userId: string,
  domain: string,
  deps: MathGraphReviewStoreDeps = {},
): Promise<MathGraphReviewView> {
  requireScope(userId, domain);
  if (!deps.openStore && !fs.existsSync(userMathGraphDbPath(userId))) {
    return { userId, domain, nodes: [], edges: [], evidence: [], reviews: [] };
  }
  const store = (deps.openStore || localMathGraphStore)(userId);
  try {
    return {
      userId,
      domain,
      nodes: store.listNodes({ userId, domain, limit: 2_000 }),
      edges: store.listEdges({ userId, domain, limit: 4_000 }),
      evidence: store.listEvidence({ userId, domain }),
      reviews: store.listReviews({ userId, domain, limit: 500 }),
    };
  } finally {
    store.close();
  }
}

export async function reviewMathGraphRow(
  input: MathGraphReviewActionInput,
  deps: MathGraphReviewStoreDeps = {},
): Promise<MathGraphReview> {
  requireScope(input.userId, input.domain);
  const store = (deps.openStore || localMathGraphStore)(input.userId);
  try {
    if (input.ownerType === 'node') {
      store.setNodeStatus({ userId: input.userId, domain: input.domain, nodeId: input.ownerId, status: input.action });
    } else {
      store.setEdgeStatus({ userId: input.userId, domain: input.domain, edgeId: input.ownerId, status: input.action });
    }
    return store.addReview({
      userId: input.userId,
      domain: input.domain,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      action: input.action,
      reviewer: input.reviewer,
      ...(input.reason ? { reason: input.reason } : {}),
    });
  } finally {
    store.close();
  }
}

export async function mergeMathGraphNodes(
  input: MathGraphMergeNodesInput,
  deps: MathGraphReviewStoreDeps = {},
): Promise<{ merged: MathCandidateNode }> {
  requireScope(input.userId, input.domain);
  const store = (deps.openStore || localMathGraphStore)(input.userId);
  try {
    return await store.mergeNodes(input);
  } finally {
    store.close();
  }
}
