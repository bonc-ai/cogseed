/**
 * P3-2 Scan Asset Clustering, Pluggable NLI Contradiction Pre-screener, and Exponential Decay Activity Scoring.
 *
 * - Vector nearest-neighbor / connected-components clustering with dual thresholds
 *   (0.70 related / 0.85 duplicate) and deterministic cold-start lexical fallback.
 * - Pluggable `NliScorer` contradiction pre-screener (`entailment | neutral | contradiction`)
 *   with deterministic rule/antonym/negation conflict heuristic fallback (zero LLM calls, zero downloads).
 * - Exponential half-life decay activity scoring (`computeDecayedActivityScore`) weighted by
 *   citations, review feedback, and user overrides.
 */
import { cosineScore } from '../../recall/similarity';
import { tokenizeHybridText } from '../ontology-md/hybrid-ranker';

export const CLUSTER_RELATED_THRESHOLD = 0.70;
export const CLUSTER_DUPLICATE_THRESHOLD = 0.85;
export const DEFAULT_ACTIVITY_HALF_LIFE_DAYS = 30;
export const DEFAULT_NLI_CONTRADICTION_THRESHOLD = 0.55;

export interface ClusterableScanAsset {
  id: string;
  kind: 'ontology' | 'skill';
  title: string;
  matchText: string;
  duplicateKey?: string;
  ontologyKind?: string;
  vector?: number[];
}

export interface AssetSimilarityPair {
  leftId: string;
  rightId: string;
  similarity: number;
  relation: 'duplicate' | 'related';
  method: 'vector' | 'lexical_fallback';
}

export interface AssetCluster {
  clusterId: string;
  memberIds: string[];
  representativeId: string;
  maxSimilarity: number;
  relation: 'duplicate' | 'related';
  method: 'vector' | 'lexical_fallback';
}

export interface AssetClusteringResult {
  clusters: AssetCluster[];
  pairs: AssetSimilarityPair[];
  duplicatePairs: AssetSimilarityPair[];
  relatedPairs: AssetSimilarityPair[];
  usedFallback: boolean;
  candidatePairCount: number;
}

export interface ClusterScanAssetsOptions {
  relatedThreshold?: number;
  duplicateThreshold?: number;
  maxNeighborsPerItem?: number;
  vectors?: ReadonlyMap<string, number[]>;
  embedTexts?: (texts: readonly string[]) => Promise<Array<number[] | null>>;
}

class UnionFind {
  private readonly parent: number[];
  private readonly rank: number[];

  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.rank = new Array<number>(n).fill(0);
  }

  find(x: number): number {
    let cur = x;
    while (this.parent[cur] !== cur) {
      this.parent[cur] = this.parent[this.parent[cur]];
      cur = this.parent[cur];
    }
    return cur;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) this.parent[ra] = rb;
    else if (this.rank[ra] > this.rank[rb]) this.parent[rb] = ra;
    else {
      this.parent[rb] = ra;
      this.rank[ra] += 1;
    }
  }
}

function charBigramSet(text: string): Set<string> {
  const clean = String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const out = new Set<string>();
  if (clean.length === 1) {
    out.add(clean);
    return out;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

function diceSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let inter = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const item of smaller) {
    if (larger.has(item)) inter += 1;
  }
  return (2 * inter) / (left.size + right.size);
}

function lexicalSimilarity(
  a: { tokSet: Set<string>; bgSet: Set<string>; duplicateKey?: string },
  b: { tokSet: Set<string>; bgSet: Set<string>; duplicateKey?: string },
): number {
  if (a.duplicateKey && b.duplicateKey && a.duplicateKey === b.duplicateKey) {
    return 1.0;
  }
  const tokDice = diceSimilarity(a.tokSet, b.tokSet);
  const bgDice = diceSimilarity(a.bgSet, b.bgSet);
  return 0.45 * tokDice + 0.55 * bgDice;
}

/**
 * Deterministic SimHash bucket signatures for sub-quadratic neighbor pre-filtering
 * when asset count is large (> 128).
 */
