/**
 * KSTAR skill selection (P2 "检索与采用"): hard-filter by S×T and the current
 * authorization, then rank. The host query service owns retrieval and hands its
 * snapshot in; this module only decides what may be adopted.
 *
 * Invariants (design §3/§5, FK-05/06/07):
 * - `empty` is a real answer ("no applicable verified skill here"), so the
 *   ordinary path may proceed. An error, a denial, an unavailable source or an
 *   unreadable authorization is never folded into `empty` — those stop the
 *   caller with a reason a reviewer can see.
 * - Scope is a hard filter and runs before any score comparison. A high score
 *   never outranks a forbidden or mismatched `applicableWhen`.
 * - Only a verified knowledge state with a complete frozen pin from an admitted
 *   source is a reusable match. Unverified/unknown candidates are returned as
 *   ordinary-path hints with NO pin and `reusable: false`, so they are useful
 *   without ever being bindable as "verified skill reuse". Maturity labels
 *   (`transfer_validated`, `effectiveness_validated`) are not knowledge states
 *   and are not accepted here; they measure execution evidence, not knowledge
 *   validity (same separation as recall candidate states vs asset maturity).
 * - An incomplete or mutable pin is rejected, never repaired from the skill's
 *   current version: `current`/`latest` is not a version, so a pin naming one is
 *   a forged/self-reported value rather than a frozen pair.
 * - Ranking is deterministic: score desc, then skillId, then revisionId
 *   (code-unit order, never `localeCompare` or object key order). Timestamps and
 *   identifiers invented at selection time play no part.
 *
 * Binding reuse (D02=A): once a verified pin is bound for a task revision under
 * an authorization version, re-running retrieval every round would move the
 * instance's pinned knowledge under a running task and pay for a query whose
 * answer cannot legitimately change. Reuse is therefore the default while the
 * binding still resolves AND the task revision, authorization version and
 * selection policy version are unchanged. Any difference — or any missing
 * version to compare — requires re-selection; absence is never "unchanged".
 *
 * Pure: no IO, no model calls, no logger. No user id is accepted here: the host
 * scopes the snapshot it passes in and owns every identity it binds.
 */

import {
  validateExecutionBinding,
  validateSkillPin,
  type KstarContractFailure,
  type SkillPin,
} from './execution-contract';

export type SkillSourceHome = 'ontology' | 'skill';

export const SKILL_SOURCE_HOMES: readonly SkillSourceHome[] = Object.freeze(['ontology', 'skill']);

export type SkillSelectionStatus = 'matched' | 'empty' | 'denied' | 'unavailable' | 'uninterpretable';

export type SkillSelectionReasonCode =
  | 'verified_skill_matched'
  | 'no_candidates'
  | 'no_applicable_verified_skill'
  | 'authorization_snapshot_missing'
  | 'authorization_snapshot_invalid'
  | 'authorization_unreadable'
  | 'read_only_projection_not_permitted'
  | 'source_admission_unknown'
  | 'source_not_admitted'
  | 'permission_denied'
  | 'permission_unknown'
  | 'skill_not_granted'
  | 'source_unavailable'
  | 'query_failed'
  | 'required_capability_missing'
  | 'execution_entry_missing'
  | 'query_snapshot_missing'
  | 'query_outcome_missing'
  | 'candidate_snapshot_malformed'
  | 'context_incomplete'
  | 'policy_version_missing'
  | 'scope_text_missing'
  | 'candidates_uninterpretable'
  | 'candidate_malformed'
  | 'scope_forbidden'
  | 'scope_mismatch'
  | 'scope_not_recorded'
  | 'knowledge_state_unverified'
  | 'skill_pin_missing'
  | 'skill_pin_incomplete'
  | 'skill_pin_not_immutable'
  | 'skill_pin_invalid';

/** Knowledge states that mean "verified". `established` is the ontology state
 *  named by the design; `verified` is the same claim in skill-contract terms.
 *  Everything else (missing, `unknown`, a staged/draft state, a maturity label)
 *  is not verified reuse and becomes an ordinary-path hint instead. */
export const VERIFIED_KNOWLEDGE_STATES: readonly string[] = Object.freeze(['established', 'verified']);

export function isVerifiedKnowledgeState(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return VERIFIED_KNOWLEDGE_STATES.includes(value.trim().toLowerCase());
}

export interface SkillScopeMatch {
  /** The candidate condition that matched, verbatim (trimmed). */
  condition: string;
  /** Which side of S×T matched; `task` folds in the task text and its goal. */
  matchedIn: Array<'task' | 'situation'>;
}

/**
 * One reusable match. Everything a reviewer needs to re-derive the decision is
 * here; nothing here is inferred from a model's self-report.
 */
export interface SkillMatch {
  skillId: string;
  revisionId: string;
  pin: SkillPin;
  score: number;
  sourceHome: SkillSourceHome;
  knowledgeState: string;
  matchedScope: SkillScopeMatch;
  /** Always true: only verified + complete pin + admitted source reaches here. */
  reusable: true;
}

