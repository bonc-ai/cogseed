import { describe, expect, it } from 'vitest';
import { analyzeMathQuery } from '../../../../../src/main/features/kb_agent/math/query-understanding';

describe('analyzeMathQuery', () => {
  it('identifies closed interval extrema problems', () => {
    const result = analyzeMathQuery('设 f(x)=x³-3x+1，求 f(x) 在 [-2,3] 上的最大值和最小值。');
    expect(result.intent).toBe('problem_solving');
    expect(result.problemType).toBe('closed-interval-extrema');
    expect(result.concepts).toEqual(expect.arrayContaining(['导数', '驻点', '最值']));
    expect(result.methods).toContain('closed-interval-extrema-method');
    expect(result.constraints).toContain('[-2,3]');
  });

  it('identifies concept definitions', () => {
    const result = analyzeMathQuery('什么是驻点？');
    expect(result.intent).toBe('concept_definition');
    expect(result.concepts).toContain('驻点');
  });
});
