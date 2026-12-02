import { describe, expect, it } from 'vitest';
import {
  evaluateNumericDelta,
  identityCarriesUserId,
  isObservationForActiveInstance,
  observationIdFor,
  validateAssertion,
  validateExecutionBinding,
  validateExecutionInstance,
  validateExpectedValue,
  validateObservationEnvelope,
  validateSkillPin,
  type ExecutionInstance,
} from '../../../../src/main/features/kstar/execution-contract';

const PIN = {
  skillId: 'stock-inout',
  revisionId: 'rev-7',
  manifestHash: 'a'.repeat(64),
  contractRef: 'ontology.inventory',
  contractVersion: '2026-11-01.3',
  predictorVersion: 'predictor-v2',
};

function assertion(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'expected-output-present',
    source: 'artifact' as const,
    selector: 'artifact.outputs[0].path',
    operator: 'exists' as const,
    expected: { kind: 'exact' as const, value: true },
    ...overrides,
  };
}

function instance(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    taskId: 'task-1',
    runId: 'run-1',
    instanceId: 'inst-1',
    taskRevision: 'rev-1',
    binding: { kind: 'ordinary' },
    knowledgeRefs: [],
    situationRef: 'situation-1',
    taskSpecRef: 'task-spec-1',
    policyVersion: 'policy-1',
    budgetRef: 'budget-1',
    acceptance: [assertion({ id: 'accept-1' })],
    plan: { version: 'plan-1', actionsRef: 'actions-1' },
    forecast: {
      id: 'forecast-1',
      assertions: [assertion({ id: 'fcast-1' })],
      horizon: { kind: 'action', ref: 'ordinal:0' },
      frozenAtSequence: 0,
    },
    ...overrides,
  };
}