/**
 * An unverified candidate offered to the ordinary path. It deliberately carries
 * no pin and no revision identity, so it cannot be adopted as skill reuse by
 * accident or by a later caller that only looks at `pin`.
 */
export interface SkillOrdinaryPathHint {
  skillId: string;
  sourceHome: SkillSourceHome;
  score: number;
  knowledgeState: string | null;
  matchedScope: SkillScopeMatch;
  reusable: false;
  reasonCode: 'knowledge_state_unverified';
}

export type SkillExclusionCategory = 'denied' | 'unavailable' | 'unreadable' | 'scope';

/** Why one candidate did not become a match. Reported for every result so a
 *  permission or pin problem is never hidden behind a lower-priority outcome. */
export interface SkillCandidateExclusion {
  category: SkillExclusionCategory;
  reasonCode: SkillSelectionReasonCode;
  skillId?: string;
  sourceHome?: SkillSourceHome;
  detail?: string;
}

export interface SkillSelectionResult {
  status: SkillSelectionStatus;
  reasonCode: SkillSelectionReasonCode;
  matches: SkillMatch[];
  ordinaryPathHints: SkillOrdinaryPathHint[];
  excluded: SkillCandidateExclusion[];
  /** Echoed versions; null when the input did not contain a usable value. */
  policyVersion: string | null;
  authorizationVersion: string | null;
  taskRevision: string | null;
  /** The host query's own reason, preserved only for non-`ok` snapshots. */
  hostReasonCode?: string;
  detail?: string;
}

/**
 * The narrow read-only authorization view this module consumes.
 *
 * `CurrentAuthorization` from `authorization-adapter.ts` is assignable to it as
 * is: the host passes what the owning reader returned. Nothing here re-derives
 * a default, mints a grant, or treats an unreadable view as permission.
 *
 * Capture enablement/auto-approval do NOT gate read-only selection: they govern
 * learning and background processing. The adapter's `readOnlyProjection` is the
 * read gate (D05), and background denials are carried in the version key so a
 * change still invalidates a reuse decision.
 */
export interface SkillSelectionAuthorization {
  schemaVersion: number;
  source: string;
  capture: {
    enabled: boolean;
    autoApproval: boolean;
    executionPolicy: string;
    grantEpoch?: string;
    grantedAt?: string;
    policyVersion?: number;
  } | null;
  readOnlyProjection: boolean;
  automaticBackground: { allowed: boolean; reasons: readonly string[] };
  permanentWrite: { allowed: boolean; reasons: readonly string[] };
}

export interface SkillSelectionContext {
  /** T side: the current task text. */
  taskText?: string;
  /** T side: the current goal, appended to the task text for scope matching. */
  goal?: string;
  /** S side: host summary of the current situation. */
  situationSummary?: string;
  /** Host-reported admission of each knowledge home for this query. Required:
   *  an unreported admission is not a grant, so it is denied, not assumed. */
  admittedSources: readonly SkillSourceHome[];
  authorization: SkillSelectionAuthorization;
  /** Capabilities the current task holds; [] means none. */
  grantedCapabilities: readonly string[];
  /** Skill-level allow-list, when one was recorded. Absent means no allow-list
   *  was recorded (legacy unfiltered), [] means none granted, non-empty is a
   *  strict subset — the same `agent.skill_list` semantics used elsewhere. */
  grantedSkillIds?: readonly string[];
  policyVersion: string;
  taskRevision?: string;
}

export type SkillQueryOutcome = 'ok' | 'denied' | 'unavailable' | 'failed';

/**
 * What the host query service returned. `outcome` is explicit and required:
 * an unlabeled empty list could be an error, so it is never read as a genuine
 * empty result. `candidates` are the raw rows of the existing recall/cognition
 * query; this module does not fetch anything itself.
 */
export interface SkillQuerySnapshot {
  outcome: SkillQueryOutcome;
  reasonCode?: string;
  /** Homes the query refused / is not admitted to serve. */
  deniedSources?: readonly SkillSourceHome[];
  candidates: readonly unknown[];
}

export interface SkillSelectionInput {
  context: SkillSelectionContext;
  snapshot: SkillQuerySnapshot;
}

export interface BindingVersionContext {
  taskRevision?: string;
  authorizationVersion?: string;
  policyVersion?: string;
}

export type BindingReuseReasonCode =
  | 'binding_reused'
  | 'ordinary_binding_reused'
  | 'no_binding'
  | 'binding_invalid'
  | 'task_revision_changed'
  | 'authorization_changed'
  | 'policy_changed'
  | 'version_missing';

export interface BindingReuseDecision {
  reuse: boolean;
  reselect: boolean;
  reasonCode: BindingReuseReasonCode;
  detail?: string;
  /** Version fields that could not be compared (reason `version_missing`). */
  missingVersions?: string[];
}

