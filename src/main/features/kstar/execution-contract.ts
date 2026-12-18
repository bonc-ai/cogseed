/**
 * KSTAR execution contract (P0).
 *
 * Pure data validation for one execution instance: what was bound, what was
 * expected before the action, and what the host actually observed. Nothing in
 * this module reads or writes user data, dispatches models, or grants
 * permission. The host validates and binds identities; a model-proposed value
 * is only an input to these checks.
 *
 * Hard rules encoded here (design §4, FK-04/06/11/13):
 * - `ordinary` never carries a skill pin. A pin on the ordinary path is a
 *   forged skill identity, not a harmless extra field.
 * - `skill_reuse` needs the complete pin. A partial pin must be rejected, not
 *   repaired from the skill's current version.
 * - `unknown` is a real expectation state. It is never coerced to `0`, `false`
 *   or `succeeded`.
 * - Intent/start events carry no success outcome. Only settled/verified events
 *   carry a real result and its receipt.
 */

import { executionStorageIdentity, executionInstanceRevisionIdentity, executionInstanceRevisionContext } from '../../util/execution-identity';

export const KSTAR_EXECUTION_SCHEMA_VERSION = 1;

/** A run is pinned to exactly one loop. New native runs use `joint-v1`;
 *  `legacy` is retained only as a historical/policy-mismatch marker. */
export type ExecutionRoute = 'legacy' | 'joint-v1';

export const DEFAULT_EXECUTION_ROUTE: ExecutionRoute = 'joint-v1';

export const EXECUTION_ROUTES: readonly ExecutionRoute[] = Object.freeze(['legacy', 'joint-v1']);

export function isExecutionRoute(value: unknown): value is ExecutionRoute {
  return value === 'legacy' || value === 'joint-v1';
}

export function isActiveExecutionRoute(value: unknown): value is 'joint-v1' {
  return value === 'joint-v1';
}

export interface SkillPin {
  skillId: string;
  revisionId: string;
  manifestHash: string;
  contractRef: string;
  contractVersion: string;
  predictorVersion: string;
}

export type ExecutionBinding =
  | { kind: 'ordinary'; pin?: never }
  | { kind: 'skill_reuse'; pin: SkillPin };

export type ExpectedValue =
  | { kind: 'exact'; value: string | number | boolean }
  | { kind: 'range'; min: number; max: number; unit: string }
  | { kind: 'unknown'; reason: string };

export type AssertionSource = 'artifact' | 'tool_receipt' | 'test_receipt' | 'user_confirmation';
export type AssertionOperator = 'exists' | 'equals' | 'within';

export interface Assertion {
  id: string;
  source: AssertionSource;
  selector: string;
  operator: AssertionOperator;
  expected: ExpectedValue;
}

export type KnowledgeRef =
  | { home: 'ontology'; id: string; version: string }
  | { home: 'skill'; id: string; revisionId: string; manifestHash: string };

export interface ExecutionForecast {
  id: string;
  assertions: Assertion[];
  horizon: { kind: 'action' | 'milestone' | 'task'; ref: string };
  frozenAtSequence: number;
}

export interface ExecutionPlan {
  version: string;
  actionsRef: string;
}

/** Immutable early host/source identity, not a grant or a settled formation
 * proof. Actual runtimeRunId is bound later from durable runtime events. */
export interface KstarExecutionOrigin {
  requestId: string;
  runtimeSessionId: string;
  kstarTaskId: string;
  requirementId: string;
  projectionId: string;
  sourceRevision: string;
  /** Only when explicitly present on the owning backend bridge. */
  forecastId?: string;
}

/** Host-owned continuation association, separate from frozen source origin.
 * Structural identity only: never learning permission or settled proof. */
export interface HostExecutionContinuation {
  sourceRequestId: string;
  requestId: string;
  runtimeSessionId: string;
}

export interface ExecutionInstance {
  schemaVersion: typeof KSTAR_EXECUTION_SCHEMA_VERSION;
  traceId: string;
  taskId: string;
  runId: string;
  instanceId: string;
  taskRevision: string;
  supersedesInstanceId?: string;
  kstarOrigin?: KstarExecutionOrigin;
  continuation?: HostExecutionContinuation;
  binding: ExecutionBinding;
  knowledgeRefs: KnowledgeRef[];
  situationRef: string;
  taskSpecRef: string;
  policyVersion: string;
  budgetRef: string;
  acceptance: Assertion[];
  plan: ExecutionPlan;
  forecast: ExecutionForecast;
}

