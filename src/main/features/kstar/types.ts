import type { CognitionSourceRef } from '../cognition/source-service';
import type { SkillSystem } from '../expert_signals/types';

export const KSTAR_SCHEMA_VERSION = 1;

export type KstarLegacyAbilityAssetType = 'cognition' | 'personal' | 'rule' | 'template' | 'skill_method' | 'fact';
export type KstarDeltaDetail = Record<string, unknown>;
export type KstarKnowledgeAuditShape = Record<string, unknown>;
export type KstarSnapshotKnowledgeAuditShape = Record<string, unknown>;

export type KstarTaskStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'waiting_input';
export type KstarOutcome = 'better_than_expected' | 'met_expected' | 'worse_than_expected' | 'unclear';
export type KstarAttribution = 'knowledge_gap' | 'rule_gap' | 'template_gap' | 'skill_gap' | 'execution_gap' | 'unclear';

export interface KstarJsonRecord {
  schemaVersion: number;
  ownerId: string;
  id: string;
  [key: string]: unknown;
}

export interface KstarToolCall {
  id?: string;
  sequence?: number;
  actor?: string;
  name: string;
  argumentsSummary?: string;
  status?: 'ok' | 'error' | 'cancelled' | 'unknown';
}

export interface KstarAgentAction {
  sequence?: number;
  actor?: string;
  action: string;
  summary?: string;
  status?: 'ok' | 'error' | 'cancelled' | 'unknown';
}

export interface KstarEpisodeRecord extends KstarJsonRecord {
  schemaVersion: 1;
  sessionId: string;
  sessionKind?: string;
  taskRunId?: string;
  /** Per-turn run ids whose receipts are authoritatively associated with this aggregate run. */
  reuseTurnIds?: string[];
  /** True when reuseTurnIds is only the newest retained suffix, not complete ownership. */
  reuseTurnIdsTruncated?: true;
  /** Immutable lifecycle identities captured before the aggregate run was released. */
  taskId?: string;
  requirementId?: string;
  requestId?: string;
  runtimeSessionId?: string;
  /** Provenance hints for group-chat captures when a terminal event can be tied to a wake request. */
  logicalRunId?: string;
  executionId?: string;
  projectionId?: string;
  forecastId?: string;
  wakeRequestId?: string;
  k: {
    memoryRefs: string[];
    contextRefs: string[];
    abilityAssetRefs: string[];
    /** 任务实际使用的资产版本映射（2026-09-16 版本组契约）：来自消息
     *  recall_citations 的 version。改进提案据此锚定"任务当时用的版本"，
     *  与资产当前在用版核对，避免改错对象。老 episode 缺省。 */
    abilityAssetVersions?: Record<string, string>;
    promptContextSummary?: string;
  };
  s: {
    conversationSummary?: string;
    workspaceId?: string;
    workingDir?: string;
    modelProfile?: string;
  };
  t: {
    userGoal: string;
    normalizedTask?: string;
    constraints: string[];
  };
  a: {
    plan?: unknown;
    toolCalls: KstarToolCall[];
    agentActions: KstarAgentAction[];
    /** Derived, versioned summary of the run's frozen first-round prediction.
     *  It is a projection of the append-only forecast ledger, never the
     *  authoritative forecast and never a completion signal. Old episodes omit
     *  it; a multi-prediction run keeps every id in `forecastRefs`. */
    predicted?: {
      forecastId: string;
      summary: string;
      assertionCount: number;
      horizonKind: string;
    };
    /** Frozen forecast ids that belong to this run, newest last. */
    forecastRefs?: string[];
  };
  r: {
    status: KstarTaskStatus;
    finalText?: string;
    producedFiles: string[];
    verification?: unknown;
    userFeedback?: unknown;
    failureKind?: string;
    failureCode?: string;
    durationMs?: number;
    toolCallCount?: number;
    failedToolCount?: number;
    networkAccess?: boolean;
  };
  evidenceRefs: CognitionSourceRef[];
  createdAt: string;
  updatedAt: string;
}

export type KstarReviewState = 'inferred' | 'needs_confirmation' | 'confirmed' | 'unknown';
export type KstarReviewInferenceMethod = 'deterministic' | 'model' | 'commander' | 'user' | 'auto' | 'unknown';
export type KstarEvidenceLayer = 'fact' | 'inference' | 'experience';
export type KstarReviewStatus = 'pending' | 'confirmed' | 'rejected' | 'skipped';

export type KstarSecondaryAttribution =
  | 'task_interpretation_error'
  | 'recall_miss'
  | 'projection_omission'
  | 'injection_failure'
  | 'asset_not_applied'
  | 'asset_not_applicable'
  | 'asset_conflict'
  | 'asset_outdated'
  | 'execution_error'
  | 'environment_failure'
  | 'forecast_error'
  | 'permission_blocked'
  | 'user_goal_changed'
  | 'insufficient_evidence';

export interface KstarAttributionDetail {
  category: KstarSecondaryAttribution;
  confidence: number;
  evidenceRefs: CognitionSourceRef[];
  source: 'deterministic' | 'model' | 'user';
}

export interface KstarSkillUsageEntry {
  skillId: string;
  version: string;
  revisionId?: string;
  system: SkillSystem;
  invokedTurns: number;
  lastInvokedAt: string;
  source: 'signal' | 'session_path' | 'pin_fallback';
}

export type KstarSkillUsage = Record<string, KstarSkillUsageEntry>;

