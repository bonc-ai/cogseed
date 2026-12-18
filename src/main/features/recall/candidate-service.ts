import { prepareCandidateLearningGuard } from './task-learning-boundary';
import { assertCognitionCommitActive, loadCognitionStoreSync } from '../cognition_kernel/store';
import { withCognitionTransition, cognitionAbilityAssetsRetired } from '../cognition_bridge';
import { t } from '../../i18n';
import { purgedOrganizationRecord } from './organization-content-lifecycle';
import { formationComparisonSchema, type FormationComparison } from './formation-comparison';
import { isDeepStrictEqual } from 'node:util';
import { bindOntologyFormationPlan, turnRuleBodyConflict, normalizeOntologyFormationPlan, withOntologyFormationPromotion, type OntologyFormationPlan } from './ontology-formation';
import { isWindowsDeviceName } from '../../paths';
import { isOntologyMdRefId, safeMdReadRefId } from '../cognition/ontology-md/ref-id';
import { createOntologyMd, mutateOntologyMd, OntologyMdError, readOntologyMd, type OntologyMdMutation } from '../cognition/ontology-md/store';
import { isKstarCognitionSource } from '../cognition/integration-boundary';
import { requireContentCategory, readContentCategory, type CognitionContentCategory, type StoredCognitionContentCategory } from './content-category';
import type { AutomaticCandidateReview } from './automatic-review-history';
import { CaptureFormationSourceUnavailableError, normalizeCaptureProvenance, verifyCaptureProvenanceForWrite, verifyCaptureProvenanceForCommittedCandidate, verifyTurnCandidateSource, type RecallCaptureProvenance } from './capture-provenance';
import { normalizeKstarFormationProvenance, kstarFormationCaptureKey, verifyKstarFormationCandidate, verifyFreshKstarFormationPlan, withKstarFormationSourceLocks, kstarFormationPayloadDigest, formationCandidatePayloadDigest, type KstarFormationProvenance } from './kstar-formation-provenance';
import { normalizeAutomaticLearningSourceContract, type AutomaticLearningSourceContractV1 } from './learning-source-origin';
import { withRecallAutoApprovalLock } from './capture-settings';
import { withConversationSourceConsistency } from '../chats';
import { ontologyCandidateRequiresSourceContract, ontologyCandidateSourceBindingSnapshot } from './ontology-formation';
import { normalizeHumanInstructionProvenance, verifyHumanInstructionCandidate, verifyCandidateFormationForPromotion, type HumanInstructionProvenance } from '../cognition/human-instruction-provenance';
import * as fs from 'node:fs/promises';
import { describeRoleTemplateFieldRef } from '../personal_ontology_contract';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { createLogger } from '../../logger';
import { evaluatePromotionPolicy } from './promotion-policy';
import { ContentContractError, RECALL_TEXT_LIMITS, assertContentWithinContract, contentExceedsContract, normalizeStatementText } from './content-contract';

import { describePromotionBlock, validatePromotionByAssetType, type PromotionBlockReason } from '../cognition/candidate-rules';
import { appendJsonlAtomic, genId12, nowIso, safeId } from '../../storage';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { fileEditLock } from '../../util/locks';
import { recallJsonRecordPath } from './paths';
import { gateCandidateStatement } from './candidate-statement-gate';
import { hasReviewableCandidateEvidence } from './candidate-evidence';
import { bumpRecallCaptureStats } from './capture-stats';
import { notifyCognitionWrite } from './store-events';
import {
  createRecallCollectionReader, readRecallJsonRecord,
  updateRecallJsonRecord,
  writeRecallJsonRecord,
} from './store';
import type { RecallJsonRecord } from './types';
import type { KstarLearningProvenance, KstarLearningSignal } from '../kstar/types';
import type { CausalRule } from './world-model-types';
import { normalizeCausalRule } from './world-model-types';
import { normalizeAbilityAssetOntologyRefs, type AbilityAssetOntologyRef } from './ontology-refs';
import {
  readAbilityAssetRelationContract,
  type AbilityAssetRelation,
  type AbilityAssetRelationContract,
} from './asset-relations';
import { normalizeAbilityAssetScopePolicy, type RecallAbilityAssetScopePolicy } from './scope-policy';
import {
  readAbilityAssetSemantics,
  type AbilityAssetSemantics,
  type AbilityAssetSensitivity,
} from './asset-semantics';
import {
  abilityAssetActiveVersion,
  listAbilityAssetVersions, assertUnambiguousAssetVersions,
  readAbilityAsset,
  readAbilityAssets,
  type AbilityAssetActor,
} from './asset-service';
import { makeDisplayTitle } from './statement-fusion';
import { recallTitleIssue } from './title-policy';
import { recallStatementIssues } from './statement-policy';
import { evaluateCandidate, isCandidateBlocked } from '../cognition/gate';
import { isCognitionSourceEnabled, cognitionSourceControlSnapshot } from './source-control';
import {
  readReviewDecision,
  listReviewDecisions,
  recordReviewDecisionOutcome,
  reviewDecisionLogPath,
  writeReviewDecision,
  type ReviewDecision,
  type ReviewDecisionActor,
} from '../cognition/review-decision';
import {
  cognitionSourceRefKey,
  normalizeCognitionSourceRefs,
  normalizeCognitionSourceRefsForWrite,
  type CognitionSourceRef,
  type CognitionSourceType,
} from './source-service';
import {
  getRecallCandidateCapabilities,
  recallCandidateError,
  RECALL_CANDIDATE_NOT_PROMOTABLE_ERROR_CODE,
  RECALL_CANDIDATE_TERMINAL_ERROR_CODE,
  RecallCandidateStateError,
} from './candidate-capabilities';
interface PersonalProfileTarget { fieldRef: string }
type PersonalProfileSyncResult = Record<string, unknown>;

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
export type AbilityAssetType = 'cognition' | 'personal' | 'rule' | 'template' | 'skill_method' | 'fact';
export type RecallCandidateAction = 'create' | 'update' | 'limit_scope' | 'pause' | 'keep_current' | 'reject';
export type RecallCandidateRisk = 'low' | 'medium' | 'high';
export type RecallAbilityAssetLifecycleStatus = 'user_confirmed_unverified' | 'automatically_extracted_unverified' | 'system_precipitated_unverified';

export {
  assertProductionCandidateTarget,
  isProductionCandidateTarget,
  TWO_HOMES_TARGET_RETIRED_CODE,
  type RecallCandidateProductionTarget,
} from './production-target';
import { TWO_HOMES_TARGET_RETIRED_CODE } from './production-target';

const DEFAULT_CANDIDATE_TTL_MS = 90 * 24 * 60 * 60 * 1_000;
/** Legacy aggregate markers stay on disk for audit; the boot runner below
 *  audits actual records instead of trusting them. */
const USER_DEFER_RETIRED_MIGRATION_ID = 'user-defer-retired-20261002';
const CANDIDATE_RECORD_MIGRATION_ID = 'candidate-record-contract-v2';

type CandidateRecordMigrationStatus = 'applied' | 'current' | 'failed' | 'blocked' | 'missing';

interface CandidateRecordMigrationEntry {
  status: CandidateRecordMigrationStatus;
  attempts: number;
  at: string;
  fingerprint?: string;
  error?: string;
}

interface CandidateRecordMigrationJournal extends RecallJsonRecord {
  startedAt?: string;
  completedAt?: string;
  entries?: Record<string, CandidateRecordMigrationEntry>;
}


export interface RecallCaptureReceiptBinding {
  sourceRevision: string;
  payloadDigest: string;
  /** Historical absence grants no authority. New KSTAR writes require
   * the original owner-derived contract, paired with the separate receipt. */
  sourceContract?: AutomaticLearningSourceContractV1;
  /** Complete original owner-verified locating proof, exclusive by source lane.
   * Optional only for historical reads; never reconstructed from a digest. */
  kstarProvenance?: KstarFormationProvenance;
  captureProvenance?: RecallCaptureProvenance;
}

/** Only original hash inputs plus proposal routing. No proof, runtime hint,
 * owner/status/approval, or duplicate payload is retained on a binding/alias. */
function captureReceiptSourcePayload(value: unknown): SaveRecallCandidateInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('capture original source payload unavailable');
  const input = value as SaveRecallCandidateInput;
  if (typeof input.judgment !== 'string' || typeof input.suggestedType !== 'string'
    || typeof input.suggestedScope !== 'string' || !Array.isArray(input.sourceRefs)
    || input.evidenceRefs !== undefined && !Array.isArray(input.evidenceRefs))
    throw new Error('malformed capture original source payload');
  const fields = ['proposalTarget', 'judgment', 'value', 'summary', 'suggestedType', 'suggestedScope',
    'suggestedAction', 'risk', 'uncertainty', 'evidenceSummary', 'applicableWhen', 'forbiddenWhen',
    'spaceId', 'learningSignal', 'learningProvenance', 'ontologyFormation'] as const;
  const payload = Object.fromEntries(fields.filter(key => input[key] !== undefined)
    .map(key => [key, structuredClone(input[key])])) as unknown as SaveRecallCandidateInput;
  payload.sourceRefs = normalizeCognitionSourceRefsForWrite(input.sourceRefs);
  if (input.evidenceRefs !== undefined) payload.evidenceRefs = normalizeCognitionSourceRefsForWrite(input.evidenceRefs);
  const policy = normalizeAbilityAssetScopePolicy(input.scopePolicy);
  if (policy) payload.scopePolicy = policy;
  return payload;
}

function captureReceiptPayloadDigest(payload: SaveRecallCandidateInput, binding: RecallCaptureReceiptBinding): string {
  if (binding.kstarProvenance) return kstarFormationPayloadDigest({ ...payload, kstarProvenance: binding.kstarProvenance });
  if (binding.captureProvenance) return formationCandidatePayloadDigest(payload, binding.sourceContract, binding.captureProvenance);
  throw new Error('capture original source payload proof unavailable');
}

/** Canonical metadata only, never source authority. Original save owners verify
 * before retaining these fields; old rows are read without invented proof. */
export function normalizeRecallCaptureReceiptBinding(value: unknown): RecallCaptureReceiptBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed capture receipt binding');
  const row = value as Record<string, unknown>;
  if (typeof row.sourceRevision !== 'string' || !/^[a-f0-9]{64}$/.test(row.sourceRevision)
    || typeof row.payloadDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.payloadDigest))
    throw new Error('malformed capture receipt binding');
  if (row.kstarProvenance !== undefined && row.captureProvenance !== undefined)
    throw new Error('ambiguous capture receipt binding proof');
  const kstarProvenance = normalizeKstarFormationProvenance(row.kstarProvenance);
  const captureProvenance = normalizeCaptureProvenance(row.captureProvenance);
  const sourceContract = normalizeAutomaticLearningSourceContract(row.sourceContract);
  if (kstarProvenance && kstarProvenance.sourceRevision !== row.sourceRevision
    || sourceContract && (kstarProvenance || captureProvenance)
      && !isDeepStrictEqual(sourceContract.sourceOrigin, (kstarProvenance || captureProvenance)!.sourceOrigin))
    throw new Error('capture receipt binding proof contract conflict');
  return { sourceRevision: row.sourceRevision, payloadDigest: row.payloadDigest,
    ...(sourceContract ? { sourceContract } : {}),
    ...(kstarProvenance ? { kstarProvenance: structuredClone(kstarProvenance) } : {}),
    ...(captureProvenance ? { captureProvenance: structuredClone(captureProvenance) } : {}) };
}

/** 形成阶段的归属判定：内容只对产生它的空间有意义（space），或通用（general）。 */
export interface RecallAffiliationSuggestion {
  suggested: 'general' | 'space';
  reason: string;
}

export interface RecallCandidateRecord extends RecallJsonRecord {
  /** The content was removed with an owning asset; identity and outcome remain. */
  contentPurgedAt?: string;
  contentAssetIds?: string[];
  id: string;
  proposalTarget?: 'cognition' | 'ontology' | 'joint' | 'skill';
  formationProposalId?: string;
  /** Canonical content fields below are stable across every candidate producer. */
  contentFormatVersion: 1;
  taxonomyVersion: 2;
  status: RecallCandidateStatus;
  judgment: string;
  /** Why retaining this cognition will be useful in later work. */
  value?: string;
  /** Preserved only for legacy message captures that stored evidence prose in `value`. */
  evidenceSummary?: string;
  summary: string;
  uncertainty?: string;
  contentCategory?: StoredCognitionContentCategory;
  suggestedType: AbilityAssetType;
  suggestedScope: string;
  sourceRefs: CognitionSourceRef[];
  evidenceRefs: CognitionSourceRef[];
  suggestedAction: RecallCandidateAction;
  risk: RecallCandidateRisk;
  /** 规则候选提出的适用/禁止范围。缺失 = 没提出过，不是「无限制」。 */
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  learningSignal?: KstarLearningSignal;
  learningProvenance?: KstarLearningProvenance;
  captureKey?: string;
  /** Capture submissions merged into this candidate, committed with the merge. */
  captureReceiptKeys?: string[];
  /** Immutable submission digests, independent of the candidate's later user edits. */
  captureReceiptBindings?: Record<string, RecallCaptureReceiptBinding>;
  captureProvenance?: RecallCaptureProvenance;
  kstarProvenance?: KstarFormationProvenance;
  humanInstructionProvenance?: HumanInstructionProvenance;
  /** 统一来源标记：读取时由 learningProvenance/
   *  captureKey 前缀/教学信号引用惰性推导，不再靠调用方拿前缀猜——
   *  'kstar'（KStar 沉淀）/ 'teaching'（用户教学）/ 'capture'（复盘·整理·
   *  capture 等系统提取的统称）；'manual'（「记一条」手动新建：
   *  保存时显式落盘，读回校验与晋升豁免都靠它识别，不由前缀推导）。 */
  origin?: 'kstar' | 'teaching' | 'capture' | 'manual' | 'human_instruction';
  /** 正文规范警示（读时派生、不落盘）：确认页展示，不拦截写入。 */
  statementIssues?: Array<'empty' | 'too_long' | 'session_debris' | 'local_path'>;
  promotedAssetId?: string;
  /** The candidate was user-reviewed and materialized as canonical ontology records. */
  ontologyHandoff?: RecallCandidateOntologyHandoff;
  reviewDecisionId?: string;
  autoReview?: AutomaticCandidateReview;
  automaticUndo?: { decisionId: string; originalDecisionId: string; commandId: string; committedAt: string };

