/**
 * P3-1 Hybrid retrieval & ranking for Markdown-first `ONTOLOGY.md`.
 *
 * Implements:
 *   - CJK bigram + word tokenization + Okapi BM25 (`computeBm25Scores`)
 *   - Reciprocal Rank Fusion (`reciprocalRankFusion`, default k = 60)
 *   - 1–2 hop `[[entity]]` / `[[skill:<slug>]]` / `[[ontology:<id>]]` bipartite graph diffusion
 *   - Maximal Marginal Relevance (`mmrSelect`) diversity budget selection
 *   - Strictly synchronous `rankOntologyMdItemsSync` (zero IO / zero async) for `query.ts` & `standing.ts`
 *   - Async `rankOntologyMdItemsHybrid` (BM25 + embeddings + RRF + graph diffusion + MMR) with deterministic fallback
 *
 * §3.1 Guardrail ②: callers MUST run deterministic scope filtering (`ontologyMdVisibleToTask` /
 * `visibleForInventory`) BEFORE calling these rankers, and these rankers additionally enforce
 * `visibleDocIds` bounds so graph diffusion never crosses into `owner_only` or mismatched scopes.
 */
import { cosineScore, embedForDedup } from '../../recall/similarity';
import { classifyWikiTarget, extractWikiLinks, type OntologyMdDocument } from './model';

export const RRF_DEFAULT_K = 60;
export const DEFAULT_BM25_K1 = 1.2;
export const DEFAULT_BM25_B = 0.75;
export const DEFAULT_MMR_LAMBDA = 0.7;

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'of', 'on', 'or', 'that', 'the', 'to', 'with',
  '的', '了', '和', '与', '及', '在', '是', '有', '被', '把', '将', '对',
]);

export function normalizeHybridText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

/**
 * Tokenizes mixed Chinese/English text into lowercase ASCII words and overlapping
 * 2-char CJK bigrams (preserving term frequency for BM25).
 */
