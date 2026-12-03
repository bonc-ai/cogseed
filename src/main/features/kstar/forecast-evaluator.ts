/**
 * KSTAR forecast evaluation (P2).
 *
 * 先冻结预测、动作之后才评估；预测质量与任务是否完成是两条互相独立的判定。
 *
 * The host already holds the real receipts when this module runs. It turns a
 * host-registered evidence lookup into per-assertion verdicts
 * (`met` | `missed` | `unknown`) and a forecast-quality label. It never decides
 * whether the task is done: that is `evaluateTaskAcceptance`, and the two
 * verdicts are deliberately not merged — an accurate forecast with a failed
 * task is still a failed task, and an inaccurate forecast with a passed task is
 * still a passed task.
 *
 * Hard rules (design §4/§9, FK-11/12/13):
 * - Evidence is `Map<selector, record>` built by the host from real receipts.
 *   Nothing here evals model-supplied code, reads files or calls a model; a
 *   selector the host never registered is simply missing.
 * - `unknown` is never coerced to met/0/false. Missing, malformed,
 *   non-authoritative, differently-sourced or different-unit evidence stays
 *   unknown, and so does an expectation whose kind is `unknown`.
 * - Only the host may supply acceptance criteria (`criteriaSource: 'host'`).
 *   Model self-reports such as `acceptanceSignals` / `resultHat` are ignored:
 *   they can neither add, relax nor replace an acceptance assertion.
 * - ΔR is delegated to `evaluateNumericDelta`, so it exists only for two
 *   numbers of the same unit; everything else remains `unknown`.
 *
 * Pure: no IO, no model calls, no timers, no module state.
 */

import {
  evaluateNumericDelta,
  type Assertion,
  type AssertionOperator,
  type AssertionSource,
  type ExecutionForecast,
  type ExpectedValue,
} from './execution-contract';

export type AssertionOutcome = 'met' | 'missed' | 'unknown';

/**
 * Stable per-assertion reason. `met` is the only success code; every other code
 * is either a confirmed miss or an explicit unknown, so a caller never has to
 * infer which one happened from the outcome alone.
 */
export type AssertionReasonCode =
  | 'met'
  | 'value_mismatch'
  | 'range_mismatch'
  | 'expected_unknown'
  | 'expected_shape_mismatch'
  | 'operator_unsupported'
  | 'evidence_missing'
  | 'evidence_malformed'
  | 'evidence_source_mismatch'
  | 'evidence_not_authoritative'
  | 'actual_value_missing'
  | 'actual_type_mismatch'
  | 'unit_missing'
  | 'unit_mismatch';

/**
 * One host-registered evidence record for one selector.
 *
 * `present` answers "is the thing there" (`exists` reads only this field);
 * `value` is the observed primitive (`equals` / `within` read this one). The
 * same record may serve both kinds of assertion on the same selector.
 */
export interface EvidenceRecord {
  present: boolean;
  value?: unknown;
  /** Required by `within`; a missing or different unit is unknown. */
  unit?: string;
  /** The real receiving home. It must match the assertion's declared source. */
  source: AssertionSource;
  /** Host-confirmed readback. A non-authoritative record never grades met/missed. */
  authoritative: boolean;
}

/**
 * Host-registered selector → evidence lookup. The host builds it from real
 * receipts before calling this module; a model never supplies it, and no
 * selector is ever interpreted as an expression or a filesystem path.
 */
export type EvidenceMap = ReadonlyMap<string, EvidenceRecord>;

export interface AssertionEvaluation {
  id: string;
  selector: string;
  operator: AssertionOperator;
  source: AssertionSource;
  outcome: AssertionOutcome;
  reasonCode: AssertionReasonCode;
  /** The backing record's authority; false when no record was found. */
  authoritative: boolean;
}

const EVIDENCE_SOURCES: readonly AssertionSource[] = [
  'artifact',
  'tool_receipt',
  'test_receipt',
  'user_confirmation',
];

function grade(
  assertion: Assertion,
  outcome: AssertionOutcome,
  reasonCode: AssertionReasonCode,
  authoritative: boolean,
): AssertionEvaluation {
  return {
    id: assertion.id,
    selector: assertion.selector,
    operator: assertion.operator,
    source: assertion.source,
    outcome,
    reasonCode,
    authoritative,
  };
}