function simHashBucketKeys(vec: readonly number[], bands = 4, bitsPerBand = 8): string[] {
  const keys: string[] = [];
  const totalBits = bands * bitsPerBand;
  const dim = vec.length;
  if (!dim) return keys;
  for (let band = 0; band < bands; band += 1) {
    let code = 0;
    for (let bit = 0; bit < bitsPerBand; bit += 1) {
      const bitIdx = band * bitsPerBand + bit;
      // Deterministic pseudo-random projection using simple LCG over (bitIdx, j)
      let dot = 0;
      let state = (bitIdx + 1) * 2654435761;
      for (let j = 0; j < dim; j += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const sign = (state & 1) === 0 ? 1 : -1;
        dot += (Number(vec[j]) || 0) * sign;
      }
      if (dot >= 0) code |= 1 << bit;
    }
    keys.push(`${band}:${code}`);
  }
  void totalBits;
  return keys;
}

function buildClustersFromPairs(
  assets: readonly ClusterableScanAsset[],
  pairs: readonly AssetSimilarityPair[],
  usedFallback: boolean,
  candidatePairCount: number,
): AssetClusteringResult {
  const idToIndex = new Map(assets.map((a, idx) => [a.id, idx]));
  const uf = new UnionFind(assets.length);
  for (const pair of pairs) {
    const li = idToIndex.get(pair.leftId);
    const ri = idToIndex.get(pair.rightId);
    if (li !== undefined && ri !== undefined) uf.union(li, ri);
  }

  const componentMembers = new Map<number, number[]>();
  for (let i = 0; i < assets.length; i += 1) {
    const root = uf.find(i);
    const list = componentMembers.get(root) || [];
    list.push(i);
    componentMembers.set(root, list);
  }

  const clusters: AssetCluster[] = [];
  let seq = 0;
  for (const indices of componentMembers.values()) {
    if (indices.length < 2) continue;
    seq += 1;
    const memberIds = indices.map((idx) => assets[idx].id).sort();
    const memberSet = new Set(memberIds);
    const memberPairs = pairs.filter((p) => memberSet.has(p.leftId) && memberSet.has(p.rightId));
    const maxSimilarity = memberPairs.reduce((m, p) => Math.max(m, p.similarity), 0);
    const hasDup = memberPairs.some((p) => p.relation === 'duplicate');
    const method: AssetCluster['method'] = memberPairs.some((p) => p.method === 'vector')
      ? 'vector'
      : 'lexical_fallback';
    clusters.push({
      clusterId: `cluster-${seq}`,
      memberIds,
      representativeId: memberIds[0],
      maxSimilarity: Number(maxSimilarity.toFixed(6)),
      relation: hasDup ? 'duplicate' : 'related',
      method,
    });
  }

  const sortedPairs = [...pairs].sort(
    (a, b) => b.similarity - a.similarity || a.leftId.localeCompare(b.leftId) || a.rightId.localeCompare(b.rightId),
  );
  return {
    clusters,
    pairs: sortedPairs,
    duplicatePairs: sortedPairs.filter((p) => p.relation === 'duplicate'),
    relatedPairs: sortedPairs.filter((p) => p.relation === 'related'),
    usedFallback,
    candidatePairCount,
  };
}

/**
 * Synchronous nearest-neighbor / connected-components asset clustering.
 * Uses pre-supplied vectors when available; otherwise runs deterministic
 * token/character-bigram inverted-index fallback (zero IO, zero LLM calls).
 */