  ontologyFormation?: OntologyFormationPlan;
  decisionNote?: string;
  /** 来源归属：候选来自哪个空间（空间会话产出的认知）。仅作溯源记录，
   *  不代表绑定；绑定见 affiliationSpaceId。 */
  spaceId?: string;
  /** 归属：缺失=通用；有值=确认后绑定该空间。只能在确认时选择，且必须
   *  等于来源空间（spaceId）。null=用户显式选择通用（与从未选择区分）。 */
  affiliationSpaceId?: string | null;
  /** 形成阶段模型判定：内容只对产生它的空间有意义（space）还是通用（general）。 */
  affiliationSuggestion?: RecallAffiliationSuggestion;
  /** 执行可见范围。与 spaceId 的来源归属不同，此字段是读取权限限制。 */
  scopePolicy?: RecallAbilityAssetScopePolicy;
  cooldownUntil?: string;
  /** 该候选经 KSTAR 结晶单入口受控准入（不是旁路写入）。 */
  kstarAdmitted?: true;
  /** 提交时算定的结晶授权等级（能力域 + 风险 + 证据）。
   *  落盘是为了让「SKILL 正文恒人工确认」「能力域未定留池」在后续
   *  晋升/夜间自动审批时真实生效，而不是提交瞬间算完就丢。 */
  crystallizationGate?: CrystallizationGateStamp;
  /** 两家一致性巡检的修正建议来源（宿主巡检，不是对话抓取）。 */
  inspectionProvenance?: RecallInspectionProvenance;
  expiresAt: string;
  taskRunId?: string;
  targetAssetId?: string;
  /** 版本组契约：任务实际使用的目标资产版本（KSTAR 改进
   *  提案锚定用）；确认时与资产当前在用版核对，避免改错对象。 */
  targetVersionUsed?: string;
  formationComparison?: FormationComparison;
  /** Automatic semantic deduplication provenance. These links are audit hints,
   *  not lifecycle states: the candidate still ends in a normal state. */
  mergedInto?: string;
  mergedIntoAssetId?: string;
  failureCode?: 'asset_write_failed' | 'source_unavailable' | 'candidate_expired' | 'evidence_insufficient';
  failureMessage?: string;
  failedAt?: string;
  /** Cross-task effectiveness evidence. Missing fields are legacy records. */
  validationCount?: number;
  lastValidatedAt?: string;
  consecutiveFailures?: number;
  /** Validation record ids already applied to this candidate. */
  appliedValidationIds?: string[];
  userModifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecallCandidateOntologyHandoff {
  status: 'in_progress' | 'integrated';
  commandId: string;
  moduleIds: string[];
  recordIds: string[];
  ontologyRevision: number;
  committedAt: string;
}

export interface RecallAbilityAssetRecord extends RecallJsonRecord {
  id: string;
  candidateId: string;
  sourceCandidateIds?: string[];
  appliedReviewDecisionIds?: string[];
  reviewDecisionId: string;
  /** Host-issued continuation proof; no candidate/model/IPC input accepts it. */
  standingPreferenceAuthority?: import('./standing-preference-authority').StandingPreferenceAuthority;
  userEditDecision?: import('../cognition/edit-decision').CognitionEditDecision;
  type: AbilityAssetType;
  contentCategory?: StoredCognitionContentCategory;
  title: string;
  statement: string;
  /** Concrete future use; review context, not an authorization scope. */
  value?: string;
  evidenceRefs: CognitionSourceRef[];
  /** 手动新建资产的空证据豁免标记（「记一条」晋升时从候选透传）。 */
  origin?: 'manual';
  learningSignal?: KstarLearningSignal;
  learningProvenance?: KstarLearningProvenance;
  /** R-Box causal rule frozen from a delta_r lesson (world-model ontology). */
  causalRule?: CausalRule;
  ontologyRefs?: AbilityAssetOntologyRef[];
  relations?: AbilityAssetRelation[];
  /** 大类名：挂族时继承族内已有名，用户可改
   *  （recall.families.rename 批量写族内全部成员）；元数据，不 bump 内容版本。 */
  familyName?: string;
  /** 主题标签：标签名数组，指向标签库
   *  `ability-tags` 条目的 `name`（按名引用，不是 id）。
   *  规则（写入侧收口于 ability-tag-service 的规范化唯一处，读侧不再校验）：
   *  - 缺失 与 [] 都表示「未分类」（与 familyName/scopePolicy 的三态纪律故意不同）；
   *  - ≤12 条、每条 trim 后非空且 ≤20 字、大小写不敏感去重（保留首现原样）；
   *  - 单一字符串必须拒绝，不自动包成数组；
   *  - 元数据：不 bump 内容版本（对齐 familyName 先例）、不进 version-diff、
   *    不参与推荐分（标签只影响筛选，不影响排序）。 */
  tags?: string[];
  derivedFrom?: string[];
  /** 适用/禁用条件。缺失=没记录过，**不是**「无限制」。 */
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  /** 缺失=没分过级，不等于 L0。 */
  sensitivity?: AbilityAssetSensitivity;
  /** 用户显式确认允许跨作用域使用的时间；缺失表示未确认，不表示拒绝。 */
  crossScopeConfirmedAt?: string;
  scope: string;
  scopePolicy?: RecallAbilityAssetScopePolicy;
  /** Ontology/SKILL 的访问边界；owner_only 仅本人管理读，绝不进入任务链路。 */
  access?: 'task' | 'owner_only';
  recommendedAction?: 'pause' | 'rework';
  recommendationReason?: string;
  recommendationAt?: string;
  status: 'active' | 'paused' | 'archived' | 'deleted' | 'purged' | 'revoked';
  /** Confirmation semantics (never fake "user confirmed"):
   *   - user_confirmed_unverified: a real user review/acceptance happened
   *     (candidate promote line) but effectiveness is unproven;
   *   - automatically_extracted_unverified: extracted by the automatic
   *     cognition line (system actor, no user confirmation);
   *   - system_precipitated_unverified: precipitated by the KStar
   *     self-evolution line (system actor, no user confirmation) — the
   *     asset is honest about NOT being user-confirmed. */
  lifecycleStatus: RecallAbilityAssetLifecycleStatus;
  maturity: 'seed' | 'bud' | 'transfer_validated' | 'effectiveness_validated';
  deletedAt?: string;
  purgedAt?: string;
  /** 清除前正文的不可逆摘要；重试时用它继续清理同文候选，不保留正文。 */
  purgedTextHash?: string;
  /** Ontology records owned by the asset at purge time; kept as IDs so a
   *  retried cascade can still scrub history after `ontologyRefs` is cleared. */
  purgedOntologyRecordIds?: string[];
  version: string;
  /** 在用版本指针：缺省=跟随最新（version）；
   *  selectAbilityAssetVersion 切换后指向所选历史版本；后续内容更新
   *  bump 时重置为最新版。注入默认取该版本的内容快照。 */
  activeVersion?: string;
  /** 归并去向：本条已并入某条目后记录其 id；
   *  本条随之归档，历史引用不回写。 */
  mergedIntoAssetId?: string;
  /** Semantic organization keeps original chains and records group lineage. */
  contentOrganizationId?: string;
  organizationArchivedBy?: string;
  organizationResultIds?: string[];
  /** 空间归属：资产由某空间的候选确认而来（随 recall 全局存储，不随空间删）。 */
  spaceId?: string;
  /** 归属：缺失=通用；有值=绑定该空间，在该空间内优先使用、跨空间可绕路使用。 */
  affiliationSpaceId?: string;
  /** 两家归属：缺省按 type 判；SKILL 合成记录显式标记只读家。 */
  home?: 'ontology' | 'skill';
  /** 家内形态：陈述/规则/技能包。 */
  homeKind?: 'assertion' | 'rule' | 'bundle';
  /** SKILL 合成记录指向的技能 id；正文仍在技能包。 */
  skillId?: string;
  /** Provenance for assets learned from conversation sources. */
  sourceSessionIds?: string[];
  /** Independent cross-task effectiveness evidence. Legacy assets may omit these. */
  validationCount?: number;
  lastValidatedAt?: string;
  consecutiveFailures?: number;
  appliedValidationIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveRecallCandidateInput {
  proposalTarget?: 'cognition' | 'ontology' | 'joint' | 'skill';
  formationProposalId?: string;
  ontologyFormation?: OntologyFormationPlan;
  judgment: string;
  value?: string;
  evidenceSummary?: string;
  summary?: string;
  uncertainty?: string;
  contentCategory?: CognitionContentCategory;
  suggestedType: AbilityAssetType;
  suggestedScope: string;
  sourceRefs: unknown[];
  evidenceRefs?: unknown[];
  suggestedAction?: RecallCandidateAction;
  risk?: RecallCandidateRisk;
  expiresAt?: string;
  taskRunId?: string;
  targetAssetId?: string;
  /** 版本组契约：任务实际使用的目标资产版本（KSTAR 改进
   *  提案锚定用）；确认时与资产当前在用版核对，避免改错对象。 */
  targetVersionUsed?: string;
  formationComparison?: FormationComparison;
  learningSignal?: KstarLearningSignal;
  learningProvenance?: KstarLearningProvenance;
  captureKey?: string;
  captureProvenance?: RecallCaptureProvenance;
  kstarProvenance?: KstarFormationProvenance;
  humanInstructionProvenance?: HumanInstructionProvenance;
  /** 「记一条」手动新建标记：手动候选没有对话
   *  来源，sourceRefs 只能为空——证据闸防的是自动提炼线编造来源，对用户
   *  亲自输入不适用；manual=true 时跳过"空证据落 weak_observation"判定、
   *  直接 pending_review，读回与晋升的同款放行靠落盘的 origin='manual'
   *  识别。自动线（capture/teaching/KStar）行为零变化。 */
  manual?: boolean;
  /** 忠实搬运豁免：文本是用户亲写或历史原文
   *  （对话中当场记 / 旧记忆迁移 / 旧本体导入），跳过机器改写——调用方
   *  显式声明；机器生成线不声明，默认过闸。manual（记一条）天然豁免。 */
  rawStatement?: boolean;
  /** 空间归属（可选）：来源会话/任务的 space_id。 */
  spaceId?: string;
  /** 确认归属：`null`=通用（清除绑定），string=绑定该空间且必须等于来源 spaceId。缺省=不修改。 */
  affiliationSpaceId?: string | null;
  /** 形成阶段模型给出的归属建议（确认时的下拉默认值）。 */
  affiliationSuggestion?: RecallAffiliationSuggestion;
  /** 需原样保留到正式资产的读取范围限制。 */
  scopePolicy?: RecallAbilityAssetScopePolicy;
  /** 规则候选的适用/禁止范围须从候选阶段保留到晋升校验。
   * 缺失表示没有提出边界，不表示无限制。 */
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  /** Internal extraction gate: preserve evidence without creating user review work. */
  forceWeakObservation?: boolean;
  /** 单入口受控准入令牌：仅 cognition/candidate-submission 在 KSTAR 结晶
   *  来源/证据/epoch 核验通过后注入；普通调用方不得设置。 */
  admittedKstarCrystallization?: { episodeId: string; forecastId?: string; admittedAt: string };
  /** 结晶授权戳：由统一候选入口按能力域与风险算定后注入。 */
  crystallizationGate?: CrystallizationGateStamp;
  /** 两家一致性巡检产出的修正建议来源（宿主巡检，不是对话抓取）。 */
  inspectionProvenance?: RecallInspectionProvenance;
}

/** 巡检修正建议的来源证明：按 issue 键幂等，并记录是哪一轮巡检提出的。
 *  巡检不是抓取线，因此不带 captureProvenance；这条证明替代它。 */
export interface RecallInspectionProvenance {
  kind: 'two_homes_inspection';
  schemaVersion: 1;
  ownerId: string;
  issueKey: string;
  issueId: string;
  generatedAt: string;
}

function verifyInspectionProvenance(
  userId: string, value: unknown, captureKey: string | undefined,
): RecallInspectionProvenance {
  const proof = value as Partial<RecallInspectionProvenance> | undefined;
  if (!proof || proof.kind !== 'two_homes_inspection' || proof.schemaVersion !== 1
    || proof.ownerId !== userId || !safeId(String(proof.issueId ?? ''))
    || typeof proof.issueKey !== 'string' || !proof.issueKey.trim()
    || typeof proof.generatedAt !== 'string' || !proof.generatedAt.trim()) {
    throw new Error('inspection provenance is incomplete');
  }
  // 巡检候选按 issue 幂等：捕获键必须由同一个 issueId 派生。不绑定这一步，
  // 任何调用方都能自造一份「巡检来源」拿到免抓取证据的通道。
  if (captureKey !== `two-homes-inspection-${String(proof.issueId)}`) {
    throw new Error('inspection provenance does not match its capture key');
  }
  return proof as RecallInspectionProvenance;
}

/** 授权门结论的持久化形态。`level` 只三档，语义与
 *  `cognition/authorization-gate.ts` 的 `CrystallizationGateLevel` 一致。 */
export interface CrystallizationGateStamp {
  level: 'auto' | 'confirm' | 'blocked';
  reason: string;
  domain: 'ontology' | 'skill' | 'unknown';
  decidedAt: string;
}

export interface RecallAssetHandoffReceipt {
  assetId: string;
  assetType: AbilityAssetType;
  version: string;
  lifecycleStatus: RecallAbilityAssetLifecycleStatus;
  scope: string;
  sourceRefs: CognitionSourceRef[];
  reviewDecisionId: string;
}

export interface RecallCandidatePromotionResult {
  candidate: RecallCandidateRecord;
  asset: RecallAbilityAssetRecord;
  decision: ReviewDecision;
  receipt: RecallAssetHandoffReceipt;
  /** Projection is best-effort and only present for Personal assets. */
  profileProjection?: PersonalProfileSyncResult;
  /** 版本重检口径：本次确认**没能**核对"改进对象版本"
   *  ——存量候选没有 `targetVersionUsed` 可核对。缺省不出现（=核对过，或
   *  本来就是新建型，没有可核对的版本）。渲染层据此如实提示"无法核对改进
   *  对象"，而不是假装核对过。 */
  versionCheckSkipped?: true;
  /** 显式重锚的留痕：本次确认把比对
   *  基线从候选原锚（= 这个字段的值，即原 `targetVersionUsed`）换到了用户看
   *  过差异后的当前在用版。只在**确实换了**（原锚存在且与传入的
   *  `confirmBaselineVersion` 不同）且这次确认**已生效**时出现——冲突路径
   *  不带它（没生效就谈不上重锚）。 */
  rebasedFrom?: string;
}

export interface RecallOntologyCandidateConfirmation {
  candidate: RecallCandidateRecord;
  ontologyHandoff: RecallCandidateOntologyHandoff;
}

export interface RecallOntologyKstarBinding {
  cardId: string;
  requirementId: string;
  attempt: number;
  commandId: string;
}

/** Read-only required-contract preflight for original ontology adoption/reads.
 * No generation/grant is inferred from absent fields or agent scope. Original
 * human/legacy owners keep their existing verifier; required rows need their
 * full source proof, candidate binding, paired receipt and approval snapshot.
 * Missing original per-key payload/proof stays held; hashes cannot restore it.
 * The returned current-input/account guard is not an approval capability. */
export async function assertOntologyCandidateSourceContracts(userId: string,
  candidate: RecallCandidateRecord, options: { pendingDraftReview?: true } = {}): Promise<false | (() => void)> {
  const store = loadCognitionStoreSync(userId);
  const aliases = Object.values(store.compatibility?.assetAliases ?? {}).filter(alias => alias.candidateId === candidate.id);
  const pendingAutomatic = !['confirmed', 'integrated'].includes(candidate.status)
    && Boolean(candidate.kstarProvenance || candidate.captureProvenance);
  const markedRequired = pendingAutomatic || ontologyCandidateRequiresSourceContract(candidate, aliases);
  const inputs = (await import('../../util/read-input-proof')).createReadInputProof();
  let account = markedRequired
    ? (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId) : undefined;
  const approved = aliases.filter(alias => alias.ownerId === userId && alias.reviewDecisionId === candidate.reviewDecisionId
    && alias.legacyAlias === true);
  // Old owners still require their original verifier; missing fields are not
  // a new grant. Probe original receipts only to detect surviving new markers.
  if (!markedRequired) {
    const keys = new Set([...(candidate.captureKey ? [candidate.captureKey] : []),
      ...(candidate.captureReceiptKeys || []), ...Object.keys(candidate.captureReceiptBindings ?? {})]);
    let retainedRequired = false;
    for (const key of keys) {
      if (!safeId(key) || key.length > 160) throw new Error('ontology source contract capture identity invalid');
      inputs.file(recallJsonRecordPath(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key)));
      const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key));
      retainedRequired ||= receipt?.sourceContract !== undefined;
    }
    if (!retainedRequired) {
      if (!['confirmed', 'integrated'].includes(candidate.status) && !candidate.humanInstructionProvenance && keys.size > 1)
        throw new Error('ontology source contract secondary original proof unavailable');
      return false;
    }
  }
  if (!account) account = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  if (candidate.ownerId !== userId || !store.compatibility || candidate.humanInstructionProvenance)
    throw new Error('ontology original source contract owner unavailable');
  if (candidate.status === 'integrated' && approved.length !== 1)
    throw new Error('ontology approved source contract snapshot unavailable');
  const approvedMap = candidate.status === 'integrated' ? approved[0].captureReceiptBindings : undefined;
  if (candidate.status === 'integrated' && (!approvedMap || typeof approvedMap !== 'object' || Array.isArray(approvedMap)))
    throw new Error('ontology approved source contract key set unavailable');
  const bindings = ontologyCandidateSourceBindingSnapshot(candidate, approvedMap ? Object.keys(approvedMap) : undefined);
  if (approvedMap && !isDeepStrictEqual(approvedMap, bindings)
    || aliases.some(alias => alias.ownerId !== userId
      || !isDeepStrictEqual(normalizeAbilityAssetScopePolicy(alias.scopePolicy), candidate.scopePolicy)
      || alias.spaceId !== candidate.spaceId || alias.scope !== candidate.suggestedScope))
    throw new Error('ontology approved source contract snapshot conflict');
  const sourceControls = new Map<string, { ref: CognitionSourceRef; snapshot: string }>();
  const watchControls = (refs: readonly CognitionSourceRef[]) => {
    for (const ref of refs) {
      const key = cognitionSourceRefKey(ref);
      const snapshot = cognitionSourceControlSnapshot(userId, ref), prior = sourceControls.get(key);
      if (prior && prior.snapshot !== snapshot) throw new Error('ontology source changed during per-key admission');
      sourceControls.set(key, { ref, snapshot });
    }
  };
  const keys = Object.keys(bindings);
  const sourceGuards: Array<() => boolean> = [];
  const committedRead = candidate.status === 'integrated';
  for (const key of keys) {
    const binding = normalizeRecallCaptureReceiptBinding(bindings[key]);
    const contract = binding.sourceContract!;
    inputs.file(recallJsonRecordPath(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key)));
    const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key));
    if (!receipt || receipt.ownerId !== userId || receipt.captureKey !== key || receipt.candidateId !== candidate.id
      || !isDeepStrictEqual(normalizeRecallCaptureReceiptBinding(receipt), binding))
      throw new Error('ontology original paired source contract conflict');
    const payload = captureReceiptSourcePayload(receipt.sourcePayload);
    if (!isDeepStrictEqual(payload, receipt.sourcePayload) || payload.proposalTarget !== 'ontology'
      || !payload.ontologyFormation
      || !isDeepStrictEqual(normalizeAbilityAssetScopePolicy(payload.scopePolicy), candidate.scopePolicy)
      || payload.spaceId !== candidate.spaceId || payload.suggestedScope !== candidate.suggestedScope)
      throw new Error('ontology original source payload or scope conflict');
    // Receipt membership binds the original saved proposal to this candidate.
    // Keep original payload hashes independent of later explicit user edits;
    // the existing final review/plan owner still validates today's proposal.
    if (binding.captureProvenance) {
      const proof = binding.captureProvenance;
      if (proof.pipeline !== 'conversation_turn' || !proof.sourceOrigin || binding.kstarProvenance
        || candidate.kstarProvenance || candidate.captureProvenance?.pipeline !== 'conversation_turn'
        || !isDeepStrictEqual(proof.sourceOrigin, contract.sourceOrigin)
        || key === candidate.captureKey && !isDeepStrictEqual(proof, normalizeCaptureProvenance(candidate.captureProvenance)))
        throw new Error('ontology original per-key turn proof unavailable');
      const sourceInput = { ...payload, id: candidate.id, captureKey: key, captureProvenance: proof };
      if (formationCandidatePayloadDigest(sourceInput, contract, proof) !== binding.payloadDigest)
        throw new Error('ontology original per-key turn payload digest conflict');
      const origin = proof.sourceOrigin;
      if (!isDeepStrictEqual(candidate.scopePolicy?.agentIds, [origin.assistantId])
        || !isDeepStrictEqual(candidate.scopePolicy?.workspaceIds, origin.workspaceId === null ? undefined : [origin.workspaceId])
        || !isDeepStrictEqual(candidate.scopePolicy?.projectIds, origin.projectId === undefined ? undefined : [origin.projectId]))
        throw new Error('ontology original per-key turn scope conflict');
      inputs.file(recallJsonRecordPath(userId, 'captures', proof.captureId));
      if (!committedRead) {
        // New user adoption still needs the actual ordinary grant and exact
        // source revision. Keep the original owner's synchronous final fence.
        const source = await verifyTurnCandidateSource(userId, sourceInput, { purpose: 'publication' });
        if (source.sourceRevision !== binding.sourceRevision || !isDeepStrictEqual(source.provenance, proof)
          || !isDeepStrictEqual(source.sourceContract, contract)
          || !isDeepStrictEqual(source.scopePolicy, candidate.scopePolicy) || source.spaceId !== candidate.spaceId)
          throw new Error('ontology original turn publication source conflict');
        sourceGuards.push(source.assertCurrent);
      } else {
        // An existing exact approval is historical evidence, never a new
        // extraction grant. Recall enabled cannot revoke approved reuse.
        // Reuse the original committed owner rather than weakening publication.
        const stored = await verifyCaptureProvenanceForCommittedCandidate(userId, { ...candidate,
          captureProvenance: proof, sourceRefs: normalizeCognitionSourceRefsForWrite(payload.sourceRefs),
          evidenceRefs: normalizeCognitionSourceRefsForWrite(payload.evidenceRefs || payload.sourceRefs) });
        if (!isDeepStrictEqual(stored, proof)) throw new Error('ontology original committed turn proof conflict');
        const source = await (await import('./turn-capture')).assertOrdinaryConversationTurnLearningSource({ userId,
          conversationId: origin.conversationId, runId: origin.runId, terminalMessageId: origin.terminalMessageId });
        if (!isDeepStrictEqual(source.sourceOrigin, origin)
          || !isDeepStrictEqual(source.messages.map(message => message.id), proof.messageIds))
          throw new Error('ontology original committed turn source conflict');
        const actual = new Map(source.sourceRefs.map(ref => [cognitionSourceRefKey(ref), ref]));
        const refs = normalizeCognitionSourceRefsForWrite([...payload.sourceRefs, ...(payload.evidenceRefs || payload.sourceRefs)]);
        if (refs.some(ref => {
          const original = actual.get(cognitionSourceRefKey(ref));
          return !original || ref.degraded || original.sourceVersion !== ref.sourceVersion
            || !isDeepStrictEqual(original.locator, ref.locator);
        })) throw new Error('ontology original committed turn source references conflict');
        const capture = await readRecallJsonRecord(userId, 'captures', proof.captureId);
        const contextIds = capture?.contextMessageIds;
        if (contextIds !== undefined && (!Array.isArray(contextIds) || contextIds.some(id => typeof id !== 'string' || !safeId(id))))
          throw new Error('ontology original committed turn context unavailable');
        const { cognitionMessageSourceId } = await import('./source-catalog');
        watchControls([...refs, ...source.sourceRefs,
          ...[...proof.messageIds, ...((contextIds as string[] | undefined) || [])].map(id => ({
            kind: 'conversation' as const, subtype: 'message' as const, taxonomyVersion: 2 as const,
            id: cognitionMessageSourceId(origin.conversationId, id), locator: { conversationId: origin.conversationId, messageId: id },
          }))]);
        sourceGuards.push(source.assertCurrent);
      }
      continue;
    }
    const proof = binding.kstarProvenance;
    if (!proof?.sourceOrigin || binding.captureProvenance || candidate.captureProvenance || proof.target !== 'ontology'
      || kstarFormationCaptureKey(proof) !== key || !isDeepStrictEqual(proof.sourceOrigin, contract.sourceOrigin))
      throw new Error('ontology original per-key KSTAR publication proof unavailable');
    if (key === candidate.captureKey && (!isDeepStrictEqual(proof, normalizeKstarFormationProvenance(candidate.kstarProvenance))
      || candidate.captureProvenance)) throw new Error('ontology original primary proof conflict');
    const origin = proof.sourceOrigin;
    if (!isDeepStrictEqual(candidate.scopePolicy?.agentIds, [origin.assistantId])
      || !isDeepStrictEqual(candidate.scopePolicy?.workspaceIds, origin.workspaceId === null ? undefined : [origin.workspaceId])
      || !isDeepStrictEqual(candidate.scopePolicy?.projectIds, origin.projectId === undefined ? undefined : [origin.projectId]))
      throw new Error('ontology original per-key origin scope conflict');
    const sourceInput: SaveRecallCandidateInput = { ...payload, captureKey: key, kstarProvenance: proof };
    if (kstarFormationPayloadDigest(sourceInput) !== binding.payloadDigest)
      throw new Error('ontology original per-key payload digest conflict');
    // Track the existing original group source files BEFORE owner validation.
    // These are optimistic read inputs, not an alternate authority/registry.
    const [paths, episodes, projections, layout, runs, backendPaths, backend] = await Promise.all([
      import('../kstar/paths'), import('../kstar/episode-store'), import('./context-projection'),
      import('../../util/project-layout'), import('../group_chat/run_store'),
      import('../cogseed_backend/paths'), import('../cogseed_backend/task-store'),
    ]);
    inputs.file(paths.kstarRecordPath(userId, 'evolution-cards', proof.cardId));
    inputs.file(paths.kstarRecordPath(userId, 'requirements', proof.requirementId));
    inputs.file(paths.kstarRecordPath(userId, 'tasks', origin.taskId));
    inputs.file(recallJsonRecordPath(userId, 'capture-settings', 'settings'));
    for (const reviewId of proof.reviewIds) inputs.file(paths.kstarRecordPath(userId, 'reviews', reviewId));
    const refs = normalizeCognitionSourceRefsForWrite([...(payload.sourceRefs || []), ...(payload.evidenceRefs || payload.sourceRefs)]);
    for (const episodeId of proof.episodeIds) {
      inputs.file(paths.kstarRecordPath(userId, 'episodes', episodeId));
      const episode = await episodes.readKstarEpisode(userId, episodeId);
      if (!episode?.projectionId) throw new Error('ontology original per-key episode unavailable');
      inputs.file(recallJsonRecordPath(userId, 'projections', episode.projectionId));
      const projection = await projections.readContextProjection(userId, episode.projectionId, { preserveSourceBindings: true });
      refs.push(...normalizeCognitionSourceRefsForWrite([...episode.evidenceRefs, ...projection.sourceRefs]));
      if (episode.sessionKind === 'group_chat' && episode.taskRunId) {
        inputs.file(runs.runFileOf(userId, origin.conversationId, episode.taskRunId));
        inputs.directory(backendPaths.cogseedTasksDirectory(userId));
        const tasks = await backend.listCogSeedTasks(userId);
        for (const task of tasks.filter(row => row.conversationId === origin.conversationId && row.groupChatRunId === episode.taskRunId))
          inputs.file(backendPaths.cogseedTaskFile(userId, task.taskId));
      } else if (keys.length > 1) throw new Error('ontology multi-key non-group source fence unavailable');
    }
    const parents = new Set([origin.conversationId]);
    for (const ref of refs) {
      if (ref.locator) parents.add(ref.locator.conversationId);
      else if (ref.kind === 'conversation' && ref.subtype === 'session') parents.add(ref.id);
    }
    for (const cid of parents) {
      const files = layout.conversationLayout(userId, cid);
      inputs.file(files.metaFile); inputs.file(files.indexFile); inputs.file(layout.conversationMessageReadFile(userId, cid));
    }
    watchControls(refs);
    // This original owner rederives real task/Run/formal/actor/scope/review/grant.
    // Each key uses ITS original payload refs, never the merged ref union.
    const pendingDraftReview = options.pendingDraftReview === true && proof.draftPendingReviewConfirmation === true;
    await verifyCandidateFormationForPromotion(userId, { ...candidate, ...sourceInput,
      sourceRefs: normalizeCognitionSourceRefsForWrite(payload.sourceRefs),
      evidenceRefs: normalizeCognitionSourceRefsForWrite(payload.evidenceRefs || payload.sourceRefs) }, { pendingDraftReview });
    await verifyKstarFormationCandidate(userId, sourceInput, { publication: true, pendingDraftReview });
  }
  const current = () => {
    account(); inputs.assertCurrent();
    for (const guard of sourceGuards) guard();
    for (const { ref, snapshot } of sourceControls.values())
      if (cognitionSourceControlSnapshot(userId, ref) !== snapshot) throw new Error('ontology source changed during per-key admission');
  };
  current();
  return current;
}

/** Individual confirmation uses the existing pool mutex and source checks;
 * candidate completion and all T/R/A changes are one authoritative commit. */
export async function confirmRecallOntologyCandidate(userId: string, candidateId: string,
  options: { riskAcknowledged?: boolean; actor?: 'user' | 'system'; signal?: AbortSignal; kstar?: RecallOntologyKstarBinding; allowStructural?: boolean } = {}): Promise<RecallOntologyCandidateConfirmation> {
  if (options.actor === 'system' && !options.kstar) {
    throw new Error('automatic ontology confirmation requires a bound task-time evolution source');
  }
  return confirmRecallOntologyCandidateWithGrant(userId, candidateId, options);
}

function resolveTargetOntologyMdId(userId: string, candidate: RecallCandidateRecord): string {
  const candidates: string[] = [];
  for (const action of candidate.ontologyFormation?.actions || []) {
    if (action.intent === 'create' && action.record && typeof action.record === 'object') {
      const rec = action.record as Record<string, unknown>;
      if (rec.kind === 'module' && typeof action.recordId === 'string') {
        candidates.push(action.recordId);
      } else if (typeof rec.moduleId === 'string') {
        candidates.push(rec.moduleId);
      }
    }
  }
  for (const ref of candidate.ontologyFormation?.refs || []) {
    if (typeof ref.moduleId === 'string') candidates.push(ref.moduleId);
  }
  for (const rawModId of candidates) {
    const cleanModId = rawModId.trim();
    if (!cleanModId) continue;
    const mapped = cleanModId === 'mod-personal'
      ? 'personal'
      : cleanModId.startsWith('mod-')
        ? cleanModId.slice(4)
        : cleanModId;
    if (mapped === 'personal') return 'personal';
    if (safeId(mapped) && mapped.length <= 120 && !isWindowsDeviceName(mapped) && readOntologyMd(userId, mapped)) {
      return mapped;
    }
  }
  return 'personal';
}

function buildOntologyMdMutationsFromCandidate(candidate: RecallCandidateRecord): OntologyMdMutation[] {
  const mutations: OntologyMdMutation[] = [];
  const actions = candidate.ontologyFormation?.actions || [];
  const condFallback = candidate.applicableWhen?.length
    ? candidate.applicableWhen.join('；')
    : candidate.suggestedScope.trim();
  const excFallback = candidate.forbiddenWhen?.length ? candidate.forbiddenWhen.join('；') : '';

  for (const action of actions) {
    if (action.intent !== 'create' || !action.record || typeof action.record !== 'object') continue;
    const rec = action.record as Record<string, unknown>;
    const kind = String(rec.kind || '');
    if (kind === 'rule') {
      const title = String(rec.name || candidate.summary || '').trim().slice(0, 120);
      const rawReq = typeof rec.requirement === 'string' && rec.requirement.trim()
        ? rec.requirement.trim()
        : typeof rec.conversationGuidance === 'string' && rec.conversationGuidance.trim()
          ? rec.conversationGuidance.trim()
          : candidate.judgment.trim();
      if (!title || !rawReq) continue;
      const recApp = Array.isArray(rec.applicableWhen)
        ? rec.applicableWhen.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).join('；')
        : '';
      const condition = (recApp || condFallback).trim().slice(0, 300);
      const rawExc = typeof rec.exception === 'string' && rec.exception.trim()
        ? rec.exception.trim()
        : excFallback;
      mutations.push({
        kind: 'upsertRule',
        title,
        body: rawReq.slice(0, 4_000),
        ...(condition ? { condition } : {}),
        ...(rawExc ? { exception: rawExc.slice(0, 400) } : {}),
      });
    } else if (kind === 'entity') {
      const name = String(rec.name || '').trim().slice(0, 120);
      if (!name) continue;
      const desc = typeof rec.description === 'string' ? rec.description.trim() : '';
      const aliases = Array.isArray(rec.aliases)
        ? rec.aliases.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
        : [];
      const summary = [desc, aliases.length ? `别名：${aliases.join('、')}` : ''].filter(Boolean).join('；').slice(0, 800);
      mutations.push({
        kind: 'upsertEntity',
        name,
        ...(summary ? { summary } : {}),
      });
    } else if (kind === 'definition') {
      const name = String(rec.name || '').trim().slice(0, 80);
      const description = String(rec.description || rec.name || '').trim().slice(0, 500);
      if (!name || !description) continue;
      const defKind = typeof rec.definitionKind === 'string' ? rec.definitionKind.trim() : '';
      const boundary = defKind === 'type' ? '概念类型'
        : defKind === 'relation' ? '概念关系'
          : defKind === 'attribute' ? '概念属性' : '';
      mutations.push({
        kind: 'upsertConcept',
        name,
        description,
        ...(boundary ? { boundary } : {}),
      });
    }
  }

  if (!mutations.length) {
    const title = String(candidate.summary || '').trim().slice(0, 120) || `候选规则 ${candidate.id}`;
    const body = String(candidate.judgment || '').trim().slice(0, 4_000) || title;
    const condition = condFallback.slice(0, 300);
    mutations.push({
      kind: 'upsertRule',
      title,
      body,
      ...(condition ? { condition } : {}),
      ...(excFallback ? { exception: excFallback.slice(0, 400) } : {}),
    });
  }
  return mutations;
}

