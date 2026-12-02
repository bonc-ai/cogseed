import { rankKstarSemanticCandidates, type KstarSemanticRankResult } from '../../kb_agent/kstar/semantic-ranker';
import type { OntologyRule } from './model';

export const ONTOLOGY_SEMANTIC_CANDIDATE_FLOOR = 0.5;

export interface OntologySemanticRuleCandidate {
  rule: OntologyRule;
  score: number;
}

export interface OntologySemanticRankOptions {
  limit?: number;
  floor?: number;
}

export interface OntologySemanticRankDeps {
  rank?: (userId: string, query: string, candidates: ReadonlyArray<{ id: string; text: string }>) => Promise<KstarSemanticRankResult>;
}

export function ontologyRuleSemanticText(rule: OntologyRule): string {
  return [rule.name, rule.requirement, ...(rule.applicableWhen ?? []), rule.conversationGuidance ?? '']
    .map((value) => String(value ?? '').trim())
    .filter(Boolean)
    .join('。');
}

export async function rankOntologyRuleCandidates(
  userId: string,
  query: string,
  rules: readonly OntologyRule[],
  options: OntologySemanticRankOptions = {},
  deps: OntologySemanticRankDeps = {},
): Promise<{ candidates: OntologySemanticRuleCandidate[]; degraded: boolean }> {
  const text = String(query ?? '').trim();
  const limit = Number.isSafeInteger(options.limit) && Number(options.limit) > 0
    ? Math.min(Number(options.limit), 10) : 3;
  const floor = typeof options.floor === 'number' && Number.isFinite(options.floor)
    ? options.floor : ONTOLOGY_SEMANTIC_CANDIDATE_FLOOR;
  if (!text || !rules.length) return { candidates: [], degraded: false };
  const rank = deps.rank ?? rankKstarSemanticCandidates;
  let result: KstarSemanticRankResult;
  try {
    result = await rank(userId, text, rules.map((rule) => ({ id: rule.id, text: ontologyRuleSemanticText(rule) })));
  } catch {
    return { candidates: [], degraded: true };
  }
  if (result.status !== 'ok') return { candidates: [], degraded: true };
  const candidates = rules
    .map((rule) => ({ rule, score: result.scores.get(rule.id) ?? 0 }))
    .filter((candidate) => candidate.score >= floor)
    .sort((left, right) => right.score - left.score || left.rule.id.localeCompare(right.rule.id))
    .slice(0, limit);
  return { candidates, degraded: false };
}