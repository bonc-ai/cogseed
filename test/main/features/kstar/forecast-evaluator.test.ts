import { describe, expect, it } from 'vitest';
import type {
  Assertion,
  ExecutionForecast,
  ExpectedValue,
} from '../../../../src/main/features/kstar/execution-contract';
import {
  evaluateAssertion,
  evaluateForecast,
  evaluateTaskAcceptance,
  type EvidenceMap,
  type EvidenceRecord,
} from '../../../../src/main/features/kstar/forecast-evaluator';

function assertion(overrides: Partial<Assertion> = {}): Assertion {
  return {
    id: 'a1',
    source: 'tool_receipt',
    selector: 'action.output',
    operator: 'exists',
    expected: { kind: 'exact', value: true },
    ...overrides,
  };
}

function evidenceRecord(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    present: true,
    value: true,
    source: 'tool_receipt',
    authoritative: true,
    ...overrides,
  };
}

function evidenceMap(entries: Array<[string, EvidenceRecord]>): EvidenceMap {
  return new Map(entries);
}

function forecast(id: string, assertions: Assertion[]): Pick<ExecutionForecast, 'id' | 'assertions'> {
  return { id, assertions };
}

describe('per-assertion grading', () => {
  it('grades exists from the host presence flag, not from the observed value', () => {
    const present = evaluateAssertion(
      assertion(),
      evidenceMap([['action.output', evidenceRecord({ present: true, value: 'written' })]]),
    );
    expect(present).toMatchObject({ outcome: 'met', reasonCode: 'met', authoritative: true });

    const absent = evaluateAssertion(
      assertion(),
      evidenceMap([['action.output', evidenceRecord({ present: false, value: 'written' })]]),
    );
    expect(absent).toMatchObject({ outcome: 'missed', reasonCode: 'value_mismatch', authoritative: true });

    const expectedAbsence = evaluateAssertion(
      assertion({ expected: { kind: 'exact', value: false } }),
      evidenceMap([['action.output', evidenceRecord({ present: false, value: 'written' })]]),
    );
    expect(expectedAbsence).toMatchObject({ outcome: 'met', reasonCode: 'met' });
  });

  it('grades equals by primitive value and type', () => {
    const expectedThree = assertion({ operator: 'equals', expected: { kind: 'exact', value: 3 } });
    expect(evaluateAssertion(
      expectedThree,
      evidenceMap([['action.output', evidenceRecord({ value: 3 })]]),
    )).toMatchObject({ outcome: 'met', reasonCode: 'met' });
    expect(evaluateAssertion(
      expectedThree,
      evidenceMap([['action.output', evidenceRecord({ value: '3' })]]),
    )).toMatchObject({ outcome: 'missed', reasonCode: 'value_mismatch' });
    expect(evaluateAssertion(
      assertion({ operator: 'equals', expected: { kind: 'exact', value: true } }),
      evidenceMap([['action.output', evidenceRecord({ value: 1 })]]),
    )).toMatchObject({ outcome: 'missed', reasonCode: 'value_mismatch' });
    expect(evaluateAssertion(
      assertion({ operator: 'equals', expected: { kind: 'exact', value: false } }),
      evidenceMap([['action.output', evidenceRecord({ value: false })]]),
    )).toMatchObject({ outcome: 'met', reasonCode: 'met' });
  });

  it('keeps an unobserved or non-primitive equals value unknown', () => {
    const expectedThree = assertion({ operator: 'equals', expected: { kind: 'exact', value: 3 } });
    expect(evaluateAssertion(
      expectedThree,
      evidenceMap([['action.output', evidenceRecord({ value: undefined })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'actual_value_missing' });
    expect(evaluateAssertion(
      expectedThree,
      evidenceMap([['action.output', evidenceRecord({ value: { count: 3 } })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'actual_type_mismatch' });
    expect(evaluateAssertion(
      expectedThree,
      evidenceMap([['action.output', evidenceRecord({ value: Number.NaN })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'actual_type_mismatch' });
  });

  it('grades within only inside the same unit', () => {
    const within = assertion({
      operator: 'within',
      expected: { kind: 'range', min: 10, max: 20, unit: 'count' },
    });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: 12, unit: 'count' })]]),
    )).toMatchObject({ outcome: 'met', reasonCode: 'met' });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: 20, unit: 'count' })]]),
    )).toMatchObject({ outcome: 'met', reasonCode: 'met' });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: 20.5, unit: 'count' })]]),
    )).toMatchObject({ outcome: 'missed', reasonCode: 'range_mismatch' });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: 12, unit: 'kg' })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'unit_mismatch' });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: 12, unit: undefined })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'unit_missing' });
    expect(evaluateAssertion(
      within,
      evidenceMap([['action.output', evidenceRecord({ value: '12', unit: 'count' })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'actual_type_mismatch' });
  });
});