async function confirmRecallOntologyCandidateWithGrant(userId: string, candidateId: string,
  options: { riskAcknowledged?: boolean; actor?: 'user' | 'system'; kstar?: RecallOntologyKstarBinding; allowStructural?: boolean }): Promise<RecallOntologyCandidateConfirmation> {
  return withRecallCandidatePromotionLock(userId, async () => {
    let saved: RecallCandidateRecord | undefined;
    const preliminary = await readRecallCandidate(userId, candidateId);
    const draftProvenance = preliminary.kstarProvenance?.draftPendingReviewConfirmation === true
      ? preliminary.kstarProvenance : null;
    // Before review confirmation, card stamping, decisions or ontology writes.
    let requiredSourceContract = await assertOntologyCandidateSourceContracts(userId, preliminary,
      draftProvenance && preliminary.status !== 'integrated' ? { pendingDraftReview: true } : {});
    let finalSourceContract = requiredSourceContract;
    const assertSourceCurrent = () => {
      if (requiredSourceContract) requiredSourceContract();
      if (finalSourceContract) finalSourceContract();
      return true;
    };
    const learningGuard=await prepareCandidateLearningGuard(userId,preliminary);
    await learningGuard.assertCurrent();
    if (preliminary.proposalTarget !== 'ontology') throw new Error('candidate is not an ontology-only proposal');
    if (options.actor === 'system' || options.kstar) {
      const provenance = preliminary.kstarProvenance;
      if (!provenance || provenance.approvalMode !== 'auto' || !options.kstar
        || options.kstar.cardId !== provenance.cardId
        || options.kstar.requirementId !== provenance.requirementId
        || options.kstar.attempt !== provenance.attempt
        || !preliminary.ontologyFormation
        || options.kstar.commandId !== preliminary.ontologyFormation.commandId) {
        throw new Error('KSTAR draft requires user confirmation; automatic approval is limited to task-time evolution');
      }
    }
    const reviewActor = options.actor === 'system' ? 'system' : 'user';
    const stampDraftCard = async (status: 'applied' | 'no_change', failureCode?: string) => {
      if (!draftProvenance) return;
      try {
        const cards = await import('../kstar/evolution-card');
        await cards.stampDraftResolution(userId, draftProvenance.requirementId, {
          status, candidateId, ...(failureCode ? { failureCode } : {}),
        });
      } catch (error) {
        log.warn('kstar draft card stamp failed', { userId, candidateId, error: (error as Error).message });
      }
    };
    if (preliminary.status === 'integrated' && preliminary.ontologyHandoff) {
      if (draftProvenance) {
        const { confirmKstarReviewForDraftApproval } = await import('../kstar/task-closure');
        for (const episodeId of draftProvenance.episodeIds) {
          await confirmKstarReviewForDraftApproval(userId, episodeId, candidateId, reviewActor);
        }
      }
      await stampDraftCard('applied');
      if (preliminary.captureProvenance?.pipeline === 'conversation_turn') assertSourceCurrent();
      return { candidate: preliminary, ontologyHandoff: preliminary.ontologyHandoff };
    }
    if (isTerminalCandidate(preliminary.status)) throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'candidate is terminal', preliminary.status);
    if (!preliminary.value?.trim() || !preliminary.suggestedScope.trim() || !preliminary.summary.trim())
      throw new Error('ontology proposal explanation, future use and scope are required');
    if (!preliminary.ontologyFormation) throw new Error('ontology plan is missing');
    if (Date.parse(preliminary.expiresAt) <= Date.now()) throw new Error('candidate expired');
    if (preliminary.uncertainty?.trim() || turnRuleBodyConflict(preliminary)) throw recallCandidateError('ontology_meaning_unresolved', 'ontology proposal has unresolved meaning');
    if (preliminary.risk === 'high' && !options.riskAcknowledged) throw new Error('high-risk ontology changes require individual acknowledgment');
    if (draftProvenance) {
      // Validate everything that does not depend on the review verdict first;
      // a failed approval must not confirm the review without applying the change.
      await verifyCandidateFormationForPromotion(userId, preliminary, { pendingDraftReview: true });
      assertSourceCurrent();
      const { confirmKstarReviewForDraftApproval } = await import('../kstar/task-closure');
      for (const episodeId of draftProvenance.episodeIds) {
        await confirmKstarReviewForDraftApproval(userId, episodeId, candidateId, reviewActor);
      }
      // Refresh the read fence after our own review state transition. Exact
      // evidence, scope and payload proof are checked again in the strict lane.
      requiredSourceContract = await assertOntologyCandidateSourceContracts(userId, preliminary);
      finalSourceContract = requiredSourceContract;
    }
    await verifyCandidateFormationForPromotion(userId, preliminary);
    const writeActor: 'user' | 'system' = options.actor === 'system' ? 'system' : 'user';
    const commit = () => updateRecallJsonRecord(userId, 'candidates', candidateId, async raw => {
      if (!raw) throw new Error('candidate is unavailable');
      const candidate = asCandidate(raw);
      await learningGuard.assertCurrent();
      if (!isDeepStrictEqual(candidate, preliminary)) throw Object.assign(new Error('candidate changed; review the current proposal'),
        { code: 'baseline_changed' });
      await verifyCandidateFormationForPromotion(userId, candidate);
      finalSourceContract = await assertOntologyCandidateSourceContracts(userId, candidate);
      if (Date.parse(candidate.expiresAt) <= Date.now()) throw new Error('candidate expired');
      if (candidate.uncertainty?.trim()) throw recallCandidateError('ontology_meaning_unresolved', 'ontology proposal has unresolved meaning');
      if (candidate.risk === 'high' && !options.riskAcknowledged) throw new Error('high-risk ontology changes require individual acknowledgment');
      const automaticReview = undefined;
      assertSourceCurrent();
      assertCognitionCommitActive(userId);
      const assertWriteCurrent = async () => {
        await learningGuard.assertCurrent();
        assertSourceCurrent();
        assertCognitionCommitActive(userId);
      };
      const ontologyId = resolveTargetOntologyMdId(userId, candidate);
      let targetDoc = readOntologyMd(userId, ontologyId);
      if (!targetDoc && ontologyId === 'personal') {
        targetDoc = await createOntologyMd(userId, {
          id: 'personal',
          title: '个人本体',
          scope: 'personal',
          access: 'task',
          actor: writeActor,
          summary: '审批写入自动初始化个人本体',
          assertCurrent: assertWriteCurrent,
        });
      }
      if (!targetDoc) {
        throw new OntologyMdError('not_found', `Ontology "${ontologyId}" not found`);
      }
      const commandId = candidate.ontologyFormation!.commandId;
      const sourceRef = `candidate:${candidateId}`;
      const mutations = buildOntologyMdMutationsFromCandidate(candidate);
      const recovered = targetDoc.versions.find(row => row.sourceRef === sourceRef || row.commandId === commandId);
      let appliedDoc = targetDoc;
      if (!recovered) {
        for (const mutation of mutations) {
          appliedDoc = await mutateOntologyMd(userId, ontologyId, mutation, {
            expectedVersion: appliedDoc.parsed.meta.version,
            expectedRaw: appliedDoc.raw,
            preserveAuthority: true,
            assertCurrent: assertWriteCurrent,
            actor: writeActor,
            sourceRef,
            commandId,
            summary: candidate.summary || '审批写入本体',
          });
        }
      }
      const appliedVersion = recovered?.version ?? appliedDoc.parsed.meta.version;
      const recordIds = [...new Set(mutations.map((mutation) => {
        switch (mutation.kind) {
          case 'upsertRule': {
            const hit = appliedDoc.parsed.rules.find((r) => r.title === mutation.title);
            return safeMdReadRefId('rule', ontologyId, mutation.title, hit?.anchorId);
          }
          case 'upsertEntity': {
            const hit = appliedDoc.parsed.entities.find((e) => e.name === mutation.name);
            return safeMdReadRefId('entity', ontologyId, mutation.name, hit?.anchorId);
          }
          case 'upsertConcept': {
            const hit = appliedDoc.parsed.concepts.find((c) => c.name === mutation.name);
            return safeMdReadRefId('concept', ontologyId, mutation.name, hit?.anchorId);
          }
          default:
            return `md:${ontologyId}`;
        }
      }))];
      if (!recordIds.length) recordIds.push(`md:${ontologyId}`);
      const decision = await writeReviewDecision(userId, { targetRef: `recall_candidate:${candidate.id}`, decisionType: 'modify',
        decision: 'integrate_to_ontology', antecedentRef: candidate.id, scope: candidate.suggestedScope,
        reason: options.kstar ? `KSTAR evolution card ${options.kstar.cardId} attempt ${options.kstar.attempt} with bound evidence.`
          : options.actor === 'system' ? 'Explicit nightly grant and independent source checks permit this ontology change.'
            : 'User confirmed the complete source-grounded independent ontology proposal.', actor: writeActor,
        modifiedContent: candidate.judgment, idempotencyKey: `ontology-${commandId}` });
      const now = new Date().toISOString();
      saved = { ...candidate, status: 'integrated', reviewDecisionId: decision.decision_id,
        ...(automaticReview ? { autoReview: automaticReview } : {}),
        ontologyHandoff: { status: 'integrated', commandId,
          moduleIds: [ontologyId], recordIds, ontologyRevision: appliedVersion,
          committedAt: now }, cooldownUntil: undefined, failureCode: undefined, failureMessage: undefined, failedAt: undefined, updatedAt: now };
      return saved;
    }, requiredSourceContract ? { isCurrent: assertSourceCurrent } : {});
    // Reuse original source owners only for the required lane. No model work
    // or review-state mutation is performed while these source locks are held.
    if (requiredSourceContract && preliminary.kstarProvenance) {
      await withKstarFormationSourceLocks(userId, preliminary.kstarProvenance, commit);
    } else if (requiredSourceContract && preliminary.captureProvenance?.pipeline === 'conversation_turn') {
      const bindings = ontologyCandidateSourceBindingSnapshot(preliminary);
      const sources = Object.values(bindings).map(binding => binding.captureProvenance?.sourceOrigin?.conversationId);
      if (sources.some(cid => !cid || !safeId(cid))) throw new Error('ontology original turn source lock identity unavailable');
      await withCognitionTransition(userId, () => withRecallAutoApprovalLock(userId, () =>
        withConversationSourceConsistency(userId, sources, commit)));
    } else await commit();
    if (!saved?.ontologyHandoff) throw new Error('ontology confirmation did not commit');
    const candidate = await readRecallCandidate(userId, candidateId);
    await stampDraftCard('applied');
    if (preliminary.captureProvenance?.pipeline === 'conversation_turn') assertSourceCurrent();
    notifyCognitionWrite(userId, 'ontology', 'update', candidate.ontologyHandoff!.commandId);
    return { candidate, ontologyHandoff: candidate.ontologyHandoff! };
  });
}

interface StoredRecallAssetHandoffReceipt extends RecallJsonRecord, RecallAssetHandoffReceipt {
  id: string;
  candidateId: string;
  createdAt: string;
}

/** 系统线的来源。actor 只区分"人还是系统"，但两条系统线的可信度不同：
 *  会话自动抽取是模型从对话里猜的，KStar 自进化是从冻结预期 vs 实际结果的
 *  复盘里推的。认知树和资产详情要能分辨，否则两者在界面上长一个样。 */
export type RecallPromotionProvenance = 'capture' | 'kstar';

export interface PromoteRecallCandidateOptions extends AbilityAssetSemantics {
  /** 评审决定的 actor：只有人与自动线两种。资产管家的 AI 工具**不能**晋升候选
   *  ——记忆的出生必须来自人确认或自动抽取线，所以这里不接受 'ai'
   *  （与 ReviewDecisionActor 使用同一角色域）。 */
  actor?: ReviewDecisionActor;
  /** Host cancellation before the first formal commit; ignored by completed recovery. */
  signal?: AbortSignal;
  /** 仅在 actor === 'system' 时有意义；缺省按会话自动抽取线处理。 */
  provenance?: RecallPromotionProvenance;
  ontologyRefs?: AbilityAssetOntologyRef[];
  scopePolicy?: RecallAbilityAssetScopePolicy;
  decisionType?: 'accept' | 'modify';
  decisionId?: string;
  decisionReason?: string;
  riskAcknowledged?: boolean;
  /** 版本组防分裂：用户在相似资产提示后明确选择"仍保存为新
   *  条目"时置 true，跳过相似闸门。 */
  forceCreateSimilar?: boolean;
  /** R-Box causal rule; only activated when explicitly supplied by the user. */
  causalRule?: CausalRule;
  /** Optional explicit personal-template destination selected during review. */
  profileTarget?: PersonalProfileTarget;
  /** 旧客户端的显式重锚参数；资产写路径退役后不再生效，SKILL 确认会拒绝它。 */
  confirmBaselineVersion?: string;
}

const log = createLogger('recall.candidates');

/** 判重用的可比文本：与 capture-service 的同名归一化保持一致（大小写、
 *  空白、标点都不参与比较）。冲突表、inbox 待办分组、inbox 选边共用这一个
 *  口径，保持列表、待办与冲突处置的判定一致。 */
export function comparableJudgmentText(value: string): string {
  return String(value || '').normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '').toLocaleLowerCase();
}

/**
 * 候选池里「同一句话被分成两类」的冲突类型表：candidateId → 其它条目的类型。
 *
 * 这是**跨候选**判断，单条候选算不出来，所以能力判据
 * （candidate-capabilities.ts）没法自己算——必须由持有完整候选列表的读口
 * （`recall.candidates.list`、inbox adapter、tree）算好传进去。
 *
 * 判据与 `promoteRecallCandidate` 的晋升前置校验**逐字相同**（同文本、未被
 * 否决、类型不同）。两处如果分叉，就会重新长出"列表说能确认、晋升说不行"
 * 的老问题。
 */
export function recallCandidateConflictingTypes(
  candidates: readonly RecallCandidateRecord[],
): Map<string, string[]> {
  const byText = new Map<string, RecallCandidateRecord[]>();
  for (const candidate of candidates) {
    const text = comparableJudgmentText(candidate.judgment);
    if (!text) continue;
    if (candidate.status === 'rejected' || candidate.status === 'ignored'
      || candidate.status === 'expired' || candidate.status === 'failed') continue;
    byText.set(text, [...(byText.get(text) || []), candidate]);
  }
  const conflicts = new Map<string, string[]>();
  for (const group of byText.values()) {
    if (group.length < 2) continue;
    for (const candidate of group) {
      const others = [...new Set(group
        .filter((other) => other.id !== candidate.id && other.suggestedType !== candidate.suggestedType)
        .map((other) => other.suggestedType))];
      if (others.length) conflicts.set(candidate.id, others);
    }
  }
  return conflicts;
}

/** 候选未通过分类型准入门槛时抛出。调用方据此把候选留在池子里等补齐，
 *  而不是当作写入失败去重试——重试同样过不了闸。 */
export class PromotionBlockedError extends Error {
  readonly code = 'promotion_blocked';
  constructor(readonly reasons: PromotionBlockReason[]) {
    super(`candidate does not meet the formal asset bar: ${reasons.map(describePromotionBlock).join('; ')}`);
    this.name = 'PromotionBlockedError';
  }
}

/** 语义查重不可用时抛出。调用方据此把候选留在池子里等人工确认，而不是
 *  当作"查过且没有重复"继续自动晋升。 */
export class SemanticDedupUnavailableError extends Error {
  readonly code = 'semantic_dedup_unavailable';
  constructor(readonly reason: string) {
    super(`semantic duplicate check unavailable: ${reason}`);
    this.name = 'SemanticDedupUnavailableError';
  }
}

export class PromotionPausedError extends Error {
  readonly code = 'promotion_paused';
  constructor(readonly reason: string) {
    super(`automatic promotion paused: ${reason}`);
    this.name = 'PromotionPausedError';
  }
}

const MAX_SOURCE_SESSION_IDS = 50;

/**
 * 落点只有一个 opaque fieldRef。这里只做「是不是一个 PO 认得的写入句柄」，
 * 不解析、不重建其内部结构——分节/字段/装态/T-box 由 PO 在写入时判定。
 */
function normalizePersonalProfileTarget(value: PersonalProfileTarget | undefined): PersonalProfileTarget | undefined {
  if (value === undefined) return undefined;
  const fieldRef = value && typeof value.fieldRef === 'string' ? value.fieldRef.trim() : '';
  if (!fieldRef || !describeRoleTemplateFieldRef(fieldRef)) {
    throw new Error('invalid personal profile target');
  }
  return { fieldRef };
}

function sourceSessionIdsFrom(refs: CognitionSourceRef[]): string[] {
  const ids: string[] = [];
  for (const ref of refs) {
    if (ref.kind !== 'conversation' || ref.subtype === 'message' || ids.includes(ref.id)) continue;
    ids.push(ref.id);
    if (ids.length >= MAX_SOURCE_SESSION_IDS) break;
  }
  return ids;
}

function boundedText(value: unknown, field: string, max: number, required = false, preserveLayout = false): string | undefined {
  if (typeof value !== 'string') {
    if (required) throw new Error(`missing ${field}`);
    return undefined;
  }
  const text = preserveLayout ? value.trim() : value.replace(/\s+/g, ' ').trim();
  if (!text) {
    if (required) throw new Error(`missing ${field}`);
    return undefined;
  }
  if (text.length > max) throw new Error(`${field} is too long`);
  return text;
}

/** Candidate bodies use the same normalization as persisted assets: line endings
 *  are canonicalized before the shared storage limit is applied. */
function boundedCandidateStatement(value: unknown): string {
  return boundedText(
    typeof value === 'string' ? normalizeStatementText(value) : value,
    'judgment',
    RECALL_TEXT_LIMITS.statement,
    true,
    true,
  )!;
}

function fallbackCandidateTitle(judgment: string): string {
  return makeDisplayTitle(judgment, /\p{Script=Han}/u.test(judgment) ? 16 : 60);
}

/** 晋升优先使用合规 summary；缺失或不符合最终正文的标题规则时，
 * 调用 suggestAbilityAssetTitle 生成并校验标题。模型不可用或输出仍不合规
 * 则明确失败，不截取正文替代标题，也不落盘半成品。
 * 动态 import 避免候选服务与模型链形成静态循环依赖。 */
async function resolvePromotionAssetTitle(
  userId: string,
  input: { preferredTitle: string; statement: string; type: AbilityAssetType; reviewedTitle?: boolean },
): Promise<string> {
  const statement = String(input.statement || '');
  if (input.reviewedTitle) {
    const { assertReviewedAbilityAssetTitle } = await import('./title-policy');
    assertReviewedAbilityAssetTitle(input.preferredTitle);
    return input.preferredTitle;
  }
  if (!recallTitleIssue(input.preferredTitle, statement)) return input.preferredTitle;
  const { suggestAbilityAssetTitle } = await import('./asset-title-suggestion');
  const suggested = await suggestAbilityAssetTitle(userId, {
    statement,
    type: input.type,
  });
  return suggested.title;
}

function requireAssetType(value: unknown): AbilityAssetType {
  if (value === 'cognition' || value === 'personal' || value === 'rule' || value === 'template' || value === 'skill_method' || value === 'fact') return value;
  throw new Error('invalid suggested type');
}

function requireCandidateAction(value: unknown): RecallCandidateAction {
  if (value === undefined) return 'create';
  if (value === 'create' || value === 'update' || value === 'limit_scope' || value === 'pause' || value === 'keep_current' || value === 'reject') return value;
  throw new Error('invalid suggested action');
}

function requireCandidateRisk(value: unknown): RecallCandidateRisk {
  if (value === undefined) return 'low';
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new Error('invalid candidate risk');
}

function requireAssetLifecycleStatus(value: unknown): RecallAbilityAssetLifecycleStatus {
  if (value === 'user_confirmed_unverified' || value === 'automatically_extracted_unverified' || value === 'system_precipitated_unverified') return value;
  throw new Error('malformed recall asset handoff receipt lifecycle');
}

function normalizeCandidateStatus(value: unknown): RecallCandidateStatus {
  if (value === 'pending') return 'pending_review';
  if (value === 'promoted') return 'confirmed';
  // 历史语义重复候选的 superseded 读作 ignored；当前合并使用
  // mergedInto + decideWithoutAsset('ignored')，不再写入 superseded。
  if (value === 'superseded') return 'ignored';
  if (value === 'observed' || value === 'weak_observation' || value === 'pending_review'
    || value === 'deferred' || value === 'confirmed' || value === 'integrated' || value === 'rejected'
    || value === 'ignored' || value === 'expired' || value === 'failed') return value;
  throw new Error('malformed recall candidate');
}

export function isTerminalCandidate(status: RecallCandidateStatus): boolean {
  return status === 'confirmed' || status === 'integrated' || status === 'rejected' || status === 'ignored' || status === 'expired';
}

function isSuppressedTerminalCandidate(status: RecallCandidateStatus): boolean {
  return status === 'integrated' || status === 'rejected' || status === 'ignored' || status === 'expired';
}


/** After purge the candidate body is cleared, so fingerprint dedupe misses the
 *  old row. Match the incoming text against live candidates (same hash) or the
 *  asset references retained by cleared candidates, then confirm the asset
 *  tombstone hash. Reads only referenced tombstones — no full asset listing. */
async function findConfirmedCandidateSuppressedByPurge(
  userId: string,
  judgment: string,
  knownCandidates: RecallCandidateRecord[],
): Promise<RecallCandidateRecord | undefined> {
  const text = String(judgment || '').trim();
  if (!text) return undefined;
  const { candidateTextHash } = await import('../personal_ontology_candidates');
  const hash = candidateTextHash(text);
  if (!hash) return undefined;

  const candidates = knownCandidates.filter((candidate) => {
    if (candidate.status !== 'confirmed' && candidate.status !== 'integrated') return false;
    if (!candidate.contentPurgedAt && candidateTextHash(candidate.judgment) !== hash) return false;
    return candidateAssetIds(candidate).length > 0;
  });
  if (!candidates.length) return undefined;

  const assets = new Map<string, RecallAbilityAssetRecord>();
  for (const assetId of [...new Set(candidates.flatMap(candidateAssetIds))]) {
    try { assets.set(assetId, await readAbilityAsset(userId, assetId)); } catch { /* missing tombstone cannot suppress */ }
  }
  const matches = candidates.filter((candidate) => candidateAssetIds(candidate).some((assetId) => {
    const asset = assets.get(assetId);
    return asset?.status === 'purged' && asset.purgedTextHash === hash;
  }));
  return matches.find((candidate) => candidate.contentPurgedAt) ?? matches[0];
}

function candidateAssetIds(candidate: RecallCandidateRecord): string[] {
  const ids = [
    candidate.promotedAssetId,
    ...(candidate.contentPurgedAt ? candidate.contentAssetIds || [] : []),
  ];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && safeId(id)))];
}


/** Serialize ontology handoff against normal candidate promotion/rejection. */
export function withRecallCandidateReviewLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  if (!safeId(userId)) throw new Error('invalid recall candidate owner');
  return fileEditLock(recallJsonRecordPath(userId, 'candidate-locks', 'promote')).runExclusive(work);
}