export function clusterScanAssetsSync(
  assets: readonly ClusterableScanAsset[],
  options: Omit<ClusterScanAssetsOptions, 'embedTexts'> = {},
): AssetClusteringResult {
  if (assets.length < 2) {
    return {
      clusters: [],
      pairs: [],
      duplicatePairs: [],
      relatedPairs: [],
      usedFallback: false,
      candidatePairCount: 0,
    };
  }

  const relatedThreshold = options.relatedThreshold ?? CLUSTER_RELATED_THRESHOLD;
  const duplicateThreshold = options.duplicateThreshold ?? CLUSTER_DUPLICATE_THRESHOLD;
  const maxNeighbors = Math.max(2, options.maxNeighborsPerItem ?? 20);

  const resolvedVectors = assets.map((asset) => {
    const v = options.vectors?.get(asset.id) ?? asset.vector;
    return Array.isArray(v) && v.length > 0 ? v : null;
  });

  const vectorCount = resolvedVectors.filter(Boolean).length;
  const useVectors = vectorCount >= 2;
  const usedFallback = vectorCount < assets.length;

  const lexicalFeats = assets.map((a) => ({
    tokSet: new Set(tokenizeHybridText(`${a.title} ${a.matchText}`)),
    bgSet: charBigramSet(`${a.title} ${a.matchText}`),
    duplicateKey: a.duplicateKey,
  }));

  // Candidate generation (avoids unbounded global work for large N)
  const candidatePairs = new Set<string>();
  const addPair = (i: number, j: number) => {
    if (i === j) return;
    if (assets[i].kind !== assets[j].kind) return;
    const lo = Math.min(i, j);
    const hi = Math.max(i, j);
    candidatePairs.add(`${lo}:${hi}`);
  };

  if (assets.length <= 128) {
    for (let i = 0; i < assets.length; i += 1) {
      for (let j = i + 1; j < assets.length; j += 1) {
        addPair(i, j);
      }
    }
  } else {
    // Inverted index over duplicateKey, tokens, and SimHash bands
    const buckets = new Map<string, number[]>();
    const pushBucket = (key: string, idx: number) => {
      const list = buckets.get(key) || [];
      if (list.length < 64) {
        list.push(idx);
        buckets.set(key, list);
      }
    };
    for (let i = 0; i < assets.length; i += 1) {
      if (assets[i].duplicateKey) pushBucket(`dk:${assets[i].duplicateKey}`, i);
      const vec = resolvedVectors[i];
      if (vec) {
        for (const hk of simHashBucketKeys(vec)) pushBucket(`sh:${assets[i].kind}:${hk}`, i);
      } else {
        for (const tok of lexicalFeats[i].tokSet) pushBucket(`tk:${assets[i].kind}:${tok}`, i);
      }
    }
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      for (let a = 0; a < list.length; a += 1) {
        for (let b = a + 1; b < list.length; b += 1) {
          addPair(list[a], list[b]);
        }
      }
    }
  }

  // Score candidate pairs and keep top-k neighbors per item above relatedThreshold
  const perItemNeighbors = new Map<number, Array<{ peer: number; similarity: number; method: 'vector' | 'lexical_fallback' }>>();
  for (const key of candidatePairs) {
    const [liStr, riStr] = key.split(':');
    const i = Number(liStr);
    const j = Number(riStr);
    const va = resolvedVectors[i];
    const vb = resolvedVectors[j];

    let similarity = 0;
    let method: 'vector' | 'lexical_fallback' = 'lexical_fallback';
    if (va && vb) {
      const cos = cosineScore(va, vb);
      if (Number.isFinite(cos)) {
        similarity = cos;
        method = 'vector';
      } else {
        similarity = lexicalSimilarity(lexicalFeats[i], lexicalFeats[j]);
      }
    } else {
      similarity = lexicalSimilarity(lexicalFeats[i], lexicalFeats[j]);
    }

    if (similarity < relatedThreshold) continue;
    const listI = perItemNeighbors.get(i) || [];
    listI.push({ peer: j, similarity, method });
    perItemNeighbors.set(i, listI);

    const listJ = perItemNeighbors.get(j) || [];
    listJ.push({ peer: i, similarity, method });
    perItemNeighbors.set(j, listJ);
  }

  const emittedKeys = new Set<string>();
  const pairs: AssetSimilarityPair[] = [];
  for (const [idx, neighbors] of perItemNeighbors) {
    neighbors.sort((a, b) => b.similarity - a.similarity || a.peer - b.peer);
    for (const edge of neighbors.slice(0, maxNeighbors)) {
      const lo = Math.min(idx, edge.peer);
      const hi = Math.max(idx, edge.peer);
      const pairKey = `${lo}:${hi}`;
      if (emittedKeys.has(pairKey)) continue;
      emittedKeys.add(pairKey);
      const left = assets[lo];
      const right = assets[hi];
      pairs.push({
        leftId: left.id,
        rightId: right.id,
        similarity: Number(edge.similarity.toFixed(6)),
        relation: edge.similarity >= duplicateThreshold ? 'duplicate' : 'related',
        method: edge.method,
      });
    }
  }

  return buildClustersFromPairs(assets, pairs, !useVectors || usedFallback, candidatePairs.size);
}

/**
 * Async nearest-neighbor clustering supporting an optional `embedTexts` provider.
 * Deterministically falls back to lexical similarity when embeddings are absent or fail.
 */