function normalizeEvidence(raw: unknown): EvidenceRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Partial<EvidenceRecord>;
  if (typeof candidate.present !== 'boolean') return null;
  if (typeof candidate.authoritative !== 'boolean') return null;
  if (!EVIDENCE_SOURCES.includes(candidate.source as AssertionSource)) return null;
  if (candidate.unit !== undefined && typeof candidate.unit !== 'string') return null;
  return {
    present: candidate.present,
    value: candidate.value,
    ...(candidate.unit !== undefined ? { unit: candidate.unit } : {}),
    source: candidate.source as AssertionSource,
    authoritative: candidate.authoritative,
  };
}

type EvidenceRead =
  | { ok: true; record: EvidenceRecord }
  | { ok: false; reasonCode: AssertionReasonCode };

function readRegisteredEvidence(evidence: EvidenceMap, selector: string): EvidenceRead {
  // A missing lookup is missing evidence, not a thrown error inside the loop.
  if (!evidence || typeof evidence.get !== 'function') return { ok: false, reasonCode: 'evidence_missing' };
  const raw: unknown = evidence.get(selector);
  if (raw === undefined) return { ok: false, reasonCode: 'evidence_missing' };
  const record = normalizeEvidence(raw);
  if (!record) return { ok: false, reasonCode: 'evidence_malformed' };
  return { ok: true, record };
}

type EvidenceGate =
  | { ok: true; record: EvidenceRecord }
  | { ok: false; evaluation: AssertionEvaluation };

/**
 * Evidence must be authoritative *and* come from the home the assertion names.
 * Provenance is checked before authority: a record from the wrong home is the
 * wrong record, not a weak record of the right one. Both cases stay unknown.
 */
function gateEvidence(assertion: Assertion, evidence: EvidenceMap): EvidenceGate {
  const read = readRegisteredEvidence(evidence, assertion.selector);
  if (read.ok === false) {
    return { ok: false, evaluation: grade(assertion, 'unknown', read.reasonCode, false) };
  }
  const record = read.record;
  if (record.source !== assertion.source) {
    return {
      ok: false,
      evaluation: grade(assertion, 'unknown', 'evidence_source_mismatch', record.authoritative),
    };
  }
  if (!record.authoritative) {
    return { ok: false, evaluation: grade(assertion, 'unknown', 'evidence_not_authoritative', false) };
  }
  return { ok: true, record };
}

/** `equals` only grades real primitive observations: a finite number, string or
 * boolean. A non-finite number, null, object or array is not an observable
 * primitive, so it stays unknown instead of turning into a silent "miss". */
function isComparablePrimitive(value: unknown): value is string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Grade one assertion against host evidence.
 *
 * Never throws on a malformed expectation or record: a policy decision inside
 * the execution loop must not be turned into an exception by bad evidence.
 */