function normalizeOntologyHandoff(value: unknown): RecallCandidateOntologyHandoff | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed ontology candidate handoff');
  const raw = value as Partial<RecallCandidateOntologyHandoff>;
  if ((raw.status !== 'in_progress' && raw.status !== 'integrated') || !safeId(raw.commandId) || !Array.isArray(raw.moduleIds) || raw.moduleIds.length < 1 || raw.moduleIds.length > 20
    || raw.moduleIds.some(id => !safeId(id)) || new Set(raw.moduleIds).size !== raw.moduleIds.length
    || !Array.isArray(raw.recordIds) || raw.recordIds.length < 1 || raw.recordIds.length > 100
    || raw.recordIds.some(id => !safeId(id) && !isOntologyMdRefId(id)) || new Set(raw.recordIds).size !== raw.recordIds.length
    || !Number.isSafeInteger(raw.ontologyRevision) || Number(raw.ontologyRevision) < 1) {
    throw new Error('malformed ontology candidate handoff');
  }
  return { status: raw.status, commandId: raw.commandId, moduleIds: [...raw.moduleIds], recordIds: [...raw.recordIds],
    ontologyRevision: Number(raw.ontologyRevision), committedAt: requireIsoTimestamp(raw.committedAt, 'ontology handoff committed at') };
}

export function isAutoCaptureEligible(candidate: Pick<RecallCandidateRecord, 'status' | 'contentPurgedAt'>): boolean {
  return !candidate.contentPurgedAt && (candidate.status === 'pending_review' || candidate.status === 'failed');
}

function requireIsoTimestamp(value: unknown, field: string, fallback?: string): string {
  const text = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  if (!text || !Number.isFinite(Date.parse(text))) throw new Error(`invalid ${field}`);
  return new Date(text).toISOString();
}


const KSTAR_ATTRIBUTIONS = new Set<KstarLearningProvenance['attribution']>([
  'knowledge_gap', 'rule_gap', 'template_gap', 'skill_gap', 'execution_gap', 'unclear',
]);

function normalizedStringArray(value: unknown, field: string, maxItems = 100): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`malformed candidate learning provenance ${field}`);
  return value.map((item) => {
    if (typeof item !== 'string') throw new Error(`malformed candidate learning provenance ${field}`);
    const text = item.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 500) throw new Error(`malformed candidate learning provenance ${field}`);
    return text;
  });
}

function normalizeActionDelta(value: unknown): KstarLearningProvenance['actionDelta'] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed candidate learning provenance action delta');
  const record = value as Record<string, unknown>;
  if (typeof record.orderMismatch !== 'boolean') throw new Error('malformed candidate learning provenance action delta');
  return {
    missingTools: normalizedStringArray(record.missingTools, 'missing tools'),
    unexpectedTools: normalizedStringArray(record.unexpectedTools, 'unexpected tools'),
    missingActors: normalizedStringArray(record.missingActors, 'missing actors'),
    unexpectedActors: normalizedStringArray(record.unexpectedActors, 'unexpected actors'),
    missingPlanSteps: normalizedStringArray(record.missingPlanSteps, 'missing plan steps'),
    extraActions: normalizedStringArray(record.extraActions, 'extra actions'),
    failedActions: normalizedStringArray(record.failedActions, 'failed actions'),
    orderMismatch: record.orderMismatch,
  };
}

function normalizeResultDelta(value: unknown): KstarLearningProvenance['resultDelta'] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed candidate learning provenance result delta');
  const record = value as Record<string, unknown>;
  if (!['completed', 'failed', 'cancelled', 'timed_out', 'waiting_input'].includes(String(record.terminalStatus))) {
    throw new Error('malformed candidate learning provenance result delta');
  }
  if (!Array.isArray(record.acceptanceSignals) || record.acceptanceSignals.length > 100) {
    throw new Error('malformed candidate learning provenance acceptance signals');
  }
  const acceptanceSignals = record.acceptanceSignals.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('malformed candidate learning provenance acceptance signal');
    const signal = item as Record<string, unknown>;
    if (!['met', 'not_met', 'unknown'].includes(String(signal.status))) throw new Error('malformed candidate learning provenance acceptance signal');
    const normalizedSignal = boundedText(signal.signal, 'learning provenance acceptance signal', 500, true)!;
    const evidence = boundedText(signal.evidence, 'learning provenance acceptance evidence', 2_000, true)!;
    return { signal: normalizedSignal, status: signal.status as 'met' | 'not_met' | 'unknown', evidence };
  });
  return {
    acceptanceSignals,
    missingPredictedFiles: normalizedStringArray(record.missingPredictedFiles, 'missing predicted files'),
    unexpectedProducedFiles: normalizedStringArray(record.unexpectedProducedFiles, 'unexpected produced files'),
    terminalStatus: record.terminalStatus as 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'waiting_input',
  };
}

function normalizeLearningProvenance(value: unknown): KstarLearningProvenance | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed candidate learning provenance');
  const record = value as Record<string, unknown>;
  if (
    !safeId(record.projectionId)
    || (record.forecastId !== undefined && !safeId(record.forecastId))
    || !safeId(record.episodeId)
  ) {
    throw new Error('malformed candidate learning provenance ids');
  }
  if (!KSTAR_ATTRIBUTIONS.has(record.attribution as KstarLearningProvenance['attribution'])) {
    throw new Error('malformed candidate learning provenance attribution');
  }
  const ruleRefs = normalizedStringArray(record.ruleRefs, 'rule refs');
  if (ruleRefs.some((ref) => !/^[A-Za-z0-9:_-]+$/.test(ref))) throw new Error('malformed candidate learning provenance rule refs');
  const actionDelta = normalizeActionDelta(record.actionDelta);
  const resultDelta = normalizeResultDelta(record.resultDelta);
  return {
    projectionId: record.projectionId as string,
    ...(record.forecastId ? { forecastId: record.forecastId as string } : {}),
    episodeId: record.episodeId as string,
    ruleRefs,
    attribution: record.attribution as KstarLearningProvenance['attribution'],
    ...(actionDelta ? { actionDelta } : {}),
    ...(resultDelta ? { resultDelta } : {}),
  };
}

function normalizeLearningSignal(value: unknown): KstarLearningSignal | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed candidate learning signal');
  const signal = value as Record<string, unknown>;
  if (
    (signal.expectedResult !== undefined && typeof signal.expectedResult !== 'string') ||
    (signal.actualResult !== undefined && typeof signal.actualResult !== 'string') ||
    (signal.deltaR !== 'unknown' && (typeof signal.deltaR !== 'number' || !Number.isFinite(signal.deltaR))) ||
    (signal.deltaA !== 'unknown' && (typeof signal.deltaA !== 'number' || !Number.isFinite(signal.deltaA))) ||
    !['better_than_expected', 'met_expected', 'worse_than_expected', 'unclear'].includes(String(signal.outcome)) ||
    typeof signal.confidence !== 'number' || !Number.isFinite(signal.confidence) || signal.confidence < 0 || signal.confidence > 1 ||
    signal.source !== 'review'
  ) throw new Error('malformed candidate learning signal');
  return signal as unknown as KstarLearningSignal;
}

function asCandidate(value: RecallJsonRecord): RecallCandidateRecord {
  if (value.contentPurgedAt !== undefined) {
    const at = requireIsoTimestamp(value.contentPurgedAt, 'candidate content purge');
    return {
      ...purgedOrganizationRecord('candidates', value, at),
      status: normalizeCandidateStatus(value.status),
      suggestedType: requireAssetType(value.suggestedType),
      suggestedAction: requireCandidateAction(value.suggestedAction),
      risk: requireCandidateRisk(value.risk),
      contentFormatVersion: 1, taxonomyVersion: 2,
      createdAt: requireIsoTimestamp(value.createdAt, 'candidate created at'),
      updatedAt: requireIsoTimestamp(value.updatedAt, 'candidate updated at'),
      expiresAt: requireIsoTimestamp(value.expiresAt, 'candidate expiry', new Date(Date.parse(String(value.createdAt)) + DEFAULT_CANDIDATE_TTL_MS).toISOString()),
      summary: t('cognition.content_purged'), judgment: '',
    } as RecallCandidateRecord;
  }
  if (value.proposalTarget !== undefined && !['cognition', 'ontology', 'joint', 'skill'].includes(String(value.proposalTarget)))
    throw new Error('malformed formation proposal target');
  if (value.formationProposalId !== undefined && (!safeId(value.formationProposalId) || String(value.formationProposalId).length > 160))
    throw new Error('malformed formation proposal identity');
  if (value.proposalTarget === 'ontology' && (!value.ontologyFormation || value.promotedAssetId || value.targetAssetId))
    throw new Error('malformed ontology-only candidate');
  if (value.contentFormatVersion !== undefined && value.contentFormatVersion !== 1) {
    throw new Error('unsupported recall candidate content format');
  }
  if (
    typeof value.judgment !== 'string' ||
    typeof value.suggestedType !== 'string' ||
    typeof value.suggestedScope !== 'string' ||
    !Array.isArray(value.sourceRefs) ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) throw new Error('malformed recall candidate');
  const storedStatus = normalizeCandidateStatus(value.status);
  const cooldownUntil = value.cooldownUntil === undefined
    ? undefined
    : requireIsoTimestamp(value.cooldownUntil, 'candidate cooldown');
  const status = storedStatus === 'deferred' && cooldownUntil !== undefined && Date.parse(cooldownUntil) <= Date.now()
    ? 'pending_review'
    : storedStatus;
  const sourceRefs = normalizeCognitionSourceRefs(value.sourceRefs);
  const evidenceRefs = Array.isArray(value.evidenceRefs)
    ? normalizeCognitionSourceRefs(value.evidenceRefs)
    : sourceRefs;
  const legacyEvidenceExempt = (value as { origin?: unknown }).origin === 'manual'
    || (value as { origin?: unknown }).origin === 'stock_organization'
    || (value as { origin?: unknown }).origin === 'organization'
    || value.stockOrganizationProvenance !== undefined
    || value.contentOrganization !== undefined;
  if ((!sourceRefs.length || !evidenceRefs.length) && status !== 'observed' && status !== 'weak_observation'
    && !legacyEvidenceExempt) {
    throw new Error('malformed recall candidate evidence');
  }
  const learningSignal = normalizeLearningSignal(value.learningSignal);
  const learningProvenance = normalizeLearningProvenance(value.learningProvenance);
  const scopePolicy = normalizeAbilityAssetScopePolicy(value.scopePolicy);
  const ontologyHandoff = normalizeOntologyHandoff(value.ontologyHandoff);
  const captureProvenance = normalizeCaptureProvenance(value.captureProvenance);
  const kstarProvenance = normalizeKstarFormationProvenance(value.kstarProvenance);
  let captureReceiptBindings: Record<string, RecallCaptureReceiptBinding> | undefined;
  if (value.captureReceiptBindings !== undefined) {
    const bindings = value.captureReceiptBindings;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)
      || Object.entries(bindings).some(([key, row]) => !safeId(key) || key.length > 160 || !row || typeof row !== 'object'
        || !/^[a-f0-9]{64}$/.test(String((row as { sourceRevision?: unknown }).sourceRevision || ''))
        || !/^[a-f0-9]{64}$/.test(String((row as { payloadDigest?: unknown }).payloadDigest || ''))))
      throw new Error('malformed KSTAR capture receipt binding');
    captureReceiptBindings = Object.fromEntries(Object.entries(bindings)
      .map(([key, raw]) => [key, normalizeRecallCaptureReceiptBinding(raw)]));
  }

  const humanInstructionProvenance = normalizeHumanInstructionProvenance(value.humanInstructionProvenance);
  if ([captureProvenance, kstarProvenance, humanInstructionProvenance].filter(Boolean).length > 1) throw new Error('ambiguous candidate formation origin');
  if ((status === 'integrated') !== (ontologyHandoff?.status === 'integrated')
    || (ontologyHandoff?.status === 'in_progress' && isTerminalCandidate(status))) {
    throw new Error('malformed recall candidate ontology handoff state');
  }
  const origin = deriveCandidateOrigin(value, learningProvenance !== undefined);
  const createdAt = requireIsoTimestamp(value.createdAt, 'candidate created at');
  // The previous bubble-capture contract wrote an evidence explanation into
  // `value` and left scope empty. Keep that text in its own compatibility slot
  // and expose an empty future-value field so the user can complete the new form.
  // The one-time candidate-format migration persists this lossless projection.
  const legacyBubbleEvidence = value.contentFormatVersion === undefined
    && !value.captureKey
    && value.suggestedScope === ''
    && sourceRefs.some((ref) => ref.kind === 'conversation' && ref.subtype === 'message')
    && evidenceRefs.some((ref) => ref.kind === 'conversation' && ref.subtype === 'session')
    ? boundedText(value.value, 'legacy evidence summary', RECALL_TEXT_LIMITS.evidenceSummary)
    : undefined;
  const evidenceSummary = typeof value.evidenceSummary === 'string'
    ? boundedText(value.evidenceSummary, 'candidate evidence summary', RECALL_TEXT_LIMITS.evidenceSummary)
    : legacyBubbleEvidence;
  const candidateSummary = boundedText(value.summary, 'candidate summary', RECALL_TEXT_LIMITS.summary)
    || fallbackCandidateTitle(String(value.judgment || ''));
  const candidateValue = Object.prototype.hasOwnProperty.call(value, 'value')
    ? (legacyBubbleEvidence ? '' : boundedText(value.value, 'candidate value', RECALL_TEXT_LIMITS.value, false, true) || '')
    : value.judgment;
  return {
    ...value,
    contentFormatVersion: 1,
    taxonomyVersion: 2,
    ontologyFormation: normalizeOntologyFormationPlan(value.ownerId, value.id, value.ontologyFormation),
    ...(captureReceiptBindings ? { captureReceiptBindings } : {}),
    status,
    value: candidateValue,
    summary: candidateSummary,
    ...(evidenceSummary ? { evidenceSummary } : {}),
    ...(value.contentCategory !== undefined ? { contentCategory: readContentCategory(value.contentCategory) } : {}),
    suggestedType: requireAssetType(value.suggestedType),
    suggestedAction: requireCandidateAction(value.suggestedAction),
    risk: requireCandidateRisk(value.risk),
    sourceRefs,
    evidenceRefs,
    ...(cooldownUntil ? { cooldownUntil } : {}),
    expiresAt: requireIsoTimestamp(value.expiresAt, 'candidate expiry', new Date(Date.parse(createdAt) + DEFAULT_CANDIDATE_TTL_MS).toISOString()),
    ...(learningSignal ? { learningSignal } : {}),
    ...(learningProvenance ? { learningProvenance } : {}),
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(ontologyHandoff ? { ontologyHandoff } : {}),
    ...(captureProvenance ? { captureProvenance } : {}),
    ...(kstarProvenance ? { kstarProvenance } : {}),
    ...(humanInstructionProvenance ? { humanInstructionProvenance } : {}),
    ...(origin ? { origin } : {}),
    // 读时重新派生正文警示，不落盘、不拦截写入。
    // 显式覆盖旧 statementIssues，保证正文更改后陈旧警示能够清除。
    ...(recallStatementIssues({ statement: value.judgment, type: value.suggestedType }).length
      ? { statementIssues: recallStatementIssues({ statement: value.judgment, type: value.suggestedType }) }
      : { statementIssues: undefined }),
  } as RecallCandidateRecord;
}

/** 候选来源的惰性推导（读时附加、不落盘、零迁移）：KStar 溯源最硬，其次
 *  captureKey 前缀，再次教学信号引用；兜底 capture（复盘/整理/capture 线
 *  统称）。旧记录读了就有 origin，新写入不改盘上形状。 */
function deriveCandidateOrigin(
  value: RecallJsonRecord,
  hasLearningProvenance: boolean,
): 'kstar' | 'teaching' | 'capture' | 'manual' | 'human_instruction' | undefined {
  if (value.humanInstructionProvenance) return 'human_instruction';
  if (value.kstarProvenance) return 'kstar';
  // 手动标记优先于一切前缀推导：「记一条」候选落盘即带 origin='manual'，
  // 读回时保住它（否则会被兜底推成 'capture'），豁免链全靠这个识别。
  if ((value as { origin?: unknown }).origin === 'manual') return 'manual';
  if (hasLearningProvenance) return 'kstar';
  const captureKey = typeof value.captureKey === 'string' ? value.captureKey : '';
  if (captureKey.startsWith('kstar-')) return 'kstar';
  if (captureKey.startsWith('teaching-')) return 'teaching';
  if (Array.isArray(value.sourceRefs)
    && value.sourceRefs.some((ref) => ref && typeof ref === 'object' && (ref as { kind?: unknown }).kind === 'user_teaching_signal')) {
    return 'teaching';
  }
  return 'capture';
}

function asAsset(value: RecallJsonRecord): RecallAbilityAssetRecord {
  if (
    typeof value.candidateId !== 'string' || typeof value.title !== 'string' ||
    typeof value.statement !== 'string' || !Array.isArray(value.evidenceRefs) ||
    typeof value.scope !== 'string' || typeof value.version !== 'string'
  ) throw new Error('malformed recall ability asset');
  const evidenceRefs = normalizeCognitionSourceRefs(value.evidenceRefs);
  // Legacy saved content may have no recorded original source. Read it without
  // manufacturing evidence; new creation still requires its existing provenance gate.
  const learningSignal = normalizeLearningSignal(value.learningSignal);
  const learningProvenance = normalizeLearningProvenance(value.learningProvenance);
  const causalRule = value.causalRule === undefined ? undefined : normalizeCausalRule(value.causalRule);
  const ontologyRefs = value.ontologyRefs === undefined ? undefined : normalizeAbilityAssetOntologyRefs(value.ontologyRefs);
  const relationContract = readAbilityAssetRelationContract(value, value.id);
  const scopePolicy = normalizeAbilityAssetScopePolicy(value.scopePolicy);
  return {
    ...value,
    reviewDecisionId: typeof value.reviewDecisionId === 'string' ? value.reviewDecisionId : 'legacy-untracked',
    lifecycleStatus: value.lifecycleStatus === 'automatically_extracted_unverified'
      || value.lifecycleStatus === 'system_precipitated_unverified'
      ? value.lifecycleStatus
      : 'user_confirmed_unverified',
    evidenceRefs,
    ...(learningSignal ? { learningSignal } : {}),
    ...(learningProvenance ? { learningProvenance } : {}),
    ...(causalRule ? { causalRule } : {}),
    ...(ontologyRefs ? { ontologyRefs } : {}),
    ...relationContract,
    ...(scopePolicy ? { scopePolicy } : {}),
  } as RecallAbilityAssetRecord;
}

function candidateDirectory(userId: string): string {
  return path.dirname(recallJsonRecordPath(userId, 'candidates', 'placeholder'));
}

function fingerprint(input: Pick<RecallCandidateRecord, 'judgment' | 'value' | 'suggestedType' | 'suggestedScope' | 'suggestedAction' | 'targetAssetId'>
  & Pick<RecallCandidateRecord, 'scopePolicy' | 'spaceId' | 'proposalTarget' | 'ontologyFormation'>): string {
  const scopePolicy = scopePolicyIdentity(input.scopePolicy);
  return [input.judgment, input.value ?? '', input.suggestedType, input.suggestedScope, input.suggestedAction, input.targetAssetId || '']
    .map((part) => part.trim().toLocaleLowerCase())
    .concat([input.spaceId || '', scopePolicy, input.proposalTarget || 'cognition',
      input.ontologyFormation ? JSON.stringify({ actions: input.ontologyFormation.actions, refs: input.ontologyFormation.refs }) : ''])
    .join('\n');
}

/** Canonical identity for access boundaries. Semantic dedup may only join
 * records with the same boundary; otherwise a scoped candidate could silently
 * update or absorb a global / differently scoped record. */
function scopePolicyIdentity(value: unknown): string {
  const policy = normalizeAbilityAssetScopePolicy(value);
  if (!policy) return '';
  return JSON.stringify(Object.fromEntries(Object.entries(policy)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, values]) => [key, [...values].sort()])));
}

function mergeSourceRefs(left: CognitionSourceRef[], right: CognitionSourceRef[]): CognitionSourceRef[] {
  return normalizeCognitionSourceRefsForWrite([...left, ...right]);
}

function hasNewSourceRefs(existing: CognitionSourceRef[], incoming: CognitionSourceRef[]): boolean {
  const existingKeys = new Set(existing.map(cognitionSourceRefKey));
  return incoming.some((ref) => !existingKeys.has(cognitionSourceRefKey(ref)));
}

function maxCandidateRisk(left: RecallCandidateRisk, right: RecallCandidateRisk): RecallCandidateRisk {
  const rank: Record<RecallCandidateRisk, number> = { low: 0, medium: 1, high: 2 };
  return rank[left] >= rank[right] ? left : right;
}

function candidateActionNeedsTarget(action: RecallCandidateAction): boolean {
  return action === 'update' || action === 'limit_scope' || action === 'pause';
}

/**
 * 更新型候选（update / limit_scope / pause）的 suggestedType 必须取自目标资产。
 *
 * 确认/晋升时的守卫是硬拒绝——`target.type !== candidate.suggestedType` 抛
 * `candidate target asset type mismatch`。类型对不上，这条提案**永远确认不了**，
 * 用户只会看到 submit_failed：语义查重的融合与 KSTAR 的改进链都断在这里，而且
 * 断在用户点了确认之后，前面没有任何一步会提示。
 *
 * update 型候选的类型不是「推断出来的属性」，而是「它要改的那条资产的类型」。
 * 但三条生产路径各自独立决定类型（语义查重改写 / KSTAR drain 桥 / KSTAR 直通），
 * 它们都拿不到目标资产，所以各自在落候选前过一道这个口。读不到目标（已删除、
 * 不存在）时保持原样——让守卫如实拒绝，不在这里把它吞成静默。
 */
export async function alignUpdateCandidateType(
  userId: string,
  input: {
    suggestedType: RecallAbilityAssetRecord['type'];
    suggestedAction: RecallCandidateAction;
    targetAssetId?: string;
  },
): Promise<RecallAbilityAssetRecord['type']> {
  if (!input.targetAssetId || !candidateActionNeedsTarget(input.suggestedAction)) return input.suggestedType;
  try {
    const target = await readAbilityAsset(userId, input.targetAssetId);
    return target?.type ?? input.suggestedType;
  } catch {
    return input.suggestedType;
  }
}

export function candidateIdForCaptureKey(captureKey: string): string {
  return `cand-${createHash('sha256').update(captureKey).digest('hex').slice(0, 24)}`;
}

/** Recover a completed capture submission, including one deduplicated into an
 * existing candidate. The receipt holds identity only, not candidate content. */