export type ObservationKind = 'intent' | 'started' | 'settled' | 'verified';
export type ObservationOutcome = 'ok' | 'error' | 'cancelled' | 'unknown';

export const SUCCESS_FREE_OBSERVATION_KINDS: readonly ObservationKind[] = Object.freeze(['intent', 'started']);
export const OUTCOME_BEARING_OBSERVATION_KINDS: readonly ObservationKind[] = Object.freeze(['settled', 'verified']);

export interface ObservationEnvelope {
  schemaVersion: typeof KSTAR_EXECUTION_SCHEMA_VERSION;
  observationId: string;
  traceId: string;
  taskId: string;
  runId: string;
  instanceId: string;
  /** Host-assigned action identity; the model cannot name its own receipt. */
  actionRef: string;
  kind: ObservationKind;
  sequence: number;
  at: string;
  /** Present only on settled/verified events. */
  outcome?: ObservationOutcome;
  /** Present only on settled/verified events; points at the real tool receipt. */
  receiptRef?: string;
  /** Present on verified events; the verifier that produced the decision. */
  verifierRef?: string;
  /** Deterministic free-form evidence pointer list (ids only, never bodies). */
  evidenceRefs?: string[];
  reasonCode?: string;
}

export type KstarContractCode =
  | 'invalid_shape'
  | 'unsupported_schema_version'
  | 'ordinary_carries_pin'
  | 'skill_pin_incomplete'
  | 'skill_pin_not_immutable'
  | 'invalid_expected_value'
  | 'assertion_operator_mismatch'
  | 'duplicate_assertion_id'
  | 'duplicate_knowledge_ref'
  | 'invalid_knowledge_ref'
  | 'invalid_identity'
  | 'identity_carries_user_id'
  | 'observation_outcome_not_allowed'
  | 'observation_outcome_required'
  | 'observation_receipt_missing'
  | 'observation_sequence_invalid';

export interface KstarContractFailure {
  ok: false;
  code: KstarContractCode;
  detail?: string;
}

export type KstarContractResult<T> = { ok: true; value: T } | KstarContractFailure;

function fail(code: KstarContractCode, detail?: string): KstarContractFailure {
  return detail ? { ok: false, code, detail } : { ok: false, code };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Versions/ids that mean "whatever is current now" are never a real pin. */
const MUTABLE_PIN_ALIASES: ReadonlySet<string> = new Set(['current', 'latest', 'head', 'default', 'auto', 'any']);

function isImmutableRef(value: string): boolean {
  return !MUTABLE_PIN_ALIASES.has(value.trim().toLowerCase());
}

const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

/** Host identities are opaque printable ids. User ids embed `@`/spaces and are
 * rejected here so a synthesized id can never leak an account identifier. */
export function isOpaqueIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && IDENTITY_PATTERN.test(value);
}

export function validateKstarExecutionOrigin(input: unknown): KstarContractResult<KstarExecutionOrigin> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'kstarOrigin must be an object');
  const fields = ['requestId', 'runtimeSessionId', 'kstarTaskId', 'requirementId', 'projectionId', 'sourceRevision', 'forecastId'];
  if (Object.keys(input).some(key => !fields.includes(key))) return fail('invalid_shape', 'unknown kstarOrigin field');
  for (const key of ['requestId', 'runtimeSessionId'] as const) {
    if (!isOpaqueIdentity(input[key])) return fail('invalid_identity', `kstarOrigin ${key}`);
  }
  for (const key of ['kstarTaskId', 'requirementId', 'projectionId', 'forecastId'] as const) {
    if (key === 'forecastId' && !Object.prototype.hasOwnProperty.call(input, key)) continue;
    if (typeof input[key] !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(input[key] as string)) {
      return fail('invalid_identity', `kstarOrigin ${key}`);
    }
  }
  if (typeof input.sourceRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.sourceRevision)) {
    return fail('invalid_identity', 'kstarOrigin sourceRevision');
  }
  return { ok: true, value: { requestId: input.requestId as string, runtimeSessionId: input.runtimeSessionId as string,
    kstarTaskId: input.kstarTaskId as string, requirementId: input.requirementId as string, projectionId: input.projectionId as string,
    sourceRevision: input.sourceRevision, ...(input.forecastId === undefined ? {} : { forecastId: input.forecastId as string }) } };
}

/** A run id may have a historical override; the instance lineage still owns
 * the exact raw request. This is structural consistency, not source authority. */
