/**
 * Ontology search text normalization.
 *
 * The legacy search compared the whole query string with `includes`, so a
 * natural-language query such as "公开演示PPT 设计感" could never match
 * "公开演示PPT须有高设计感". Keep matching local and deterministic: NFKC,
 * lower-case, split punctuation, then ASCII words + CJK bigrams.
 */

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'of', 'on', 'or', 'that', 'the', 'to', 'with', '的', '了', '和', '与', '及',
]);

/** Conversational / interrogative CJK phrases that dilute bigram coverage in
 *  natural-language queries without identifying the domain topic. */
const CJK_CONVERSATIONAL_FILLER_RE = /(?:的时候|怎么样|怎么处理|怎么算|怎么办|如何处理|如何计算|有些人|怎么|如何|处理|这种|那种|那些|这些|有些|一些|什么|请问|一下|那天|当天|时候|的人|大家|我们|你们|他们|没有|是否|可以|需要|应该|的话|呢|吗|吧|啊)/g;

/** Non-discriminative 2-char CJK function bigrams that must never trigger
 *  headline entity fallback recall on their own. */
const GENERIC_CJK_BIGRAMS = new Set([
  '时候', '怎么', '如何', '处理', '这种', '那种', '那些', '这些', '有些', '一些', '一下',
  '没有', '可以', '应该', '需要', '必须', '不能', '不得', '什么', '如果', '因为', '所以',
  '但是', '或者', '以及', '相关', '问题', '情况', '方式', '方法', '内容', '信息', '其他',
  '进行', '使用', '通过', '根据', '按照', '关于', '对于', '今天', '昨天', '明天', '今年',
  '大家', '我们', '你们', '他们', '一个', '是否', '的话', '时间', '缺失', '未填', '没填',
  '那天', '当天', '有人', '人员', '个人', '团队',
]);

