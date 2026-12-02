import { describe, expect, it, vi } from 'vitest';
import {
  ONTOLOGY_SEMANTIC_CANDIDATE_FLOOR,
  ontologyRuleSemanticText,
  rankOntologyRuleCandidates,
} from '../../../../src/main/features/cognition/ontology/semantic-candidates';

const rule = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  kind: 'rule',
  moduleId: 'm',
  name: `规则${id}`,
  requirement: '正文',
  strength: 'default',
  condition: null,
  effect: { kind: 'note' },
  exception: '',
  status: 'active',
  access: 'task',
  version: 1,
  source: { kind: 'user', label: '用户确认' },
  ...overrides,
}) as any;

const okResult = (scores: Array<[string, number]>) => ({
  status: 'ok' as const,
  method: 'embedding' as const,
  scores: new Map(scores),
});

describe('rankOntologyRuleCandidates', () => {
  it('filters by floor, sorts descending and applies the limit', async () => {
    const rules = [rule('a'), rule('b'), rule('c'), rule('d')];
    const rank = vi.fn(async () => okResult([['a', 0.9], ['b', 0.4], ['c', 0.7], ['d', 0.5]]));
    const { candidates, degraded } = await rankOntologyRuleCandidates('u', '问句', rules, { limit: 2 }, { rank });
    expect(degraded).toBe(false);
    expect(candidates.map((candidate) => candidate.rule.id)).toEqual(['a', 'c']);
    expect(candidates[0].score).toBe(0.9);
  });

  it('uses the default floor when none is given', async () => {
    const rank = vi.fn(async () => okResult([['a', ONTOLOGY_SEMANTIC_CANDIDATE_FLOOR - 0.01]]));
    const { candidates } = await rankOntologyRuleCandidates('u', 'q', [rule('a')], {}, { rank });
    expect(candidates).toHaveLength(0);
  });

  it('reports degraded when the ranker is unavailable', async () => {
    const rank = vi.fn(async () => ({ status: 'degraded' as const, reason: 'embedding_unavailable' as const, method: 'embedding' as const, scores: new Map() }));
    const { candidates, degraded } = await rankOntologyRuleCandidates('u', 'q', [rule('a')], {}, { rank });
    expect(degraded).toBe(true);
    expect(candidates).toHaveLength(0);
  });

  it('reports degraded when the ranker throws', async () => {
    const rank = vi.fn(async () => { throw new Error('embed failed'); });
    const { candidates, degraded } = await rankOntologyRuleCandidates('u', 'q', [rule('a')], {}, { rank });
    expect(degraded).toBe(true);
    expect(candidates).toHaveLength(0);
  });

  it('returns empty without calling the ranker for empty query or rules', async () => {
    const rank = vi.fn();
    expect((await rankOntologyRuleCandidates('u', '', [rule('a')], {}, { rank })).candidates).toHaveLength(0);
    expect((await rankOntologyRuleCandidates('u', 'q', [], {}, { rank })).candidates).toHaveLength(0);
    expect(rank).not.toHaveBeenCalled();
  });

  it('builds semantic text from name, requirement, conditions and guidance', () => {
    const text = ontologyRuleSemanticText(rule('a', { applicableWhen: ['何时适用'], conversationGuidance: '  guidance  ' }));
    expect(text).toContain('规则a');
    expect(text).toContain('正文');
    expect(text).toContain('何时适用');
    expect(text).toContain('guidance');
  });
});