export async function findCaptureCandidateReceipt(userId: string, captureKey: string): Promise<RecallCandidateRecord | undefined> {
  if (!safeId(captureKey) || captureKey.length > 160) throw new Error('invalid capture key');
  const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(captureKey));
  if (receipt) {
    if (receipt.captureKey !== captureKey || typeof receipt.candidateId !== 'string' || !safeId(receipt.candidateId))
      throw new Error('invalid capture candidate receipt');
    return readRecallCandidate(userId, receipt.candidateId);
  }
  // Unlike the user-facing list, receipt recovery cannot skip malformed rows:
  // one of them may contain the only record of a committed deduplication.
  const reader = createRecallCollectionReader(userId, 'candidates');
  let ids: string[];
  if (reader.ids) {
    ids = reader.ids;
    if (ids.some(id => !safeId(id))) throw new Error('invalid candidate identity during capture receipt recovery');
  } else {
    let names: string[];
    try { names = await fs.readdir(candidateDirectory(userId)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const files = names.filter(name => name.endsWith('.json'));
    ids = files.map(name => name.slice(0, -5));
    if (ids.some(id => !safeId(id))) throw new Error('invalid candidate identity during capture receipt recovery');
  }
  const candidates = await Promise.all(ids.map(async id => {
    const record = await reader.read(id);
    if (!record) throw new Error('candidate disappeared during capture receipt recovery');
    return asCandidate(record);
  }));
  return candidates.find(candidate => candidate.captureKey === captureKey
    || Array.isArray(candidate.captureReceiptKeys) && candidate.captureReceiptKeys.includes(captureKey));
}

async function recordCaptureCandidateReceipt(userId: string, captureKey: string | undefined, candidateId: string, binding?: RecallCaptureReceiptBinding,
  options: { signal?: AbortSignal; isCurrent?: () => boolean } = {}, sourcePayload?: SaveRecallCandidateInput): Promise<void> {
  if (!captureKey) return;
  const payload = sourcePayload ? captureReceiptSourcePayload(sourcePayload) : undefined;
  const id = candidateIdForCaptureKey(captureKey);
  await updateRecallJsonRecord(userId, 'capture-candidate-receipts', id, current => {
    if (current && (current.captureKey !== captureKey || current.candidateId !== candidateId
      || binding && !isDeepStrictEqual(normalizeRecallCaptureReceiptBinding(current), binding)
      || payload && (!current.sourcePayload
        || (current.sourcePayload as SaveRecallCandidateInput).proposalTarget !== payload.proposalTarget
        || captureReceiptPayloadDigest(captureReceiptSourcePayload(current.sourcePayload), binding!) !== binding!.payloadDigest
        || captureReceiptPayloadDigest(payload, binding!) !== binding!.payloadDigest)))
      throw new Error('capture candidate receipt conflicts with saved result');
    return current || { schemaVersion: 1, ownerId: userId, id, captureKey, candidateId, ...(binding || {}),
      ...(payload ? { sourcePayload: payload } : {}) };
  }, options);
}

export async function clearCandidateSpaceAffiliations(userId: string, spaceId: string): Promise<void> {
  for (const candidate of await listRecallCandidates(userId)) {
    if (candidate.affiliationSpaceId !== spaceId) continue;
    await updateRecallJsonRecord(userId, 'candidates', candidate.id, (raw) => {
      if (!raw || raw.affiliationSpaceId !== spaceId) return raw;
      const next = { ...raw };
      delete next.affiliationSpaceId;
      return next;
    });
  }
}

export async function listRecallCandidates(userId: string): Promise<RecallCandidateRecord[]> {
  let names: string[];
  const reader = createRecallCollectionReader(userId, 'candidates');
  const unifiedIds = reader.ids;
  try { names = unifiedIds ? unifiedIds.map(id => `${id}.json`) : await fs.readdir(candidateDirectory(userId)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids = names
    .filter((name) => name.endsWith('.json') && safeId(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
  // 逐条降级，而不是让一条坏记录把整份候选池读失败。记录形状的不变量分布在
  // 两层——store 的 `validateRecallRecord` 和这里的 `asCandidate`——任一层一抛，
  // `recall.candidates.list` 就整体失败，「待我处理」和候选池同时清空，用户看到
  // 的是"我的候选全没了"。DTO 层（withRecallCandidateCapabilities）早就是这个
  // 口径：认不出的降级，而不是让读口炸掉。
  //
  // 只降级**记录形状**的错。真正的 IO 故障（EACCES / EISDIR……）带 errno code，
  // 照旧上抛：那种情况下静默少几条，等于把磁盘问题伪装成"候选变少了"。
  const reads = await Promise.all(ids.map(async (id) => {
    try {
      return { id, record: await reader.read(id) };
    } catch (error) {
      if (typeof (error as NodeJS.ErrnoException).code === 'string') throw error;
      return { id, error: error as Error };
    }
  }));
  const candidates: RecallCandidateRecord[] = [];
  for (const read of reads) {
    if (read.error) {
      log.warn('skipped an unreadable recall candidate', { candidateId: read.id, error: read.error.message });
      continue;
    }
    if (!read.record) continue;
    try {
      candidates.push(asCandidate(read.record));
    } catch (error) {
      log.warn('skipped a malformed recall candidate', { candidateId: read.id, error: (error as Error).message });
    }
  }
  const sorted = candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return Promise.all(sorted);
}

/** 启动期候选记录维护：内容格式规范化 + 旧「稍后处理」退役。
 *
 * 迁移不再挂在 listRecallCandidates 上——读路径不做写迁移。每条候选都有
 * 独立进度；失败下次启动重试；内容超契约或记录自身无法规范化时记为
 * blocked 并保存指纹，内容未变不反复尝试。旧聚合标记只作为退役策略的时间
 * 截断依据，不再能让未迁移记录永久隐身。 */
function candidateMigrationFingerprint(record: RecallJsonRecord): string {
  return createHash('sha256').update(JSON.stringify({
    judgment: record.judgment,
    value: record.value,
    evidenceSummary: record.evidenceSummary,
    contentFormatVersion: record.contentFormatVersion,
    taxonomyVersion: record.taxonomyVersion,
    summary: record.summary,
    evidenceRefs: record.evidenceRefs,
    status: record.status,
    failureCode: record.failureCode,
    updatedAt: record.updatedAt,
  })).digest('hex');
}

async function candidateIdsForMaintenance(userId: string): Promise<string[]> {
  const reader = createRecallCollectionReader(userId, 'candidates');
  if (reader.ids !== undefined) return [...new Set(reader.ids.filter(safeId))].sort();
  let names: string[];
  try { names = await fs.readdir(candidateDirectory(userId)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json') && safeId(name.slice(0, -5)))
    .map((name) => name.slice(0, -5))
    .sort();
}

function readCandidateMigrationEntries(journal: RecallJsonRecord | undefined): Record<string, CandidateRecordMigrationEntry> {
  const raw = journal?.entries;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Record<string, CandidateRecordMigrationEntry> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!safeId(id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const status = String(row.status || '');
    if (!['applied', 'current', 'failed', 'blocked', 'missing'].includes(status)) continue;
    entries[id] = {
      status: status as CandidateRecordMigrationStatus,
      attempts: Number.isFinite(Number(row.attempts)) ? Number(row.attempts) : 0,
      at: typeof row.at === 'string' ? row.at : new Date(0).toISOString(),
      ...(typeof row.fingerprint === 'string' ? { fingerprint: row.fingerprint } : {}),
      ...(typeof row.error === 'string' ? { error: row.error } : {}),
    };
  }
  return entries;
}

/** Presence and `undefined` are equivalent for optional content fields. */
function candidateNeedsContentFormatMigration(raw: RecallJsonRecord, normalized: RecallCandidateRecord): boolean {
  const hasStoredValue = Object.prototype.hasOwnProperty.call(raw, 'value');
  const valueMatches = hasStoredValue ? isDeepStrictEqual(raw.value, normalized.value) : normalized.value === undefined;
  return raw.contentFormatVersion !== 1
    || raw.taxonomyVersion !== 2
    || raw.summary !== normalized.summary
    || !valueMatches
    || !Array.isArray(raw.evidenceRefs);
}

function userDeferredRetirementCutoff(marker: RecallJsonRecord | undefined): number | undefined {
  const at = typeof marker?.at === 'string' ? Date.parse(marker.at) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** Only deferrals that already existed when the old one-shot policy ran are
 *  retired; a later user deferral must stay deferred. */
function shouldRetireUserDeferredCandidate(raw: RecallJsonRecord, cutoffMs: number | undefined): boolean {
  if (cutoffMs === undefined || normalizeCandidateStatus(raw.status) !== 'deferred') return false;
  if (raw.failureCode === 'semantic_review_flagged') return false;
  const updatedAt = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : Number.NaN;
  return Number.isFinite(updatedAt) && updatedAt <= cutoffMs;
}

class CandidateRecordBlockedError extends Error {
  constructor(message: string, readonly fingerprint: string) {
    super(message);
    this.name = 'CandidateRecordBlockedError';
  }
}

function assertCandidateContentWithinContract(record: RecallJsonRecord): void {
  for (const [field, value] of [
    ['statement', record.judgment],
    ['value', record.value],
    ['evidenceSummary', record.evidenceSummary],
  ] as const) {
    if (typeof value === 'string' && contentExceedsContract(value, field)) {
      throw new CandidateRecordBlockedError(
        `${field} exceeds ${RECALL_TEXT_LIMITS[field]} characters`,
        candidateMigrationFingerprint(record),
      );
    }
  }
}

async function migrateOneCandidateRecord(
  userId: string,
  candidateId: string,
  retirementCutoffMs: number | undefined,
): Promise<{ status: CandidateRecordMigrationEntry['status']; fingerprint?: string }> {
  const raw = await readRecallJsonRecord(userId, 'candidates', candidateId);
  if (!raw) return { status: 'missing' };
  assertCandidateContentWithinContract(raw);
  let normalized: RecallCandidateRecord;
  try {
    normalized = asCandidate(raw);
  } catch (error) {
    throw new CandidateRecordBlockedError(
      error instanceof Error ? error.message : String(error),
      candidateMigrationFingerprint(raw),
    );
  }
  const retire = shouldRetireUserDeferredCandidate(raw, retirementCutoffMs);
  if (!candidateNeedsContentFormatMigration(raw, normalized) && !retire) {
    return { status: 'current', fingerprint: candidateMigrationFingerprint(raw) };
  }
  let fingerprint = candidateMigrationFingerprint(raw);
  await updateRecallJsonRecord(userId, 'candidates', candidateId, (current) => {
    if (!current) throw new Error('recall candidate disappeared during boot migration');
    assertCandidateContentWithinContract(current);
    let latest: RecallCandidateRecord;
    try {
      latest = asCandidate(current);
    } catch (error) {
      throw new CandidateRecordBlockedError(
        error instanceof Error ? error.message : String(error),
        candidateMigrationFingerprint(current),
      );
    }
    const next = shouldRetireUserDeferredCandidate(current, retirementCutoffMs)
      ? { ...latest, status: 'pending_review' as const, cooldownUntil: undefined, updatedAt: new Date().toISOString() }
      : latest;
    fingerprint = candidateMigrationFingerprint(next);
    return next;
  });
  return { status: 'applied', fingerprint };
}

/** Boot maintenance entry. The caller owns uid/signal; per-record failures are
 *  recorded and retried on the next boot, and progress is persisted after every
 *  record. */
export async function runCandidateRecordMigrations(userId: string, signal?: AbortSignal): Promise<void> {
  const lock = fileEditLock(recallJsonRecordPath(userId, 'candidate-locks', CANDIDATE_RECORD_MIGRATION_ID));
  await lock.runExclusive(async () => {
    const existing = await readRecallJsonRecord(userId, 'candidate-migrations', CANDIDATE_RECORD_MIGRATION_ID) as CandidateRecordMigrationJournal | undefined;
    const entries = readCandidateMigrationEntries(existing);
    const ids = await candidateIdsForMaintenance(userId);
    const idSet = new Set(ids);
    const retirementMarker = await readRecallJsonRecord(userId, 'candidate-migrations', USER_DEFER_RETIRED_MIGRATION_ID);
    const retirementCutoffMs = userDeferredRetirementCutoff(retirementMarker);
    const startedAt = existing?.startedAt || new Date().toISOString();
    let dirty = !existing;
    const counts: Record<CandidateRecordMigrationStatus, number> = { applied: 0, current: 0, failed: 0, blocked: 0, missing: 0 };

    const persist = async (completedAt?: string) => {
      const journal: CandidateRecordMigrationJournal = {
        schemaVersion: 1,
        ownerId: userId,
        id: CANDIDATE_RECORD_MIGRATION_ID,
        startedAt,
        updatedAt: new Date().toISOString(),
        ...(completedAt ? { completedAt } : {}),
        entries,
      };
      await writeRecallJsonRecord(userId, 'candidate-migrations', CANDIDATE_RECORD_MIGRATION_ID, journal);
    };

    // A failed/blocked entry whose record left the authoritative collection is resolved.
    for (const id of Object.keys(entries)) {
      if (idSet.has(id)) continue;
      const entry = entries[id];
      if (entry.status === 'failed' || entry.status === 'blocked') {
        entries[id] = { ...entry, status: 'missing', at: new Date().toISOString() };
        dirty = true;
      }
    }

    for (const id of ids) {
      if (signal?.aborted) break;
      const entry = entries[id];
      if (entry && ['applied', 'current', 'missing'].includes(entry.status)) {
        counts[entry.status] += 1;
        continue;
      }
      try {
        if (entry?.status === 'blocked') {
          const raw = await readRecallJsonRecord(userId, 'candidates', id);
          if (!raw) {
            entries[id] = { ...entry, status: 'missing', at: new Date().toISOString() };
            counts.missing += 1;
            dirty = true;
            await persist();
            continue;
          }
          if (entry.fingerprint && entry.fingerprint === candidateMigrationFingerprint(raw)) {
            counts.blocked += 1;
            continue;
          }
        }
        const result = await migrateOneCandidateRecord(userId, id, retirementCutoffMs);
        entries[id] = {
          status: result.status,
          attempts: (entry?.attempts ?? 0) + 1,
          at: new Date().toISOString(),
          ...(result.fingerprint ? { fingerprint: result.fingerprint } : {}),
        };
        counts[result.status] += 1;
      } catch (error) {
        const at = new Date().toISOString();
        if (error instanceof CandidateRecordBlockedError) {
          entries[id] = {
            status: 'blocked',
            attempts: (entry?.attempts ?? 0) + 1,
            at,
            fingerprint: error.fingerprint,
            error: error.message.slice(0, 1_000),
          };
          counts.blocked += 1;
        } else if (error instanceof ContentContractError) {
          const raw = await readRecallJsonRecord(userId, 'candidates', id).catch(() => undefined);
          entries[id] = {
            status: 'blocked',
            attempts: (entry?.attempts ?? 0) + 1,
            at,
            ...(raw ? { fingerprint: candidateMigrationFingerprint(raw) } : {}),
            error: error.message,
          };
          counts.blocked += 1;
        } else {
          entries[id] = {
            status: 'failed',
            attempts: (entry?.attempts ?? 0) + 1,
            at,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 1_000),
          };
          counts.failed += 1;
          log.warn('candidate boot migration failed for one record', { candidateId: id, error: (error as Error).message });
        }
      }
      dirty = true;
      await persist();
    }

    const hasRetryable = Object.values(entries).some((entry) => entry.status === 'failed');
    if (dirty) await persist(hasRetryable ? undefined : new Date().toISOString());
    log.info('candidate record maintenance complete', { ...counts, aborted: signal?.aborted === true });
  });
}

export async function readRecallCandidate(userId: string, candidateId: string): Promise<RecallCandidateRecord> {
  const record = await readRecallJsonRecord(userId, 'candidates', candidateId);
  if (!record) throw recallCandidateError('recall_candidate_not_found', 'recall candidate not found');
  return asCandidate(record);
}

/** 内层历史/测试写入入口。生产候选必须经 submitCognitionCandidate
 *  或已收口的专用生产者；新调用必须在 legacy-asset-contract 守卫中登记。 */
export async function saveRecallCandidate(userId: string, input: SaveRecallCandidateInput,
  options: { signal?: AbortSignal; isCurrent?: () => boolean } = {}): Promise<RecallCandidateRecord> {
  options.signal?.throwIfAborted();
  const learningGuard=await prepareCandidateLearningGuard(userId,input,true);
  const kstar = isKstarCognitionSource(input) || input.admittedKstarCrystallization !== undefined;
  if (kstar && (!input.kstarProvenance || input.captureProvenance || input.humanInstructionProvenance
    || input.inspectionProvenance))
    throw new Error('KSTAR source requires its single owning formation proof');
  if (input.manual === true) throw new Error('retired candidate producer cannot create a nightly suggestion');
  if (input.humanInstructionProvenance) await verifyHumanInstructionCandidate(userId, input, { newWrite: true });
  else if (input.kstarProvenance) await verifyKstarFormationCandidate(userId, input, { newWrite: true });
  else if (input.inspectionProvenance) verifyInspectionProvenance(userId, input.inspectionProvenance, input.captureKey);
  else if (input.captureProvenance?.pipeline === 'conversation_turn') {
    const turn = await verifyTurnCandidateSource(userId, input, { purpose: 'new_write' });
    const incoming = options.isCurrent;
    options = { ...options, isCurrent: () => {
      if (incoming?.() === false) throw new CaptureFormationSourceUnavailableError();
      return turn.assertCurrent();
    } };
  } else await verifyCaptureProvenanceForWrite(userId, input.captureProvenance, normalizeCognitionSourceRefsForWrite(input.sourceRefs));
  // 更新型候选的类型必须取自目标资产；否则确认闸门会永久拒绝。
  const alignedType = await alignUpdateCandidateType(userId, {
    suggestedType: requireAssetType(input.suggestedType),
    suggestedAction: requireCandidateAction(input.suggestedAction),
    targetAssetId: input.targetAssetId,
  });
  const alignedInput = alignedType === input.suggestedType ? input : { ...input, suggestedType: alignedType };
  // 机器生成的正文先经 candidate-statement-gate 规范化。
  // 模型调用必须在文件锁外，避免阻塞候选池写入。
  const gatedJudgment = await gateCandidateStatement(userId, {
    judgment: alignedInput.judgment,
    suggestedType: alignedType,
// Verified KSTAR proof admits a draft, never model rewrite fees. This
    // exemption belongs here, independent of caller-supplied rawStatement.
    skip: Boolean(alignedInput.kstarProvenance) || alignedInput.rawStatement === true || alignedInput.proposalTarget === 'ontology',
  });
  const gatedInput = gatedJudgment === alignedInput.judgment ? alignedInput : { ...alignedInput, judgment: gatedJudgment,
    ...(alignedInput.ontologyFormation ? { ontologyFormation: { ...alignedInput.ontologyFormation,
      blockedReasons: [...new Set([...alignedInput.ontologyFormation.blockedReasons, 'candidate_edited_requires_ontology_review'])] } } : {}) };
  const lockPath = recallJsonRecordPath(userId, 'candidate-locks', 'save');
  const save = async () => { await learningGuard.assertCurrent(); return fileEditLock(lockPath).runExclusive(async () => { await learningGuard.assertCurrent(); return saveRecallCandidateUnlocked(userId,
    gatedInput.kstarProvenance ? { ...gatedInput, crystallizationGate: { level: 'confirm', domain: gatedInput.crystallizationGate?.domain || (gatedInput.proposalTarget === 'skill' ? 'skill' : 'ontology'),
      reason: 'KSTAR draft requires user confirmation', decidedAt: new Date().toISOString() } } : gatedInput, options); }); };
  const saved = await (gatedInput.kstarProvenance
    ? withKstarFormationSourceLocks(userId, gatedInput.kstarProvenance, save)
    : gatedInput.captureProvenance?.pipeline === 'conversation_turn' && gatedInput.captureProvenance.sourceOrigin
      ? withCognitionTransition(userId, () => withRecallAutoApprovalLock(userId, () =>
        withConversationSourceConsistency(userId, [gatedInput.captureProvenance!.sourceOrigin!.conversationId], save)))
      : withCognitionTransition(userId, save));
  // Outside source/save owners: receipt recovery re-enters those owners in
  // read-only mode. A failed reconciliation cannot change candidate delivery.
  if (gatedInput.kstarProvenance) {
    await import('../kstar/formation-consumer').then(m => m.reconcileAcceptedFormationReferences(userId, gatedInput.kstarProvenance!.requirementId, gatedInput.kstarProvenance!.episodeIds))
      .catch(() => { log.warn('KSTAR formation receipt consumer deferred', { candidateId: saved.id }); });
  }
  return saved;
}

function normalizeAffiliationSuggestion(value: unknown): RecallAffiliationSuggestion | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.suggested !== 'general' && row.suggested !== 'space') return undefined;
  if (typeof row.reason !== 'string' || !row.reason.trim() || row.reason.length > 300) return undefined;
  return { suggested: row.suggested, reason: row.reason.trim() };
}

async function saveRecallCandidateUnlocked(userId: string, input: SaveRecallCandidateInput,
  options: { signal?: AbortSignal; isCurrent?: () => boolean } = {}): Promise<RecallCandidateRecord> {
  options.signal?.throwIfAborted();
  if (input.proposalTarget !== undefined && !['cognition', 'ontology', 'joint', 'skill'].includes(input.proposalTarget)) throw new Error('invalid formation target');
  if (input.formationProposalId !== undefined && (!safeId(input.formationProposalId) || input.formationProposalId.length > 160)) throw new Error('invalid formation identity');
  if (input.proposalTarget === 'joint' && !input.ontologyFormation) throw new Error('joint suggestion requires ontology changes');
  if (input.proposalTarget === 'ontology' && (!input.ontologyFormation || (!input.ontologyFormation.actions.length && !input.ontologyFormation.blockedReasons.length) || input.targetAssetId
    || input.targetVersionUsed || input.ontologyFormation.refs.some(ref => ref.sharedBody))) throw new Error('invalid ontology-only suggestion');
  const judgment = boundedCandidateStatement(input.judgment);
  // value 缺省取 judgment 全文，因此两者使用相同的长度上限。
  const value = boundedText(input.value, 'value', RECALL_TEXT_LIMITS.value, false, true);
  const evidenceSummary = boundedText(input.evidenceSummary, 'evidence summary', RECALL_TEXT_LIMITS.evidenceSummary);
  const summary = boundedText(input.summary, 'summary', RECALL_TEXT_LIMITS.summary) || fallbackCandidateTitle(judgment);
  const uncertainty = boundedText(input.uncertainty, 'uncertainty', RECALL_TEXT_LIMITS.uncertainty);
  const suggestedScope = boundedText(input.suggestedScope, 'suggested scope', RECALL_TEXT_LIMITS.scope) || '';
  const scopePolicy = normalizeAbilityAssetScopePolicy(input.scopePolicy);
  const sourceRefs = normalizeCognitionSourceRefsForWrite(input.sourceRefs);
  const evidenceRefs = normalizeCognitionSourceRefsForWrite(input.evidenceRefs || input.sourceRefs);
  const contentCategory = input.contentCategory === undefined ? undefined : requireContentCategory(input.contentCategory);
  const suggestedType = requireAssetType(input.suggestedType);
  const humanInstructionProvenance = input.humanInstructionProvenance
    ? await verifyHumanInstructionCandidate(userId, input, { newWrite: true }) : undefined;
  const kstarProvenance = input.kstarProvenance
    ? await verifyKstarFormationCandidate(userId, input, { newWrite: true }) : undefined;
  const turnSource = !kstarProvenance && !humanInstructionProvenance && !input.inspectionProvenance
    && input.captureProvenance?.pipeline === 'conversation_turn'
    ? await verifyTurnCandidateSource(userId, input, { purpose: 'new_write' }) : undefined;
  const captureProvenance = kstarProvenance || humanInstructionProvenance || input.inspectionProvenance ? undefined
    : turnSource?.provenance || await verifyCaptureProvenanceForWrite(userId, input.captureProvenance, sourceRefs);
  if (turnSource) {
    const incoming = options.isCurrent;
    options = { ...options, isCurrent: () => {
      if (incoming?.() === false) throw new CaptureFormationSourceUnavailableError();
      return turnSource.assertCurrent();
    } };
  }
  options.isCurrent?.();
  const hasExplicitValue = Object.prototype.hasOwnProperty.call(input, 'value');
  const hasExplicitAction = Object.prototype.hasOwnProperty.call(input, 'suggestedAction');
  const suggestedAction = requireCandidateAction(input.suggestedAction);
  const risk = requireCandidateRisk(input.risk);
  const learningSignal = normalizeLearningSignal(input.learningSignal);
  const learningProvenance = normalizeLearningProvenance(input.learningProvenance);
  const affiliationSuggestion = normalizeAffiliationSuggestion(input.affiliationSuggestion);
  assertNotForbiddenToPersist([
    judgment,
    value,
    evidenceSummary,
    summary,
    uncertainty,
    JSON.stringify(sourceRefs),
    JSON.stringify(evidenceRefs),
    learningSignal ? JSON.stringify(learningSignal) : undefined,
    learningProvenance ? JSON.stringify(learningProvenance) : undefined,
    captureProvenance ? JSON.stringify(captureProvenance) : undefined,
    kstarProvenance ? JSON.stringify(kstarProvenance) : undefined,
    input.formationComparison ? JSON.stringify(input.formationComparison) : undefined,
  ]);
  const captureKey = input.captureKey === undefined
    ? undefined
    : boundedText(input.captureKey, 'capture key', 160, true);
  const persistedOrigin = input.admittedKstarCrystallization || kstarProvenance ? 'kstar' as const : humanInstructionProvenance ? 'human_instruction' as const : 'capture' as const;
  if (captureKey && !safeId(captureKey)) throw new Error('invalid capture key');
  if (humanInstructionProvenance && (!captureKey || candidateIdForCaptureKey(captureKey) !== humanInstructionProvenance.candidateId)) throw new Error('human creation candidate identity mismatch');
  // One pool snapshot serves the captureKey resume, fingerprint dedupe and the
  // purge-suppression lookup; this path holds the save lock and writes nothing
  // to the pool before those reads.
  // kstarProvenance was reverified by its original source owner above. Never
  // consume a caller-supplied sourceContract or infer legacy rights by absence.
  const sourceContract = kstarProvenance
    ? normalizeAutomaticLearningSourceContract({ version: 1, originRequired: true, sourceOrigin: kstarProvenance.sourceOrigin }) : undefined;
  const kstarBinding: RecallCaptureReceiptBinding | undefined = kstarProvenance ? {
    sourceRevision: kstarProvenance.sourceRevision!, payloadDigest: kstarFormationPayloadDigest(input),
    kstarProvenance: structuredClone(kstarProvenance),
    ...(sourceContract ? { sourceContract } : {}),
  } : turnSource ? { sourceRevision: turnSource.sourceRevision,
    payloadDigest: formationCandidatePayloadDigest(input, turnSource.sourceContract, turnSource.provenance),
    sourceContract: turnSource.sourceContract, captureProvenance: structuredClone(turnSource.provenance) } : undefined;
  const receiptFields = (candidate?: RecallCandidateRecord) => captureKey && kstarBinding ? {
    captureReceiptKeys: [...new Set([...(candidate?.captureReceiptKeys || []), captureKey])],
    captureReceiptBindings: { ...(candidate?.captureReceiptBindings || {}), [captureKey]: kstarBinding },
  } : {};
  const completeReceipt = async (candidate: RecallCandidateRecord): Promise<RecallCandidateRecord> => {
    let saved = candidate;
    if (kstarBinding && captureKey && !candidate.contentPurgedAt && !candidate.captureReceiptBindings?.[captureKey]) {
      saved = asCandidate(await updateRecallJsonRecord(userId, 'candidates', candidate.id, current => {
        if (!current) throw new Error('KSTAR receipt candidate disappeared');
        return { ...current, ...receiptFields(asCandidate(current)) };
      }, options));
    }
    options.isCurrent?.();
    if (captureProvenance || kstarBinding) await recordCaptureCandidateReceipt(userId, captureKey, saved.id, kstarBinding, options, kstarBinding ? input : undefined);
    options.isCurrent?.();
    return saved;
  };
  const knownCandidates = await listRecallCandidates(userId);
  if (captureKey) {
    const captured = knownCandidates.find((candidate) => candidate.captureKey === captureKey
      || Array.isArray(candidate.captureReceiptKeys) && candidate.captureReceiptKeys.includes(captureKey));
    const recovered = captured || ((captureProvenance || kstarBinding) ? await findCaptureCandidateReceipt(userId, captureKey) : undefined);
    if (recovered) {
      if (kstarBinding) {
        const candidateBinding = recovered.captureReceiptBindings?.[captureKey];
        const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(captureKey));
        const matches = (value: unknown): boolean => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
          return isDeepStrictEqual(normalizeRecallCaptureReceiptBinding(value), kstarBinding);
        };
        if (!matches(candidateBinding || receipt)) throw new Error('KSTAR proposal source/payload contract conflict');
        if (!receipt?.sourcePayload
          || (receipt.sourcePayload as SaveRecallCandidateInput).proposalTarget !== input.proposalTarget
          || captureReceiptPayloadDigest(captureReceiptSourcePayload(receipt.sourcePayload), kstarBinding) !== kstarBinding.payloadDigest)
          throw new Error('proposal original source payload conflict');
        // A new-contract exact replay cannot repair stripped/missing original
        // metadata by copying today's candidate. Historical receipt shape stays
        // readable; field absence never establishes legacy approval authority.
        if (kstarBinding.sourceContract && (!matches(candidateBinding) || !matches(receipt)
          || receipt!.ownerId !== userId || receipt!.captureKey !== captureKey || receipt!.candidateId !== recovered.id))
          throw new Error('KSTAR proposal paired source contract conflict');
      }
      return completeReceipt(recovered);
    }
  }

  // Exact receipt recovery preserves the saved draft (including user edits
  // and a stale plan awaiting explicit recheck). Only a genuinely fresh
  // proposal must reduce its actions against today's ontology and source
  // scope. This decision uses actual receipts, never a caller replay hint.
  if (kstarProvenance) await verifyFreshKstarFormationPlan(userId, input, kstarProvenance);

  const now = new Date().toISOString();
  // value 缺省取正文 judgment，不把标题 summary 拼入资产正文。
  // promote 会去掉与 judgment 重复的 value，调用方无需存两份正文。
  const resolvedValue = hasExplicitValue ? (value || '') : judgment;
  const expiresAt = requireIsoTimestamp(input.expiresAt, 'candidate expiry', new Date(Date.parse(now) + DEFAULT_CANDIDATE_TTL_MS).toISOString());
  const taskRunId = input.taskRunId === undefined ? undefined : boundedText(input.taskRunId, 'task run id', 160, true);
  if (taskRunId && !safeId(taskRunId)) throw new Error('invalid task run id');
  const targetAssetId = input.targetAssetId === undefined ? undefined : boundedText(input.targetAssetId, 'target asset id', 160, true);
  if (targetAssetId && !safeId(targetAssetId)) throw new Error('invalid target asset id');
  const targetVersionUsed = input.targetVersionUsed === undefined ? undefined : boundedText(input.targetVersionUsed, 'target version used', 16, true);
  const parsedComparison = input.formationComparison
    ? formationComparisonSchema.parse(Object.fromEntries(Object.entries(input.formationComparison).filter(([key]) => key !== 'coverage'))) : undefined;
  if (parsedComparison?.relatedAssets && (parsedComparison.relatedAssets.length < 2 || parsedComparison.relatedAssets.length > 6))
    throw new Error('related asset group requires two to six reviewed targets');
  const formationComparison = parsedComparison ? { ...parsedComparison, coverage: input.formationComparison!.coverage,
    ...(parsedComparison.relatedAssets ? { relatedAssets: parsedComparison.relatedAssets.map(({ assetId, version }) => ({ assetId, version })) } : {}) } : undefined;
  // 提取阶段保留规则候选的适用/禁止范围，使用与资产相同的规范化和敏感内容校验。
  const candidateBoundaries = readAbilityAssetSemantics({
    ...(input.applicableWhen ? { applicableWhen: input.applicableWhen } : {}),
    ...(input.forbiddenWhen ? { forbiddenWhen: input.forbiddenWhen } : {}),
  });
  assertNotForbiddenToPersist([
    ...(candidateBoundaries.applicableWhen || []),
    ...(candidateBoundaries.forbiddenWhen || []),
  ]);
  const candidateDraft = {
    judgment, value: resolvedValue, suggestedType, suggestedScope, suggestedAction, targetAssetId,
    ...(input.proposalTarget ? { proposalTarget: input.proposalTarget } : {}),
    ...(input.ontologyFormation ? { ontologyFormation: input.ontologyFormation } : {}),
    ...(input.spaceId && safeId(input.spaceId) ? { spaceId: input.spaceId } : {}),
    ...(input.affiliationSpaceId && safeId(input.affiliationSpaceId) ? { affiliationSpaceId: input.affiliationSpaceId } : {}),
    ...(affiliationSuggestion ? { affiliationSuggestion } : {}),
    ...(scopePolicy ? { scopePolicy } : {}),
  };
  const reviewReady = input.forceWeakObservation !== true
    && Boolean(resolvedValue)
    && hasReviewableCandidateEvidence({ origin: persistedOrigin, sourceRefs, evidenceRefs })
    && Boolean(suggestedScope) && (hasExplicitAction || !hasExplicitValue)
    && (!candidateActionNeedsTarget(suggestedAction) || Boolean(targetAssetId));
  const existing = knownCandidates.find((candidate) => {
    if (humanInstructionProvenance) return false; // Only its exact captureKey may resume a reviewed human creation.
    // Retired manual/teaching waits must not absorb a freshly completed nightly suggestion.
    if (captureProvenance && !isTerminalCandidate(candidate.status)
      && (candidate.origin !== 'capture' || candidate.captureProvenance?.captureId !== captureProvenance.captureId)) return false;
    if (fingerprint(candidate) !== fingerprint(candidateDraft)) return false;
    const hasNewEvidence = hasNewSourceRefs(candidate.evidenceRefs, evidenceRefs);
    const riskIncreased = maxCandidateRisk(candidate.risk, risk) !== candidate.risk;
    if (isSuppressedTerminalCandidate(candidate.status)) return !hasNewEvidence && !riskIncreased;
    if (['confirmed', 'integrated'].includes(candidate.status)) return !riskIncreased;
    return true;
  });
  options.signal?.throwIfAborted();
  if (existing) {
    //资产写入路径相同内容命中既有候选（追加依据而非新增近义资产）：夜间统计记账。
    void bumpRecallCaptureStats(userId, { duplicatesSuppressed: 1 }).catch(() => {
      // 统计失败不影响候选合并主流程。
    });
    // Extraction may recognize an already saved idea, but it cannot append
    // evidence to its formal asset or rewrite the committed candidate proof.
    if (['confirmed', 'integrated'].includes(existing.status)) {
      return completeReceipt(await readRecallCandidate(userId, existing.id));
    }
    options.signal?.throwIfAborted();
    const merged = await updateRecallJsonRecord(userId, 'candidates', existing.id, (current) => {
      if (!current) return existing;
      const candidate = asCandidate(current);
      if (['confirmed', 'integrated'].includes(candidate.status)) return candidate;
      const hasNewEvidence = hasNewSourceRefs(candidate.evidenceRefs, evidenceRefs);
      const riskIncreased = maxCandidateRisk(candidate.risk, risk) !== candidate.risk;
      const shouldReopen = (hasNewEvidence || riskIncreased) && (
        candidate.status === 'observed'
        || candidate.status === 'weak_observation'
        || candidate.status === 'deferred'
        || candidate.status === 'failed'
      );
      return {
        ...candidate,
        ...receiptFields(candidate),
        ...(captureProvenance && captureKey ? { captureReceiptKeys: [...new Set([...(candidate.captureReceiptKeys || []), captureKey])] } : {}),
        sourceRefs: mergeSourceRefs(candidate.sourceRefs, sourceRefs),
        evidenceRefs: mergeSourceRefs(candidate.evidenceRefs, evidenceRefs),
        risk: maxCandidateRisk(candidate.risk, risk),
        ...(captureProvenance ? { captureProvenance } : {}),
        ...(input.ontologyFormation ? { ontologyFormation: normalizeOntologyFormationPlan(userId, candidate.id, bindOntologyFormationPlan(candidate.id, input.ontologyFormation)) } : {}),
        ...(candidateBoundaries.applicableWhen !== undefined
          ? { applicableWhen: candidateBoundaries.applicableWhen }
          : {}),
        ...(candidateBoundaries.forbiddenWhen !== undefined
          ? { forbiddenWhen: candidateBoundaries.forbiddenWhen }
          : {}),
        ...(shouldReopen ? {
          status: reviewReady ? 'pending_review' : 'weak_observation',
          cooldownUntil: undefined,
          failureCode: undefined,
          failureMessage: undefined,
          failedAt: undefined,
        } : {}),
        updatedAt: now,
      };
    }, options);
    return completeReceipt(await readRecallCandidate(userId, existing.id));
  }
  // Purge clears candidate judgment, so fingerprint dedupe cannot see the old
  // confirmed row. Match the asset tombstone hash and keep returning that
  // identity instead of resurrecting a pending_review for the same text.
  if (!humanInstructionProvenance) {
    const suppressed = await findConfirmedCandidateSuppressedByPurge(userId, judgment, knownCandidates);
    if (suppressed) {
      void bumpRecallCaptureStats(userId, { duplicatesSuppressed: 1 }).catch(() => {
        // 统计失败不影响清除后同文压制。
      });
      return completeReceipt(suppressed);
    }
  }
  const recordId = captureKey ? candidateIdForCaptureKey(captureKey) : `cand-${genId12()}`;
  const record: RecallCandidateRecord = {
    schemaVersion: 1,
    contentFormatVersion: 1,
    taxonomyVersion: 2,
    ownerId: userId,
    id: recordId,
    ...(input.proposalTarget ? { proposalTarget: input.proposalTarget } : {}),
    ...(input.formationProposalId ? { formationProposalId: input.formationProposalId } : {}),
    status: reviewReady ? 'pending_review' : 'weak_observation',
    judgment,
    value: resolvedValue,
    summary,
    ...(evidenceSummary ? { evidenceSummary } : {}),
    ...(uncertainty ? { uncertainty } : {}),
    ...(contentCategory !== undefined ? { contentCategory } : {}),
    suggestedType,
    suggestedScope,
    sourceRefs,
    evidenceRefs,
    suggestedAction,
    risk,
    ...(candidateBoundaries.applicableWhen ? { applicableWhen: candidateBoundaries.applicableWhen } : {}),
    ...(candidateBoundaries.forbiddenWhen ? { forbiddenWhen: candidateBoundaries.forbiddenWhen } : {}),
    ...(learningSignal ? { learningSignal } : {}),
    ...(learningProvenance ? { learningProvenance } : {}),
    ...(captureKey ? { captureKey } : {}),
    ...receiptFields(),
    ...(captureProvenance ? { captureProvenance } : {}),
    ...(kstarProvenance ? { kstarProvenance } : {}),
    ...(humanInstructionProvenance ? { humanInstructionProvenance } : {}),
    ...(input.inspectionProvenance ? { inspectionProvenance: input.inspectionProvenance } : {}),
    // 写入侧显式落 origin：新记录落盘即带统一
    // 来源标记，读时推导只服务旧记录；与推导规则同源（provenance > 前缀 >
    // 教学引用 > capture），两处规则由 deriveCandidateOrigin 单点维护。
    ...(persistedOrigin ? { origin: persistedOrigin } : {}),
    ...(input.spaceId && safeId(input.spaceId) ? { spaceId: input.spaceId } : {}),
    ...(input.affiliationSpaceId && safeId(input.affiliationSpaceId) ? { affiliationSpaceId: input.affiliationSpaceId } : {}),
    ...(affiliationSuggestion ? { affiliationSuggestion } : {}),
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(input.admittedKstarCrystallization || kstarProvenance ? { kstarAdmitted: true as const } : {}),
    ...(input.crystallizationGate ? { crystallizationGate: input.crystallizationGate } : {}),
    ...(taskRunId ? { taskRunId } : {}),
    ...(targetAssetId ? { targetAssetId } : {}),
    ...(targetVersionUsed ? { targetVersionUsed } : {}),
    ...(formationComparison ? { formationComparison } : {}),
    expiresAt,
    createdAt: now,
    updatedAt: now,
  };
  if (input.ontologyFormation) record.ontologyFormation = normalizeOntologyFormationPlan(userId, record.id, bindOntologyFormationPlan(record.id, input.ontologyFormation));
  if (captureKey) {
    return completeReceipt(asCandidate(await updateRecallJsonRecord(
      userId,
      'candidates',
      record.id,
      (current) => current || record,
      options,
    )));
  }
  await writeRecallJsonRecord(userId, 'candidates', record.id, record, options);
  return completeReceipt(await readRecallCandidate(userId, record.id));
}

/**
 * 更新候选时**新加进来的**证据引用必须能在来源目录里查到。
 *
 * 为什么必须在服务端拦：`normalizeCognitionSourceRef` 只校验形状（kind 在白名单、
 * id 过 safeId 的格式检查），`isCognitionSourceEnabled` 在查不到控制记录时默认
 * 放行——两者都不回答"这个来源真的存在吗"。而证据非空正是 reviewReady 与
 * `candidate-capabilities` 里 canPromote 的判据，于是编造一条 ref 就能把只读
 * 候选变成可晋升，并作为正式资产的证据链落库。渲染层已改成只读+可删（无法再
 * 手敲 id），但 `recall.candidates.update` 这个 IPC 通道对任何调用方都开着，
 * 所以真正的闸必须在这里。
 *
 * 只校验**新增**的：已在候选上的引用原样放行。旧记录可能指向已被删除的来源，
 * 那是既成事实，重新校验会让一批历史候选突然存不下去——那是数据迁移问题，
 * 不该由一次编辑来触发。
 */
async function assertResolvableNewSourceRefs(
  userId: string,
  current: RecallCandidateRecord,
  nextRefs: readonly CognitionSourceRef[],
): Promise<void> {
  const known = new Set([...(current.evidenceRefs || []), ...(current.sourceRefs || [])]
    .map((ref) => cognitionSourceRefKey(ref)));
  const added = nextRefs.filter((ref) => !known.has(cognitionSourceRefKey(ref)));
  if (!added.length) return;
  // 按 kind + id **精确**判定，不走列表窗口：`listCognitionSources` 的 limit 上限
  // 是 100 且在 adapter 内部截断，拿它当存在性判据会让来源超过 100 时合法的
  // 第 101 条被判成"不存在"——那是把展示分页伪装成真实性结论。
  const { cognitionExistingSourceIds } = await import('./source-catalog');
  // 按 kind 归并后再查：一个 kind 只枚举一次底层来源。逐条查会让新增 N 条
  // 同类引用时全量扫 N 遍。
  const byKind = new Map<CognitionSourceType, string[]>();
  for (const ref of added) {
    const kind = ref.kind as CognitionSourceType;
    byKind.set(kind, [...(byKind.get(kind) || []), ref.id]);
  }
  const existing = new Map<CognitionSourceType, Set<string>>();
  await Promise.all([...byKind].map(async ([kind, ids]) => {
    existing.set(kind, await cognitionExistingSourceIds(userId, kind, ids));
  }));
  const unknown = added.filter((ref) => !existing.get(ref.kind as CognitionSourceType)?.has(ref.id));
  if (unknown.length) {
    throw recallCandidateError(
      'recall_candidate_unknown_source',
      `evidence reference is not a known cognition source: ${unknown.map((ref) => `${ref.kind}:${ref.id}`).join(', ')}`,
    );
  }
}

/** Partial ontology commits must finish through their existing handoff. */
function assertCandidateNotInOntologyHandoff(candidate: RecallCandidateRecord): void {
  if (candidate.ontologyHandoff?.status === 'in_progress') {
    throw recallCandidateError('recall_candidate_handoff_incomplete',
      'candidate has an incomplete ontology handoff; continue ontology review before another decision');
  }
}

/** Find the existing confirmation even if a process stopped before saving its ID. */
async function readCandidateConfirmationDecision(userId: string, candidate: RecallCandidateRecord): Promise<ReviewDecision | undefined> {
  const targetRef = `recall_candidate:${candidate.id}`;
  if (candidate.reviewDecisionId) return readReviewDecision(userId, targetRef, candidate.reviewDecisionId);
  const key = confirmationIdempotencyKey(candidate);
  const matches = (await listReviewDecisions(userId, targetRef)).filter(entry =>
    entry.idempotency_key === key || entry.idempotency_key === `automatic-${key}`);
  // A system commit can precede the final candidate write. Protect that handoff
  // from edits/rejections even when its decision ID was not stored yet.
  for (const decision of matches) {
    if (await readAppliedHandoffAsset(userId, candidate, decision.decision_id)) return decision;
  }
  return matches.find(entry => entry.asset_id || entry.outcome === 'asset_created') || matches[0];
}

/** Once content was committed, only confirmation recovery can close this review. */
async function assertCandidateHasNoAppliedHandoff(userId: string, candidate: RecallCandidateRecord): Promise<void> {
  const decision = await readCandidateConfirmationDecision(userId, candidate);
  if (decision && await readAppliedHandoffAsset(userId, candidate, decision.decision_id)) {
    throw recallCandidateError('recall_candidate_handoff_incomplete',
      'candidate has an incomplete asset handoff; retry confirmation before another decision');
  }
}

export async function updateRecallCandidate(userId: string, candidateId: string, input: SaveRecallCandidateInput): Promise<RecallCandidateRecord> {
  const judgment = boundedCandidateStatement(input.judgment);
  // value 缺省取 judgment 全文，因此两者使用相同的长度上限。
  const value = boundedText(input.value, 'value', RECALL_TEXT_LIMITS.value, false, true);
  const summary = boundedText(input.summary, 'summary', RECALL_TEXT_LIMITS.summary) || fallbackCandidateTitle(judgment);
  const uncertainty = boundedText(input.uncertainty, 'uncertainty', RECALL_TEXT_LIMITS.uncertainty);
  const suggestedScope = boundedText(input.suggestedScope, 'suggested scope', RECALL_TEXT_LIMITS.scope) || '';
  const contentCategory = input.contentCategory === undefined ? undefined : requireContentCategory(input.contentCategory);
  let suggestedType = requireAssetType(input.suggestedType);
  const sourceRefs = normalizeCognitionSourceRefsForWrite(input.sourceRefs);
  const evidenceRefs = normalizeCognitionSourceRefsForWrite(input.evidenceRefs || input.sourceRefs);
  const currentCandidate = await readRecallCandidate(userId, candidateId);
  const evidenceSummary = input.evidenceSummary === undefined
    ? currentCandidate.evidenceSummary
    : boundedText(input.evidenceSummary, 'evidence summary', RECALL_TEXT_LIMITS.evidenceSummary);
  const scopePolicy = input.scopePolicy === undefined
    ? currentCandidate.scopePolicy
    : normalizeAbilityAssetScopePolicy(input.scopePolicy);
  await assertResolvableNewSourceRefs(userId, currentCandidate, [...sourceRefs, ...evidenceRefs]);
  const affiliationProvided = Object.prototype.hasOwnProperty.call(input, 'affiliationSpaceId');
  const affiliationSpaceId: string | null | undefined = input.affiliationSpaceId === undefined ? undefined
    : input.affiliationSpaceId === null ? null
      : (() => {
          if (typeof input.affiliationSpaceId !== 'string' || !safeId(input.affiliationSpaceId))
            throw new Error('invalid candidate affiliation space');
          if (!currentCandidate.spaceId || input.affiliationSpaceId !== currentCandidate.spaceId)
            throw new Error('candidate affiliation must match its source space');
          return input.affiliationSpaceId;
        })();
  const suggestedAction = input.suggestedAction === undefined
    ? currentCandidate.suggestedAction
    : requireCandidateAction(input.suggestedAction);
  const risk = input.risk === undefined ? currentCandidate.risk : requireCandidateRisk(input.risk);
  const learningSignal = normalizeLearningSignal(input.learningSignal);
  const learningProvenance = normalizeLearningProvenance(input.learningProvenance);
  const affiliationSuggestion = normalizeAffiliationSuggestion(input.affiliationSuggestion);
  const candidateBoundaries = readAbilityAssetSemantics({
    ...(input.applicableWhen !== undefined ? { applicableWhen: input.applicableWhen } : {}),
    ...(input.forbiddenWhen !== undefined ? { forbiddenWhen: input.forbiddenWhen } : {}),
  });
  assertNotForbiddenToPersist([
    judgment,
    value,
    evidenceSummary,
    summary,
    uncertainty,
    JSON.stringify(sourceRefs),
    JSON.stringify(evidenceRefs),
    learningSignal ? JSON.stringify(learningSignal) : undefined,
    learningProvenance ? JSON.stringify(learningProvenance) : undefined,
    ...(candidateBoundaries.applicableWhen || []),
    ...(candidateBoundaries.forbiddenWhen || []),
  ]);
  const duplicates = await listRecallCandidates(userId);
  const hasExplicitValue = Object.prototype.hasOwnProperty.call(input, 'value');
  const resolvedValue = hasExplicitValue ? (value || '') : (currentCandidate.value && currentCandidate.value !== currentCandidate.judgment ? currentCandidate.value : judgment);
  const expiresAt = input.expiresAt === undefined
    ? currentCandidate.expiresAt
    : requireIsoTimestamp(input.expiresAt, 'candidate expiry');
  const taskRunId = input.taskRunId === undefined
    ? currentCandidate.taskRunId
    : boundedText(input.taskRunId, 'task run id', 160, true);
  if (taskRunId && !safeId(taskRunId)) throw new Error('invalid task run id');
  const targetAssetId = input.targetAssetId === undefined
    ? currentCandidate.targetAssetId
    : boundedText(input.targetAssetId, 'target asset id', 160, true);
  if (currentCandidate.proposalTarget === 'ontology' && (targetAssetId || suggestedAction !== 'create' || suggestedType !== 'cognition'))
    throw new Error('ontology-only edits cannot target cognition assets');
  if (targetAssetId && !safeId(targetAssetId)) throw new Error('invalid target asset id');
  suggestedType = await alignUpdateCandidateType(userId, { suggestedType, suggestedAction, targetAssetId });
  const nextFingerprint = fingerprint({
    judgment, value: resolvedValue, suggestedType, suggestedScope, suggestedAction, targetAssetId,
    spaceId: currentCandidate.spaceId,
    proposalTarget: currentCandidate.proposalTarget,
    ontologyFormation: currentCandidate.ontologyFormation,
    ...(scopePolicy ? { scopePolicy } : {}),
  });
  if (duplicates.some((candidate) => candidate.id !== candidateId
    && !(currentCandidate.proposalTarget === 'ontology' && isTerminalCandidate(candidate.status))
    && fingerprint(candidate) === nextFingerprint)) {
    throw recallCandidateError('recall_candidate_duplicate', 'duplicate recall candidate');
  }
  // 两家目标的本体/SKILL 提案由各自形成计划校验，不再套旧资产分类闸门。
  // 旧资产候选仍保留原判据，直到旧确认路径整体删除。
  let promotionEligible = true;
  if (currentCandidate.proposalTarget !== 'ontology' && currentCandidate.proposalTarget !== 'skill') {
    const editedForConflicts: RecallCandidateRecord = {
      ...currentCandidate, judgment, suggestedType, status: currentCandidate.status,
    };
    const conflictScan = recallCandidateConflictingTypes([
      editedForConflicts,
      ...duplicates.filter((candidate) => candidate.id !== candidateId),
    ]);
    promotionEligible = validatePromotionByAssetType({
      judgment,
      value: resolvedValue,
      ...(summary ? { summary } : {}),
      suggestedType,
      suggestedScope,
      suggestedAction,
      ...(candidateBoundaries.applicableWhen ? { applicableWhen: candidateBoundaries.applicableWhen } : {}),
      ...(candidateBoundaries.forbiddenWhen ? { forbiddenWhen: candidateBoundaries.forbiddenWhen } : {}),
      ...(conflictScan.get(candidateId)?.length ? { conflictingTypes: conflictScan.get(candidateId)! } : {}),
    }, { actor: 'user' }).ok;
  }
  const updated = await updateRecallJsonRecord(userId, 'candidates', candidateId, async (raw) => {
    if (!raw) throw new Error('recall candidate not found');
    const current = asCandidate(raw);
    if (isTerminalCandidate(current.status)) {
      throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'recall candidate is terminal', current.status);
    }
    assertCandidateNotInOntologyHandoff(current);
    await assertCandidateHasNoAppliedHandoff(userId, current);
    // 字段齐全且编辑后的内容通过正式资产准入门槛，才允许迁到 pending_review。
    const reviewReady = Boolean(resolvedValue) && hasReviewableCandidateEvidence({ origin: current.origin, sourceRefs, evidenceRefs })
      && Boolean(suggestedScope) && (!candidateActionNeedsTarget(suggestedAction) || Boolean(targetAssetId))
      && promotionEligible;
    const now = new Date().toISOString();
    const ontologyChanged = current.ontologyFormation && (current.judgment !== judgment || current.value !== resolvedValue
      || current.suggestedType !== suggestedType || current.suggestedScope !== suggestedScope
      || current.suggestedAction !== suggestedAction || current.targetAssetId !== targetAssetId
      || !isDeepStrictEqual(current.sourceRefs, sourceRefs) || !isDeepStrictEqual(current.evidenceRefs, evidenceRefs)
      || !isDeepStrictEqual(current.scopePolicy, scopePolicy)
      || (input.applicableWhen !== undefined && !isDeepStrictEqual(current.applicableWhen, candidateBoundaries.applicableWhen))
      || (input.forbiddenWhen !== undefined && !isDeepStrictEqual(current.forbiddenWhen, candidateBoundaries.forbiddenWhen)));
    const ontologyFormation = ontologyChanged ? { ...current.ontologyFormation!,
      blockedReasons: [...new Set([...current.ontologyFormation!.blockedReasons, 'candidate_edited_requires_ontology_review'])] } : current.ontologyFormation;
    return {
      ...current,
      ...(ontologyFormation ? { ontologyFormation } : {}),
      ...(current.judgment !== judgment || current.suggestedScope !== suggestedScope || current.targetAssetId !== targetAssetId
        || current.suggestedAction !== suggestedAction || !isDeepStrictEqual(current.scopePolicy, scopePolicy)
        || !isDeepStrictEqual(current.evidenceRefs, evidenceRefs) || !isDeepStrictEqual(current.sourceRefs, sourceRefs)
        || input.applicableWhen !== undefined && !isDeepStrictEqual(current.applicableWhen, candidateBoundaries.applicableWhen)
        || input.forbiddenWhen !== undefined && !isDeepStrictEqual(current.forbiddenWhen, candidateBoundaries.forbiddenWhen)
        ? { formationComparison: undefined } : {}),
      contentFormatVersion: 1,
      judgment,
      value: resolvedValue,
      ...(evidenceSummary ? { evidenceSummary } : {}),
      ...(summary ? { summary } : {}),
      ...(Object.hasOwn(input, 'uncertainty') ? { uncertainty: uncertainty || undefined } : {}),
      ...(contentCategory !== undefined ? { contentCategory } : {}),
      suggestedType,
      suggestedScope,
      sourceRefs,
      evidenceRefs,
      suggestedAction,
      risk,
      ...candidateBoundaries,
      ...(scopePolicy ? { scopePolicy } : { scopePolicy: undefined }),
      ...(affiliationSpaceId !== undefined ? { affiliationSpaceId } : {}),
      expiresAt,
      ...(taskRunId ? { taskRunId } : {}),
      ...(targetAssetId ? { targetAssetId } : {}),
      status: (affiliationProvided && (
        current.judgment === judgment && current.value === resolvedValue && current.suggestedType === suggestedType
        && current.suggestedScope === suggestedScope && (current.suggestedAction || 'create') === (suggestedAction || 'create')
        && (current.targetAssetId || undefined) === (targetAssetId || undefined)
        && current.risk === risk
        && (contentCategory === undefined || current.contentCategory === contentCategory)
        && (!Object.hasOwn(input, 'uncertainty') || (current.uncertainty || undefined) === (uncertainty || undefined))
        && current.expiresAt === expiresAt
        && isDeepStrictEqual(current.sourceRefs, sourceRefs) && isDeepStrictEqual(current.evidenceRefs, evidenceRefs)
        && isDeepStrictEqual(current.scopePolicy, scopePolicy)
        && (input.applicableWhen === undefined || isDeepStrictEqual(current.applicableWhen, candidateBoundaries.applicableWhen))
        && (input.forbiddenWhen === undefined || isDeepStrictEqual(current.forbiddenWhen, candidateBoundaries.forbiddenWhen))
      )) ? current.status : reviewReady ? 'pending_review' : 'weak_observation',
      failureCode: undefined,
      failureMessage: undefined,
      failedAt: undefined,
      promotedAssetId: undefined,
      reviewDecisionId: undefined,
      autoReview: undefined,
      promotionErrorCode: undefined,
      promotionErrorMessage: undefined,
      promotionFailedAt: undefined,
      userModifiedAt: now,
      ...(learningSignal ? { learningSignal } : current.learningSignal ? { learningSignal: current.learningSignal } : {}),
      ...(learningProvenance ? { learningProvenance } : current.learningProvenance ? { learningProvenance: current.learningProvenance } : {}),
      updatedAt: now,
    };
  });
  return asCandidate(updated);
}

/** Stores a held automatic review as an observation, never saving authority.
 * The comparison runs inside the actual candidate record lock because edits
 * can occur independently of the wider promotion pool lock. */
export async function recordRecallCandidateAutomaticHold(userId: string, expected: RecallCandidateRecord,
  review: AutomaticCandidateReview): Promise<RecallCandidateRecord> {
  if (review.eligible) throw new Error('automatic hold cannot authorize promotion');
  const content = (candidate: RecallCandidateRecord) => {
    const { autoReview: _review, updatedAt: _updatedAt, ...snapshot } = candidate;
    return snapshot;
  };
  return withRecallCandidateReviewLock(userId, async () => {
    const saved = await updateRecallJsonRecord(userId, 'candidates', expected.id, raw => {
      if (!raw) throw new Error('recall candidate not found');
      const current = asCandidate(raw);
      if (current.status !== 'pending_review' || !isDeepStrictEqual(content(current), content(expected))) return raw;
      return { ...raw, autoReview: review };
    });
    return asCandidate(saved);
  });
}

/** Record an independent execution outcome without changing the candidate's
 * lifecycle. Promotion and asset governance remain responsible for status;
 * this counter is only the evidence ledger used to decide maturity or pause. */
/** Replace only the explicitly rechecked dependency preview. The model runs
 * outside locks; changed candidates or an already committed handoff cannot be rebased. */
export async function replaceRecallCandidateOntologyFormation(
  userId: string, candidateId: string, plan: OntologyFormationPlan, expectedCandidate: RecallCandidateRecord,
  options: { actor?: 'user' | 'system' } = {},
): Promise<RecallCandidateRecord> {
  return withRecallCandidatePromotionLock(userId, async () => asCandidate(await updateRecallJsonRecord(userId, 'candidates', candidateId, async raw => {
    if (!raw) throw recallCandidateError('recall_candidate_not_found', 'recall candidate not found');
    const current = asCandidate(raw);
    if (isTerminalCandidate(current.status)) throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'recall candidate is terminal', current.status);
    assertCandidateNotInOntologyHandoff(current);
    await assertCandidateHasNoAppliedHandoff(userId, current);
    if (!isDeepStrictEqual(current, expectedCandidate)) throw Object.assign(new Error('candidate changed while its ontology preview was being rechecked'), { code: 'ontology_recheck_candidate_changed' });
    const now = new Date().toISOString();
    const { reviewDecisionId: _decision, ...reviewable } = current;
    return { ...reviewable, ontologyFormation: normalizeOntologyFormationPlan(userId, candidateId, bindOntologyFormationPlan(candidateId, plan)),
      ...(options.actor === 'system' ? {} : { userModifiedAt: current.userModifiedAt || now }), updatedAt: now };
  })));
}

export async function recordRecallCandidateValidation(
  userId: string,
  candidateId: string,
  outcome: 'success' | 'failure',
  validationId?: string,
): Promise<RecallCandidateRecord> {
  if (!safeId(candidateId)) throw new Error('invalid candidate id');
  const updated = await updateRecallJsonRecord(userId, 'candidates', candidateId, (current) => {
    if (!current) throw new Error('recall candidate not found');
    const candidate = asCandidate(current);
    const appliedValidationIds = Array.isArray(candidate.appliedValidationIds)
      ? candidate.appliedValidationIds
      : [];
    if (validationId && appliedValidationIds.includes(validationId)) return candidate;
    const now = new Date().toISOString();
    return {
      ...candidate,
      validationCount: (candidate.validationCount || 0) + (outcome === 'success' ? 1 : 0),
      ...(outcome === 'success' ? { lastValidatedAt: now, consecutiveFailures: 0 } : { consecutiveFailures: (candidate.consecutiveFailures || 0) + 1 }),
      ...(validationId ? { appliedValidationIds: [...new Set([...appliedValidationIds, validationId])] } : {}),
      updatedAt: now,
    };
  });
  return asCandidate(updated);
}

export function rejectRecallCandidate(userId: string, candidateId: string, note?: string): Promise<RecallCandidateRecord> {
  return decideWithoutAsset(userId, candidateId, 'reject', 'rejected', note);
}

export function ignoreRecallCandidate(userId: string, candidateId: string, note?: string): Promise<RecallCandidateRecord> {
  return decideWithoutAsset(userId, candidateId, 'ignore', 'ignored', note);
}

/** Mark an older same-target content suggestion as replaced by the newest one.
 * Structural merge/split/conflict suggestions deliberately do not use this
 * path: they remain reviewable alongside the new suggestion. */
export async function supersedeRecallCandidate(
  userId: string, candidateId: string, supersededBy: string, note?: string,
): Promise<RecallCandidateRecord> {
  const updated = await ignoreRecallCandidate(userId, candidateId, note || '已被本轮更新建议取代');
  if (updated.status !== 'ignored' || updated.mergedInto || !safeId(supersededBy)) return updated;
  const row = await updateRecallJsonRecord(userId, 'candidates', candidateId, current => current ? {
    ...current,
    mergedInto: supersededBy,
    updatedAt: new Date().toISOString(),
  } : current);
  return asCandidate(row);
}

export function keepCurrentRecallCandidate(userId: string, candidateId: string, note?: string): Promise<RecallCandidateRecord> {
  return decideWithoutAsset(userId, candidateId, 'keep_current', 'ignored', note);
}

/** Use the same pool mutex as asset promotion for cross-domain candidate handoffs. */
export function withRecallCandidatePromotionLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  if (!safeId(userId)) throw new Error('invalid recall candidate owner');
  return fileEditLock(recallJsonRecordPath(userId, 'candidate-locks', 'promote')).runExclusive(work);
}