export function instanceMatchesOrigin(
  instanceId: string,
  origin: Pick<KstarExecutionOrigin, 'requestId'>,
  supersedesInstanceId?: string,
  taskRevision?: string,
): boolean {
  const base = executionStorageIdentity('inst-', origin.requestId);
  // A raw request may itself end in -rN. Only a real predecessor establishes
  // revision context; initial instances must match the entire raw request.
  if (supersedesInstanceId === undefined) return instanceId === base;
  if (typeof taskRevision !== 'string') return false;
  const context = executionInstanceRevisionContext(taskRevision);
  if (!context || context.baseId !== base) return false;
  return instanceId === executionInstanceRevisionIdentity(base, context.revision)
    && supersedesInstanceId === (context.revision === 1n ? base
      : executionInstanceRevisionIdentity(base, context.revision - 1n));
}

/** Parse only the host identity portion; callers validate their full schema. */
export function validateExecutionSourceIdentity(input: Record<string, unknown>): KstarContractResult<{
  kstarOrigin?: KstarExecutionOrigin; continuation?: HostExecutionContinuation;
}> {
  let kstarOrigin: KstarExecutionOrigin | undefined;
  let continuation: HostExecutionContinuation | undefined;
  if (Object.prototype.hasOwnProperty.call(input, 'kstarOrigin')) {
    const parsed = validateKstarExecutionOrigin(input.kstarOrigin);
    if (parsed.ok === false) return parsed;
    kstarOrigin = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'continuation')) {
    const value = input.continuation;
    if (!isPlainObject(value) || Object.keys(value).length !== 3
      || Object.keys(value).some(key => !['sourceRequestId', 'requestId', 'runtimeSessionId'].includes(key))
      || !isOpaqueIdentity(value.sourceRequestId) || !isOpaqueIdentity(value.requestId)
      || !isOpaqueIdentity(value.runtimeSessionId) || value.sourceRequestId === value.requestId) {
      return fail('invalid_identity', 'invalid host continuation');
    }
    continuation = { sourceRequestId: value.sourceRequestId, requestId: value.requestId, runtimeSessionId: value.runtimeSessionId };
    if (input.runId !== executionStorageIdentity('run-', continuation.requestId)) {
      return fail('invalid_identity', 'continuation/run mismatch');
    }
    if (kstarOrigin && (kstarOrigin.requestId !== continuation.sourceRequestId
      || kstarOrigin.runtimeSessionId !== continuation.runtimeSessionId)) {
      return fail('invalid_identity', 'continuation/source mismatch');
    }
  }
  const requestId = continuation?.requestId ?? kstarOrigin?.requestId;
  if (requestId && !instanceMatchesOrigin(input.instanceId as string, { requestId },
    input.supersedesInstanceId as string | undefined, input.taskRevision as string)) {
    return fail('invalid_identity', 'host request/instance mismatch');
  }
  return { ok: true, value: { ...(kstarOrigin === undefined ? {} : { kstarOrigin }),
    ...(continuation === undefined ? {} : { continuation }) } };
}

/** Compare an already parsed record to the durable host launch. Absence of a
 * KSTAR origin is factual/held, never a reason to reject ordinary execution. */
export function executionMatchesHostRequest(
  record: Pick<ExecutionInstance, 'taskId' | 'kstarOrigin' | 'continuation'>,
  host: { taskId: string; requestId: string; runtimeSessionId: string; lastResumeRequestId?: string; lastResumeRequestFingerprint?: string },
  requestId: string,
): boolean {
  if (record.taskId !== host.taskId || requestId !== (host.lastResumeRequestId ?? host.requestId)) return false;
  const c = record.continuation;
  if (requestId === host.requestId ? c !== undefined : (!c || c.requestId !== requestId
    || c.sourceRequestId !== host.requestId || c.runtimeSessionId !== host.runtimeSessionId
    || !host.lastResumeRequestFingerprint)) return false;
  return record.kstarOrigin === undefined || (record.kstarOrigin.requestId === host.requestId
    && record.kstarOrigin.runtimeSessionId === host.runtimeSessionId);
}

export function identityCarriesUserId(identity: string, userId: string): boolean {
  if (!userId || userId.length < 3) return false;
  return identity.toLowerCase().includes(userId.toLowerCase());
}

const SKILL_PIN_FIELDS: readonly (keyof SkillPin)[] = [
  'skillId', 'revisionId', 'manifestHash', 'contractRef', 'contractVersion', 'predictorVersion',
];