export function tokenizeHybridText(value: string): string[] {
  const raw = String(value || '').normalize('NFKC').toLowerCase();
  if (!raw.trim()) return [];
  const tokens: string[] = [];
  const parts = raw.split(/[\s,，、；;。？！?!：:()（）【】[\]{}<>《》"'`~|\\/@#$%^&*+=]+/).filter(Boolean);
  for (const part of parts) {
    // Extract ASCII alphanumeric words (and subwords split by - / _)
    for (const word of part.match(/[a-z0-9_-]+/g) || []) {
      if (word.length >= 2 && !STOPWORDS.has(word)) {
        tokens.push(word);
      }
      if (word.includes('-') || word.includes('_')) {
        for (const sub of word.split(/[-_]+/)) {
          if (sub.length >= 2 && !STOPWORDS.has(sub)) {
            tokens.push(sub);
          }
        }
      }
    }
    // Extract CJK character runs and emit 2-char bigrams (or 1-char for singletons)
    for (const cjk of part.match(/[\u4e00-\u9fff]+/g) || []) {
      if (cjk.length === 1) {
        if (!STOPWORDS.has(cjk)) tokens.push(cjk);
        continue;
      }
      for (let i = 0; i < cjk.length - 1; i += 1) {
        const bg = cjk.slice(i, i + 2);
        if (!STOPWORDS.has(bg)) tokens.push(bg);
      }
    }
  }
  return tokens;
}

export function uniqueTokenSet(value: string): Set<string> {
  return new Set(tokenizeHybridText(value));
}

export function tokenJaccardSimilarity(leftTokens: ReadonlySet<string>, rightTokens: ReadonlySet<string>): number {
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = leftTokens.size <= rightTokens.size
    ? [leftTokens, rightTokens]
    : [rightTokens, leftTokens];
  for (const tok of smaller) {
    if (larger.has(tok)) intersection += 1;
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export interface Bm25Document {
  id: string;
  text: string;
  tokens?: readonly string[];
}

/**
 * Computes Okapi BM25 scores over `docs` for one or multiple query strings.
 * Uses Lucene-style non-negative IDF (`ln(1 + (N - df + 0.5) / (df + 0.5))`)
 * so small personal ontologies with 1–5 records still rank cleanly.
 */
export function computeBm25Scores(
  docs: readonly Bm25Document[],
  queryOrQueries: string | readonly string[],
  options: { k1?: number; b?: number } = {},
): Map<string, number> {
  const scores = new Map<string, number>();
  if (!docs.length) return scores;

  const queries = (Array.isArray(queryOrQueries) ? queryOrQueries : [queryOrQueries])
    .map((q) => String(q || '').trim())
    .filter(Boolean);
  if (!queries.length) {
    for (const doc of docs) scores.set(doc.id, 0);
    return scores;
  }

  const k1 = options.k1 ?? DEFAULT_BM25_K1;
  const b = options.b ?? DEFAULT_BM25_B;
  const N = docs.length;

  const docTermFreqs: Array<{ id: string; len: number; tf: Map<string, number> }> = [];
  const df = new Map<string, number>();
  let totalLen = 0;

  for (const doc of docs) {
    const tokens = doc.tokens ? [...doc.tokens] : tokenizeHybridText(doc.text);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    for (const tok of tf.keys()) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    totalLen += tokens.length;
    docTermFreqs.push({ id: doc.id, len: tokens.length, tf });
  }

  const avgdl = totalLen > 0 ? totalLen / N : 1;

  for (const doc of docTermFreqs) {
    let bestScore = 0;
    for (const query of queries) {
      const qTokens = [...new Set(tokenizeHybridText(query))];
      if (!qTokens.length) continue;
      let qScore = 0;
      for (const tok of qTokens) {
        const freq = doc.tf.get(tok) ?? 0;
        if (freq <= 0) continue;
        const docFreq = df.get(tok) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + k1 * (1 - b + b * (doc.len / avgdl));
        qScore += idf * ((freq * (k1 + 1)) / (denom || 1));
      }
      if (qScore > bestScore) bestScore = qScore;
    }
    scores.set(doc.id, bestScore);
  }

  return scores;
}

export interface RrfInputList {
  items: ReadonlyArray<{ id: string; score?: number }>;
  weight?: number;
}

/**
 * Reciprocal Rank Fusion (`score(d) = sum_i weight_i / (k + rank_i(d))`).
 * Items with explicit non-positive `score <= 0` are excluded from that list's rank votes.
 */
export function reciprocalRankFusion(
  lists: readonly RrfInputList[],
  k = RRF_DEFAULT_K,
): Map<string, number> {
  const safeK = Math.max(1, k);
  const fused = new Map<string, number>();

  for (const list of lists) {
    const weight = list.weight ?? 1;
    if (weight <= 0 || !list.items.length) continue;

    const filtered = list.items.filter((item) => item.score === undefined || item.score > 0);
    if (!filtered.length) continue;

    const hasExplicitScores = filtered.some((item) => item.score !== undefined);
    const ordered = hasExplicitScores
      ? [...filtered].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.id.localeCompare(b.id))
      : filtered;

    const seenInList = new Set<string>();
    let rank = 0;
    for (const item of ordered) {
      if (seenInList.has(item.id)) continue;
      seenInList.add(item.id);
      rank += 1;
      fused.set(item.id, (fused.get(item.id) ?? 0) + weight / (safeK + rank));
    }
  }

  return fused;
}

export interface VisibleWikilinkGraph {
  visibleDocIds: ReadonlySet<string>;
  itemToHubs: Map<string, Set<string>>;
  hubToItems: Map<string, Set<string>>;
  hubLabels: Map<string, string>;
}

export interface HybridRankCandidate {
  id: string;
  docId: string;
  title: string;
  text: string;
  links?: readonly string[];
  baseScore?: number;
  charCost?: number;
  updatedAt?: string;
}

function normalizeHubKey(rawTarget: string, visibleDocIds: ReadonlySet<string>): { key: string; label: string } | null {
  const { target, targetKind } = classifyWikiTarget(rawTarget);
  if (!target) return null;
  if (targetKind === 'ontology') {
    const docPart = target.split('#')[0].split('/')[0].trim();
    // §3.1 Guardrail ②: never construct or traverse hubs targeting non-visible ontologies.
    if (!docPart || !visibleDocIds.has(docPart)) return null;
    return { key: `ontology:${docPart.toLowerCase()}`, label: docPart };
  }
  if (targetKind === 'skill') {
    const slug = target.toLowerCase();
    return slug ? { key: `skill:${slug}`, label: target } : null;
  }
  const ent = target.replace(/^\[\[|\]\]$/g, '').trim();
  return ent ? { key: `entity:${ent.toLowerCase()}`, label: ent } : null;
}

/**
 * Builds an undirected bipartite graph (`item <-> wikilink hub`) strictly bounded
 * to `visibleDocs` / `visibleDocIds`.
 */
export function buildVisibleWikilinkGraph(
  visibleDocs: readonly OntologyMdDocument[],
  candidates: readonly HybridRankCandidate[],
  explicitVisibleDocIds?: ReadonlySet<string>,
): VisibleWikilinkGraph {
  const visibleDocIds = explicitVisibleDocIds ?? new Set(visibleDocs.map((doc) => doc.id));
  const itemToHubs = new Map<string, Set<string>>();
  const hubToItems = new Map<string, Set<string>>();
  const hubLabels = new Map<string, string>();

  const connect = (itemId: string, hubKey: string, label: string) => {
    let hubs = itemToHubs.get(itemId);
    if (!hubs) {
      hubs = new Set<string>();
      itemToHubs.set(itemId, hubs);
    }
    hubs.add(hubKey);

    let items = hubToItems.get(hubKey);
    if (!items) {
      items = new Set<string>();
      hubToItems.set(hubKey, items);
    }
    items.add(itemId);
    if (!hubLabels.has(hubKey)) hubLabels.set(hubKey, label);
  };

  // Index visible entity names and doc links for enrichment
  const docEntityMap = new Map<string, Map<string, string[]>>();
  for (const doc of visibleDocs) {
    if (!visibleDocIds.has(doc.id)) continue;
    const entLinks = new Map<string, string[]>();
    for (const ent of doc.parsed.entities) {
      const targets: string[] = [ent.name];
      for (const rel of ent.relations) {
        if (rel.targetKind === 'skill') targets.push(`skill:${rel.target}`);
        else if (rel.targetKind === 'ontology') targets.push(`ontology:${rel.target}`);
        else targets.push(rel.target);
      }
      entLinks.set(ent.name.toLowerCase(), targets);
      if (ent.anchorId) entLinks.set(ent.anchorId, targets);
    }
    docEntityMap.set(doc.id, entLinks);
  }

  for (const candidate of candidates) {
    if (!visibleDocIds.has(candidate.docId)) continue;
    const rawLinks = new Set<string>([
      ...(candidate.links || []),
      ...extractWikiLinks(candidate.text),
      ...extractWikiLinks(candidate.title),
    ]);

    // If this candidate represents an entity or matches a visible entity name, connect its hub.
    const docEnts = docEntityMap.get(candidate.docId);
    const titleLower = candidate.title.trim().toLowerCase();
    if (candidate.id.startsWith('md-entity:') && titleLower) {
      rawLinks.add(candidate.title.trim());
    }
    if (docEnts) {
      const entTargets = docEnts.get(titleLower);
      if (entTargets) {
        for (const t of entTargets) rawLinks.add(t);
      }
      // Connect mentions of visible entity names in the same doc
      const lowerText = `${candidate.title} ${candidate.text}`.toLowerCase();
      for (const [entName] of docEnts) {
        if (entName.length >= 2 && !entName.startsWith('e_') && lowerText.includes(entName)) {
          rawLinks.add(entName);
        }
      }
    }

    for (const rawLink of rawLinks) {
      const hub = normalizeHubKey(rawLink, visibleDocIds);
      if (hub) connect(candidate.id, hub.key, hub.label);
    }
  }

  return { visibleDocIds, itemToHubs, hubToItems, hubLabels };
}

/**
 * Performs 1–2 hop bipartite graph diffusion from lexical/semantic seeds and
 * query-mentioned visible wikilink hubs. Strictly bounded to `graph`.
 */
export function diffuseGraphScores(
  seedScores: ReadonlyMap<string, number>,
  graph: VisibleWikilinkGraph,
  queryOrQueries: string | readonly string[],
  options: { hops?: 1 | 2; hop1Decay?: number; hop2Decay?: number } = {},
): Map<string, number> {
  const hops = options.hops ?? 2;
  const hop1Decay = options.hop1Decay ?? 0.45;
  const hop2Decay = options.hop2Decay ?? 0.20;
  const out = new Map<string, number>();

  const queries = (Array.isArray(queryOrQueries) ? queryOrQueries : [queryOrQueries])
    .map((q) => String(q || '').toLowerCase())
    .filter(Boolean);

  // Direct hub activation from query text (only hubs present in visibleDocs).
  for (const [hubKey, items] of graph.hubToItems) {
    const label = (graph.hubLabels.get(hubKey) || '').toLowerCase();
    if (label.length < 2) continue;
    if (queries.some((q) => q.includes(label))) {
      const weight = 1 / Math.sqrt(Math.max(1, items.size));
      for (const itemId of items) {
        out.set(itemId, (out.get(itemId) ?? 0) + weight * hop1Decay);
      }
    }
  }

  // Hop 1: seed item -> shared hub -> neighbor item
  const hop1Activated = new Map<string, number>();
  for (const [itemId, seed] of seedScores) {
    if (seed <= 0) continue;
    const hubs = graph.itemToHubs.get(itemId);
    if (!hubs) continue;
    for (const hubKey of hubs) {
      const neighbors = graph.hubToItems.get(hubKey);
      if (!neighbors || neighbors.size <= 1) continue;
      const norm = 1 / Math.sqrt(neighbors.size);
      for (const neighborId of neighbors) {
        if (neighborId === itemId) continue;
        const delta = seed * hop1Decay * norm;
        hop1Activated.set(neighborId, (hop1Activated.get(neighborId) ?? 0) + delta);
        out.set(neighborId, (out.get(neighborId) ?? 0) + delta);
      }
    }
  }

  // Hop 2: hop-1 activated item -> shared hub -> 2-hop item
  if (hops >= 2) {
    for (const [itemId, h1Score] of hop1Activated) {
      if (h1Score <= 0) continue;
      const hubs = graph.itemToHubs.get(itemId);
      if (!hubs) continue;
      for (const hubKey of hubs) {
        const neighbors = graph.hubToItems.get(hubKey);
        if (!neighbors || neighbors.size <= 1) continue;
        const norm = 1 / Math.sqrt(neighbors.size);
        for (const neighborId of neighbors) {
          if (neighborId === itemId || (seedScores.get(neighborId) ?? 0) > 0) continue;
          const delta = h1Score * hop2Decay * norm;
          out.set(neighborId, (out.get(neighborId) ?? 0) + delta);
        }
      }
    }
  }

  return out;
}

export interface MmrCandidate {
  id: string;
  text: string;
  score: number;
  charCost?: number;
}

/**
 * Maximal Marginal Relevance greedy diversity selection within item count and char budgets.
 */
export function mmrSelect<T extends MmrCandidate>(
  candidates: readonly T[],
  options: {
    maxItems: number;
    maxTotalChars?: number;
    lambda?: number;
    vectors?: ReadonlyMap<string, number[]>;
  },
): T[] {
  const maxItems = Math.max(0, Math.floor(options.maxItems));
  if (maxItems === 0 || !candidates.length) return [];

  const lambda = Math.max(0, Math.min(1, options.lambda ?? DEFAULT_MMR_LAMBDA));
  const maxTotalChars = options.maxTotalChars;

  const sorted = [...candidates].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const maxScore = Math.max(...sorted.map((c) => c.score), 0);
  const minScore = Math.min(...sorted.map((c) => c.score), 0);
  const span = maxScore - minScore;

  const normRel = (score: number): number => {
    if (span > 0) return (score - minScore) / span;
    return maxScore > 0 ? 1 : 0;
  };

  const tokenCache = new Map<string, Set<string>>();
  const getTokens = (id: string, text: string): Set<string> => {
    let set = tokenCache.get(id);
    if (!set) {
      set = uniqueTokenSet(text);
      tokenCache.set(id, set);
    }
    return set;
  };

  const pairSimilarity = (a: T, b: T): number => {
    const va = options.vectors?.get(a.id);
    const vb = options.vectors?.get(b.id);
    if (va && vb) {
      const cos = cosineScore(va, vb);
      if (Number.isFinite(cos)) return Math.max(0, Math.min(1, cos));
    }
    return tokenJaccardSimilarity(getTokens(a.id, a.text), getTokens(b.id, b.text));
  };

  const selected: T[] = [];
  const remaining = [...sorted];
  let usedChars = 0;

  while (selected.length < maxItems && remaining.length > 0) {
    let bestIdx = -1;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      const cost = cand.charCost ?? cand.text.length;
      if (maxTotalChars !== undefined && selected.length > 0 && usedChars + cost > maxTotalChars) {
        continue;
      }
      const rel = normRel(cand.score);
      let maxSim = 0;
      for (const picked of selected) {
        const sim = pairSimilarity(cand, picked);
        if (sim > maxSim) maxSim = sim;
      }
      const mmr = selected.length === 0
        ? rel
        : lambda * rel - (1 - lambda) * maxSim;

      if (mmr > bestMmr + 1e-12 || (Math.abs(mmr - bestMmr) <= 1e-12 && cand.score > (remaining[bestIdx]?.score ?? -Infinity))) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) break;
    const [chosen] = remaining.splice(bestIdx, 1);
    selected.push(chosen);
    usedChars += chosen.charCost ?? chosen.text.length;
  }

  return selected;
}

export interface HybridRankOptions {
  query: string;
  queries?: readonly string[];
  /** Visible documents only — caller MUST enforce §3.1 scope filtering beforehand. */
  visibleDocs?: readonly OntologyMdDocument[];
  /** Explicit visible doc IDs (defaults to `visibleDocs` IDs when provided). */
  visibleDocIds?: ReadonlySet<string>;
  maxItems?: number;
  maxTotalChars?: number;
  mmrLambda?: number;
  enableMmr?: boolean;
  enableGraphDiffusion?: boolean;
  rrfK?: number;
  /** When true, keeps items even if query scores are zero (e.g. L1 standing diversity pruning). */
  includeUnmatched?: boolean;
}

export interface HybridRankedItem<T extends HybridRankCandidate = HybridRankCandidate> {
  item: T;
  score: number;
  bm25Score: number;
  semanticScore: number;
  graphScore: number;
  rrfScore: number;
  retrieval: 'lexical' | 'semantic' | 'hybrid' | 'graph';
}

export interface HybridRankResult<T extends HybridRankCandidate = HybridRankCandidate> {
  items: HybridRankedItem<T>[];
  semanticDegraded: boolean;
}

function resolveVisibleDocSet(
  candidates: readonly HybridRankCandidate[],
  options: Pick<HybridRankOptions, 'visibleDocs' | 'visibleDocIds'>,
): ReadonlySet<string> {
  if (options.visibleDocIds) return options.visibleDocIds;
  if (options.visibleDocs) return new Set(options.visibleDocs.map((d) => d.id));
  return new Set(candidates.map((c) => c.docId));
}

function finalizeRanking<T extends HybridRankCandidate>(
  scopedCandidates: readonly T[],
  bm25Scores: ReadonlyMap<string, number>,
  semanticScores: ReadonlyMap<string, number>,
  graphScores: ReadonlyMap<string, number>,
  options: HybridRankOptions,
  vectors?: ReadonlyMap<string, number[]>,
): HybridRankedItem<T>[] {
  const rrfLists: RrfInputList[] = [
    {
      items: scopedCandidates.map((c) => ({ id: c.id, score: bm25Scores.get(c.id) ?? 0 })),
      weight: 1.0,
    },
  ];
  if (semanticScores.size > 0) {
    rrfLists.push({
      items: scopedCandidates.map((c) => ({ id: c.id, score: semanticScores.get(c.id) ?? 0 })),
      weight: 1.0,
    });
  }
  if (graphScores.size > 0) {
    rrfLists.push({
      items: scopedCandidates.map((c) => ({ id: c.id, score: graphScores.get(c.id) ?? 0 })),
      weight: 0.7,
    });
  }
  if (scopedCandidates.some((c) => (c.baseScore ?? 0) > 0)) {
    rrfLists.push({
      items: scopedCandidates.map((c) => ({ id: c.id, score: c.baseScore ?? 0 })),
      weight: 0.35,
    });
  }

  const rrfScores = reciprocalRankFusion(rrfLists, options.rrfK ?? RRF_DEFAULT_K);

  const combined: Array<HybridRankedItem<T> & { text: string; charCost?: number }> = [];
  for (const cand of scopedCandidates) {
    const bm25Score = bm25Scores.get(cand.id) ?? 0;
    const semanticScore = semanticScores.get(cand.id) ?? 0;
    const graphScore = graphScores.get(cand.id) ?? 0;
    const baseScore = cand.baseScore ?? 0;
    const rrfScore = rrfScores.get(cand.id) ?? 0;

    if (!options.includeUnmatched && bm25Score <= 0 && semanticScore <= 0 && graphScore <= 0 && baseScore <= 0) {
      continue;
    }

    const retrieval: HybridRankedItem['retrieval'] =
      bm25Score > 0 && semanticScore > 0
        ? 'hybrid'
        : semanticScore > 0
          ? 'semantic'
          : bm25Score > 0
            ? 'lexical'
            : 'graph';

    // Combine RRF rank signal with small magnitude tie-breakers so exact matches stay crisp.
    const score = rrfScore > 0
      ? rrfScore + bm25Score * 1e-4 + semanticScore * 1e-4 + graphScore * 1e-4 + baseScore * 1e-5
      : baseScore;

    combined.push({
      item: cand,
      score,
      bm25Score,
      semanticScore,
      graphScore,
      rrfScore,
      retrieval,
      text: cand.text,
      ...(cand.charCost !== undefined ? { charCost: cand.charCost } : {}),
    });
  }

  combined.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));

  const maxItems = options.maxItems ?? combined.length;
  if (options.enableMmr === false) {
    if (options.maxTotalChars === undefined) return combined.slice(0, maxItems);
    const out: HybridRankedItem<T>[] = [];
    let used = 0;
    for (const row of combined) {
      if (out.length >= maxItems) break;
      const cost = row.charCost ?? row.text.length;
      if (out.length > 0 && used + cost > options.maxTotalChars) continue;
      out.push(row);
      used += cost;
    }
    return out;
  }

  const mmrPicked = mmrSelect(
    combined.map((row) => ({
      id: row.item.id,
      text: row.text,
      score: row.score,
      ...(row.charCost !== undefined ? { charCost: row.charCost } : {}),
      _row: row,
    })),
    {
      maxItems,
      maxTotalChars: options.maxTotalChars,
      lambda: options.mmrLambda,
      vectors,
    },
  );

  return mmrPicked.map((picked) => picked._row);
}

