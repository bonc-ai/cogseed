import { describe, it, expect } from 'vitest';
import {
  assessMathEvaluationGate,
  evaluateMathCase,
  runMathEvaluation,
} from '../../../../../src/main/features/kb_agent/math/math-evaluation';
import { buildMathEvaluationFixtures } from '../../../../../src/main/features/kb_agent/math/math-eval-fixtures';

describe('high math evaluation harness', () => {
  it('covers all 140 planned fixture cases', () => {
    const cases = buildMathEvaluationFixtures();
    expect(cases).toHaveLength(140);
    expect(new Set(cases.map(row => row.caseId)).size).toBe(140);
    expect(cases.filter(row => row.category === 'concept')).toHaveLength(20);
    expect(cases.filter(row => row.category === 'theorem_method')).toHaveLength(20);
    expect(cases.filter(row => row.category === 'closed_interval_extrema')).toHaveLength(20);
    expect(cases.filter(row => row.category === 'monotonicity_extrema')).toHaveLength(20);
    expect(cases.filter(row => row.category === 'conflict')).toHaveLength(10);
    expect(cases.filter(row => row.category === 'no_answer')).toHaveLength(10);
    expect(cases.filter(row => row.category === 'citation_integrity')).toHaveLength(20);
    expect(cases.filter(row => row.category === 'personal_reminder')).toHaveLength(20);
  });

  it('passes the deterministic fixtures and reports oracle provenance', async () => {
    const cases = buildMathEvaluationFixtures();
    const report = await runMathEvaluation(cases);
    for (const item of cases) {
      const run = { caseId: item.caseId, answer: item.answer, latencyMs: item.latencyMs, tokenCost: item.tokenCost };
      const result = evaluateMathCase(item, run);
      if (!result.passed) console.log('EVAL_FAIL', item.caseId, result.failures.join(','), result.run.verification.status);
    }
    expect(report.caseCount).toBe(140);
    expect(report.humanOracleReview).toBe('not_completed');
    expect(report.passRate).toBeGreaterThan(0.99);
    expect(report.citationIntegrityRate).toBe(1);
    expect(report.hallucinatedCitationRate).toBe(0);
  });

  it('fails a case when candidate experience is not disclosed', () => {
    const fixture = buildMathEvaluationFixtures().find(row => row.caseId === 'personal-01')!;
    const result = evaluateMathCase(fixture, {
      caseId: fixture.caseId,
      answer: fixture.answer.replace('候选经验提醒：', ''),
      latencyMs: 5,
      tokenCost: 100,
    });
    expect(result.passed).toBe(false);
    expect(result.failures).toContain('personal_reminder');
  });

  it('enforces minimum case count and zero hallucinated citations', async () => {
    const cases = buildMathEvaluationFixtures();
    const report = await runMathEvaluation(cases.slice(0, 139));
    const gate = assessMathEvaluationGate(report);
    expect(gate.status).toBe('fail');
    expect(gate.failures).toContain('case_count:139');
  });
});