export interface KstarSkillTarget {
  mode: 'existing' | 'new' | 'none';
  skillId?: string;
  version?: string;
  suggestedSkillId?: string;
  reason?: string;
}

export interface KstarReviewRecord extends KstarJsonRecord {
  schemaVersion: 1;
  episodeId: string;
  /** 会话 id（来自 episode.sessionId）；旧复盘缺省。用户下一条消息结算据此归位。 */
  conversationId?: string;
  /** outcome 为 unclear 的复盘等待用户下一条消息表态；结算后置 true。旧复盘缺省=不等待。 */
  reactionSettled?: boolean;
  expectedResult?: string;
  actualResult?: string;
  deltaR: number | 'unknown';
  deltaA: number | 'unknown';
  outcome: KstarOutcome;
  attribution: KstarAttribution;
  reason: string;
  confidence: number;
  actionDelta?: KstarDeltaDetail;
  resultDelta?: KstarDeltaDetail;
  reviewState?: KstarReviewState;
  inferenceMethod?: KstarReviewInferenceMethod;
  needsConfirmation?: boolean;
  evidenceLayer?: KstarEvidenceLayer;
  reviewStatus?: KstarReviewStatus;
  confirmedAt?: string;
  /** Original workflow fields retained when an inferred draft is approved.
   * The reviewed evidence and lesson remain live in this same record. */
  draftApproval?: {
    confirmedAt: string;
    originalConfirmedAt?: string;
    originalInferenceMethod?: KstarReviewInferenceMethod;
    originalNeedsConfirmation?: false;
  };
  /** Model-reasoned reusable lesson ("why the gap happened + what is worth
   *  reusing"). When present it becomes the precipitation judgment instead
   *  of a fixed template sentence. */
  lesson?: string;
  /** Optional evidence-bound secondary cause(s). Legacy Reviews omit this
   *  field and remain readable. */
  attributionDetails?: KstarAttributionDetail[];
  /** 预测声明的知识 vs 本轮读取回执的核对结果；旧复盘缺省。 */
  knowledgeAudit?: KstarKnowledgeAuditShape;
  /** 这次任务实际用过的认知技能与版本（来自行动前快照）；
   *  技能演进据此指到具体技能，旧复盘缺省。 */
  skillVersionPins?: Record<string, string>;
  /** 这次任务实际读过的技能（来自 skill_invoked 信号）；旧复盘缺省。 */
  skillUsage?: KstarSkillUsage;
  /** 复盘指名的技能目标；旧复盘缺省。 */
  skillTarget?: KstarSkillTarget;
  knowledgeAudits?: KstarSnapshotKnowledgeAuditShape[];
  evidenceRefs: CognitionSourceRef[];
  createdAt: string;
  updatedAt: string;
}

export interface KstarLearningSignal {
  expectedResult?: string;
  actualResult?: string;
  deltaR: number | 'unknown';
  deltaA: number | 'unknown';
  outcome: KstarOutcome;
  confidence: number;
  /** 'review'=任务复盘线；'preference_scan'=偏好确定性扫描线（2026-09-16
   *  来源徽章区分用）。存量数据均为 'review'。 */
  source: 'review' | 'preference_scan';
}

export interface KstarLearningProvenance {
  projectionId: string;
  /** Missing only when advisory Forecast generation degraded before execution. */
  forecastId?: string;
  episodeId: string;
  ruleRefs: string[];
  attribution: KstarAttribution;
  actionDelta?: KstarDeltaDetail;
  resultDelta?: KstarDeltaDetail;
}

export interface KstarCandidateProposal {
  judgment: string;
  summary?: string;
  uncertainty?: string;
  suggestedAction?: 'create' | 'update' | 'limit_scope' | 'pause' | 'keep_current' | 'reject';
  /** Existing asset selected from the episode's persisted asset references.
   * Required for update/limit_scope/pause; absent when the target is ambiguous. */
  targetAssetId?: string;
  /** 版本组契约（2026-09-16）：任务实际使用的目标资产版本（episode 的
   *  引用版本映射）。供确认时与资产当前在用版核对；缺省不阻断。 */
  targetVersionUsed?: string;
  suggestedType: KstarLegacyAbilityAssetType;
  suggestedScope: string;
  /** 适用范围。规则类候选必须带（PRD 3.1 的 RuleAsset 最低门槛）。
   *  只能写 Episode 真实支撑得起的范围——这条教训是在哪类任务上学到的，
   *  就只声明适用于哪类任务；不编造禁止范围。 */
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  sourceRefs: CognitionSourceRef[];
  learningSignal?: KstarLearningSignal;
  learningProvenance?: KstarLearningProvenance;
}

export interface KstarExtractionRunRecord extends KstarJsonRecord {
  schemaVersion: 1;
  episodeId: string;
  reviewId: string;
  candidateIds: string[];
  status: 'created' | 'partial' | 'degraded' | 'failed';
  /** Result ids are populated when the requirement-level extraction pass runs. */
  createdAssetIds?: string[];
  mergedIntoIds?: string[];
  updateCandidateIds?: string[];
  failureIds?: string[];
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export type KstarFailureStage = 'capture' | 'review_inference' | 'precipitation' | 'control_receipt';

export interface KstarFailureRecord extends KstarJsonRecord {
  schemaVersion: 1;
  stage: KstarFailureStage;
  errorCode: string;
  errorMessage: string;
  at: string;
  operationKey: string;
  conversationId?: string;
  episodeId?: string;
  requirementId?: string;
  taskId?: string;
}