/** Save progress after one or more ontology records were committed from this candidate. */
export async function recordRecallCandidateOntologyProgress(
  userId: string,
  candidateId: string,
  handoffInput: Omit<RecallCandidateOntologyHandoff, 'status'>,
): Promise<RecallCandidateRecord> {
  if (!safeId(userId) || !safeId(candidateId)) throw new Error('invalid ontology candidate handoff reference');
  const handoff = normalizeOntologyHandoff({ ...handoffInput, status: 'in_progress' });
  if (!handoff) throw new Error('ontology candidate progress is required');
  const updated = await updateRecallJsonRecord(userId, 'candidates', candidateId, raw => {
    if (!raw) throw new Error('recall candidate not found');
    const candidate = asCandidate(raw);
    if (candidate.status === 'integrated') throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'candidate is already integrated into ontology', candidate.status);
    if (isTerminalCandidate(candidate.status)) throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'recall candidate is terminal', candidate.status);
    const previous = candidate.ontologyHandoff?.status === 'in_progress' ? candidate.ontologyHandoff : undefined;
    const merged = normalizeOntologyHandoff({
      ...handoff,
      moduleIds: [...new Set([...(previous?.moduleIds || []), ...handoff.moduleIds])],
      recordIds: [...new Set([...(previous?.recordIds || []), ...handoff.recordIds])],
    });
    if (!merged) throw new Error('invalid ontology candidate progress');
    return { ...candidate, ontologyHandoff: merged, updatedAt: new Date().toISOString() };
  });
  return asCandidate(updated);
}