export interface BindingReuseInput {
  /** The binding that produced the current instance; validated, never trusted. */
  binding?: unknown;
  /** Host re-resolution of the pinned pair (copies present, contract active). */
  bindingValid?: boolean;
  bound?: BindingVersionContext;
  current?: BindingVersionContext;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Code-unit order. `localeCompare` would make the same snapshot select
 *  different skills on hosts with different locales. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isSourceHome(value: unknown): value is SkillSourceHome {
  return value === 'ontology' || value === 'skill';
}

function readStringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed) items.push(trimmed);
  }
  return items;
}

function readSourceHomeList(value: unknown): SkillSourceHome[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const homes: SkillSourceHome[] = [];
  for (const item of value) {
    if (!isSourceHome(item)) return null;
    if (!homes.includes(item)) homes.push(item);
  }
  return homes;
}

function locateCondition(
  condition: string,
  taskText: string,
  situationSummary: string,
): Array<'task' | 'situation'> {
  const needle = normalizeText(condition);
  if (!needle) return [];
  const matchedIn: Array<'task' | 'situation'> = [];
  if (taskText.includes(needle)) matchedIn.push('task');
  if (situationSummary.includes(needle)) matchedIn.push('situation');
  return matchedIn;
}

/** Deterministic choice among several matching conditions: normalized text
 *  first, raw text second, so reordering the host array cannot change the
 *  recorded reason. */
function firstMatchingScope(
  conditions: readonly string[],
  taskText: string,
  situationSummary: string,
): SkillScopeMatch | null {
  const ordered = [...conditions].sort((left, right) => (
    compareText(normalizeText(left), normalizeText(right)) || compareText(left, right)
  ));
  for (const condition of ordered) {
    const matchedIn = locateCondition(condition, taskText, situationSummary);
    if (matchedIn.length) return { condition, matchedIn };
  }
  return null;
}

function sortedReasons(value: unknown): string | null {
  if (value === undefined) return '';
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return null;
  return [...new Set(value as string[])].sort(compareText).join(',');
}

/** Stable comparison key for one authorization snapshot. It is built from the
 *  same fields `assertAuthorizationCurrent` compares, plus the source and the
 *  background/write verdicts, so a revoked or re-recorded grant changes the key
 *  even when the capture booleans happen to look the same. */
function authorizationVersionKey(view: Record<string, unknown>): string {
  const capture = view.capture as Record<string, unknown>;
  const background = view.automaticBackground as Record<string, unknown>;
  const permanent = view.permanentWrite as Record<string, unknown>;
  const backgroundReasons = sortedReasons(background.reasons) ?? '';
  const permanentReasons = sortedReasons(permanent.reasons) ?? '';
  return [
    String(view.source ?? ''),
    capture.enabled === true ? 'enabled' : 'disabled',
    capture.autoApproval === true ? 'auto-approval' : 'auto-approval-off',
    String(capture.executionPolicy ?? ''),
    String(capture.grantEpoch ?? ''),
    String(capture.grantedAt ?? ''),
    capture.policyVersion === undefined ? '' : String(capture.policyVersion),
    background.allowed === true ? 'background:allowed' : `background:${backgroundReasons}`,
    permanent.allowed === true ? 'write:allowed' : `write:${permanentReasons}`,
  ].join('|');
}

type AuthorizationRead =
  | { ok: true; version: string }
  | { ok: false; reasonCode: SkillSelectionReasonCode; detail?: string };

function readAuthorization(value: unknown): AuthorizationRead {
  if (!isPlainObject(value)) {
    return { ok: false, reasonCode: 'authorization_snapshot_missing' };
  }
  if (value.schemaVersion !== 1) {
    return { ok: false, reasonCode: 'authorization_snapshot_invalid', detail: 'schemaVersion' };
  }
  if (value.readOnlyProjection !== true) {
    return { ok: false, reasonCode: 'read_only_projection_not_permitted' };
  }
  const capture = value.capture;
  if (capture === null) {
    // `capture: null` is how the owning reader reports unreadable settings. It
    // is a hold, never "no restrictions".
    return { ok: false, reasonCode: 'authorization_unreadable', detail: 'capture settings unreadable' };
  }
  if (!isPlainObject(capture)
    || typeof capture.enabled !== 'boolean'
    || typeof capture.autoApproval !== 'boolean'
    || typeof capture.executionPolicy !== 'string'
    || (capture.grantEpoch !== undefined && typeof capture.grantEpoch !== 'string')
    || (capture.grantedAt !== undefined && typeof capture.grantedAt !== 'string')
    || (capture.policyVersion !== undefined && typeof capture.policyVersion !== 'number')) {
    return { ok: false, reasonCode: 'authorization_snapshot_invalid', detail: 'capture' };
  }
  for (const key of ['automaticBackground', 'permanentWrite']) {
    const block = value[key];
    if (!isPlainObject(block) || typeof block.allowed !== 'boolean' || sortedReasons(block.reasons) === null) {
      return { ok: false, reasonCode: 'authorization_snapshot_invalid', detail: key };
    }
  }
  return { ok: true, version: authorizationVersionKey(value) };
}

