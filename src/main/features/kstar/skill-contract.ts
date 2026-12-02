/**
 * Ontology-contract ↔ SKILL-revision pairing (P0/P2).
 *
 * The ontology owns the declarative contract; the skill owns the program.
 * Neither side's current value is a substitute for the other. A pin is only
 * reusable when both sides are present at the exact recorded versions and the
 * activation was completed; a missing copy never falls back to "current".
 *
 * Pure: no IO, no model calls. Host services supply the current revision and
 * contract snapshots; this module decides whether a pair may be used.
 */

import {
  isOpaqueIdentity,
  validateSkillPin,
  type SkillPin,
} from './execution-contract';

export type SkillContractFailureCode =
  | 'skill_revision_missing'
  | 'manifest_mismatch'
  | 'contract_ref_missing'
  | 'contract_version_missing'
  | 'contract_not_active'
  | 'predictor_version_missing'
  | 'predictor_version_mismatch'
  | 'activation_incomplete'
  | 'pin_invalid';

export interface SkillContractFailure {
  ok: false;
  code: SkillContractFailureCode;
  detail?: string;
}

/** Result of a pairing decision. The code space is this module's own, so a
 * caller cannot mistake a pin failure for a contract-shape failure. */
export type SkillContractResult<T> = { ok: true; value: T } | SkillContractFailure;

function failure(code: SkillContractFailureCode, detail?: string): SkillContractFailure {
  return detail ? { ok: false, code, detail } : { ok: false, code };
}

export interface SkillRevisionRef {
  revisionId: string;
  manifestHash: string;
  /** Only admitted revisions may be pinned; a staged revision is not executable. */
  admitted: boolean;
}

export interface OntologyContractRef {
  contractRef: string;
  contractVersion: string;
  /** Only an activated contract version may be pinned. */
  active: boolean;
}

export interface SkillBindingAvailability {
  skillId: string;
  revisions: readonly SkillRevisionRef[];
  contracts: readonly OntologyContractRef[];
  predictorVersions: readonly string[];
}

/**
 * Resolve one requested pin against the host's real snapshots.
 *
 * The three failure families stay distinct on purpose: a missing skill copy is
 * not the same as a missing ontology contract, and neither is an incomplete
 * activation. Collapsing them would let a partially committed upgrade be
 * reused as if it were a complete pair.
 */
export function resolveSkillBinding(input: {
  requested: unknown;
  available: SkillBindingAvailability;
}): SkillContractResult<SkillPin> {
  const validated = validateSkillPin(input.requested);
  if (validated.ok === false) return failure('pin_invalid', validated.detail ?? validated.code);
  const pin = validated.value;
  if (pin.skillId !== input.available.skillId) {
    return failure('skill_revision_missing', 'pin skill does not match the requested skill');
  }
  const revision = input.available.revisions.find(item => item.revisionId === pin.revisionId);
  if (!revision) return failure('skill_revision_missing', 'requested skill revision is not present');
  if (revision.manifestHash !== pin.manifestHash) {
    return failure('manifest_mismatch', 'requested revision manifest does not match');
  }
  if (!revision.admitted) return failure('activation_incomplete', 'requested revision was never admitted');
  const contract = input.available.contracts.find(item => item.contractRef === pin.contractRef);
  if (!contract) return failure('contract_ref_missing', 'requested ontology contract is not present');
  if (contract.contractVersion !== pin.contractVersion) {
    return failure('contract_version_missing', 'requested ontology contract version is not present');
  }
  if (!contract.active) return failure('contract_not_active', 'requested ontology contract version is not active');
  if (!input.available.predictorVersions.includes(pin.predictorVersion)) {
    return failure(
      'predictor_version_mismatch',
      input.available.predictorVersions.length
        ? 'requested predictor version is not installed'
        : 'no predictor version is installed',
    );
  }
  const frozen: SkillPin = {
    skillId: pin.skillId,
    revisionId: pin.revisionId,
    manifestHash: pin.manifestHash,
    contractRef: pin.contractRef,
    contractVersion: pin.contractVersion,
    predictorVersion: pin.predictorVersion,
  };
  return { ok: true, value: Object.freeze(frozen) };
}

export type ActivationState =
  | 'ready'
  | 'program_pending'
  | 'contract_pending'
  | 'incomplete'
  | 'active'
  | 'rolled_back';

export interface ActivationRecord {
  program?: { revisionId: string; manifestHash: string; writtenAt: string };
  contract?: { contractRef: string; contractVersion: string; writtenAt: string };
  activatedAt?: string;
  rolledBackAt?: string;
}