export function validateSkillPin(input: unknown): KstarContractResult<SkillPin> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'skill pin must be an object');
  const extra = Object.keys(input).filter(key => !(SKILL_PIN_FIELDS as readonly string[]).includes(key));
  if (extra.length) return fail('invalid_shape', `skill pin unknown fields: ${extra.sort().join(',')}`);
  const missing = SKILL_PIN_FIELDS.filter(field => !nonEmptyString(input[field]));
  if (missing.length) return fail('skill_pin_incomplete', `skill pin missing: ${missing.join(',')}`);
  const pin = input as unknown as SkillPin;
  // A pin that names "current" is not a frozen pair; freezing happens in the
  // host, so such a value can only come from a forged/self-reported pin.
  for (const field of ['revisionId', 'contractVersion', 'manifestHash'] as const) {
    if (!isImmutableRef(pin[field])) return fail('skill_pin_not_immutable', `skill pin ${field} is not fixed`);
  }
  return { ok: true, value: pin };
}

export function validateExecutionBinding(input: unknown): KstarContractResult<ExecutionBinding> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'binding must be an object');
  if (input.kind === 'ordinary') {
    // `pin` must be absent entirely — an explicit `undefined`/`null` field is
    // still an attempt to attach a second identity to the ordinary path.
    if (Object.prototype.hasOwnProperty.call(input, 'pin')) {
      return fail('ordinary_carries_pin', 'ordinary binding must not carry a skill pin');
    }
    const extra = Object.keys(input).filter(key => key !== 'kind');
    if (extra.length) return fail('invalid_shape', `ordinary binding unknown fields: ${extra.join(',')}`);
    return { ok: true, value: { kind: 'ordinary' } };
  }
  if (input.kind === 'skill_reuse') {
    const pin = validateSkillPin(input.pin);
    if (pin.ok === false) return pin;
    const extra = Object.keys(input).filter(key => key !== 'kind' && key !== 'pin');
    if (extra.length) return fail('invalid_shape', `skill binding unknown fields: ${extra.join(',')}`);
    return { ok: true, value: { kind: 'skill_reuse', pin: pin.value } };
  }
  return fail('invalid_shape', 'binding kind must be ordinary or skill_reuse');
}

const EXPECTED_VALUE_KEYS: Record<ExpectedValue['kind'], readonly string[]> = {
  exact: ['kind', 'value'],
  range: ['kind', 'min', 'max', 'unit'],
  unknown: ['kind', 'reason'],
};

export function validateExpectedValue(input: unknown): KstarContractResult<ExpectedValue> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'expected value must be an object');
  const kind = input.kind;
  if (kind !== 'exact' && kind !== 'range' && kind !== 'unknown') {
    return fail('invalid_expected_value', 'expected value kind is not supported');
  }
  const allowed = EXPECTED_VALUE_KEYS[kind];
  const extra = Object.keys(input).filter(key => !allowed.includes(key));
  if (extra.length) return fail('invalid_shape', `expected ${kind} unknown fields: ${extra.join(',')}`);
  if (kind === 'exact') {
    const value = input.value;
    if (!(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      || (typeof value === 'number' && !Number.isFinite(value))) {
      return fail('invalid_expected_value', 'exact value must be a finite string/number/boolean');
    }
    return { ok: true, value: { kind: 'exact', value } };
  }
  if (kind === 'range') {
    const { min, max, unit } = input;
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max)) {
      return fail('invalid_expected_value', 'range bounds must be finite numbers');
    }
    if (min > max) return fail('invalid_expected_value', 'range min is greater than max');
    if (!nonEmptyString(unit)) return fail('invalid_expected_value', 'range unit is required');
    return { ok: true, value: { kind: 'range', min, max, unit } };
  }
  // `unknown` must carry a real reason. An empty reason would let a caller
  // smuggle a missing expectation through as a valid one.
  const reason = input.reason;
  if (!nonEmptyString(reason)) return fail('invalid_expected_value', 'unknown requires a reason');
  return { ok: true, value: { kind: 'unknown', reason } };
}

const ASSERTION_OPERATORS: readonly AssertionOperator[] = ['exists', 'equals', 'within'];
const ASSERTION_SOURCES: readonly AssertionSource[] = ['artifact', 'tool_receipt', 'test_receipt', 'user_confirmation'];
/** Selectors are host-registered evidence paths, never expressions/code. */
const SELECTOR_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:[\]-]{0,199}$/;