/** Public comparison key for binding reuse and provenance. Null means the view
 *  itself is unusable, which is not the same as "unchanged". */
export function describeAuthorizationVersion(authorization: unknown): string | null {
  const read = readAuthorization(authorization);
  return read.ok ? read.version : null;
}

interface ParsedCandidate {
  skillId: string;
  sourceHome: SkillSourceHome;
  score: number;
  applicableWhen: string[];
  forbiddenWhen: string[];
  requiredCapabilities: string[];
  executionEntry: string;
  knowledgeState: string | null;
  pin: unknown;
  permission: 'granted' | 'denied' | 'unknown' | null;
  sourceAdmitted: boolean | null;
}

type CandidateParse = { ok: true; value: ParsedCandidate } | { ok: false; detail: string };

function parseCandidate(raw: unknown): CandidateParse {
  if (!isPlainObject(raw)) return { ok: false, detail: 'candidate is not an object' };
  if (!nonEmptyString(raw.skillId) || raw.skillId.trim().length > 200) {
    return { ok: false, detail: 'skillId' };
  }
  if (!isSourceHome(raw.sourceHome)) return { ok: false, detail: 'sourceHome' };
  if (typeof raw.score !== 'number' || !Number.isFinite(raw.score)) return { ok: false, detail: 'score' };
  const applicableWhen = readStringList(raw.applicableWhen);
  if (applicableWhen === null) return { ok: false, detail: 'applicableWhen' };
  const forbiddenWhen = readStringList(raw.forbiddenWhen);
  if (forbiddenWhen === null) return { ok: false, detail: 'forbiddenWhen' };
  const requiredCapabilities = readStringList(raw.requiredCapabilities);
  if (requiredCapabilities === null) return { ok: false, detail: 'requiredCapabilities' };
  if (raw.executionEntry !== undefined && typeof raw.executionEntry !== 'string') {
    return { ok: false, detail: 'executionEntry' };
  }
  if (raw.knowledgeState !== undefined && raw.knowledgeState !== null && typeof raw.knowledgeState !== 'string') {
    return { ok: false, detail: 'knowledgeState' };
  }
  if (raw.sourceAdmitted !== undefined && typeof raw.sourceAdmitted !== 'boolean') {
    return { ok: false, detail: 'sourceAdmitted' };
  }
  const permission = raw.permission as ParsedCandidate['permission'];
  if (permission !== undefined && permission !== null
    && permission !== 'granted' && permission !== 'denied' && permission !== 'unknown') {
    return { ok: false, detail: 'permission' };
  }
  return {
    ok: true,
    value: {
      skillId: raw.skillId.trim(),
      sourceHome: raw.sourceHome,
      score: raw.score,
      applicableWhen,
      forbiddenWhen,
      requiredCapabilities,
      executionEntry: typeof raw.executionEntry === 'string' ? raw.executionEntry.trim() : '',
      knowledgeState: typeof raw.knowledgeState === 'string' && raw.knowledgeState.trim()
        ? raw.knowledgeState.trim()
        : null,
      pin: raw.pin,
      permission: permission ?? null,
      sourceAdmitted: typeof raw.sourceAdmitted === 'boolean' ? raw.sourceAdmitted : null,
    },
  };
}

function classifyPinFailure(
  pin: unknown,
  failure: KstarContractFailure,
): { reasonCode: SkillSelectionReasonCode; detail: string } {
  if (pin === undefined || pin === null) {
    return { reasonCode: 'skill_pin_missing', detail: 'candidate carries no pin' };
  }
  if (failure.code === 'skill_pin_incomplete') {
    return { reasonCode: 'skill_pin_incomplete', detail: failure.detail ?? failure.code };
  }
  if (failure.code === 'skill_pin_not_immutable') {
    return { reasonCode: 'skill_pin_not_immutable', detail: failure.detail ?? failure.code };
  }
  return { reasonCode: 'skill_pin_invalid', detail: failure.detail ?? failure.code };
}

function frozenPin(pin: SkillPin): SkillPin {
  return Object.freeze({
    skillId: pin.skillId,
    revisionId: pin.revisionId,
    manifestHash: pin.manifestHash,
    contractRef: pin.contractRef,
    contractVersion: pin.contractVersion,
    predictorVersion: pin.predictorVersion,
  });
}

const EXCLUSION_CATEGORY_RANK: Readonly<Record<SkillExclusionCategory, number>> = Object.freeze({
  denied: 0,
  unavailable: 1,
  unreadable: 2,
  scope: 3,
});