export function evaluateAssertion(assertion: Assertion, evidence: EvidenceMap): AssertionEvaluation {
  const expected: ExpectedValue = assertion.expected;
  // An expectation that was never known cannot be met, and it is not a miss
  // either — the prediction never made a checkable claim.
  if (!expected || expected.kind === 'unknown') {
    return grade(assertion, 'unknown', 'expected_unknown', false);
  }

  if (assertion.operator === 'exists') {
    if (expected.kind !== 'exact' || typeof expected.value !== 'boolean') {
      return grade(assertion, 'unknown', 'expected_shape_mismatch', false);
    }
    const gate = gateEvidence(assertion, evidence);
    if (gate.ok === false) return gate.evaluation;
    return gate.record.present === expected.value
      ? grade(assertion, 'met', 'met', true)
      : grade(assertion, 'missed', 'value_mismatch', true);
  }

  if (assertion.operator === 'equals') {
    if (expected.kind !== 'exact') {
      return grade(assertion, 'unknown', 'expected_shape_mismatch', false);
    }
    const gate = gateEvidence(assertion, evidence);
    if (gate.ok === false) return gate.evaluation;
    const record = gate.record;
    // Absence and "no value registered" are the same thing for `equals`: there
    // is nothing to compare, so the verdict is unknown, not a default mismatch.
    if (!record.present || record.value === undefined) {
      return grade(assertion, 'unknown', 'actual_value_missing', true);
    }
    const actual = record.value;
    if (!isComparablePrimitive(actual)) {
      return grade(assertion, 'unknown', 'actual_type_mismatch', true);
    }
    // `===` on primitives compares value *and* type, so 1 vs '1' misses.
    return actual === expected.value
      ? grade(assertion, 'met', 'met', true)
      : grade(assertion, 'missed', 'value_mismatch', true);
  }

  if (assertion.operator === 'within') {
    if (expected.kind !== 'range') {
      return grade(assertion, 'unknown', 'expected_shape_mismatch', false);
    }
    const gate = gateEvidence(assertion, evidence);
    if (gate.ok === false) return gate.evaluation;
    const record = gate.record;
    if (!record.present || record.value === undefined) {
      return grade(assertion, 'unknown', 'actual_value_missing', true);
    }
    if (typeof record.value !== 'number' || !Number.isFinite(record.value)) {
      return grade(assertion, 'unknown', 'actual_type_mismatch', true);
    }
    // A range is only comparable in its own unit. Missing or different unit
    // stays unknown; it is never treated as "close enough".
    if (!record.unit) return grade(assertion, 'unknown', 'unit_missing', true);
    if (record.unit !== expected.unit) return grade(assertion, 'unknown', 'unit_mismatch', true);
    const inside = record.value >= expected.min && record.value <= expected.max;
    return inside
      ? grade(assertion, 'met', 'met', true)
      : grade(assertion, 'missed', 'range_mismatch', true);
  }

  return grade(assertion, 'unknown', 'operator_unsupported', false);
}

export type ForecastQuality = 'accurate' | 'inaccurate' | 'partial' | 'unknown';

/** Same shape `evaluateNumericDelta` returns: a real number of the same unit,
 * or an explicit unknown reason. Never a fabricated 0. */
export type NumericDelta = { kind: 'delta'; value: number } | { kind: 'unknown'; reason: string };

export interface ForecastVerdict {
  forecastId: string;
  quality: ForecastQuality;
  met: number;
  missed: number;
  unknown: number;
  perAssertion: AssertionEvaluation[];
  delta: NumericDelta;
}

export interface ForecastEvaluationInput {
  /** The frozen forecast the instance bound before the action. Extra fields
   * (`horizon`, `frozenAtSequence`) are irrelevant to grading. */
  forecast: Pick<ExecutionForecast, 'id' | 'assertions'>;
  evidence: EvidenceMap;
  /**
   * Host-measured ΔR inputs. Handed straight to `evaluateNumericDelta`, so a
   * missing unit or a different unit stays unknown instead of being subtracted
   * anyway.
   */
  numeric?: { expected?: number; actual?: number; expectedUnit?: string; actualUnit?: string };
}

/**
 * Quality is a coarse label over the *forecast*, never a task verdict:
 * - `accurate`: every assertion met (and there is at least one).
 * - `inaccurate`: at least one confirmed miss and nothing met — an outright
 *   falsified prediction is not softened by assertions that stayed unknown.
 * - `partial`: something met and something else missed or unknown.
 * - `unknown`: nothing could be decided (no assertions, or all unknown).
 */
function classifyForecast(met: number, missed: number, unknown: number): ForecastQuality {
  const total = met + missed + unknown;
  if (total === 0) return 'unknown';
  if (met === total) return 'accurate';
  if (met === 0 && missed > 0) return 'inaccurate';
  if (met === 0) return 'unknown';
  return 'partial';
}

/**
 * Evaluate what the forecast predicted, separately from whether the task is
 * done. There is no acceptance input on purpose: a caller that wants both
 * verdicts calls `evaluateTaskAcceptance` as well, and neither result can
 * change the other.
 */
export function evaluateForecast(input: ForecastEvaluationInput): ForecastVerdict {
  const assertions = Array.isArray(input.forecast.assertions) ? input.forecast.assertions : [];
  const perAssertion = assertions.map(assertion => evaluateAssertion(assertion, input.evidence));
  const met = perAssertion.filter(item => item.outcome === 'met').length;
  const missed = perAssertion.filter(item => item.outcome === 'missed').length;
  const unknown = perAssertion.filter(item => item.outcome === 'unknown').length;
  const delta: NumericDelta = input.numeric
    ? evaluateNumericDelta(input.numeric)
    : { kind: 'unknown', reason: 'delta_not_provided' };
  return {
    forecastId: input.forecast.id,
    quality: classifyForecast(met, missed, unknown),
    met,
    missed,
    unknown,
    perAssertion,
    delta,
  };
}