/**
 * Strictly synchronous P3-1 ranking: BM25 + 1–2 hop visible wikilink graph diffusion + MMR.
 * Performs zero IO and zero async calls (safe for synchronous `query.ts` & `standing.ts`).
 */
export function rankOntologyMdItemsSync<T extends HybridRankCandidate>(
  candidates: readonly T[],
  options: HybridRankOptions,
): HybridRankedItem<T>[] {
  const visibleDocIds = resolveVisibleDocSet(candidates, options);
  // §3.1 Guardrail ②: discard any item outside visibleDocIds before ranking/diffusion.
  const scoped = candidates.filter((c) => visibleDocIds.has(c.docId));
  if (!scoped.length) return [];

  const queries = options.queries?.length ? options.queries : [options.query];
  const bm25Scores = computeBm25Scores(scoped, queries);

  let graphScores = new Map<string, number>();
  if (options.enableGraphDiffusion !== false) {
    const graph = buildVisibleWikilinkGraph(options.visibleDocs || [], scoped, visibleDocIds);
    const seedMap = new Map<string, number>();
    for (const c of scoped) {
      const s = bm25Scores.get(c.id) ?? 0;
      if (s > 0) seedMap.set(c.id, s);
    }
    graphScores = diffuseGraphScores(seedMap, graph, queries);
  }

  return finalizeRanking(scoped, bm25Scores, new Map(), graphScores, options);
}