function normalized(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

export function normalizeOntologySearchText(value: string): string {
  return normalized(value);
}

function tokensFor(query: string): string[] {
  const text = normalized(query);
  if (!text) return [];
  const tokens = new Set<string>();
  for (const chunk of text.split(' ').filter(Boolean)) {
    if (/^[a-z0-9]+$/.test(chunk)) {
      if (chunk.length >= 2 && !STOPWORDS.has(chunk)) tokens.add(chunk);
      continue;
    }
    for (const word of chunk.match(/[a-z0-9]+/g) || []) {
      if (word.length >= 2 && !STOPWORDS.has(word)) tokens.add(word);
    }
    const cjk = chunk.replace(/[a-z0-9]+/g, '');
    for (let index = 0; index < cjk.length - 1; index += 1) tokens.add(cjk.slice(index, index + 2));
    if (cjk.length === 1) tokens.add(cjk);
  }
  return [...tokens];
}

export function ontologySearchTokens(query: string): string[] {
  return tokensFor(query);
}

function scoreTokenCoverage(
  joined: string,
  query: string,
  opts?: { requireSubstantiveCjk?: boolean },
): number {
  const tokens = tokensFor(query);
  if (!tokens.length) return 0;
  const matched = tokens.filter((token) => joined.includes(token));
  if (!matched.length) return 0;
  const coverage = matched.length / tokens.length;
  const asciiMatched = matched.some((token) => /^[a-z0-9]+$/.test(token));
  const cjkTokens = matched.filter((token) => !/^[a-z0-9]+$/.test(token));
  const cjkMatched = opts?.requireSubstantiveCjk
    ? cjkTokens.filter((token) => !GENERIC_CJK_BIGRAMS.has(token)).length
    : cjkTokens.length;
  // Single-token fallback is still a fuzzy match; keep it below exact
  // containment so an exact alias/name is never outranked by a shared word.
  if (tokens.length === 1) {
    if (opts?.requireSubstantiveCjk && !asciiMatched && cjkMatched < 1) return 0;
    return 0.5;
  }
  if (coverage < 0.34 || (!asciiMatched && cjkMatched < 2)) return 0;
  return 0.5 + coverage * 0.49;
}

/** Returns 0..1. Exact normalized containment wins; otherwise full-query token
 *  coverage, multi-clause best-segment coverage, and finally headline
 *  substantive-entity recall for long conversational Chinese queries. */
export function ontologySearchScore(values: Array<string | number | undefined>, query: string): number {
  const q = normalized(query);
  if (!q) return 0;
  const haystacks = values
    .filter((value): value is string | number => value !== undefined && value !== null)
    .map((value) => normalized(String(value)))
    .filter(Boolean);
  if (!haystacks.length) return 0;
  if (haystacks.some((value) => value.includes(q))) return 1;

  const joined = haystacks.join('\u0000');
  const fullScore = scoreTokenCoverage(joined, q);
  if (fullScore > 0) return fullScore;

  const hasCjk = /[\p{Script=Han}]/u.test(q);
  // Multi-clause fallback: when a CJK query separates multiple phrases with
  // real whitespace or punctuation (e.g. "团队工时统计 未填时间 缺失处理"),
  // evaluate each clause independently so extra descriptive phrases do not
  // dilute a strong core-topic match below the 0.34 coverage bar. Pure ASCII
  // identifiers (e.g. "private-salary-marker") use whole-query token coverage
  // and must not split into partial word matches.
  if (hasCjk) {
    const rawClauses = String(query || '').trim().split(/[\s,，、；;。？！?!]+/).filter(Boolean);
    if (rawClauses.length > 1) {
      let bestClause = 0;
      let matchedClauses = 0;
      for (const rawClause of rawClauses) {
        const clause = normalized(rawClause);
        if (clause.length < 2 || GENERIC_CJK_BIGRAMS.has(clause)) continue;
        const clauseScore = haystacks.some((value) => value.includes(clause))
          ? 0.8
          : scoreTokenCoverage(joined, clause, { requireSubstantiveCjk: true });
        if (clauseScore > 0) {
          matchedClauses += 1;
          if (clauseScore > bestClause) bestClause = clauseScore;
        }
      }
      if (bestClause > 0) {
        // Keep below full-query match of equivalent coverage while rewarding
        // multiple matched clauses.
        return Math.min(0.95, 0.42 + bestClause * 0.42 + Math.min(0.08, (matchedClauses - 1) * 0.04));
      }
    }

    // Conversational CJK fallback: strip question/filler phrases and retry
    // clause scoring, then allow a substantive (non-generic) >=2-char CJK entity
    // bigram matching the record's headline fields (id/name or short single text)
    // to register a low-rank recall hit rather than dropping to zero.
    const stripped = normalized(q.replace(CJK_CONVERSATIONAL_FILLER_RE, ' '));
    if (stripped && stripped !== q) {
      const strippedScore = scoreTokenCoverage(joined, stripped, { requireSubstantiveCjk: true });
      if (strippedScore > 0) return Math.min(0.85, strippedScore * 0.85);
      const strippedClauses = stripped.split(' ').filter((c) => c.length >= 2 && !GENERIC_CJK_BIGRAMS.has(c));
      let bestStripped = 0;
      for (const clause of strippedClauses) {
        const s = haystacks.some((value) => value.includes(clause))
          ? 0.7
          : scoreTokenCoverage(joined, clause, { requireSubstantiveCjk: true });
        if (s > bestStripped) bestStripped = s;
      }
      if (bestStripped > 0) return Math.min(0.75, 0.4 + bestStripped * 0.35);
    }

    const headlineValues = values.length >= 2 ? values.slice(0, 2) : values;
    const headlineHaystacks = headlineValues
      .filter((value): value is string | number => value !== undefined && value !== null)
      .map((value) => normalized(String(value)))
      .filter((value) => value.length > 0 && (values.length >= 2 || value.length <= 100));
    if (headlineHaystacks.length) {
      const headlineJoined = headlineHaystacks.join('\u0000');
      const candidateTokens = tokensFor(stripped || q).filter((tok) =>
        !/^[a-z0-9]+$/.test(tok) && tok.length >= 2 && !GENERIC_CJK_BIGRAMS.has(tok),
      );
      const headlineHits = candidateTokens.filter((tok) => headlineJoined.includes(tok));
      if (headlineHits.length > 0) {
        return Math.min(0.49, 0.35 + (headlineHits.length - 1) * 0.05);
      }
    }
  }

  return 0;
}

export function matchesOntologySearch(values: Array<string | number | undefined>, query: string): boolean {
  return ontologySearchScore(values, query) > 0;
}
