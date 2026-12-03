import { describe, expect, it } from 'vitest';
import { buildMathConflictCandidateDraft } from '../../../../../src/main/features/kb_agent/math/conflict-candidate';

describe('math conflict candidate draft', () => {
  it('builds a deterministic ontology review draft without persisting it', () => {
    const input = {
      key: 'endpoint-policy',
      state: 'confirmed' as const,
      values: ['必须比较端点', '无需比较端点'],
      sources: [
        { value: '必须比较端点', match: 'matched', recordId: 'method-closed-extrema', moduleId: 'math', version: 4, sourceKind: 'user' },
        { value: '无需比较端点', match: 'matched', recordId: 'legacy-rule', moduleId: 'math', version: 1, sourceKind: 'legacy' },
      ],
      recommendation: 'review_sources' as const,
    };
    const first = buildMathConflictCandidateDraft(input, new Date('2026-11-23T00:00:00Z'));
    const second = buildMathConflictCandidateDraft(input, new Date('2026-11-24T00:00:00Z'));
    expect(first.id).toBe(second.id);
    expect(first).toMatchObject({
      kind: 'conflict',
      status: 'draft',
      proposedTarget: 'ontology',
      statement: '本体冲突待核对：必须比较端点 ↔ 无需比较端点',
      recommendation: 'review_sources',
    });
    expect(first.evidenceRefs).toEqual([
      'ontology:math/method-closed-extrema@4',
      'ontology:math/legacy-rule@1',
    ]);
  });

  it('rejects incomplete conflicts instead of manufacturing a draft', () => {
    expect(() => buildMathConflictCandidateDraft({
      key: '',
      state: 'potential',
      values: ['only one'],
      sources: [],
    })).toThrow('invalid math conflict candidate input');
  });
});