export function validateAssertion(input: unknown): KstarContractResult<Assertion> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'assertion must be an object');
  const extra = Object.keys(input).filter(key => !['id', 'source', 'selector', 'operator', 'expected'].includes(key));
  if (extra.length) return fail('invalid_shape', `assertion unknown fields: ${extra.join(',')}`);
  if (!isOpaqueIdentity(input.id)) return fail('invalid_identity', 'assertion id is not an opaque identity');
  if (!ASSERTION_SOURCES.includes(input.source as AssertionSource)) {
    return fail('invalid_shape', 'assertion source is not registered');
  }
  if (typeof input.selector !== 'string' || !SELECTOR_PATTERN.test(input.selector)) {
    return fail('invalid_shape', 'assertion selector must be a registered evidence path');
  }
  if (!ASSERTION_OPERATORS.includes(input.operator as AssertionOperator)) {
    return fail('invalid_shape', 'assertion operator is not supported');
  }
  const expected = validateExpectedValue(input.expected);
  if (expected.ok === false) return expected;
  const value = expected.value;
  const operator = input.operator as AssertionOperator;
  // The operator decides which expectation shape is meaningful. A range check
  // on a boolean or an `exists` gate on a number can never be evaluated, so it
  // is rejected at the contract boundary instead of silently becoming unknown.
  if (operator === 'exists' && value.kind === 'exact' && typeof value.value !== 'boolean') {
    return fail('assertion_operator_mismatch', 'exists requires an exact boolean expectation');
  }
  if (operator === 'equals' && value.kind === 'range') {
    return fail('assertion_operator_mismatch', 'equals cannot use a range expectation');
  }
  if (operator === 'within' && value.kind !== 'range' && value.kind !== 'unknown') {
    return fail('assertion_operator_mismatch', 'within requires a range expectation');
  }
  return {
    ok: true,
    value: {
      id: input.id,
      source: input.source as AssertionSource,
      selector: input.selector,
      operator,
      expected: value,
    },
  };
}

function validateAssertionList(input: unknown, label: string): KstarContractResult<Assertion[]> {
  if (!Array.isArray(input)) return fail('invalid_shape', `${label} must be an array`);
  const result: Assertion[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    const parsed = validateAssertion(item);
    if (parsed.ok === false) return parsed;
    if (seen.has(parsed.value.id)) return fail('duplicate_assertion_id', `${label} repeats ${parsed.value.id}`);
    seen.add(parsed.value.id);
    result.push(parsed.value);
  }
  return { ok: true, value: result };
}

/** Host acceptance is indivisible: reject bad/duplicate/excessive criteria,
 * never remove a requirement to make a task easier to complete. Only an
 * absent field or an explicitly empty array means no host criteria. */
export function parseHostAcceptance(input: unknown): Assertion[] {
  const parsed = validateAssertionList(input === undefined ? [] : input, 'acceptance');
  if (parsed.ok === false || parsed.value.length > 16) {
    const reason = parsed.ok === false ? parsed.code : 'acceptance_limit_exceeded';
    throw Object.assign(new Error(`invalid host acceptance: ${reason}`), {
      code: 'KSTAR_ACCEPTANCE_INVALID', reason,
    });
  }
  return parsed.value;
}

export function validateKnowledgeRef(input: unknown): KstarContractResult<KnowledgeRef> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'knowledge ref must be an object');
  if (input.home === 'ontology') {
    const extra = Object.keys(input).filter(key => !['home', 'id', 'version'].includes(key));
    if (extra.length) return fail('invalid_shape', `ontology ref unknown fields: ${extra.join(',')}`);
    if (!isOpaqueIdentity(input.id)) return fail('invalid_knowledge_ref', 'ontology ref id is not an opaque identity');
    if (!nonEmptyString(input.version) || !isImmutableRef(input.version)) {
      return fail('invalid_knowledge_ref', 'ontology ref needs a fixed version');
    }
    return { ok: true, value: { home: 'ontology', id: input.id, version: input.version } };
  }
  if (input.home === 'skill') {
    const extra = Object.keys(input).filter(key => !['home', 'id', 'revisionId', 'manifestHash'].includes(key));
    if (extra.length) return fail('invalid_shape', `skill ref unknown fields: ${extra.join(',')}`);
    if (!isOpaqueIdentity(input.id)) return fail('invalid_knowledge_ref', 'skill ref id is not an opaque identity');
    if (!nonEmptyString(input.revisionId) || !isImmutableRef(input.revisionId)
      || !nonEmptyString(input.manifestHash)) {
      return fail('invalid_knowledge_ref', 'skill ref needs a fixed revision and manifest hash');
    }
    return {
      ok: true,
      value: {
        home: 'skill', id: input.id, revisionId: input.revisionId, manifestHash: input.manifestHash,
      },
    };
  }
  return fail('invalid_knowledge_ref', 'knowledge home must be ontology or skill');
}