function sortExclusions(excluded: readonly SkillCandidateExclusion[]): SkillCandidateExclusion[] {
  return [...excluded].sort((left, right) => (
    (EXCLUSION_CATEGORY_RANK[left.category] - EXCLUSION_CATEGORY_RANK[right.category])
    || compareText(left.skillId ?? '', right.skillId ?? '')
    || compareText(left.reasonCode, right.reasonCode)
    || compareText(left.detail ?? '', right.detail ?? '')
  ));
}

function compareMatches(left: SkillMatch, right: SkillMatch): number {
  if (left.score !== right.score) return left.score > right.score ? -1 : 1;
  return compareText(left.skillId, right.skillId)
    || compareText(left.revisionId, right.revisionId)
    // A snapshot that carries two different pins for one revision is a host
    // conflict; the hash keeps the order total instead of input-dependent.
    || compareText(left.pin.manifestHash, right.pin.manifestHash);
}

function rankMatches(matches: readonly SkillMatch[]): SkillMatch[] {
  // Exact duplicate rows are indistinguishable apart from their score; keeping
  // the highest score is deterministic and avoids ranking the same pin twice.
  const unique = new Map<string, SkillMatch>();
  for (const match of matches) {
    const key = [
      match.skillId, match.revisionId, match.pin.manifestHash,
      match.pin.contractRef, match.pin.contractVersion, match.pin.predictorVersion,
    ].join('|');
    const existing = unique.get(key);
    if (!existing || match.score > existing.score) unique.set(key, match);
  }
  return [...unique.values()].sort(compareMatches);
}

function rankHints(hints: readonly SkillOrdinaryPathHint[]): SkillOrdinaryPathHint[] {
  return [...hints].sort((left, right) => {
    if (left.score !== right.score) return left.score > right.score ? -1 : 1;
    return compareText(left.skillId, right.skillId)
      || compareText(left.sourceHome, right.sourceHome)
      || compareText(left.knowledgeState ?? '', right.knowledgeState ?? '')
      || compareText(left.matchedScope.condition, right.matchedScope.condition);
  });
}

const DENIED_REASON_PRECEDENCE: readonly SkillSelectionReasonCode[] = Object.freeze([
  'source_not_admitted', 'permission_denied', 'permission_unknown', 'skill_not_granted',
]);

const UNAVAILABLE_REASON_PRECEDENCE: readonly SkillSelectionReasonCode[] = Object.freeze([
  'required_capability_missing', 'execution_entry_missing',
]);

function pickReason(
  excluded: readonly SkillCandidateExclusion[],
  category: SkillExclusionCategory,
  precedence: readonly SkillSelectionReasonCode[],
  fallback: SkillSelectionReasonCode,
): SkillSelectionReasonCode {
  const present = new Set(excluded.filter(entry => entry.category === category).map(entry => entry.reasonCode));
  for (const code of precedence) if (present.has(code)) return code;
  return fallback;
}

function selectionResult(
  status: SkillSelectionStatus,
  reasonCode: SkillSelectionReasonCode,
  parts: Partial<SkillSelectionResult> = {},
): SkillSelectionResult {
  return {
    status,
    reasonCode,
    matches: [],
    ordinaryPathHints: [],
    excluded: [],
    policyVersion: null,
    authorizationVersion: null,
    taskRevision: null,
    ...parts,
  };
}

/**
 * Hard-filter the host snapshot against S×T and the current authorization, then
 * rank what survives. Never throws: every unusable input becomes an explicit
 * status with a reason code.
 */
