/** Optional semantic ranking for KSTAR experience recall.
 *  Ranking is advisory only: lexical/problemType gating remains authoritative
 *  for privacy and runtime admission; embedding scores only reorder and recover
 *  paraphrases that lexical token matching misses. */

import { cosineScore, embedForDedup } from '../../cognition/similarity';
import { normalized } from '../graph/lightrag-mapper';

export interface KstarSemanticCandidate {
  id: string;
  text: string;
}

export interface KstarSemanticRankResult {
  status: 'ok' | 'degraded';
  reason?: 'embedding_unavailable';
  scores: Map<string, number>;
  method: 'embedding';
}

export interface KstarSemanticRankDeps {
  embedTexts?: (texts: string[]) => Promise<Array<number[] | null>>;
}

export async function defaultKstarSemanticEmbed(
  userId: string,
  texts: string[],
): Promise<Array<number[] | null>> {
  // embedForDedup deliberately returns null for unavailable embedding runtime;
  // callers degrade instead of treating "unmeasured" as "unrelated".
  return Promise.all(texts.map(text => embedForDedup(userId, text)));
}

export async function rankKstarSemanticCandidates(
  userId: string,
  query: string,
  candidates: readonly KstarSemanticCandidate[],
  deps: KstarSemanticRankDeps = {},
): Promise<KstarSemanticRankResult> {
  const scores = new Map<string, number>();
  if (!candidates.length) return { status: 'ok', scores, method: 'embedding' };
  const embedTexts = deps.embedTexts || ((texts: string[]) => defaultKstarSemanticEmbed(userId, texts));
  let vectors: Array<number[] | null>;
  try {
    vectors = await embedTexts([normalized(query), ...candidates.map(item => normalized(item.text))]);
  } catch {
    vectors = candidates.map(() => null);
  }
  if (!Array.isArray(vectors) || vectors.length !== candidates.length + 1 || !vectors[0]) {
    return { status: 'degraded', reason: 'embedding_unavailable', scores, method: 'embedding' };
  }
  let compared = 0;
  candidates.forEach((candidate, index) => {
    const vector = vectors[index + 1];
    if (!vector) return;
    const score = cosineScore(vectors[0]!, vector);
    if (!Number.isFinite(score)) return;
    compared += 1;
    scores.set(candidate.id, Math.max(0, Math.min(1, score)));
  });
  if (!compared) {
    return { status: 'degraded', reason: 'embedding_unavailable', scores, method: 'embedding' };
  }
  return { status: 'ok', scores, method: 'embedding' };
}