function validateKnowledgeRefList(input: unknown): KstarContractResult<KnowledgeRef[]> {
  if (!Array.isArray(input)) return fail('invalid_shape', 'knowledgeRefs must be an array');
  const refs: KnowledgeRef[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    const parsed = validateKnowledgeRef(item);
    if (parsed.ok === false) return parsed;
    const key = JSON.stringify(parsed.value);
    if (seen.has(key)) return fail('duplicate_knowledge_ref', 'knowledgeRefs repeats an entry');
    seen.add(key);
    refs.push(parsed.value);
  }
  return { ok: true, value: refs };
}

const INSTANCE_FIELDS: readonly string[] = [
  'schemaVersion', 'traceId', 'taskId', 'runId', 'instanceId', 'taskRevision', 'supersedesInstanceId',
  'binding', 'knowledgeRefs', 'situationRef', 'taskSpecRef', 'policyVersion', 'budgetRef',
  'acceptance', 'plan', 'forecast', 'kstarOrigin', 'continuation',
];

export function validateExecutionInstance(input: unknown): KstarContractResult<ExecutionInstance> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'execution instance must be an object');
  const extra = Object.keys(input).filter(key => !INSTANCE_FIELDS.includes(key));
  if (extra.length) return fail('invalid_shape', `execution instance unknown fields: ${extra.join(',')}`);
  if (input.schemaVersion !== KSTAR_EXECUTION_SCHEMA_VERSION) {
    return fail('unsupported_schema_version', `execution instance schemaVersion ${String(input.schemaVersion)}`);
  }
  for (const field of ['traceId', 'taskId', 'runId', 'instanceId'] as const) {
    if (!isOpaqueIdentity(input[field])) return fail('invalid_identity', `${field} is not an opaque identity`);
  }
  for (const field of ['taskRevision', 'situationRef', 'taskSpecRef', 'policyVersion', 'budgetRef'] as const) {
    if (!nonEmptyString(input[field])) return fail('invalid_shape', `${field} is required`);
  }
  if (input.supersedesInstanceId !== undefined && !isOpaqueIdentity(input.supersedesInstanceId)) {
    return fail('invalid_identity', 'supersedesInstanceId is not an opaque identity');
  }
  if (input.supersedesInstanceId === input.instanceId) {
    return fail('invalid_identity', 'an instance cannot supersede itself');
  }
  const sourceIdentity = validateExecutionSourceIdentity(input);
  if (sourceIdentity.ok === false) return sourceIdentity;
  const binding = validateExecutionBinding(input.binding);
  if (binding.ok === false) return binding;
  const knowledgeRefs = validateKnowledgeRefList(input.knowledgeRefs);
  if (knowledgeRefs.ok === false) return knowledgeRefs;
  const acceptance = validateAssertionList(input.acceptance, 'acceptance');
  if (acceptance.ok === false) return acceptance;
  if (!isPlainObject(input.plan) || !nonEmptyString(input.plan.version) || !nonEmptyString(input.plan.actionsRef)) {
    return fail('invalid_shape', 'plan needs version and actionsRef');
  }
  const forecast = input.forecast;
  if (!isPlainObject(forecast)) return fail('invalid_shape', 'forecast must be an object');
  const forecastExtra = Object.keys(forecast).filter(key =>
    !['id', 'assertions', 'horizon', 'frozenAtSequence'].includes(key));
  if (forecastExtra.length) return fail('invalid_shape', `forecast unknown fields: ${forecastExtra.join(',')}`);
  if (!isOpaqueIdentity(forecast.id)) return fail('invalid_identity', 'forecast id is not an opaque identity');
  const frozenAtSequence = forecast.frozenAtSequence;
  if (typeof frozenAtSequence !== 'number' || !Number.isInteger(frozenAtSequence) || frozenAtSequence < 0) {
    return fail('invalid_shape', 'frozenAtSequence must be a non-negative integer');
  }
  const horizon = forecast.horizon;
  if (!isPlainObject(horizon) || !['action', 'milestone', 'task'].includes(String(horizon.kind))
    || !nonEmptyString(horizon.ref)) {
    return fail('invalid_shape', 'forecast horizon needs kind and ref');
  }
  const forecastAssertions = validateAssertionList(forecast.assertions, 'forecast.assertions');
  if (forecastAssertions.ok === false) return forecastAssertions;
  // Forecast assertions are expectations, not task criteria. Sharing ids across
  // the two lists would let a forecast stand in for acceptance.
  const acceptanceIds = new Set(acceptance.value.map(assertion => assertion.id));
  if (forecastAssertions.value.some(assertion => acceptanceIds.has(assertion.id))) {
    return fail('duplicate_assertion_id', 'forecast assertions must not reuse acceptance ids');
  }
  return {
    ok: true,
    value: {
      schemaVersion: KSTAR_EXECUTION_SCHEMA_VERSION,
      traceId: input.traceId as string,
      taskId: input.taskId as string,
      runId: input.runId as string,
      instanceId: input.instanceId as string,
      taskRevision: input.taskRevision as string,
      ...(input.supersedesInstanceId !== undefined
        ? { supersedesInstanceId: input.supersedesInstanceId as string } : {}),
      ...sourceIdentity.value,
      binding: binding.value,
      knowledgeRefs: knowledgeRefs.value,
      situationRef: input.situationRef as string,
      taskSpecRef: input.taskSpecRef as string,
      policyVersion: input.policyVersion as string,
      budgetRef: input.budgetRef as string,
      acceptance: acceptance.value,
      plan: { version: input.plan.version, actionsRef: input.plan.actionsRef },
      forecast: {
        id: forecast.id,
        assertions: forecastAssertions.value,
        horizon: { kind: horizon.kind as ExecutionForecast['horizon']['kind'], ref: horizon.ref },
        frozenAtSequence,
      },
    },
  };
}