export function selectSkill(input: SkillSelectionInput): SkillSelectionResult {
  const context = isPlainObject(input) ? input.context : undefined;
  const contextRecord = isPlainObject(context) ? context : null;
  const policyVersion = contextRecord && nonEmptyString(contextRecord.policyVersion)
    ? contextRecord.policyVersion.trim()
    : null;
  const taskRevision = contextRecord && nonEmptyString(contextRecord.taskRevision)
    ? contextRecord.taskRevision.trim()
    : null;
  const echoes: Pick<SkillSelectionResult, 'policyVersion' | 'taskRevision'> = { policyVersion, taskRevision };

  if (!contextRecord) {
    return selectionResult('uninterpretable', 'context_incomplete', { ...echoes, detail: 'selection context missing' });
  }

  // (a) The current authorization gates the whole selection. An unreadable view
  // is reported as denied: returning empty would let the ordinary path proceed
  // as if nothing were wrong.
  const authorization = readAuthorization(contextRecord.authorization);
  if (authorization.ok === false) {
    return selectionResult('denied', authorization.reasonCode, {
      ...echoes,
      ...(authorization.detail ? { detail: authorization.detail } : {}),
    });
  }
  const authorizationEcho = { authorizationVersion: authorization.version };

  const snapshot = isPlainObject(input) ? input.snapshot : undefined;
  if (!isPlainObject(snapshot)) {
    return selectionResult('uninterpretable', 'query_snapshot_missing', { ...echoes, ...authorizationEcho });
  }
  const outcome = snapshot.outcome;
  if (outcome !== 'ok' && outcome !== 'denied' && outcome !== 'unavailable' && outcome !== 'failed') {
    return selectionResult('uninterpretable', 'query_outcome_missing', {
      ...echoes, ...authorizationEcho,
      detail: 'the query snapshot must state an outcome; an unlabeled list may be an error',
    });
  }
  const deniedHomes = readSourceHomeList(snapshot.deniedSources);
  if (deniedHomes === null) {
    return selectionResult('uninterpretable', 'candidate_snapshot_malformed', {
      ...echoes, ...authorizationEcho, detail: 'deniedSources',
    });
  }
  const hostReasonCode = nonEmptyString(snapshot.reasonCode) ? snapshot.reasonCode.trim() : undefined;
  const hostEcho = hostReasonCode ? { hostReasonCode } : {};

  if (outcome === 'denied') {
    return selectionResult('denied', deniedHomes.length ? 'source_not_admitted' : 'permission_denied', {
      ...echoes, ...authorizationEcho, ...hostEcho,
      detail: hostReasonCode ?? 'host query reported a denial',
    });
  }
  if (outcome !== 'ok') {
    return selectionResult('unavailable', outcome === 'failed' ? 'query_failed' : 'source_unavailable', {
      ...echoes, ...authorizationEcho, ...hostEcho,
      detail: hostReasonCode ?? `host query outcome: ${outcome}`,
    });
  }

  // (a cont.) Source admission is a grant, not a default. An unreported list is
  // denied; an empty list denies every home.
  if (contextRecord.admittedSources === undefined || contextRecord.admittedSources === null) {
    return selectionResult('denied', 'source_admission_unknown', {
      ...echoes, ...authorizationEcho,
      detail: 'the host did not report which knowledge homes are admitted',
    });
  }
  const admittedSources = readSourceHomeList(contextRecord.admittedSources);
  if (admittedSources === null) {
    return selectionResult('uninterpretable', 'context_incomplete', {
      ...echoes, ...authorizationEcho, detail: 'admittedSources',
    });
  }

  if (!nonEmptyString(contextRecord.policyVersion)) {
    return selectionResult('uninterpretable', 'policy_version_missing', { ...echoes, ...authorizationEcho });
  }
  if (contextRecord.taskRevision !== undefined && contextRecord.taskRevision !== null
    && typeof contextRecord.taskRevision !== 'string') {
    return selectionResult('uninterpretable', 'context_incomplete', {
      ...echoes, ...authorizationEcho, detail: 'taskRevision',
    });
  }
  for (const field of ['taskText', 'goal', 'situationSummary'] as const) {
    const value = contextRecord[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return selectionResult('uninterpretable', 'context_incomplete', {
        ...echoes, ...authorizationEcho, detail: field,
      });
    }
  }
  const taskText = normalizeText([
    typeof contextRecord.taskText === 'string' ? contextRecord.taskText : '',
    typeof contextRecord.goal === 'string' ? contextRecord.goal : '',
  ].join(' '));
  const situationSummary = normalizeText(
    typeof contextRecord.situationSummary === 'string' ? contextRecord.situationSummary : '',
  );
  if (!taskText && !situationSummary) {
    return selectionResult('uninterpretable', 'scope_text_missing', { ...echoes, ...authorizationEcho });
  }

  const grantedCapabilities = readStringList(contextRecord.grantedCapabilities);
  if (!Array.isArray(contextRecord.grantedCapabilities) || grantedCapabilities === null) {
    return selectionResult('uninterpretable', 'context_incomplete', {
      ...echoes, ...authorizationEcho, detail: 'grantedCapabilities',
    });
  }
  let grantedSkillIds: string[] | null = null;
  if (contextRecord.grantedSkillIds !== undefined && contextRecord.grantedSkillIds !== null) {
    grantedSkillIds = readStringList(contextRecord.grantedSkillIds);
    if (grantedSkillIds === null) {
      return selectionResult('uninterpretable', 'context_incomplete', {
        ...echoes, ...authorizationEcho, detail: 'grantedSkillIds',
      });
    }
  }

  if (!Array.isArray(snapshot.candidates)) {
    return selectionResult('uninterpretable', 'candidate_snapshot_malformed', {
      ...echoes, ...authorizationEcho, detail: 'candidates',
    });
  }
  const base: Partial<SkillSelectionResult> = {
    ...echoes,
    ...authorizationEcho,
    policyVersion: contextRecord.policyVersion.trim(),
  };
  if (!snapshot.candidates.length) {
    return selectionResult('empty', 'no_candidates', base);
  }

  const matches: SkillMatch[] = [];
  const hints: SkillOrdinaryPathHint[] = [];
  const excluded: SkillCandidateExclusion[] = [];
  let readableSeen = false;
  let scopeDecided = false;
  let scopeRejectedSeen = false;
  let validPinSeen = false;
  let hintSeen = false;
  let deniedSeen = false;
  let unavailableSeen = false;

  const reject = (
    category: SkillExclusionCategory,
    reasonCode: SkillSelectionReasonCode,
    identity: { skillId?: string; sourceHome?: SkillSourceHome },
    detail?: string,
  ): void => {
    excluded.push({
      category,
      reasonCode,
      ...(identity.skillId ? { skillId: identity.skillId } : {}),
      ...(identity.sourceHome ? { sourceHome: identity.sourceHome } : {}),
      ...(detail ? { detail } : {}),
    });
  };

  for (const raw of snapshot.candidates) {
    const parsed = parseCandidate(raw);
    if (parsed.ok === false) {
      reject('unreadable', 'candidate_malformed', {}, parsed.detail);
      continue;
    }
    const candidate = parsed.value;
    readableSeen = true;
    const identity = { skillId: candidate.skillId, sourceHome: candidate.sourceHome };

    // The pin is validated up front so "no candidate had a usable pin" can be
    // judged independently of which earlier hard filter happened to fire. It is
    // still reported last: a denial or missing capability is the actionable
    // reason, not the pin.
    const pinResult = validateSkillPin(candidate.pin);
    const pinFailure = pinResult.ok === true ? null : classifyPinFailure(candidate.pin, pinResult);
    const validPin = pinResult.ok === true ? pinResult.value : null;
    if (validPin) validPinSeen = true;

    // (a) source admission / per-candidate permission
    if (deniedHomes.includes(candidate.sourceHome)
      || !admittedSources.includes(candidate.sourceHome)
      || candidate.sourceAdmitted === false) {
      reject('denied', 'source_not_admitted', identity, `source home ${candidate.sourceHome} is not admitted`);
      deniedSeen = true;
      continue;
    }
    if (candidate.permission === 'denied') {
      reject('denied', 'permission_denied', identity);
      deniedSeen = true;
      continue;
    }
    if (candidate.permission === 'unknown') {
      // An unknown permission is not a grant.
      reject('denied', 'permission_unknown', identity);
      deniedSeen = true;
      continue;
    }
    if (grantedSkillIds !== null && !grantedSkillIds.includes(candidate.skillId)) {
      reject('denied', 'skill_not_granted', identity);
      deniedSeen = true;
      continue;
    }

    // (b) required capability / execution entry
    const missingCapabilities = candidate.requiredCapabilities.filter(
      capability => !grantedCapabilities.includes(capability),
    );
    if (missingCapabilities.length) {
      reject('unavailable', 'required_capability_missing', identity, missingCapabilities.sort(compareText).join(','));
      unavailableSeen = true;
      continue;
    }
    if (!candidate.executionEntry) {
      reject('unavailable', 'execution_entry_missing', identity);
      unavailableSeen = true;
      continue;
    }

    // (c) S×T scope, before any score comparison
    const forbidden = firstMatchingScope(candidate.forbiddenWhen, taskText, situationSummary);
    if (forbidden) {
      reject('scope', 'scope_forbidden', identity, forbidden.condition);
      scopeDecided = true;
      scopeRejectedSeen = true;
      continue;
    }
    const applicableConditions = candidate.applicableWhen.filter(condition => normalizeText(condition).length > 0);
    if (!applicableConditions.length) {
      // Absence is not "unlimited": without recorded applicable conditions this
      // candidate cannot be verified in scope for this S×T.
      reject('scope', 'scope_not_recorded', identity);
      continue;
    }
    scopeDecided = true;
    const matchedScope = firstMatchingScope(applicableConditions, taskText, situationSummary);
    if (!matchedScope) {
      reject('scope', 'scope_mismatch', identity, 'no applicableWhen condition matched S×T');
      scopeRejectedSeen = true;
      continue;
    }

    // (d) knowledge state: unverified stays an ordinary-path hint, never reuse
    if (!isVerifiedKnowledgeState(candidate.knowledgeState)) {
      hints.push({
        skillId: candidate.skillId,
        sourceHome: candidate.sourceHome,
        score: candidate.score,
        knowledgeState: candidate.knowledgeState,
        matchedScope,
        reusable: false,
        reasonCode: 'knowledge_state_unverified',
      });
      hintSeen = true;
      continue;
    }

    // (e) complete frozen pin
    if (pinFailure) {
      reject('unreadable', pinFailure.reasonCode, identity, pinFailure.detail);
      continue;
    }

    const pin = frozenPin(validPin);
    matches.push({
      skillId: candidate.skillId,
      revisionId: pin.revisionId,
      pin,
      score: candidate.score,
      sourceHome: candidate.sourceHome,
      knowledgeState: candidate.knowledgeState as string,
      matchedScope,
      reusable: true,
    });
  }

  const rankedExcluded = sortExclusions(excluded);
  const rankedHints = rankHints(hints);

  if (matches.length) {
    return selectionResult('matched', 'verified_skill_matched', {
      ...base,
      matches: rankMatches(matches),
      ordinaryPathHints: rankedHints,
      excluded: rankedExcluded,
    });
  }
  if (deniedSeen) {
    return selectionResult('denied', pickReason(rankedExcluded, 'denied', DENIED_REASON_PRECEDENCE, 'permission_denied'), {
      ...base,
      ordinaryPathHints: rankedHints,
      excluded: rankedExcluded,
    });
  }
  if (unavailableSeen) {
    return selectionResult(
      'unavailable',
      pickReason(rankedExcluded, 'unavailable', UNAVAILABLE_REASON_PRECEDENCE, 'required_capability_missing'),
      { ...base, ordinaryPathHints: rankedHints, excluded: rankedExcluded },
    );
  }
  if (!readableSeen) {
    return selectionResult('uninterpretable', 'candidates_uninterpretable', {
      ...base, ordinaryPathHints: rankedHints, excluded: rankedExcluded, detail: 'no candidate could be read',
    });
  }
  if (!scopeDecided) {
    return selectionResult('uninterpretable', 'candidates_uninterpretable', {
      ...base,
      ordinaryPathHints: rankedHints,
      excluded: rankedExcluded,
      detail: 'no candidate carried an evaluable applicableWhen',
    });
  }
  if (!validPinSeen && !hintSeen && !scopeRejectedSeen) {
    return selectionResult('uninterpretable', 'candidates_uninterpretable', {
      ...base,
      ordinaryPathHints: rankedHints,
      excluded: rankedExcluded,
      detail: 'no candidate carried a usable pin',
    });
  }
  return selectionResult('empty', 'no_applicable_verified_skill', {
    ...base,
    ordinaryPathHints: rankedHints,
    excluded: rankedExcluded,
  });
}