export interface HybridAsyncRankOptions extends HybridRankOptions {
  userId?: string;
  embedTexts?: (texts: readonly string[]) => Promise<Array<number[] | null>>;
  useDefaultEmbedder?: boolean;
  minSemanticScore?: number;
}

/**
 * Full async P3-1 hybrid ranking: BM25 + Embedding cosine similarity + RRF (k=60) +
 * 1–2 hop visible wikilink graph diffusion + MMR, with deterministic fallback when embeddings
 * are unavailable.
 */
export async function rankOntologyMdItemsHybrid<T extends HybridRankCandidate>(
  candidates: readonly T[],
  options: HybridAsyncRankOptions,
): Promise<HybridRankResult<T>> {
  const visibleDocIds = resolveVisibleDocSet(candidates, options);
  // §3.1 Guardrail ②: discard any item outside visibleDocIds before embedding, ranking, or diffusion.
  const scoped = candidates.filter((c) => visibleDocIds.has(c.docId));
  if (!scoped.length) return { items: [], semanticDegraded: false };

  const queries = options.queries?.length ? options.queries : [options.query];
  const primaryQuery = queries.join(' ').trim();
  const bm25Scores = computeBm25Scores(scoped, queries);

  const semanticScores = new Map<string, number>();
  const vectors = new Map<string, number[]>();
  let semanticDegraded = false;
  const minSemanticScore = options.minSemanticScore ?? 0.5;

  if (primaryQuery) {
    try {
      let queryVec: number[] | null = null;
      const candVecs: Array<number[] | null> = [];

      if (options.embedTexts) {
        const all = await options.embedTexts([primaryQuery, ...scoped.map((c) => c.text)]);
        queryVec = all[0] ?? null;
        for (let i = 0; i < scoped.length; i += 1) {
          candVecs.push(all[i + 1] ?? null);
        }
      } else if (options.userId && options.useDefaultEmbedder !== false) {
        queryVec = await embedForDedup(options.userId, primaryQuery);
        if (queryVec) {
          for (const c of scoped) {
            candVecs.push(await embedForDedup(options.userId, c.text));
          }
        }
      }

      if (!queryVec) {
        semanticDegraded = Boolean(options.embedTexts || (options.userId && options.useDefaultEmbedder !== false));
      } else {
        let measured = 0;
        for (let i = 0; i < scoped.length; i += 1) {
          const vec = candVecs[i];
          if (!vec) continue;
          const cos = cosineScore(queryVec, vec);
          if (!Number.isFinite(cos)) continue;
          measured += 1;
          vectors.set(scoped[i].id, vec);
          if (cos >= minSemanticScore) {
            semanticScores.set(scoped[i].id, cos);
          }
        }
        if (measured === 0) semanticDegraded = true;
      }
    } catch {
      semanticDegraded = true;
    }
  }

  let graphScores = new Map<string, number>();
  if (options.enableGraphDiffusion !== false) {
    const graph = buildVisibleWikilinkGraph(options.visibleDocs || [], scoped, visibleDocIds);
    const seedMap = new Map<string, number>();
    for (const c of scoped) {
      const lex = bm25Scores.get(c.id) ?? 0;
      const sem = semanticScores.get(c.id) ?? 0;
      const combinedSeed = lex + sem;
      if (combinedSeed > 0) seedMap.set(c.id, combinedSeed);
    }
    graphScores = diffuseGraphScores(seedMap, graph, queries);
  }

  const items = finalizeRanking(
    scoped,
    bm25Scores,
    semanticScores,
    graphScores,
    options,
    vectors.size > 0 ? vectors : undefined,
  );
  return { items, semanticDegraded };
}