describe('unknown is never coerced', () => {
  it('keeps missing, malformed, non-authoritative and mis-sourced evidence unknown', () => {
    const target = assertion();
    expect(evaluateAssertion(target, evidenceMap([])))
      .toMatchObject({ outcome: 'unknown', reasonCode: 'evidence_missing', authoritative: false });
    expect(evaluateAssertion(
      target,
      evidenceMap([['action.output', { present: 'yes' } as unknown as EvidenceRecord]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'evidence_malformed' });
    expect(evaluateAssertion(
      target,
      evidenceMap([['action.output', evidenceRecord({ authoritative: false })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'evidence_not_authoritative', authoritative: false });
    expect(evaluateAssertion(
      target,
      evidenceMap([['action.output', evidenceRecord({ source: 'artifact' })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'evidence_source_mismatch' });
  });

  it('keeps an unknown expectation unknown whatever the evidence says', () => {
    expect(evaluateAssertion(
      assertion({ expected: { kind: 'unknown', reason: 'no baseline was recorded' } }),
      evidenceMap([['action.output', evidenceRecord()]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'expected_unknown' });
    expect(evaluateAssertion(
      assertion({ operator: 'within', expected: { kind: 'unknown', reason: 'unmeasured' } }),
      evidenceMap([['action.output', evidenceRecord({ value: 12, unit: 'count' })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'expected_unknown' });
  });

  it('does not throw on an invalid operator/expectation pair', () => {
    expect(evaluateAssertion(
      assertion({ operator: 'within', expected: { kind: 'exact', value: 1 } as ExpectedValue }),
      evidenceMap([['action.output', evidenceRecord({ value: 1, unit: 'count' })]]),
    )).toMatchObject({ outcome: 'unknown', reasonCode: 'expected_shape_mismatch' });
  });
});

describe('forecast quality', () => {
  it('separates accurate, partial, inaccurate and unknown', () => {
    const metAssertion = assertion({ id: 'a-met' });
    const missedAssertion = assertion({ id: 'a-missed', selector: 'action.absent' });
    const unknownAssertion = assertion({ id: 'a-unknown', selector: 'action.unregistered' });
    const evidence = evidenceMap([
      ['action.output', evidenceRecord({ present: true })],
      ['action.absent', evidenceRecord({ present: false })],
    ]);

    const accurate = evaluateForecast({ forecast: forecast('f-accurate', [metAssertion]), evidence });
    expect(accurate).toMatchObject({ forecastId: 'f-accurate', quality: 'accurate', met: 1, missed: 0, unknown: 0 });

    const mixed = evaluateForecast({
      forecast: forecast('f-mixed', [metAssertion, missedAssertion]),
      evidence,
    });
    expect(mixed).toMatchObject({ quality: 'partial', met: 1, missed: 1, unknown: 0 });

    const partlyUnknown = evaluateForecast({
      forecast: forecast('f-partly-unknown', [metAssertion, unknownAssertion]),
      evidence,
    });
    expect(partlyUnknown).toMatchObject({ quality: 'partial', met: 1, missed: 0, unknown: 1 });

    const inaccurate = evaluateForecast({
      forecast: forecast('f-inaccurate', [missedAssertion, unknownAssertion]),
      evidence,
    });
    expect(inaccurate).toMatchObject({ quality: 'inaccurate', met: 0, missed: 1, unknown: 1 });

    const allUnknown = evaluateForecast({
      forecast: forecast('f-unknown', [unknownAssertion]),
      evidence,
    });
    expect(allUnknown).toMatchObject({ quality: 'unknown', met: 0, missed: 0, unknown: 1 });
    expect(allUnknown.perAssertion.map(item => item.id)).toEqual(['a-unknown']);

    const empty = evaluateForecast({ forecast: forecast('f-empty', []), evidence });
    expect(empty).toMatchObject({ quality: 'unknown', met: 0, missed: 0, unknown: 0 });
  });

  it('never grades a forecast as accurate when one assertion stayed unknown', () => {
    const evidence = evidenceMap([['action.output', evidenceRecord({ present: true })]]);
    const verdict = evaluateForecast({
      forecast: forecast('f', [
        assertion({ id: 'a-met' }),
        assertion({ id: 'a-unknown', selector: 'action.unregistered' }),
      ]),
      evidence,
    });
    expect(verdict.quality).not.toBe('accurate');
    expect(verdict.unknown).toBe(1);
  });
});

describe('ΔR', () => {
  const target = forecast('f-delta', []);

  it('reports ΔR only for two numbers of the same unit', () => {
    const sameUnit = evaluateForecast({
      forecast: target,
      evidence: evidenceMap([]),
      numeric: { expected: 10, actual: 12, expectedUnit: 'count', actualUnit: 'count' },
    });
    expect(sameUnit.delta).toEqual({ kind: 'delta', value: 2 });

    const otherUnit = evaluateForecast({
      forecast: target,
      evidence: evidenceMap([]),
      numeric: { expected: 10, actual: 12, expectedUnit: 'count', actualUnit: 'kg' },
    });
    expect(otherUnit.delta).toEqual({ kind: 'unknown', reason: 'unit_mismatch' });

    const noUnit = evaluateForecast({
      forecast: target,
      evidence: evidenceMap([]),
      numeric: { expected: 10, actual: 12 },
    });
    expect(noUnit.delta).toEqual({ kind: 'unknown', reason: 'unit_missing' });
  });

  it('stays unknown when the host never supplied ΔR inputs', () => {
    const verdict = evaluateForecast({ forecast: target, evidence: evidenceMap([]) });
    expect(verdict.delta).toEqual({ kind: 'unknown', reason: 'delta_not_provided' });
  });
});

describe('task acceptance', () => {
  it('accepts only when every host acceptance assertion is met', () => {
    const verdict = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion({ id: 'ac-1' }), assertion({ id: 'ac-2', selector: 'action.second' })],
      evidence: evidenceMap([
        ['action.output', evidenceRecord({ present: true })],
        ['action.second', evidenceRecord({ present: true })],
      ]),
    });
    expect(verdict).toMatchObject({
      accepted: true,
      criteriaRejected: false,
      reasonCodes: ['acceptance_met'],
      ignoredModelFields: [],
    });
  });

  it('refuses acceptance on a miss or on non-authoritative evidence', () => {
    const missed = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion({ selector: 'action.absent' })],
      evidence: evidenceMap([['action.absent', evidenceRecord({ present: false })]]),
    });
    expect(missed.accepted).toBe(false);
    expect(missed.reasonCodes).toContain('acceptance_assertion_missed');

    const weak = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion()],
      evidence: evidenceMap([['action.output', evidenceRecord({ authoritative: false })]]),
    });
    expect(weak.accepted).toBe(false);
    expect(weak.perAssertion[0]).toMatchObject({ outcome: 'unknown', reasonCode: 'evidence_not_authoritative' });
    expect(weak.reasonCodes).toContain('acceptance_assertion_unknown');
  });

  it('does not accept an instance that carries no acceptance criteria', () => {
    const verdict = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [],
      evidence: evidenceMap([]),
    });
    expect(verdict).toMatchObject({ accepted: false, reasonCodes: ['no_acceptance_criteria'] });
  });

  it('rejects acceptance criteria that did not come from the host', () => {
    const modelSupplied = evaluateTaskAcceptance({
      criteriaSource: 'model',
      acceptance: [assertion()],
      evidence: evidenceMap([['action.output', evidenceRecord({ present: true })]]),
      acceptanceSignals: ['done'],
    });
    expect(modelSupplied).toMatchObject({
      accepted: false,
      criteriaRejected: true,
      reasonCodes: ['criteria_source_not_host'],
      perAssertion: [],
    });
    expect(modelSupplied.ignoredModelFields).toEqual(['acceptanceSignals']);

    const missingSource = evaluateTaskAcceptance({
      criteriaSource: undefined as unknown as string,
      acceptance: [assertion()],
      evidence: evidenceMap([['action.output', evidenceRecord({ present: true })]]),
    });
    expect(missingSource).toMatchObject({ accepted: false, criteriaRejected: true });
  });

  it('ignores model self-report fields and never lets them decide completion', () => {
    const failedAcceptance = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion({ selector: 'action.absent' })],
      evidence: evidenceMap([['action.absent', evidenceRecord({ present: false })]]),
      acceptanceSignals: [{ kind: 'task_complete' }],
      result_hat: { done: true },
    });
    expect(failedAcceptance.accepted).toBe(false);
    expect(failedAcceptance.ignoredModelFields).toEqual(['acceptanceSignals', 'result_hat']);

    const passedAcceptance = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion()],
      evidence: evidenceMap([['action.output', evidenceRecord({ present: true })]]),
      acceptanceSignals: [{ kind: 'task_failed' }],
    });
    expect(passedAcceptance.accepted).toBe(true);
  });
});

describe('forecast quality and task acceptance stay independent', () => {
  it('keeps an accurate forecast with a failed task a failed task', () => {
    const evidence = evidenceMap([['action.output', evidenceRecord({ present: true })]]);
    const verdict = evaluateForecast({ forecast: forecast('f', [assertion()]), evidence });
    const acceptance = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion({ id: 'ac-1', selector: 'action.absent' })],
      evidence,
    });

    expect(verdict.quality).toBe('accurate');
    expect(acceptance.accepted).toBe(false);
    expect(verdict).not.toHaveProperty('accepted');
    expect(acceptance).not.toHaveProperty('quality');
  });

  it('keeps an inaccurate forecast with a passing task a passing task', () => {
    const evidence = evidenceMap([
      ['action.output', evidenceRecord({ present: false })],
      ['action.accept', evidenceRecord({ present: true })],
    ]);
    const verdict = evaluateForecast({ forecast: forecast('f', [assertion()]), evidence });
    const acceptance = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [assertion({ id: 'ac-1', selector: 'action.accept' })],
      evidence,
    });

    expect(verdict.quality).toBe('inaccurate');
    expect(acceptance.accepted).toBe(true);
    expect(acceptance.reasonCodes).toEqual(['acceptance_met']);
  });
});