export async function clusterScanAssets(
  assets: readonly ClusterableScanAsset[],
  options: ClusterScanAssetsOptions = {},
): Promise<AssetClusteringResult> {
  if (assets.length < 2) {
    return clusterScanAssetsSync(assets, options);
  }

  const vectors = new Map<string, number[]>(options.vectors || []);
  for (const asset of assets) {
    if (asset.vector?.length && !vectors.has(asset.id)) {
      vectors.set(asset.id, asset.vector);
    }
  }

  const missing = assets.filter((a) => !vectors.has(a.id));
  if (missing.length > 0 && options.embedTexts) {
    try {
      const embedded = await options.embedTexts(missing.map((a) => a.matchText || a.title));
      for (let i = 0; i < missing.length; i += 1) {
        const vec = embedded[i];
        if (Array.isArray(vec) && vec.length > 0) {
          vectors.set(missing[i].id, vec);
        }
      }
    } catch {
      // Deterministic cold-start fallback handles missing vectors cleanly.
    }
  }

  return clusterScanAssetsSync(assets, { ...options, vectors });
}

// ── Pluggable NLI Contradiction Pre-screener ─────────────────────────────

export type NliLabel = 'entailment' | 'neutral' | 'contradiction';

export interface NliScores {
  entailment: number;
  neutral: number;
  contradiction: number;
  label: NliLabel;
}

export type NliScorer = (premise: string, hypothesis: string) => Promise<NliScores> | NliScores;
export type SyncNliScorer = (premise: string, hypothesis: string) => NliScores;

const NEGATION_MARKERS = [
  '禁止', '严禁', '不得', '不可', '不能', '不要', '切勿', '避免', '无需', '不用', '不许', '拒绝',
  'never', 'do not', "don't", 'must not', 'cannot', "can't", 'forbid', 'prohibit', 'avoid', 'disable', 'disallow',
];

const OBLIGATION_MARKERS = [
  '必须', '务必', '应当', '应该', '需要', '始终', '总是', '允许', '可以', '启用', '开启', '采用', '使用',
  'must', 'always', 'should', 'require', 'allow', 'enable', 'prefer',
];

const ANTONYM_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['中文', '英文'],
  ['简体', '繁体'],
  ['白话', '术语'],
  ['详细', '简短'],
  ['公开', '私有'],
  ['同步', '异步'],
  ['启用', '禁用'],
  ['开启', '关闭'],
  ['允许', '禁止'],
  ['必须', '禁止'],
  ['始终', '从不'],
  ['先', '后'],
  ['json', 'markdown'],
  ['yaml', 'json'],
  ['always', 'never'],
  ['enable', 'disable'],
  ['allow', 'deny'],
  ['public', 'private'],
  ['sync', 'async'],
  ['concise', 'detailed'],
];

const POLARITY_STOP_TOKENS = new Set([
  '禁止', '严禁', '不得', '不可', '不能', '不要', '切勿', '避免', '无需', '不用', '不许', '必须',
  '务必', '应当', '应该', '需要', '始终', '总是', '允许', '可以', '启用', '开启', '采用', '使用',
  'never', 'must', 'always', 'should', 'require', 'allow', 'enable', 'disable', 'avoid', 'forbid',
]);

function hasAnyMarker(textLower: string, markers: readonly string[]): boolean {
  return markers.some((m) => textLower.includes(m));
}

function extractNumbers(text: string): string[] {
  return (text.match(/\d+(?:\.\d+)?/g) || []).filter(Boolean);
}

/**
 * Deterministic rule/antonym/negation conflict heuristic NLI scorer.
 * Requires zero external weights, zero downloads, and zero LLM calls.
 */