function reuseDecision(
  reasonCode: BindingReuseReasonCode,
  extra: { detail?: string; missingVersions?: string[] } = {},
): BindingReuseDecision {
  const reuse = reasonCode === 'binding_reused' || reasonCode === 'ordinary_binding_reused';
  return {
    reuse,
    reselect: !reuse,
    reasonCode,
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.missingVersions ? { missingVersions: extra.missingVersions } : {}),
  };
}

/**
 * Decide whether the next round must re-run selection.
 *
 * D02=A reuses a still-valid binding instead of searching every round: the
 * instance pinned a complete pair, and re-searching would (1) spend the query
 * budget on an answer that cannot change while the task revision and
 * authorization are unchanged, and (2) let a different pin replace the one the
 * running task's forecast/acceptance was frozen against. Reuse is only granted
 * when every version is actually present and identical; a missing version is
 * `version_missing`, never an implicit "same".
 */
export function decideBindingReuse(input: BindingReuseInput): BindingReuseDecision {
  if (!isPlainObject(input)) {
    return reuseDecision('binding_invalid', { detail: 'binding reuse input missing' });
  }
  if (input.binding === undefined || input.binding === null) {
    return reuseDecision('no_binding', { detail: 'no existing binding' });
  }
  const binding = validateExecutionBinding(input.binding);
  if (binding.ok === false) {
    return reuseDecision('binding_invalid', { detail: binding.detail ?? binding.code });
  }
  if (binding.value.kind === 'skill_reuse' && input.bindingValid !== true) {
    return reuseDecision('binding_invalid', {
      detail: 'pinned binding was not re-validated against the current copies',
    });
  }
  if (binding.value.kind === 'ordinary' && input.bindingValid === false) {
    return reuseDecision('binding_invalid', { detail: 'ordinary binding reported as invalid' });
  }

  const bound: Record<string, unknown> = isPlainObject(input.bound) ? input.bound : {};
  const current: Record<string, unknown> = isPlainObject(input.current) ? input.current : {};
  const comparisons: ReadonlyArray<[string, BindingReuseReasonCode]> = [
    ['taskRevision', 'task_revision_changed'],
    ['authorizationVersion', 'authorization_changed'],
    ['policyVersion', 'policy_changed'],
  ];
  const changed: BindingReuseReasonCode[] = [];
  const missing: string[] = [];
  for (const [field, code] of comparisons) {
    const before = nonEmptyString(bound[field]) ? bound[field].trim() : null;
    const after = nonEmptyString(current[field]) ? current[field].trim() : null;
    if (before === null || after === null) {
      missing.push(field);
      continue;
    }
    if (before !== after) changed.push(code);
  }
  if (changed.length) return reuseDecision(changed[0]);
  if (missing.length) {
    return reuseDecision('version_missing', {
      missingVersions: missing,
      detail: 'cannot prove the binding still belongs to this task/authorization',
    });
  }
  return reuseDecision(binding.value.kind === 'ordinary' ? 'ordinary_binding_reused' : 'binding_reused');
}