/** Finalize a user-reviewed candidate after its canonical T/A/R records commit. */
export async function markRecallCandidateIntegrated(
  userId: string,
  candidateId: string,
  handoffInput: RecallCandidateOntologyHandoff,
): Promise<RecallCandidateRecord> {
  if (!safeId(userId) || !safeId(candidateId)) throw new Error('invalid ontology candidate handoff reference');
  const handoff = normalizeOntologyHandoff(handoffInput);
  if (!handoff) throw new Error('ontology candidate handoff is required');
  const integratedHandoff: RecallCandidateOntologyHandoff = { ...handoff, status: 'integrated' };
  const updated = await updateRecallJsonRecord(userId, 'candidates', candidateId, async raw => {
    if (!raw) throw new Error('recall candidate not found');
    const candidate = asCandidate(raw);
    if (candidate.status === 'integrated') {
      if (candidate.ontologyHandoff?.recordIds.join(',') === integratedHandoff.recordIds.join(',')) return candidate;
      throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'candidate is already integrated into ontology', candidate.status);
    }
    if (isTerminalCandidate(candidate.status)) {
      throw new RecallCandidateStateError(RECALL_CANDIDATE_TERMINAL_ERROR_CODE, 'recall candidate is terminal', candidate.status);
    }
    const decision = await writeReviewDecision(userId, {
      targetRef: `recall_candidate:${candidate.id}`,
      decisionType: 'modify',
      decision: 'integrate_to_ontology',
      antecedentRef: candidate.id,
      scope: candidate.suggestedScope,
      reason: 'User reviewed and structured this candidate into canonical ontology records.',
      modifiedContent: `${handoff.recordIds.length} ontology records in ${handoff.moduleIds.length} module(s), revision ${handoff.ontologyRevision}`,
      actor: 'user',
      idempotencyKey: `ontology-${handoff.commandId}`,
    });
    const now = new Date().toISOString();
    return { ...candidate, status: 'integrated', ontologyHandoff: integratedHandoff, reviewDecisionId: decision.decision_id,
      decisionNote: '已整理到本体', cooldownUntil: undefined, updatedAt: now };
  });
  return asCandidate(updated);
}

async function decideWithoutAsset(
  userId: string,
  candidateId: string,
  decisionType: 'reject' | 'ignore' | 'keep_current',
  status: 'rejected' | 'ignored',
  note?: string,
  actor: ReviewDecisionActor = 'user',
): Promise<RecallCandidateRecord> {
  const decisionNote = boundedText(note, 'decision note', 1_000);
  // Draft reviews are evidence for the candidate the user is rejecting; retire
  // them only after the candidate terminal write commits.
  const preliminary = await readRecallCandidate(userId, candidateId).catch(() => null);
  const draftProvenance = preliminary?.kstarProvenance?.draftPendingReviewConfirmation === true
    ? preliminary.kstarProvenance : null;
  // 账本是否已落：writeReviewDecision 在 updater 内执行，主档写失败
  // 时据它区分「账本已落、候选仍 pending」的半提交（需补偿）与 updater 早退
  // （账本未落，无需补偿）。
  let ledgerWritten = false;
  let updated: RecallJsonRecord;
  try {
    updated = await updateRecallJsonRecord(userId, 'candidates', candidateId, async (current) => {
      if (!current) throw new Error('recall candidate not found');
      const candidate = asCandidate(current);
      if (isTerminalCandidate(candidate.status)) return candidate;
      assertCandidateNotInOntologyHandoff(candidate);
      await assertCandidateHasNoAppliedHandoff(userId, candidate);
      // 同上：拒绝 / 稍后 / 忽略 是用户对一条弱候选最基本的处置权，不能因为
      // 证据弱就把它锁死在待办里。系统 actor 仍然不许替用户下这个决定，
      // refs 为空的候选也仍然出不去（否则写出的记录读不回来）。
      if ((candidate.status === 'observed' || candidate.status === 'weak_observation')
        && (actor !== 'user' || !getRecallCandidateCapabilities(candidate).canReject)) {
        throw new Error('candidate evidence is insufficient for review');
      }
      const decision = await writeReviewDecision(userId, {
        targetRef: `recall_candidate:${candidate.id}`,
        decisionType,
        decision: decisionType,
        antecedentRef: candidate.id,
        scope: candidate.suggestedScope,
        reason: decisionNote,
        actor,
        idempotencyKey: `${decisionType}-${candidate.updatedAt}`,
      });
      ledgerWritten = true;
      return {
        ...candidate,
        status,
        reviewDecisionId: decision.decision_id,
        ...(decisionNote ? { decisionNote } : {}),
        cooldownUntil: undefined,
        updatedAt: new Date().toISOString(),
      };
    });
  } catch (error) {
    // 半提交补偿：账本已落、主档写失败时，候选不能留在 pending——
    // 「已处理历史」里有这条决定而待办里它还躺着，两边口径矛盾。补偿把候选
    // 标 failed（可重试口径：重新决定会走新的幂等键再记账），补偿本身失败只
    // warn（原错误优先上抛，不吞不换）。账本未落（updater 早退/复核拒绝）时
    // 不补偿——那不是半提交。
    if (ledgerWritten) {
      await updateRecallJsonRecord(userId, 'candidates', candidateId, (current) => {
        if (!current) return undefined;
        const latest = asCandidate(current);
        if (isTerminalCandidate(latest.status)) return latest;
        const now = new Date().toISOString();
        return {
          ...latest,
          status: 'failed',
          failureCode: 'decision_write_failed',
          failureMessage: `review decision was recorded but the candidate write failed: ${(error as Error).message}`.slice(0, 1_000),
          failedAt: now,
          updatedAt: now,
        };
      }).catch((compensationError) => {
        log.warn('recall candidate decision compensation failed', {
          userId,
          candidateId,
          error: (compensationError as Error).message,
        });
      });
    }
    throw error;
  }
  if (draftProvenance) {
    let skipError: unknown;
    try {
      const { skipKstarReviewForDraftRejection } = await import('../kstar/task-closure');
      for (const episodeId of draftProvenance.episodeIds) {
        await skipKstarReviewForDraftRejection(userId, episodeId, candidateId);
      }
    } catch (error) {
      skipError = error;
      log.warn('kstar draft review skip failed', { userId, candidateId, error: (error as Error).message });
    }
    try {
      const cards = await import('../kstar/evolution-card');
      await cards.stampDraftResolution(userId, draftProvenance.requirementId, {
        status: 'no_change', candidateId, failureCode: 'candidate_rejected',
      });
    } catch (error) {
      log.warn('kstar draft card stamp failed', { userId, candidateId, error: (error as Error).message });
    }
    if (skipError) throw skipError;
  }
  return asCandidate(updated);
}

/** Activity processing identity comes from the decision ledger, never from the candidate's origin. */
export async function withRecallCandidateProcessingDetails(candidateUserId: string, candidate: RecallCandidateRecord) {
  if (!candidate.reviewDecisionId) return candidate;
  try {
    const decision = await readReviewDecision(candidateUserId, `recall_candidate:${candidate.id}`, candidate.reviewDecisionId);
    if (!decision) return { ...candidate, processingActor: '处理者记录不可用', processingReason: candidate.decisionNote || '' };
    return { ...candidate,
      ...(decision.actor === 'system' || decision.actor === 'user' ? { processingDecisionActor: decision.actor } : {}),
      processingActor: decision.actor === 'system' ? (decision.decision === 'automatic low-risk approval' ? '系统自动批准' : '系统')
        : decision.actor === 'user' ? '你（人工）' : '处理者未记录',
      processingReason: decision.reason || candidate.decisionNote || ({ accept: '人工核对后保存', modify: '人工修改后保存', reject: '人工拒绝此建议', ignore: '人工忽略此建议', keep_current: '人工确认保留现有内容', defer: '人工选择稍后处理', trial: '人工选择试用' }[decision.decision_type] || ''),
    };
  } catch {
    return { ...candidate, processingActor: '处理者暂时无法读取', processingReason: candidate.decisionNote || '' };
  }
}

/** 系统只核验已确认候选的现有资产；缺失资产留给用户处理，系统不得重新发布。 */
export async function autoApplyRecallCandidate(
  userId: string,
  candidateId: string,
  opts: { semanticDedup?: boolean; provenance?: RecallPromotionProvenance } = {},
): Promise<{
  candidate: RecallCandidateRecord;
  asset?: RecallAbilityAssetRecord;
  mergedIntoAssetId?: string;
  mergedIntoCandidateId?: string;
  updateCandidate?: RecallCandidateRecord;
}> {
  const candidate = await readRecallCandidate(userId, candidateId);
  if (candidate.status !== 'confirmed') return { candidate };
  const policy = evaluatePromotionPolicy(candidate);
  if (policy.action === 'pause') throw new PromotionPausedError(policy.reason);
  try {
    const promoted = await promoteRecallCandidate(userId, candidate.id, {
      actor: 'system', provenance: opts.provenance || 'capture',
    });
    return { candidate: promoted.candidate, asset: promoted.asset };
  } catch (error) {
    const retryable = await readRecallCandidate(userId, candidate.id);
    if (retryable.status !== 'failed') throw error;
    // 恢复缺失资产仍需用户核对，failed 状态不能作为新的系统授权。
    return { candidate: retryable };
  }
}

/** 语义查重辅助：加载候选池 + 资产库的可比文本。
 *  `findSemanticDuplicate` 在 similarity.ts；本函数负责装配输入。 */