export function isSuccessFreeObservation(kind: ObservationKind): boolean {
  return SUCCESS_FREE_OBSERVATION_KINDS.includes(kind);
}

export function observationRequiresOutcome(kind: ObservationKind): boolean {
  return OUTCOME_BEARING_OBSERVATION_KINDS.includes(kind);
}

/** Reproducible observation identity: the same instance/action/sequence always
 * maps to the same id, so a retried append is idempotent instead of duplicated. */
export function observationIdFor(input: {
  instanceId: string;
  actionRef: string;
  sequence: number;
}): string {
  const legacy = `obs:${input.instanceId}:${input.actionRef}:${input.sequence}`;
  // Body identities may contain colons; only overlong observations need a hash.
  return legacy.length <= 200 ? legacy : executionStorageIdentity('obs-', legacy);
}

const OBSERVATION_KINDS: readonly ObservationKind[] = ['intent', 'started', 'settled', 'verified'];
const OBSERVATION_OUTCOMES: readonly ObservationOutcome[] = ['ok', 'error', 'cancelled', 'unknown'];

export function validateObservationEnvelope(input: unknown): KstarContractResult<ObservationEnvelope> {
  return validateObservationFields(input, true);
}

/** Historical formation references projected away reasonCode. Accept only
 * that absence here, retaining unknown as unknown; never use this reader for
 * live observations or synthesize a reason/receipt into the stored reference. */
export function validateObservationReference(input: unknown): KstarContractResult<ObservationEnvelope> {
  return validateObservationFields(input, false);
}