/**
 * Two-phase activation: program revision first, then the ontology contract,
 * then the CAS activation. Every earlier state is not reusable, so an upgrade
 * that crashed between the phases never runs as a mix of old and new.
 */
export function describeActivation(record: ActivationRecord): {
  state: ActivationState;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (record.rolledBackAt) return { state: 'rolled_back', reasons: ['activation_rolled_back'] };
  if (record.activatedAt) {
    if (!record.program || !record.contract) return { state: 'incomplete', reasons: ['activation_without_pair'] };
    return { state: 'active', reasons: [] };
  }
  if (!record.program && !record.contract) return { state: 'program_pending', reasons: ['program_not_written'] };
  if (!record.program) return { state: 'program_pending', reasons: ['program_not_written'] };
  if (!record.contract) return { state: 'contract_pending', reasons: ['contract_not_written'] };
  reasons.push('activation_not_committed');
  return { state: 'incomplete', reasons };
}

export function activationAllowsReuse(state: ActivationState): boolean {
  return state === 'active';
}

/** Deterministic identity of the derived projection. The projection itself is a
 * rebuildable cache; this key is what makes "the same pair" provable. */
export function knowledgeProjectionKey(pin: SkillPin): string {
  return [
    'kcontract',
    pin.skillId,
    pin.revisionId,
    `${pin.contractRef}@${pin.contractVersion}`,
    `pred:${pin.predictorVersion}`,
  ].join(':');
}

export interface KnowledgeContractProjection {
  schemaVersion: 1;
  key: string;
  skillId: string;
  revisionId: string;
  manifestHash: string;
  contractRef: string;
  contractVersion: string;
  predictorVersion: string;
  /** Declarative summary only — a pointer back to the authoritative home. */
  summary: {
    applicableWhen: string[];
    forbiddenWhen: string[];
    knowledgeStates: string[];
  };
  derivedAt: string;
}

export interface KnowledgeContractProjectionSource {
  applicableWhen?: readonly string[];
  forbiddenWhen?: readonly string[];
  knowledgeStates?: readonly string[];
}

function boundedList(value: readonly string[] | undefined, max: number): string[] {
  if (!value) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim())
    .slice(0, max);
}

/**
 * Build the local derived projection from a validated pin.
 *
 * The projection stores only a summary plus the pinned versions. It is not a
 * third editable knowledge home: the body always resolves back through the
 * authority named by the pin, and a rebuild at the same key must produce the
 * same bytes.
 */
export function buildKnowledgeProjection(input: {
  pin: SkillPin;
  source: KnowledgeContractProjectionSource;
  derivedAt: string;
}): SkillContractResult<KnowledgeContractProjection> {
  const { pin, source } = input;
  if (!isOpaqueIdentity(pin.skillId) || !isOpaqueIdentity(pin.revisionId)) {
    return failure('pin_invalid', 'projection pin has non-opaque identities');
  }
  if (!pin.manifestHash || !pin.contractRef || !pin.contractVersion || !pin.predictorVersion) {
    return failure('pin_invalid', 'projection pin is incomplete');
  }
  if (!source || typeof source !== 'object') return failure('pin_invalid', 'projection source missing');
  if (!input.derivedAt || Number.isNaN(Date.parse(input.derivedAt))) {
    return failure('pin_invalid', 'projection needs a real derivation time');
  }
  const summary = {
    applicableWhen: boundedList(source.applicableWhen, 32),
    forbiddenWhen: boundedList(source.forbiddenWhen, 32),
    knowledgeStates: boundedList(source.knowledgeStates, 8),
  };
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      key: knowledgeProjectionKey(pin),
      skillId: pin.skillId,
      revisionId: pin.revisionId,
      manifestHash: pin.manifestHash,
      contractRef: pin.contractRef,
      contractVersion: pin.contractVersion,
      predictorVersion: pin.predictorVersion,
      summary,
      derivedAt: input.derivedAt,
    },
  };
}

/** A projection is only usable when it still describes the pinned pair and has
 * not been superseded by a newer local derivation. */
export function projectionMatchesPin(
  projection: KnowledgeContractProjection,
  pin: SkillPin,
): boolean {
  return projection.key === knowledgeProjectionKey(pin)
    && projection.manifestHash === pin.manifestHash
    && projection.contractVersion === pin.contractVersion
    && projection.predictorVersion === pin.predictorVersion;
}