async function loadDedupPools(userId: string): Promise<{
  candidateTexts: Array<{ id: string; text: string; scopePolicy?: RecallAbilityAssetScopePolicy }>;
  assetTexts: Array<{ id: string; text: string; scopePolicy?: RecallAbilityAssetScopePolicy }>;
}> {
  const [candidates, assets] = await Promise.all([
    listRecallCandidates(userId).catch(() => [] as RecallCandidateRecord[]),
    import('./asset-service').then((m) => m.listAbilityAssets(userId)).catch(() => [] as RecallAbilityAssetRecord[]),
  ]);
  return {
    // 查重池 = 非终态候选。和用户侧 capability 是两个问题，但共用同一份
    // terminal policy，免得再长出第三套状态清单。
    candidateTexts: candidates
      .filter((c) => c.proposalTarget !== 'ontology' && !isTerminalCandidate(c.status))
      .map((c) => ({ id: c.id, text: String(c.judgment || ''), ...(c.scopePolicy ? { scopePolicy: c.scopePolicy } : {}) })),
    assetTexts: assets
      .filter((a) => a.status !== 'deleted' && a.status !== 'purged' && a.status !== 'revoked')
      .map((a) => ({ id: a.id, text: String(a.statement || a.title || ''), ...(a.scopePolicy ? { scopePolicy: a.scopePolicy } : {}) })),
  };
}

async function readAbilityAssetSafe(userId: string, assetId: string): Promise<RecallAbilityAssetRecord | undefined> {
  try {
    const { readAbilityAsset } = await import('./asset-service');
    return await readAbilityAsset(userId, assetId);
  } catch {
    return undefined;
  }
}

export async function batchPromoteRecallCandidates(
  userId: string,
  candidateIds: string[],
): Promise<{ succeeded: Array<{ candidateId: string; assetId: string; reviewDecisionId: string }>; failed: Array<{ candidateId: string; error: string }> }> {
  const succeeded: Array<{ candidateId: string; assetId: string; reviewDecisionId: string }> = [];
  const failed: Array<{ candidateId: string; error: string }> = [];
  for (const candidateId of [...new Set(candidateIds)]) {
    try {
      const candidate = await readRecallCandidate(userId, candidateId);
      // 用户批量晋升的准入 = 用户侧 capability，不是 pending_review 单点。
      // 仅按 pending_review 判断会漏掉具有晋升能力的 weak_observation。
      if (!getRecallCandidateCapabilities(candidate).canPromote) {
        failed.push({ candidateId, error: RECALL_CANDIDATE_NOT_PROMOTABLE_ERROR_CODE });
        continue;
      }
      const result = await promoteRecallCandidate(userId, candidateId, { actor: 'user' });
      succeeded.push({ candidateId, assetId: result.asset.id, reviewDecisionId: result.decision.decision_id });
    } catch (error) {
      failed.push({ candidateId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { succeeded, failed };
}

async function unavailableCandidateSources(
  userId: string,
  refs: CognitionSourceRef[],
): Promise<CognitionSourceRef[]> {
  const checks = await Promise.all(refs.map(async (ref) => {
    if (ref.taxonomyVersion !== 2) return undefined;
    const enabled = await isCognitionSourceEnabled(userId, {
      kind: ref.kind as CognitionSourceType,
      id: ref.id,
    });
    return enabled ? undefined : ref;
  }));
  return checks.filter((ref): ref is CognitionSourceRef => Boolean(ref));
}

function confirmationIdempotencyKey(candidate: RecallCandidateRecord): string {
  return `confirm-${createHash('sha256').update(JSON.stringify({
    candidateId: candidate.id,
    judgment: candidate.judgment,
    value: candidate.value,
    ...(candidate.contentCategory !== undefined ? { contentCategory: candidate.contentCategory } : {}),
    ...(candidate.ontologyFormation ? { ontologyFormation: candidate.ontologyFormation } : {}),
    type: candidate.suggestedType,
    scope: candidate.suggestedScope,
    action: candidate.suggestedAction,
    targetAssetId: candidate.targetAssetId,
    evidence: candidate.evidenceRefs.map(cognitionSourceRefKey).sort(),
  })).digest('hex').slice(0, 32)}`;
}

function createdAssetId(candidateId: string, reviewDecisionId: string): string {
  return `aa-${createHash('sha256').update(`${candidateId}\n${reviewDecisionId}`).digest('hex').slice(0, 24)}`;
}

async function readAppliedHandoffAsset(
  userId: string,
  candidate: RecallCandidateRecord,
  reviewDecisionId: string,
): Promise<RecallAbilityAssetRecord | undefined> {
  const assetId = candidate.suggestedAction === 'create'
    ? createdAssetId(candidate.id, reviewDecisionId)
    : candidate.targetAssetId || candidate.promotedAssetId;
  if (!assetId) return undefined;
  let asset: RecallAbilityAssetRecord;
  try {
    asset = await readAbilityAsset(userId, assetId);
  } catch (error) {
    if (error instanceof Error && error.message === 'recall ability asset not found') return undefined;
    throw error; // Unreadable is not proof that no content was committed.
  }
  const belongsToCandidate = asset.candidateId === candidate.id
    || asset.sourceCandidateIds?.includes(candidate.id);
  if (!belongsToCandidate) return undefined;
  if (candidate.suggestedAction === 'create') {
    const versions = assertUnambiguousAssetVersions(await listAbilityAssetVersions(userId, asset.id));
    if (asset.reviewDecisionId === reviewDecisionId) return asset;
    return versions
      .some(entry => entry.version === '1' && versionHasReviewDecision(entry.reason, reviewDecisionId))
      ? asset : undefined;
  }
  return asset.reviewDecisionId === reviewDecisionId
    || asset.appliedReviewDecisionIds?.includes(reviewDecisionId)
    ? asset
    : undefined;
}

function handoffReceipt(
  asset: RecallAbilityAssetRecord,
  reviewDecisionId = asset.reviewDecisionId,
): RecallAssetHandoffReceipt {
  return {
    assetId: asset.id,
    assetType: asset.type,
    version: asset.version,
    lifecycleStatus: asset.lifecycleStatus,
    scope: asset.scope,
    sourceRefs: asset.evidenceRefs,
    reviewDecisionId,
  };
}

function handoffReceiptId(candidateId: string, reviewDecisionId: string): string {
  return `handoff-${createHash('sha256').update(`${candidateId}\n${reviewDecisionId}`).digest('hex').slice(0, 24)}`;
}

function asStoredHandoffReceipt(
  value: RecallJsonRecord,
  candidateId: string,
  reviewDecisionId: string,
): StoredRecallAssetHandoffReceipt {
  if (
    value.candidateId !== candidateId
    || value.reviewDecisionId !== reviewDecisionId
    || typeof value.assetId !== 'string'
    || !safeId(value.assetId)
    || typeof value.version !== 'string'
    || !value.version.trim()
    || typeof value.scope !== 'string'
    || !value.scope.trim()
    || !Array.isArray(value.sourceRefs)
    || typeof value.createdAt !== 'string'
  ) throw new Error('malformed recall asset handoff receipt');
  const sourceRefs = normalizeCognitionSourceRefs(value.sourceRefs);
  // 手动候选允许没有对话来源，交接回执也保留空 sourceRefs。
  return {
    ...value,
    candidateId,
    reviewDecisionId,
    assetId: value.assetId,
    assetType: requireAssetType(value.assetType),
    lifecycleStatus: requireAssetLifecycleStatus(value.lifecycleStatus),
    version: value.version.trim(),
    scope: value.scope.trim(),
    sourceRefs,
    createdAt: requireIsoTimestamp(value.createdAt, 'handoff receipt created at'),
  } as StoredRecallAssetHandoffReceipt;
}

export async function readRecallAssetHandoffReceipt(
  userId: string,
  candidateId: string,
  reviewDecisionId: string,
  options: { recovery?: 'allow' | 'none' } = {},
): Promise<RecallAssetHandoffReceipt | undefined> {
  if (!safeId(candidateId) || !/^rd_[A-Za-z0-9_-]{8,64}$/.test(reviewDecisionId)) {
    throw new Error('invalid recall asset handoff receipt identity');
  }
  const stored = await readRecallJsonRecord(
    userId,
    'asset-handoff-receipts',
    handoffReceiptId(candidateId, reviewDecisionId),
  );
  let receipt: StoredRecallAssetHandoffReceipt;
  if (stored) {
    receipt = asStoredHandoffReceipt(stored, candidateId, reviewDecisionId);
  } else {
    if (options.recovery === 'none') return undefined;
    const candidateRecord = await readRecallJsonRecord(userId, 'candidates', candidateId);
    if (!candidateRecord) return undefined;
    const candidate = asCandidate(candidateRecord);
    if (
      candidate.status !== 'confirmed'
      || candidate.reviewDecisionId !== reviewDecisionId
      || !candidate.promotedAssetId
    ) return undefined;
    const assetRecord = await readRecallJsonRecord(userId, 'ability-assets', candidate.promotedAssetId);
    if (!assetRecord) return undefined;
    return recoverHandoffReceipt(userId, candidate, reviewDecisionId, asAsset(assetRecord));
  }
  return {
    assetId: receipt.assetId,
    assetType: receipt.assetType,
    version: receipt.version,
    lifecycleStatus: receipt.lifecycleStatus,
    scope: receipt.scope,
    sourceRefs: receipt.sourceRefs,
    reviewDecisionId: receipt.reviewDecisionId,
  };
}

async function persistHandoffReceipt(
  userId: string,
  candidateId: string,
  receipt: RecallAssetHandoffReceipt,
  options: { isCurrent?: () => boolean } = {},
): Promise<RecallAssetHandoffReceipt> {
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  const id = handoffReceiptId(candidateId, receipt.reviewDecisionId);
  const now = new Date().toISOString();
  const record = await updateRecallJsonRecord(userId, 'asset-handoff-receipts', id, (current) => current || ({
    schemaVersion: 2,
    ownerId: userId,
    id,
    candidateId,
    ...receipt,
    createdAt: now,
  } satisfies StoredRecallAssetHandoffReceipt), options);
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  const stored = asStoredHandoffReceipt(record, candidateId, receipt.reviewDecisionId);
  return {
    assetId: stored.assetId,
    assetType: stored.assetType,
    version: stored.version,
    lifecycleStatus: stored.lifecycleStatus,
    scope: stored.scope,
    sourceRefs: stored.sourceRefs,
    reviewDecisionId: stored.reviewDecisionId,
  };
}

/** Fusion adds a suffix; only the exact decision token identifies the commit. */
function versionHasReviewDecision(reason: string | undefined, reviewDecisionId: string): boolean {
  return reason?.split(';', 1)[0] === `review_decision:${reviewDecisionId}`;
}

async function recoverHandoffReceipt(
  userId: string,
  candidate: RecallCandidateRecord,
  reviewDecisionId: string,
  asset: RecallAbilityAssetRecord,
): Promise<RecallAssetHandoffReceipt | undefined> {
  const belongsToCandidate = asset.candidateId === candidate.id
    || asset.sourceCandidateIds?.includes(candidate.id);
  if (!belongsToCandidate) return undefined;
  // Current reviewDecisionId survives ordinary asset edits, so it cannot prove
  // the current version was the reviewed version. Prefer the immutable commit.
  const version = assertUnambiguousAssetVersions(await listAbilityAssetVersions(userId, asset.id))
    .find(entry => versionHasReviewDecision(entry.reason, reviewDecisionId));
  if (!version && asset.version === '1' && asset.type === candidate.suggestedType && asset.reviewDecisionId === reviewDecisionId) {
    return persistHandoffReceipt(userId, candidate.id, handoffReceipt(asset, reviewDecisionId));
  }
  if (!version || version.snapshot.type !== candidate.suggestedType) return undefined;
  return persistHandoffReceipt(userId, candidate.id, {
    assetId: asset.id,
    assetType: version.snapshot.type,
    version: version.version,
    lifecycleStatus: asset.lifecycleStatus,
    scope: version.snapshot.scope,
    sourceRefs: version.snapshot.evidenceRefs,
    reviewDecisionId,
  });
}

/** Finish only a proven existing commit before gates for a new content write. */
async function recoverCommittedCandidatePromotion(userId: string, candidateId: string): Promise<RecallCandidatePromotionResult | undefined> {
  const preliminary = await readRecallCandidate(userId, candidateId);
  if (preliminary.ontologyHandoff?.status === 'in_progress'
    || (isTerminalCandidate(preliminary.status) && preliminary.status !== 'confirmed')) return undefined;
  const previousDecision = await readCandidateConfirmationDecision(userId, preliminary);
  if (!previousDecision) return undefined;
  const committedAsset = await readAppliedHandoffAsset(userId, preliminary, previousDecision.decision_id);
  if (!committedAsset) {
    if (preliminary.status === 'confirmed' || previousDecision.asset_id || previousDecision.outcome === 'asset_created') {
      throw new Error('committed ability asset is unavailable; recovery cannot grant a new content write');
    }
    return undefined;
  }
  let result: RecallCandidatePromotionResult | undefined;
  await updateRecallJsonRecord(userId, 'candidates', candidateId, async raw => {
    if (!raw) throw recallCandidateError('recall_candidate_not_found', 'recall candidate not found');
    const candidate = asCandidate(raw);
    assertCandidateNotInOntologyHandoff(candidate);
    if (isTerminalCandidate(candidate.status) && candidate.status !== 'confirmed') return candidate;
    let decision = await readCandidateConfirmationDecision(userId, candidate);
    if (!decision) return candidate;
    const asset = await readAppliedHandoffAsset(userId, candidate, decision.decision_id);
    if (!asset) return candidate;
    const receipt = await readRecallAssetHandoffReceipt(userId, candidate.id, decision.decision_id)
      || await recoverHandoffReceipt(userId, candidate, decision.decision_id, asset);
    if (!receipt || receipt.assetId !== asset.id || receipt.assetType !== candidate.suggestedType
      || receipt.reviewDecisionId !== decision.decision_id
      || (decision.asset_id && decision.asset_id !== asset.id)) {
      throw recallCandidateError('recall_candidate_handoff_incomplete', 'immutable handoff receipt cannot be recovered safely');
    }
    decision = await recordReviewDecisionOutcome(userId, `recall_candidate:${candidate.id}`, decision.decision_id, { assetId: asset.id });
    const confirmed: RecallCandidateRecord = candidate.status === 'confirmed'
      && candidate.promotedAssetId === asset.id && candidate.reviewDecisionId === decision.decision_id ? candidate : {
      ...candidate, status: 'confirmed', promotedAssetId: asset.id, reviewDecisionId: decision.decision_id,
      failureCode: undefined, failureMessage: undefined, failedAt: undefined, updatedAt: new Date().toISOString(),
    };
    result = { candidate: confirmed, asset, decision, receipt };
    return confirmed;
  });
  return result;
}

/** Existing commits may close an interrupted candidate journal after opt-out.
 * This entry cannot grant any new asset write authority. */
export async function recoverRecallCandidatePromotion(userId: string, candidateId: string): Promise<RecallCandidatePromotionResult | undefined> {
  if ((await listReviewDecisions(userId, `recall_candidate:${candidateId}`)).some(row => row.decision === 'confirm_skill_formation')) {
    const { recoverSkillFromCandidate } = await import('../cognition/skill-formation');
    const formed = await recoverSkillFromCandidate(userId, candidateId);
    if (formed) return skillPromotionResult(userId, formed);
  }
  return withRecallCandidatePromotionLock(userId, () => recoverCommittedCandidatePromotion(userId, candidateId));
}

/** 两家模型（2026-11-11 拍板）：template/skill_method 候选确认时改道进 SKILL 家，
 *  不再走 ability-assets（迁移后只读）。返回的 asset 是只读投影——落盘正文在
 *  技能包目录，本体只存 reference 指针。 */
async function promoteSkillDomainCandidate(
  userId: string,
  candidate: RecallCandidateRecord,
  options: PromoteRecallCandidateOptions,
): Promise<RecallCandidatePromotionResult> {
  const { writeSkillFromCandidate } = await import('../cognition/skill-formation');
  return skillPromotionResult(userId, await writeSkillFromCandidate(userId, candidate, options));
}

function skillPromotionResult(userId: string, formed: import('../cognition/skill-formation').SkillFormationResult): RecallCandidatePromotionResult {
  const saved = formed.publishedCandidate;
  const asset = {
    schemaVersion: 2, ownerId: userId, id: formed.skillId, candidateId: saved.id,
    type: saved.suggestedType, title: saved.summary, statement: saved.judgment,
    evidenceRefs: formed.receipt.sourceRefs,
    scope: formed.receipt.scope, status: 'active', lifecycleStatus: 'user_confirmed_unverified', maturity: 'bud',
    version: formed.version, activeVersion: formed.version, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
  } as unknown as RecallAbilityAssetRecord;
  return { candidate: formed.candidate, asset, decision: formed.decision, receipt: formed.receipt };
}

/** The SKILL route retains the applicable candidate gates before staging and
 * repeats them under the version mutation owner after awaited security work. */
export async function assertSkillCandidatePublication(
  userId: string, candidate: RecallCandidateRecord, options: PromoteRecallCandidateOptions,
): Promise<void> {
  assertCognitionCommitActive(userId);
  await (await prepareCandidateLearningGuard(userId,candidate)).assertCurrent();
  if (options.signal?.aborted) throw new Error('skill publication aborted');
  if (options.actor !== 'user'
    && !(options.actor === 'system' && candidate.kstarProvenance?.approvalMode === 'auto'))
    throw new Error('SKILL publication requires exact user confirmation');
  if (candidate.ownerId !== userId || !safeId(candidate.id)) throw new Error('invalid skill candidate owner');
  if (!['pending_review', 'observed', 'weak_observation'].includes(candidate.status)) throw new Error('skill candidate is terminal or paused');
  if (!Number.isFinite(Date.parse(candidate.expiresAt)) || Date.parse(candidate.expiresAt) <= Date.now()) throw new Error('skill candidate expired');
  if (candidate.risk === 'high' && options.riskAcknowledged !== true) throw new Error('high-risk candidate requires an independent risk gate');
  // New automatic source scope (including exact default workspace=null)
  // cannot become a globally reusable Skill until runtime can enforce it.
  // Reuse original provenance validators; missing sourceOrigin stays legacy,
  // and cosmetic manual/user labels never widen a source-bound candidate.
  const sourceOrigin = normalizeKstarFormationProvenance(candidate.kstarProvenance)?.sourceOrigin
    || normalizeCaptureProvenance(candidate.captureProvenance)?.sourceOrigin;
  if (sourceOrigin || Object.hasOwn(candidate.scopePolicy || {}, 'agentIds')
    || candidate.spaceId || candidate.scopePolicy?.projectIds?.length || candidate.scopePolicy?.workspaceIds?.length
    || /^(?:space|workspace|project):/.test(candidate.suggestedScope)) throw new Error('SKILL scope is not enforced by runtime; publication refused');
  if (options.scopePolicy || options.ontologyRefs || options.confirmBaselineVersion || options.forceCreateSimilar || options.causalRule || options.profileTarget
    || options.decisionType || Object.keys(readAbilityAssetSemantics(options as unknown as Record<string, unknown>)).length) {
    throw new Error('skill confirmation cannot override the reviewed candidate contract');
  }
  if (!['template', 'skill_method'].includes(candidate.suggestedType) || candidate.proposalTarget === 'ontology'
    || candidate.suggestedAction !== 'create' || candidate.targetAssetId || candidate.targetVersionUsed) throw new Error('unsupported skill formation target/action');
  assertCandidateNotInOntologyHandoff(candidate);
  if ((candidate.status === 'observed' || candidate.status === 'weak_observation') && !getRecallCandidateCapabilities(candidate).canPromote)
    throw new Error('candidate evidence is insufficient for review');
  assertPromotionContentWithinContract(candidate);
  assertNotForbiddenToPersist([candidate.judgment, candidate.value || '', ...(candidate.applicableWhen || []), ...(candidate.forbiddenWhen || [])]);
  if (isCandidateBlocked(evaluateCandidate({ title: candidate.summary, summary: candidate.value, body: candidate.judgment })))
    throw new Error('candidate is blocked by cognition security gate');
  await verifyCandidateFormationForPromotion(userId, candidate);
  if (candidate.kstarProvenance) await verifyKstarFormationCandidate(userId, candidate, { publication: true });
  for (const ref of [...candidate.sourceRefs, ...candidate.evidenceRefs]) {
    if (ref.degraded || !await isCognitionSourceEnabled(userId, ref)) throw new Error('skill candidate source unavailable');
  }
}

/** Metadata follows the immutable skill version; an interrupted phase is safe
 * to repeat. This never writes a skill body or grants another content commit. */
export async function recordSkillCandidatePublication(
  userId: string, candidate: RecallCandidateRecord, skillId: string, version: string, decision: ReviewDecision,
  options: { isCurrent?: () => boolean } = {},
): Promise<{ candidate: RecallCandidateRecord; receipt: RecallAssetHandoffReceipt; decision: ReviewDecision }> {
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  const receipt = await persistHandoffReceipt(userId, candidate.id, {
    assetId: skillId, assetType: candidate.suggestedType, version, lifecycleStatus: 'user_confirmed_unverified',
    scope: candidate.suggestedScope, sourceRefs: candidate.sourceRefs, reviewDecisionId: decision.decision_id,
  }, options);
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  if (receipt.assetId !== skillId || receipt.version !== version) throw new Error('skill handoff receipt conflict');
  decision = await recordReviewDecisionOutcome(userId, `recall_candidate:${candidate.id}`, decision.decision_id, { assetId: skillId }, options);
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  const row = await updateRecallJsonRecord(userId, 'candidates', candidate.id, current => {
    if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
    if (!current) throw new Error('skill candidate unavailable');
    const saved = asCandidate(current);
    if (['rejected', 'ignored', 'expired', 'integrated'].includes(saved.status)) throw new Error('skill candidate is terminal');
    if (saved.promotedAssetId && saved.promotedAssetId !== skillId) throw new Error('skill candidate target conflict');
    return { ...saved, status: 'confirmed', promotedAssetId: skillId, reviewDecisionId: decision.decision_id,
      failureCode: undefined, failureMessage: undefined, failedAt: undefined, updatedAt: new Date().toISOString() };
  }, options);
  if (options.isCurrent?.() === false) throw new Error('skill publication source changed');
  return { candidate: asCandidate(row), receipt, decision };
}

export async function promoteRecallCandidate(
  userId: string,
  candidateId: string,
  options: PromoteRecallCandidateOptions & AbilityAssetRelationContract = {},
): Promise<RecallCandidatePromotionResult> {
  // SKILL 家改道（仅两家迁移生效后）：迁移前 ability-assets 仍可写、旧行为不变；
  // 迁移后 template/skill_method 候选确认改写技能包（夜间 system 角色不放行，
  // SKILL 正文人工门恒 confirm）。
  {
    const migrated = loadCognitionStoreSync(userId).compatibility?.twoHomes !== undefined;
    const preliminary = await readRecallCandidate(userId, candidateId);
    // The skill owner resolves an actual interrupted publication before its
    // new-write learning guard. Duplicating that guard here blocked recovery
    // after source opt-out; all fresh writes still pass the owner's checks.
    if ((migrated || preliminary.proposalTarget === 'skill')
      && (preliminary.suggestedType === 'template' || preliminary.suggestedType === 'skill_method')
      && preliminary.proposalTarget !== 'ontology') {
      if (options.actor === 'system') {
        throw recallCandidateError('skill_candidate_requires_user_confirmation', 'SKILL 正文结晶需人工确认，夜间不自动写入');
      }
      return promoteSkillDomainCandidate(userId, preliminary, options);
    }
  }
  // 资产晋升分支彻底退役：新确认只走 ontology / SKILL。
  throw recallCandidateError(
    TWO_HOMES_TARGET_RETIRED_CODE,
    '资产库已退役：这条候选不能再确认为资产。请从本体或 SKILL 入口重新保存。',
  );
}

function assertPromotionContentWithinContract(candidate: RecallCandidateRecord): void {
  if (!['create', 'update', 'limit_scope'].includes(candidate.suggestedAction || 'create')) return;
  try {
    assertContentWithinContract(candidate.judgment, 'statement');
    if (typeof candidate.value === 'string') assertContentWithinContract(candidate.value, 'value', { allowEmpty: true });
    if (typeof candidate.evidenceSummary === 'string') assertContentWithinContract(candidate.evidenceSummary, 'evidenceSummary', { allowEmpty: true });
  } catch (error) {
    if (!(error instanceof ContentContractError)) throw error;
    throw recallCandidateError(
      'recall_candidate_content_too_long',
      `${error.field} is ${error.actual} characters; the storage limit is ${error.limit}. Shorten or split it before saving.`,
    );
  }
}