export function heuristicNliScore(premise: string, hypothesis: string): NliScores {
  const pRaw = String(premise || '').normalize('NFKC').trim();
  const hRaw = String(hypothesis || '').normalize('NFKC').trim();
  const pLower = pRaw.toLowerCase();
  const hLower = hRaw.toLowerCase();

  if (!pLower || !hLower) {
    return { entailment: 0, neutral: 1, contradiction: 0, label: 'neutral' };
  }

  const pTokens = new Set(tokenizeHybridText(pLower).filter((t) => !POLARITY_STOP_TOKENS.has(t)));
  const hTokens = new Set(tokenizeHybridText(hLower).filter((t) => !POLARITY_STOP_TOKENS.has(t)));
  const topicSim = diceSimilarity(pTokens, hTokens);
  const bgSim = diceSimilarity(charBigramSet(pLower), charBigramSet(hLower));

  if (topicSim < 0.15 && bgSim < 0.25) {
    return { entailment: 0.05, neutral: 0.90, contradiction: 0.05, label: 'neutral' };
  }

  let conflictStrength = 0;

  // 1) Polarity asymmetry (negation/prohibition vs affirmative obligation/permission)
  const pNeg = hasAnyMarker(pLower, NEGATION_MARKERS);
  const hNeg = hasAnyMarker(hLower, NEGATION_MARKERS);
  const pObl = hasAnyMarker(pLower, OBLIGATION_MARKERS);
  const hObl = hasAnyMarker(hLower, OBLIGATION_MARKERS);

  if ((pNeg && hObl && !hNeg) || (hNeg && pObl && !pNeg) || (pNeg !== hNeg && (topicSim >= 0.25 || bgSim >= 0.35))) {
    conflictStrength += 0.65;
  }

  // 2) Direct antonym opposition on shared topic
  for (const [left, right] of ANTONYM_PAIRS) {
    const pHasL = pLower.includes(left);
    const pHasR = pLower.includes(right);
    const hHasL = hLower.includes(left);
    const hHasR = hLower.includes(right);
    if ((pHasL && hHasR && !pHasR && !hHasL) || (pHasR && hHasL && !pHasL && !hHasR)) {
      conflictStrength += 0.60;
      break;
    }
  }

  // 3) Conflicting numeric thresholds on high-overlap statements
  if (topicSim >= 0.35 || bgSim >= 0.45) {
    const pNums = extractNumbers(pLower);
    const hNums = extractNumbers(hLower);
    if (pNums.length > 0 && hNums.length > 0 && pNums.join(',') !== hNums.join(',')) {
      conflictStrength += 0.45;
    }
  }

  if (conflictStrength >= 0.55) {
    const contradiction = Math.min(0.95, Math.max(0.60, conflictStrength));
    const neutral = Number(((1 - contradiction) * 0.8).toFixed(4));
    const entailment = Number((1 - contradiction - neutral).toFixed(4));
    return { entailment, neutral, contradiction: Number(contradiction.toFixed(4)), label: 'contradiction' };
  }

  if (bgSim >= 0.72 || topicSim >= 0.65) {
    const entailment = Math.min(0.92, Math.max(0.55, bgSim));
    const neutral = Number(((1 - entailment) * 0.85).toFixed(4));
    const contradiction = Number((1 - entailment - neutral).toFixed(4));
    return { entailment: Number(entailment.toFixed(4)), neutral, contradiction, label: 'entailment' };
  }

  const entailment = Number((0.25 * topicSim).toFixed(4));
  const contradiction = Number((0.2 * conflictStrength).toFixed(4));
  const neutral = Number(Math.max(0, 1 - entailment - contradiction).toFixed(4));
  return { entailment, neutral, contradiction, label: 'neutral' };
}

export interface ContradictionCandidate {
  leftId: string;
  rightId: string;
  clusterId: string;
  scores: NliScores;
  reason: string;
}