function validateObservationFields(input: unknown, requireUnknownReason: boolean): KstarContractResult<ObservationEnvelope> {
  if (!isPlainObject(input)) return fail('invalid_shape', 'observation must be an object');
  const allowed = [
    'schemaVersion', 'observationId', 'traceId', 'taskId', 'runId', 'instanceId', 'actionRef',
    'kind', 'sequence', 'at', 'outcome', 'receiptRef', 'verifierRef', 'evidenceRefs', 'reasonCode',
  ];
  const extra = Object.keys(input).filter(key => !allowed.includes(key));
  if (extra.length) return fail('invalid_shape', `observation unknown fields: ${extra.join(',')}`);
  if (input.schemaVersion !== KSTAR_EXECUTION_SCHEMA_VERSION) {
    return fail('unsupported_schema_version', `observation schemaVersion ${String(input.schemaVersion)}`);
  }
  for (const field of ['observationId', 'traceId', 'taskId', 'runId', 'instanceId', 'actionRef'] as const) {
    if (!isOpaqueIdentity(input[field])) return fail('invalid_identity', `${field} is not an opaque identity`);
  }
  const kind = input.kind;
  if (!OBSERVATION_KINDS.includes(kind as ObservationKind)) return fail('invalid_shape', 'observation kind is not supported');
  const observationKind = kind as ObservationKind;
  if (typeof input.sequence !== 'number' || !Number.isInteger(input.sequence) || input.sequence < 0) {
    return fail('observation_sequence_invalid', 'sequence must be a non-negative integer');
  }
  if (!nonEmptyString(input.at) || Number.isNaN(Date.parse(input.at))) {
    return fail('invalid_shape', 'observation needs an ISO timestamp');
  }
  const hasOutcome = input.outcome !== undefined;
  if (isSuccessFreeObservation(observationKind)) {
    if (hasOutcome) return fail('observation_outcome_not_allowed', `${observationKind} must not carry an outcome`);
    if (input.receiptRef !== undefined || input.verifierRef !== undefined) {
      return fail('observation_outcome_not_allowed', `${observationKind} must not carry a receipt or verifier`);
    }
  } else {
    if (!hasOutcome) return fail('observation_outcome_required', `${observationKind} needs a real outcome`);
    if (!OBSERVATION_OUTCOMES.includes(input.outcome as ObservationOutcome)) {
      return fail('invalid_shape', 'observation outcome is not supported');
    }
    // "settled" without a receipt is a claim, not a fact. `unknown` may be
    // recorded before readback, but it still has to name what is unresolved.
    if (input.outcome === 'unknown') {
      if (requireUnknownReason && !nonEmptyString(input.reasonCode)) {
        return fail('observation_receipt_missing', 'unknown outcome needs a reasonCode');
      }
    } else if (!nonEmptyString(input.receiptRef)) {
      return fail('observation_receipt_missing', `${observationKind}:${String(input.outcome)} needs a receipt ref`);
    }
    if (observationKind === 'verified' && !nonEmptyString(input.verifierRef)) {
      return fail('observation_receipt_missing', 'verified needs a verifier ref');
    }
  }
  if (input.evidenceRefs !== undefined) {
    if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.some(ref => !nonEmptyString(ref))) {
      return fail('invalid_shape', 'evidenceRefs must be non-empty strings');
    }
  }
  if (input.reasonCode !== undefined && !nonEmptyString(input.reasonCode)) {
    return fail('invalid_shape', 'reasonCode must be a non-empty string');
  }
  return {
    ok: true,
    value: {
      schemaVersion: KSTAR_EXECUTION_SCHEMA_VERSION,
      observationId: input.observationId as string,
      traceId: input.traceId as string,
      taskId: input.taskId as string,
      runId: input.runId as string,
      instanceId: input.instanceId as string,
      actionRef: input.actionRef as string,
      kind: observationKind,
      sequence: input.sequence,
      at: input.at,
      ...(hasOutcome ? { outcome: input.outcome as ObservationOutcome } : {}),
      ...(input.receiptRef !== undefined ? { receiptRef: input.receiptRef as string } : {}),
      ...(input.verifierRef !== undefined ? { verifierRef: input.verifierRef as string } : {}),
      ...(input.evidenceRefs !== undefined ? { evidenceRefs: [...(input.evidenceRefs as string[])] } : {}),
      ...(input.reasonCode !== undefined ? { reasonCode: input.reasonCode as string } : {}),
    },
  };
}

/** Late evidence for an instance that is no longer active belongs to the old
 * ledger only; it can never complete the newer target. */
export function isObservationForActiveInstance(input: {
  observation: ObservationEnvelope;
  activeInstanceId?: string;
  activeTaskRevision?: string;
  taskRevision?: string;
}): boolean {
  if (!input.activeInstanceId) return false;
  if (input.observation.instanceId !== input.activeInstanceId) return false;
  if (input.taskRevision !== undefined && input.activeTaskRevision !== undefined
    && input.taskRevision !== input.activeTaskRevision) return false;
  return true;
}

/** ΔR is only meaningful between two numbers of the same unit. Structure
 * results are scored by assertions; anything else stays `unknown`. */
export function evaluateNumericDelta(input: {
  expected?: number;
  actual?: number;
  expectedUnit?: string;
  actualUnit?: string;
}): { kind: 'delta'; value: number } | { kind: 'unknown'; reason: string } {
  const { expected, actual, expectedUnit, actualUnit } = input;
  if (typeof expected !== 'number' || !Number.isFinite(expected)) {
    return { kind: 'unknown', reason: 'expected_value_missing' };
  }
  if (typeof actual !== 'number' || !Number.isFinite(actual)) {
    return { kind: 'unknown', reason: 'actual_value_missing' };
  }
  if (!expectedUnit || !actualUnit) return { kind: 'unknown', reason: 'unit_missing' };
  if (expectedUnit !== actualUnit) return { kind: 'unknown', reason: 'unit_mismatch' };
  return { kind: 'delta', value: actual - expected };
}
