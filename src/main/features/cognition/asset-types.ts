/**
 * Canonical types for formal cognition/ability assets, compatibility records,
 * and inbox items.
 *
 * Extracted from legacy `recall/candidate-service.ts` and
 * `cognition/candidate-inbox-types.ts` so live modules never depend on the
 * retired candidate/projection hubs.
 */
import type { RecallJsonRecord } from './recall-types';
import type { KstarLearningProvenance, KstarLearningSignal } from '../kstar/types';
import type { AbilityAssetSensitivity } from './asset-semantics';
import type { StoredCognitionContentCategory } from './content-category';
import type { CognitionEditDecision } from './edit-decision';
import type { RecallAbilityAssetScopePolicy } from './scope-policy';
import type { CognitionSourceRef } from './source-service';

export type AbilityAssetType =
  | 'cognition'
  | 'personal'
  | 'rule'
  | 'template'
  | 'skill_method'
  | 'fact';

export type RecallCandidateStatus =
  | 'observed'
  | 'weak_observation'
  | 'pending_review'
  | 'deferred'
  | 'confirmed'
  | 'integrated'
  | 'rejected'
  | 'ignored'
  | 'expired'
  | 'failed'
  | 'superseded';

export type RecallCandidateAction =
  | 'create'
  | 'update'
  | 'limit_scope'
  | 'pause'
  | 'keep_current'
  | 'reject';

export type RecallCandidateRisk = 'low' | 'medium' | 'high';

export type RecallAbilityAssetLifecycleStatus =
  | 'user_confirmed_unverified'
  | 'automatically_extracted_unverified'
  | 'system_precipitated_unverified';

const TERMINAL_CANDIDATE_STATUSES = new Set<RecallCandidateStatus>([
  'confirmed',
  'integrated',
  'rejected',
  'ignored',
  'expired',
  'failed',
  'superseded',
]);

export function isTerminalCandidate(status: RecallCandidateStatus): boolean {
  return TERMINAL_CANDIDATE_STATUSES.has(status);
}

export type AbilityAssetRelationKind =
  | 'refines'
  | 'depends_on'
  | 'replaces'
  | 'conflicts_with'
  | 'related_to'
  | 'same_family';

export interface AbilityAssetRelation {
  kind: AbilityAssetRelationKind;
  assetId: string;
  note?: string;
}

export interface AbilityAssetOntologyRef {
  recordId: string;
  groupId?: string;
  moduleId?: string;
  field?: string;
  versionPolicy?: 'current' | 'pinned';
  kind?: string;
  title?: string;
  version?: number;
}

export interface CausalRule {
  when: string;
  action: string;
  expectedOutcome: string;
  confidence?: number;
  [key: string]: unknown;
}

export interface RecallCaptureReceiptSourceOrigin {
  kind?: string;
  assistantId?: string;
  workspaceId?: string | null;
  projectId?: string;
  conversationId?: string;
  taskId?: string;
  [key: string]: unknown;
}

export interface RecallCaptureReceiptBinding {
  sourceRevision: string;
  payloadDigest: string;
  sourceContract?: {
    sourceOrigin?: RecallCaptureReceiptSourceOrigin;
    [key: string]: unknown;
  };
  kstarProvenance?: {
    sourceOrigin?: RecallCaptureReceiptSourceOrigin;
    [key: string]: unknown;
  };
  captureProvenance?: {
    sourceOrigin?: RecallCaptureReceiptSourceOrigin;
    [key: string]: unknown;
  };
}

/** Structural normalizer for frozen historical capture receipt bindings. */
export function normalizeRecallCaptureReceiptBinding(value: unknown): RecallCaptureReceiptBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('malformed capture receipt binding');
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.sourceRevision !== 'string' || !/^[a-f0-9]{64}$/.test(row.sourceRevision)
    || typeof row.payloadDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.payloadDigest)
  ) {
    throw new Error('malformed capture receipt binding');
  }
  if (row.kstarProvenance !== undefined && row.captureProvenance !== undefined) {
    throw new Error('ambiguous capture receipt binding proof');
  }
  const copyObject = (input: unknown): Record<string, unknown> | undefined => {
    if (input === undefined) return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('malformed capture receipt binding');
    }
    return structuredClone(input) as Record<string, unknown>;
  };
  const sourceContract = copyObject(row.sourceContract);
  const kstarProvenance = copyObject(row.kstarProvenance);
  const captureProvenance = copyObject(row.captureProvenance);
  return {
    sourceRevision: row.sourceRevision,
    payloadDigest: row.payloadDigest,
    ...(sourceContract ? { sourceContract } : {}),
    ...(kstarProvenance ? { kstarProvenance } : {}),
    ...(captureProvenance ? { captureProvenance } : {}),
  };
}