export type AcceptanceReasonCode =
  | 'acceptance_met'
  | 'acceptance_assertion_missed'
  | 'acceptance_assertion_unknown'
  | 'acceptance_evidence_not_authoritative'
  | 'no_acceptance_criteria'
  | 'criteria_source_not_host';

export interface TaskAcceptanceVerdict {
  accepted: boolean;
  /** True when the caller handed model-supplied criteria to the host gate. */
  criteriaRejected: boolean;
  reasonCodes: AcceptanceReasonCode[];
  perAssertion: AssertionEvaluation[];
  /** Model self-report fields that were present on the input and ignored. */
  ignoredModelFields: string[];
}

export interface TaskAcceptanceInput {
  /**
   * Only the exact string `'host'` may supply acceptance criteria. The type
   * stays `string` on purpose: this is a runtime guard, not a typing hint, and
   * a JS caller that omits it still fails closed.
   */
  criteriaSource: string;
  /** The instance's frozen acceptance assertions (validated by P0). */
  acceptance: readonly Assertion[];
  evidence: EvidenceMap;
  /**
   * Model self-report fields are accepted in the shape only so they can be
   * reported as ignored. No value is ever read; they can never add, relax or
   * replace an acceptance criterion.
   */
  acceptanceSignals?: unknown;
  resultHat?: unknown;
  [extra: string]: unknown;
}

const HOST_ACCEPTANCE_FIELDS: ReadonlySet<string> = new Set(['criteriaSource', 'acceptance', 'evidence']);

function collectIgnoredModelFields(input: TaskAcceptanceInput): string[] {
  if (!input || typeof input !== 'object') return [];
  return Object.keys(input)
    .filter(key => !HOST_ACCEPTANCE_FIELDS.has(key))
    .sort();
}

/**
 * Host-side acceptance: accepted only when the host itself supplied the
 * criteria and every acceptance assertion is `met` on authoritative evidence.
 *
 * An empty acceptance list is rejected rather than vacuously accepted: "no
 * business evidence" is not "done". A model claim (`acceptanceSignals`,
 * `resultHat`, or any other extra field) is ignored; when the criteria
 * themselves come from anything but the host, the whole verdict is rejected
 * before a single assertion is graded.
 */
export function evaluateTaskAcceptance(input: TaskAcceptanceInput): TaskAcceptanceVerdict {
  const ignoredModelFields = collectIgnoredModelFields(input);
  if (input.criteriaSource !== 'host') {
    return {
      accepted: false,
      criteriaRejected: true,
      reasonCodes: ['criteria_source_not_host'],
      perAssertion: [],
      ignoredModelFields,
    };
  }
  const assertions = Array.isArray(input.acceptance) ? input.acceptance : [];
  if (assertions.length === 0) {
    return {
      accepted: false,
      criteriaRejected: false,
      reasonCodes: ['no_acceptance_criteria'],
      perAssertion: [],
      ignoredModelFields,
    };
  }
  const perAssertion = assertions.map(assertion => evaluateAssertion(assertion, input.evidence));
  const reasonCodes: AcceptanceReasonCode[] = [];
  if (perAssertion.some(item => item.outcome === 'missed')) reasonCodes.push('acceptance_assertion_missed');
  if (perAssertion.some(item => item.outcome === 'unknown')) reasonCodes.push('acceptance_assertion_unknown');
  if (perAssertion.some(item => item.outcome === 'met' && !item.authoritative)) {
    reasonCodes.push('acceptance_evidence_not_authoritative');
  }
  // `met` already implies authoritative evidence; the explicit check keeps the
  // acceptance rule readable at the place the host will audit it.
  const everyMetOnAuthority = perAssertion.every(item => item.outcome === 'met' && item.authoritative);
  if (everyMetOnAuthority) reasonCodes.unshift('acceptance_met');
  return {
    accepted: everyMetOnAuthority,
    criteriaRejected: false,
    reasonCodes,
    perAssertion,
    ignoredModelFields,
  };
}