function collectClusterPairs(
  assets: readonly ClusterableScanAsset[],
  clusters: readonly AssetCluster[],
  maxPairs: number,
): Array<{ left: ClusterableScanAsset; right: ClusterableScanAsset; clusterId: string }> {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const seenPairs = new Set<string>();
  const out: Array<{ left: ClusterableScanAsset; right: ClusterableScanAsset; clusterId: string }> = [];

  for (const cluster of clusters) {
    const members = cluster.memberIds.map((id) => byId.get(id)).filter((a): a is ClusterableScanAsset => Boolean(a));
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        if (out.length >= maxPairs) return out;
        const left = members[i];
        const right = members[j];
        const key = left.id < right.id ? `${left.id}\0${right.id}` : `${right.id}\0${left.id}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        out.push({ left, right, clusterId: cluster.clusterId });
      }
    }
  }
  return out;
}

export function screenClusterContradictionsSync(
  assets: readonly ClusterableScanAsset[],
  clusters: readonly AssetCluster[],
  options: { nliScorer?: SyncNliScorer; contradictionThreshold?: number; maxPairs?: number } = {},
): ContradictionCandidate[] {
  const scorer = options.nliScorer ?? heuristicNliScore;
  const threshold = options.contradictionThreshold ?? DEFAULT_NLI_CONTRADICTION_THRESHOLD;
  const pairs = collectClusterPairs(assets, clusters, Math.max(1, options.maxPairs ?? 100));
  const out: ContradictionCandidate[] = [];

  for (const { left, right, clusterId } of pairs) {
    const scores = scorer(left.matchText || left.title, right.matchText || right.title);
    if (scores.label === 'contradiction' || scores.contradiction >= threshold) {
      out.push({
        leftId: left.id,
        rightId: right.id,
        clusterId,
        scores,
        reason: `nli_contradiction:${scores.contradiction.toFixed(2)}`,
      });
    }
  }
  return out;
}

export async function screenClusterContradictions(
  assets: readonly ClusterableScanAsset[],
  clusters: readonly AssetCluster[],
  options: { nliScorer?: NliScorer; contradictionThreshold?: number; maxPairs?: number } = {},
): Promise<ContradictionCandidate[]> {
  const scorer: NliScorer = options.nliScorer ?? heuristicNliScore;
  const threshold = options.contradictionThreshold ?? DEFAULT_NLI_CONTRADICTION_THRESHOLD;
  const pairs = collectClusterPairs(assets, clusters, Math.max(1, options.maxPairs ?? 100));
  const out: ContradictionCandidate[] = [];

  for (const { left, right, clusterId } of pairs) {
    const scores = await scorer(left.matchText || left.title, right.matchText || right.title);
    if (scores.label === 'contradiction' || scores.contradiction >= threshold) {
      out.push({
        leftId: left.id,
        rightId: right.id,
        clusterId,
        scores,
        reason: `nli_contradiction:${scores.contradiction.toFixed(2)}`,
      });
    }
  }
  return out;
}

// ── Exponential Time-Decay Activity Scoring ──────────────────────────────

export interface ActivityScoreInput {
  citationCount: number;
  daysSinceLastCitation: number;
  positiveReviewCount?: number;
  negativeReviewCount?: number;
  overrideCount?: number;
  halfLifeDays?: number;
}

export interface DecayedActivityScore {
  score: number;
  decayFactor: number;
  citationSignal: number;
  reviewSignal: number;
  overridePenalty: number;
  stale: boolean;
}

/**
 * Exponential half-life decay activity score:
 *   decayFactor = 0.5 ^ (daysSinceLastCitation / halfLifeDays)
 *   citationSignal = ln(1 + citationCount) * decayFactor
 *   reviewSignal = 0.5 * positiveReviews - 0.4 * negativeReviews
 *   overridePenalty = 0.35 * overrideCount
 */
export function computeDecayedActivityScore(input: ActivityScoreInput): DecayedActivityScore {
  const halfLifeDays = Math.max(1, input.halfLifeDays ?? DEFAULT_ACTIVITY_HALF_LIFE_DAYS);
  const days = Math.max(0, Number.isFinite(input.daysSinceLastCitation) ? input.daysSinceLastCitation : halfLifeDays * 2);
  const citations = Math.max(0, Number.isFinite(input.citationCount) ? input.citationCount : 0);
  const positiveReviews = Math.max(0, input.positiveReviewCount ?? 0);
  const negativeReviews = Math.max(0, input.negativeReviewCount ?? 0);
  const overrides = Math.max(0, input.overrideCount ?? 0);

  const decayFactor = Math.pow(0.5, days / halfLifeDays);
  const citationSignal = Math.log1p(citations) * decayFactor;
  const reviewSignal = positiveReviews * 0.5 - negativeReviews * 0.4;
  const overridePenalty = overrides * 0.35;
  const score = Math.max(0, citationSignal + reviewSignal - overridePenalty);
  const stale = (citations === 0 && days >= halfLifeDays) || (decayFactor < 0.25 && positiveReviews === 0);

  return {
    score: Number(score.toFixed(6)),
    decayFactor: Number(decayFactor.toFixed(6)),
    citationSignal: Number(citationSignal.toFixed(6)),
    reviewSignal: Number(reviewSignal.toFixed(6)),
    overridePenalty: Number(overridePenalty.toFixed(6)),
    stale,
  };
}