describe('execution binding', () => {
  it('accepts the ordinary path with no pin', () => {
    const result = validateExecutionBinding({ kind: 'ordinary' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ kind: 'ordinary' });
  });

  it('rejects an ordinary binding that carries any pin field, even null', () => {
    for (const pin of [PIN, null, undefined, {}]) {
      const result = validateExecutionBinding({ kind: 'ordinary', pin });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('ordinary_carries_pin');
    }
  });

  it('rejects a skill binding with an incomplete or mutable pin', () => {
    const missing = validateExecutionBinding({
      kind: 'skill_reuse',
      pin: { ...PIN, contractVersion: '' },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('skill_pin_incomplete');

    const mutable = validateExecutionBinding({
      kind: 'skill_reuse',
      pin: { ...PIN, revisionId: 'current' },
    });
    expect(mutable.ok).toBe(false);
    if (!mutable.ok) expect(mutable.code).toBe('skill_pin_not_immutable');
  });

  it('freezes a complete pin', () => {
    const result = validateExecutionBinding({ kind: 'skill_reuse', pin: PIN });
    expect(result.ok).toBe(true);
    if (result.ok && result.value.kind === 'skill_reuse') expect(result.value.pin).toEqual(PIN);
  });

  it('rejects unknown extra pin fields instead of carrying them into the record', () => {
    const result = validateSkillPin({ ...PIN, fallbackToCurrent: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid_shape');
  });
});

describe('expected values and assertions', () => {
  it('keeps unknown as unknown and requires a reason', () => {
    const unknown = validateExpectedValue({ kind: 'unknown', reason: 'no baseline' });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.value).toEqual({ kind: 'unknown', reason: 'no baseline' });

    const emptyReason = validateExpectedValue({ kind: 'unknown', reason: '   ' });
    expect(emptyReason.ok).toBe(false);
    if (!emptyReason.ok) expect(emptyReason.code).toBe('invalid_expected_value');
  });

  it('never accepts a numeric coercion placeholder for unknown', () => {
    for (const value of [{ kind: 'unknown', value: 0 }, { kind: 'unknown', min: 0, reason: 'x' }]) {
      const result = validateExpectedValue(value);
      expect(result.ok).toBe(false);
    }
  });

  it('rejects inverted or non-numeric ranges', () => {
    for (const value of [
      { kind: 'range', min: 5, max: 1, unit: 'count' },
      { kind: 'range', min: '0', max: '5', unit: 'count' },
      { kind: 'range', min: 0, max: 5, unit: '' },
    ]) {
      expect(validateExpectedValue(value).ok).toBe(false);
    }
  });

  it('rejects operator/expectation mismatches that could never be evaluated', () => {
    expect(validateAssertion(assertion({ operator: 'exists', expected: { kind: 'exact', value: 3 } })).ok).toBe(false);
    expect(validateAssertion(assertion({ operator: 'equals', expected: { kind: 'range', min: 1, max: 2, unit: 'x' } })).ok).toBe(false);
    expect(validateAssertion(assertion({ operator: 'within', expected: { kind: 'exact', value: true } })).ok).toBe(false);
  });

  it('rejects a selector that is an expression rather than a registered path', () => {
    for (const selector of ['process.exit(1)', 'artifact.path || true', '../etc/passwd', '']) {
      const result = validateAssertion(assertion({ selector }));
      expect(result.ok).toBe(false);
    }
  });

  it('rejects duplicate assertion ids inside one list', () => {
    const result = validateExecutionInstance(instance({
      acceptance: [assertion({ id: 'same' }), assertion({ id: 'same', selector: 'artifact.other' })],
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate_assertion_id');
  });
});

describe('execution instance', () => {
  it('validates a complete ordinary instance', () => {
    const result = validateExecutionInstance(instance());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value: ExecutionInstance = result.value;
      expect(value.binding.kind).toBe('ordinary');
      expect(value.forecast.frozenAtSequence).toBe(0);
    }
  });

  it('rejects a forecast assertion reusing an acceptance id', () => {
    const result = validateExecutionInstance(instance({
      forecast: {
        id: 'forecast-1',
        assertions: [assertion({ id: 'accept-1' })],
        horizon: { kind: 'action', ref: 'ordinal:0' },
        frozenAtSequence: 0,
      },
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate_assertion_id');
  });

  it('rejects a missing or mutable forecast freeze point', () => {
    for (const frozenAtSequence of [-1, 1.5, '0', undefined]) {
      const result = validateExecutionInstance(instance({
        forecast: { id: 'forecast-1', assertions: [], horizon: { kind: 'action', ref: 'ordinal:0' }, frozenAtSequence },
      }));
      expect(result.ok).toBe(false);
    }
  });

  it('rejects duplicate knowledge refs and a self-supersede', () => {
    const dup = validateExecutionInstance(instance({
      knowledgeRefs: [
        { home: 'ontology', id: 'inv', version: '3' },
        { home: 'ontology', id: 'inv', version: '3' },
      ],
    }));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe('duplicate_knowledge_ref');

    const self = validateExecutionInstance(instance({ supersedesInstanceId: 'inst-1' }));
    expect(self.ok).toBe(false);
  });

  it('rejects a knowledge ref that points at "current" instead of a fixed version', () => {
    const result = validateExecutionInstance(instance({
      knowledgeRefs: [{ home: 'ontology', id: 'inv', version: 'current' }],
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid_knowledge_ref');
  });
});

describe('observation envelope', () => {
  function observation(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      schemaVersion: 1,
      observationId: 'obs:inst-1:action-1:1',
      traceId: 'trace-1',
      taskId: 'task-1',
      runId: 'run-1',
      instanceId: 'inst-1',
      actionRef: 'action-1',
      kind: 'intent' as const,
      sequence: 1,
      at: '2026-11-10T08:00:00.000Z',
      ...overrides,
    };
  }

  it('accepts an intent event only without a success outcome', () => {
    expect(validateObservationEnvelope(observation()).ok).toBe(true);
    const withOutcome = validateObservationEnvelope(observation({ outcome: 'ok' }));
    expect(withOutcome.ok).toBe(false);
    if (!withOutcome.ok) expect(withOutcome.code).toBe('observation_outcome_not_allowed');
    const withReceipt = validateObservationEnvelope(observation({ receiptRef: 'tool:1' }));
    expect(withReceipt.ok).toBe(false);
  });

  it('requires a real receipt for settled ok/error and accepts unknown with a reason', () => {
    const settled = validateObservationEnvelope(observation({
      kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-9',
    }));
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.value).toMatchObject({ kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-9' });

    const noReceipt = validateObservationEnvelope(observation({ kind: 'settled', outcome: 'ok' }));
    expect(noReceipt.ok).toBe(false);
    if (!noReceipt.ok) expect(noReceipt.code).toBe('observation_receipt_missing');

    const unknown = validateObservationEnvelope(observation({
      kind: 'settled', outcome: 'unknown', reasonCode: 'external_side_effect_unresolved',
    }));
    expect(unknown.ok).toBe(true);
  });

  it('requires a verifier for verified events', () => {
    const missing = validateObservationEnvelope(observation({
      kind: 'verified', outcome: 'ok', receiptRef: 'test:3',
    }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('observation_receipt_missing');

    const present = validateObservationEnvelope(observation({
      kind: 'verified', outcome: 'ok', receiptRef: 'test:3', verifierRef: 'verifier:contract-v1',
    }));
    expect(present.ok).toBe(true);
  });

  it('rejects a model-invented negative sequence or a missing timestamp', () => {
    expect(validateObservationEnvelope(observation({ sequence: -1 })).ok).toBe(false);
    expect(validateObservationEnvelope(observation({ at: 'yesterday' })).ok).toBe(false);
  });

  it('synthesizes a reproducible id and attributes late evidence to the old instance', () => {
    expect(observationIdFor({ instanceId: 'inst-1', actionRef: 'a', sequence: 2 }))
      .toBe('obs:inst-1:a:2');
    const late = validateObservationEnvelope(observation({ instanceId: 'inst-old', kind: 'settled', outcome: 'ok', receiptRef: 't' }));
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    expect(isObservationForActiveInstance({
      observation: late.value, activeInstanceId: 'inst-1',
    })).toBe(false);
    expect(isObservationForActiveInstance({
      observation: late.value, activeInstanceId: 'inst-old',
    })).toBe(true);
    expect(isObservationForActiveInstance({
      observation: late.value, activeInstanceId: 'inst-old', activeTaskRevision: 'rev-2', taskRevision: 'rev-1',
    })).toBe(false);
  });
});

describe('deltas and identity hygiene', () => {
  it('only subtracts same-unit numeric values', () => {
    expect(evaluateNumericDelta({ expected: 10, actual: 7, expectedUnit: 'count', actualUnit: 'count' }))
      .toEqual({ kind: 'delta', value: -3 });
    expect(evaluateNumericDelta({ expected: 10, actual: 7, expectedUnit: 'count', actualUnit: 'kg' }).kind).toBe('unknown');
    expect(evaluateNumericDelta({ expected: undefined, actual: 7, expectedUnit: 'count', actualUnit: 'count' }).kind).toBe('unknown');
    expect(evaluateNumericDelta({ expected: 10, actual: 7 }).kind).toBe('unknown');
  });

  it('detects a synthesized identity that embeds the account id', () => {
    expect(identityCarriesUserId('obs:inst-1:a@b.com:1', 'a@b.com')).toBe(true);
    expect(identityCarriesUserId('obs:inst-1:1', 'a@b.com')).toBe(false);
  });
});
