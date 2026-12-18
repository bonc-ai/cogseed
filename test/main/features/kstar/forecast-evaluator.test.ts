import { describe, expect, it } from 'vitest';
import type {
  Assertion,
  ExpectedValue,
} from '../../../../src/main/features/kstar/execution-contract';
import {
  evaluateAssertion,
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