export interface RecallAbilityAssetRecord extends RecallJsonRecord {
  id: string;
  candidateId: string;
  sourceCandidateIds?: string[];
  appliedReviewDecisionIds?: string[];
  reviewDecisionId: string;
  standingPreferenceAuthority?: Record<string, unknown>;
  userEditDecision?: CognitionEditDecision;
  type: AbilityAssetType;
  contentCategory?: StoredCognitionContentCategory;
  title: string;
  statement: string;
  value?: string;
  evidenceRefs: CognitionSourceRef[];
  origin?: 'manual';
  learningSignal?: KstarLearningSignal;
  learningProvenance?: KstarLearningProvenance;
  causalRule?: CausalRule;
  ontologyRefs?: AbilityAssetOntologyRef[];
  relations?: AbilityAssetRelation[];
  familyName?: string;
  tags?: string[];
  derivedFrom?: string[];
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  sensitivity?: AbilityAssetSensitivity;
  crossScopeConfirmedAt?: string;
  scope: string;
  scopePolicy?: RecallAbilityAssetScopePolicy;
  access?: 'task' | 'owner_only';
  recommendedAction?: 'pause' | 'rework';
  recommendationReason?: string;
  recommendationAt?: string;
  status: 'active' | 'paused' | 'archived' | 'deleted' | 'purged' | 'revoked';
  lifecycleStatus: RecallAbilityAssetLifecycleStatus;
  maturity: 'seed' | 'bud' | 'transfer_validated' | 'effectiveness_validated';
  deletedAt?: string;
  purgedAt?: string;
  purgedTextHash?: string;
  purgedOntologyRecordIds?: string[];
  version: string;
  activeVersion?: string;
  mergedIntoAssetId?: string;
  contentOrganizationId?: string;
  organizationArchivedBy?: string;
  organizationResultIds?: string[];
  spaceId?: string;
  affiliationSpaceId?: string;
  home?: 'ontology' | 'skill';
  homeKind?: 'assertion' | 'rule' | 'bundle';
  skillId?: string;
  sourceSessionIds?: string[];
  validationCount?: number;
  lastValidatedAt?: string;
  consecutiveFailures?: number;
  appliedValidationIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export type FormalAssetType = AbilityAssetType;
export type FormalAssetMaturity = RecallAbilityAssetRecord['maturity'];
export type FormalAssetStatus = RecallAbilityAssetRecord['status'];

export type CognitionInboxKind =
  | 'skill_creation_suggested'
  | 'skill_upgrade_suggested'
  | 'rule_scope_changed'
  | 'template_updated'
  | 'rule_boundary_missing'
  | 'classification_conflict'
  | 'evidence_insufficient'
  | 'candidate_ineligible'
  | 'source_unavailable'
  | 'asset_change_pending'
  | 'cleanup_uncertain'
  | 'inspection_finding'
  | 'scan_adjustment';

export type CognitionInboxUrgency = 'confirm' | 'low_disturbance';

export type CognitionInboxAction =
  | 'accept'
  | 'reject'
  | 'defer'
  | 'ignore'
  | 'resume'
  | 'claim'
  | 'set_boundary'
  | 'keep'
  | 'merge'
  | 'approve';

export interface CognitionInboxItem {
  id: string;
  kind: CognitionInboxKind;
  urgency: CognitionInboxUrgency;
  title: string;
  assetType?: FormalAssetType;
  assetId?: string;
  candidateId?: string;
  detail?: string;
  summary?: string;
  actions?: readonly CognitionInboxAction[];
  [key: string]: unknown;
}
