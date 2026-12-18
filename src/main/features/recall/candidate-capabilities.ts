/**
 * Recall Candidate 的**用户侧**能力判据（唯一来源）。
 *
 * 这一层只回答一个问题：*用户*现在对这条候选还能做什么。它不是系统自动
 * 沉淀的门禁——那条线在 candidate-service.ts::isAutoCaptureEligible，两者
 * 必须分开：把用户可操作面放宽到 weak_observation 是产品要的，把自动沉淀
 * 放宽到 weak_observation 则会让系统绕过用户确认直接晋升弱证据候选。
 *
 * 同样不要把这里的状态和 Ability Asset 成熟度（seed → bud → …）互相映射。
 * Candidate 状态决定"要不要成为资产"，maturity 决定"成为资产之后走到哪一步"。
 *
 * 消费方（inbox、Dashboard 计数、IPC DTO、renderer）一律读这里的字段，
 * 不得再自己写 `status === 'pending_review'`，也不得用其它字段自行组合出
 * needsUserAction / countsAsPending / canBatchSelect。
 */

import type { RecallCandidateRisk, RecallCandidateStatus } from './candidate-service';
import type { AbilityAssetType, RecallCandidateAction } from './candidate-service';
import type { RecallCandidateClassificationReason } from './capture-value-screening';
import { validatePromotionByAssetType, type PromotionBlockReason } from '../cognition/candidate-rules';
import { hasReviewableCandidateEvidence } from './candidate-evidence';

/** 用户可见的产品态。后端枚举不直接进 UI。 */
export type RecallCandidateDisplayState =
  | 'content_purged'
  | 'needs_review'
  | 'weak_evidence'
  | 'deferred'
  | 'confirmed'
  | 'integrated'
  | 'ontology_in_progress'
  | 'rejected'
  | 'ignored'
  | 'expired'
  | 'failed'
  | 'superseded'
  /** 旧资产 target 已退役；候选只读展示，不能确认。 */
  | 'retired'
  /** 认不出的状态（旧数据 / 上游异常）。只读展示，不猜它能做什么。 */
  | 'unknown';

/**
 * 正式资产准入结论。与候选状态正交：状态回答「这条候选走到哪一步了」，
 * eligibility 回答「它的**内容**够不够格成为该类型的正式资产」。
 *
 *   eligible      内容过闸，确认后可直接落库
 *   soft_warning  过闸，但有 advisory 欠缺（例如方法结构不完整）。仍可确认。
 *   ineligible    不过闸。**必须**关掉确认，否则就是假审批：用户点了确认，
 *                 promoteRecallCandidate 的同一道闸会再拒一次。
 */
export type RecallCandidateEligibility = 'eligible' | 'soft_warning' | 'ineligible';

/** disabledReason / 批量拦截原因的稳定码。UI 负责翻译，不得直接展示。 */
export type RecallCandidateBlockedReason =
  | 'candidate_content_purged'
  | 'candidate_confirmed'
  | 'candidate_integrated'
  | 'candidate_rejected'
  | 'candidate_ignored'
  | 'candidate_expired'
  | 'candidate_superseded'
  | 'candidate_evidence_insufficient'
  | 'candidate_retired_target'
  | 'candidate_state_unknown'
  | 'candidate_ontology_needs_single_review'
  | 'candidate_high_risk_needs_single_review';

/**
 * 判据输入：状态 + 风险 + 证据引用 + **内容**。
 *
 * 内容字段是为了在这一层就跑一次正式资产准入门槛
 * （`validatePromotionByAssetType`）——晋升时跑的是同一个函数，所以这里给出的
 * canPromise 与真正 promote 的结论同源。全部可选：只带状态与证据的旧调用方
 * （外部构造、老 DTO）仍然可用，缺内容时不收紧，见 `assessEligibility`。
 */
export interface RecallCandidateCapabilityInput {
  contentPurgedAt?: string;
  proposalTarget?: string;
  autoReview?: { eligible?: boolean };
  processingDecisionActor?: 'user' | 'system';
  automaticUndo?: unknown;
  ontologyFormation?: { actions: readonly unknown[]; blockedReasons: readonly string[] };
  status: RecallCandidateStatus;
  origin?: string;
  risk?: RecallCandidateRisk;
  sourceRefs?: readonly unknown[];
  evidenceRefs?: readonly unknown[];
  ontologyHandoff?: { status?: 'in_progress' | 'integrated' };
  judgment?: string;
  value?: string;
  summary?: string;
  suggestedType?: string;
  suggestedScope?: string;
  suggestedAction?: string;
  applicableWhen?: readonly string[];
  forbiddenWhen?: readonly string[];
  /**
   * 候选池里同文本、不同类型的其它条目的类型。跨候选判断，单条算不出来，
   * 必须由持有完整候选列表的读口（`recall.candidates.list`、inbox adapter、
   * tree）算好传进来——`promoteRecallCandidate` 也是这么算的。不传 = 不判冲突。
   */
  conflictingTypes?: readonly string[];
  /** KSTAR draft marker; only the boolean meaning is read here. */
  kstarProvenance?: { draftPendingReviewConfirmation?: boolean };
}

export interface RecallCandidateCapabilities {
  canUndoAutomatic?: boolean;
  canView: boolean;
  canEdit: boolean;
  canConfirm: boolean;
  canPromote: boolean;
  canDefer: boolean;
  canReject: boolean;
  canRetry: boolean;
  canContinueOntology: boolean;
  /** 能否进入批量入库勾选池。= canPromote 且不是必须单条复核的高风险候选。 */
  canBatchSelect: boolean;
  /** 还需要用户做决定。= canConfirm || canReject || canDefer || canRetry。 */
  needsUserAction: boolean;
  /** 计入「待我处理」数量。Dashboard / inbox / 列表计数的唯一依据。 */
  countsAsPending: boolean;
  /**
   * 用户主动推迟过。仍然是待办（可以重新进入），但"不主动打扰"的摘要里
   * 应当安静——沉淀活动的复核摘要就是按这个把稍后处理排除在外的。
   */
  isSnoozed: boolean;
  isTerminal: boolean;
  displayState: RecallCandidateDisplayState;
  /** 内容够不够格成为正式资产。与 status 正交。 */
  eligibility: RecallCandidateEligibility;
  /** eligibility==='ineligible' 时的阻断原因。UI 用 PromotionBlockReason 的既有
   *  文案表翻译，不另立一套 taxonomy。其余情况为空数组。 */
  ineligibleReasons: PromotionBlockReason[];
  /** 不阻断但应如实告知的欠缺（soft_warning 的来源）。 */
  eligibilityAdvisories: RecallCandidateClassificationReason[];
  /** 仅在候选完全不可操作时给出（终态）。可操作候选为 undefined。 */
  disabledReason?: RecallCandidateBlockedReason;
  /** 候选本身可操作、但不能进批量时给出。用于批量按钮的真实 disabled 文案。 */
  batchBlockedReason?: RecallCandidateBlockedReason;
  /** True only for user-reviewable KSTAR draft candidates. */
  kstarDraftApproval?: true;
}

/** 可操作候选的公共底：编辑 / 确认 / 晋升 / 拒绝 / 稍后都开。 */
const ACTIONABLE = {
  canView: true,
  canEdit: true,
  canConfirm: true,
  canPromote: true,
  canDefer: true,
  canReject: true,
  canRetry: false,
  canContinueOntology: false,
  needsUserAction: true,
  countsAsPending: true,
  isSnoozed: false,
  isTerminal: false,
} as const;

/** 终态：只读。Candidate 生命周期到此为止，后续修改走正式 Asset 版本链。 */
function terminal(
  displayState: RecallCandidateDisplayState,
  disabledReason: RecallCandidateBlockedReason,
): BaseCapabilities {
  return {
    canView: true,
    canEdit: false,
    canConfirm: false,
    canPromote: false,
    canDefer: false,
    canReject: false,
    canRetry: false,
    canContinueOntology: false,
    needsUserAction: false,
    countsAsPending: false,
    isSnoozed: false,
    isTerminal: true,
    displayState,
    disabledReason,
  };
}

/**
 * 静态状态表给的那一半能力。eligibility 三件套不在其中——它们由内容算出来
 * （`assessEligibility`），不属于"状态决定什么"这张表，最后在
 * `getRecallCandidateCapabilities` 里合并。
 */
type BaseCapabilities = Omit<
  RecallCandidateCapabilities,
  'canBatchSelect' | 'batchBlockedReason' | 'eligibility' | 'ineligibleReasons' | 'eligibilityAdvisories'
>;

const BY_STATUS: Record<RecallCandidateStatus, BaseCapabilities> = {
  observed: { ...ACTIONABLE, displayState: 'needs_review' },
  weak_observation: { ...ACTIONABLE, displayState: 'weak_evidence' },
  pending_review: { ...ACTIONABLE, displayState: 'needs_review' },
  deferred: { ...ACTIONABLE, isSnoozed: true, displayState: 'deferred' },
  // 后端 isTerminalCandidate 不含 failed：更新 / 拒绝 / 晋升都仍然放行，
  // 所以这里不能把它当只读。产品上的主动作是重试。
  failed: { ...ACTIONABLE, canRetry: true, displayState: 'failed' },
  confirmed: terminal('confirmed', 'candidate_confirmed'),
  integrated: terminal('integrated', 'candidate_integrated'),
  rejected: terminal('rejected', 'candidate_rejected'),
  ignored: terminal('ignored', 'candidate_ignored'),
  expired: terminal('expired', 'candidate_expired'),
  // normalizeCandidateStatus 会把落盘的 superseded 迁成 ignored，正常读不到；
  // 这里保留只读兜底，防止未经 normalize 的记录漏进 UI 时变成"假可操作"。
  superseded: terminal('superseded', 'candidate_superseded'),
};

/**
 * 高风险候选不进批量入库：批量没有逐条确认边界的机会，风险确认必须留在
 * 单条路径（promoteRecallCaptureCandidate 的 riskAcknowledged）。
 */
function blocksBatch(risk: RecallCandidateRisk | undefined): boolean {
  return risk === 'high';
}

/**
 * 记录不变量（asCandidate）：没有来源/证据的候选**只能**待在 observed /
 * weak_observation。硬把它推出去会写出一条读不回来的记录，整份候选列表随之
 * 加载失败。所以"证据是否齐全"是真正的可操作性判据，状态只是它的表征。
 * 未提供 refs 时不额外收紧——真实记录一定带这两个字段。
 */
function hasReviewableEvidence(candidate: RecallCandidateCapabilityInput): boolean {
  return hasReviewableCandidateEvidence(candidate);
}

/**
 * 跑一次**正式资产准入门槛**，得到 eligibility。
 *
 * 与 `promoteRecallCandidate` 的准入判断使用同一批函数，`actor: 'user'`
 * 对齐"用户点确认"真实走的那条路——用 'system' 会把"缺边界的规则候选"判成
 * 不合格，而它用户确认确实能成功，那样 UI 会比真实可做的事更保守。
 *
 * **内容字段缺失时不收紧**：调用方可能只带状态与证据（老 DTO、外部构造的
 * 输入）。这时无法评估准入门槛，猜"不合格"会把一批正常候选误锁成只读，
 * 比漏判更糟。与 `hasReviewableEvidence` 对缺字段的处理同一条纪律。
 */
function assessEligibility(candidate: RecallCandidateCapabilityInput): {
  eligibility: RecallCandidateEligibility;
  ineligibleReasons: PromotionBlockReason[];
  advisories: RecallCandidateClassificationReason[];
} {
  if (candidate.proposalTarget === 'ontology' || candidate.proposalTarget === 'skill') {
    // Eligibility here describes the explanation, not formal cognition. The
    // actual plan/source/version gates repeat at the atomic ontology commit.
    return { eligibility: 'eligible', ineligibleReasons: [], advisories: [] };
  }
  const judgment = typeof candidate.judgment === 'string' ? candidate.judgment.trim() : '';
  if (!judgment || !candidate.suggestedType) {
    return { eligibility: 'eligible', ineligibleReasons: [], advisories: [] };
  }
  const validation = validatePromotionByAssetType({
    judgment,
    ...(candidate.value !== undefined ? { value: candidate.value } : {}),
    ...(candidate.summary !== undefined ? { summary: candidate.summary } : {}),
    suggestedType: candidate.suggestedType as AbilityAssetType,
    suggestedScope: candidate.suggestedScope || '',
    ...(candidate.suggestedAction
      ? { suggestedAction: candidate.suggestedAction as RecallCandidateAction }
      : {}),
    ...(candidate.applicableWhen ? { applicableWhen: candidate.applicableWhen } : {}),
    ...(candidate.forbiddenWhen ? { forbiddenWhen: candidate.forbiddenWhen } : {}),
    ...(candidate.conflictingTypes?.length ? { conflictingTypes: candidate.conflictingTypes } : {}),
  }, { actor: 'user' });
  if (!validation.ok) {
    return {
      eligibility: 'ineligible',
      ineligibleReasons: validation.reasons,
      advisories: validation.advisories,
    };
  }
  return {
    eligibility: validation.advisories.length ? 'soft_warning' : 'eligible',
    ineligibleReasons: [],
    advisories: validation.advisories,
  };
}

function targetsActiveKnowledgeHome(candidate: RecallCandidateCapabilityInput): boolean {
  return candidate.proposalTarget === 'ontology' || candidate.proposalTarget === 'skill';
}

export function getRecallCandidateCapabilities(
  candidate: RecallCandidateCapabilityInput,
): RecallCandidateCapabilities {
  if (candidate.contentPurgedAt) return {
    ...terminal('content_purged', 'candidate_content_purged'), canBatchSelect: false,
    eligibility: 'ineligible', ineligibleReasons: [], eligibilityAdvisories: [],
  };
  let base = BY_STATUS[candidate.status];
  if (!base) throw new Error('unknown recall candidate status');
  if (!base.isTerminal && !targetsActiveKnowledgeHome(candidate)) {
    return {
      ...terminal('retired', 'candidate_retired_target'), canBatchSelect: false,
      eligibility: 'ineligible', ineligibleReasons: [], eligibilityAdvisories: [],
    };
  }
  const evidenceBound = candidate.status === 'observed' || candidate.status === 'weak_observation';
  if (evidenceBound && candidate.origin === 'manual') {
    // Older detail edits downgraded manual candidates. Their user provenance
    // is still valid; expose review without rewriting historical records.
    base = { ...base, displayState: 'needs_review' };
  }
  if (evidenceBound && !hasReviewableEvidence(candidate)) {
    // 证据补齐前它连状态都迁不出去：UI 说"可以处理"就是假话。
    base = {
      ...base,
      canEdit: true,
      canConfirm: false,
      canPromote: false,
      canReject: false,
      canRetry: false,
      needsUserAction: false,
      countsAsPending: false,
      disabledReason: 'candidate_evidence_insufficient',
    };
  }
  if (candidate.ontologyHandoff?.status === 'in_progress') {
    base = { ...base, canEdit: false, canConfirm: false, canPromote: false, canReject: false, canRetry: false,
      canContinueOntology: true, needsUserAction: true, countsAsPending: true, isTerminal: false, displayState: 'ontology_in_progress' };
  }
  // 准入门槛：内容不够格时**必须**关掉确认与晋升。留着它就是假审批——
  // 用户点确认，promoteRecallCandidate 里的同一个 validatePromotionByAssetType
  // 会再拒一次，一次认真的审批白做。
  //
  // 编辑、拒绝、稍后一律保留：不合格候选仍然可见，且用户有
  // "改到合格"与"直接否掉"两条出路。改完后 eligibility 会重新算（这一层是
  // 纯投影，不落盘），够格了确认按钮自己会回来。
  const eligibility = assessEligibility(candidate);
  if (eligibility.eligibility === 'ineligible' && !base.isTerminal) {
    base = {
      ...base,
      canConfirm: false,
      canPromote: false,
      needsUserAction: base.canEdit || base.canReject || base.canRetry || base.canContinueOntology,
    };
  }
  const batchBlocked = base.canPromote && blocksBatch(candidate.risk);
  return {
    ...base,
    eligibility: eligibility.eligibility,
    ineligibleReasons: eligibility.ineligibleReasons,
    eligibilityAdvisories: eligibility.advisories,
    canBatchSelect: base.canPromote && !batchBlocked && candidate.proposalTarget !== 'ontology',
    ...(candidate.proposalTarget === 'ontology' && base.canPromote
      ? { batchBlockedReason: 'candidate_ontology_needs_single_review' as const }
      : batchBlocked ? { batchBlockedReason: 'candidate_high_risk_needs_single_review' as const } : {}),
    ...(candidate.kstarProvenance?.draftPendingReviewConfirmation === true
      && candidate.proposalTarget === 'ontology' && !base.isTerminal
      ? { kstarDraftApproval: true as const } : {}),
  };
}

/**
 * 宽松入口：状态可能来自未经 normalize 的旧记录 / 外部构造的输入。
 * 认不出的状态返回 undefined —— 调用方按"不可操作、不计待办"处理，
 * 而不是猜。判据仍然只有上面那张表一份。
 */
export function tryGetRecallCandidateCapabilities(
  candidate: Omit<RecallCandidateCapabilityInput, 'status'> & { status: string },
): RecallCandidateCapabilities | undefined {
  if (!Object.prototype.hasOwnProperty.call(BY_STATUS, candidate.status)) return undefined;
  return getRecallCandidateCapabilities(candidate as RecallCandidateCapabilityInput);
}

/** 认不出状态时的兜底：只读。比让整份候选列表读失败要好得多。 */
const UNKNOWN_CAPABILITIES: RecallCandidateCapabilities = {
  ...terminal('unknown', 'candidate_state_unknown'),
  isTerminal: false,
  canBatchSelect: false,
  // 状态都认不出，不去断言它的内容够不够格——只读态下 eligibility 没有后果。
  eligibility: 'eligible',
  ineligibleReasons: [],
  eligibilityAdvisories: [],
};

/**
 * IPC DTO 投影：给出去的候选带上能力，落盘记录本身不带（避免被写回存储）。
 * 状态认不出时降级成只读而不是抛错——一条坏记录不该让整个读口 500。
 */
export function withRecallCandidateCapabilities<T extends { status: string }>(
  candidate: T,
  /** 同文本不同类型的其它候选类型。列表读口应当传（它手里有全量候选）；
   *  单条读口拿不到全量，不传即不判冲突——冲突仍由晋升闸门兜底。 */
  conflictingTypes?: readonly string[],
): T & { capabilities: RecallCandidateCapabilities } {
  const input = conflictingTypes?.length ? { ...candidate, conflictingTypes } : candidate;
  return {
    ...candidate,
    capabilities: tryGetRecallCandidateCapabilities(input) ?? UNKNOWN_CAPABILITIES,
  };
}

/* ───────────── review-queue 视图投影 ─────────────
 * 认知面板的「待我处理」不再全量拉候选池：历史 confirmed/rejected/ignored 逐年
 * 累积、页面只显示处理记录 5 条 + 已失效 8 条。视图在服务端裁剪 + 字段白名单
 * 投影；不传 view 的调用方（会话抽屉按 sourceRefs 自过滤、需要含已确认项）
 * 仍是全量全形状。粗滤口径只需保证「渲染层要显示的都给了」——等待确认/
 * 来源已删/证据不足都出自可操作域，细分仍由渲染层按 capabilities 做。 */
const REVIEW_QUEUE_TERMINAL_LIMIT = 8;
const REVIEW_QUEUE_PROCESSED_LIMIT = 5;
/** 渲染层零消费的记录级字段，review-queue 视图不出 IPC（全形状读口保留）。
 * `failureCode` 必须保留：渲染层用它区分"保存失败但可重试"与不可操作的失败。
 * `spaceId`/`affiliationSpaceId` 必须保留：确认卡要展示来源空间并选择归属。 */
const REVIEW_QUEUE_OMIT_FIELDS = new Set([
  'contentFormatVersion', 'taxonomyVersion', 'decisionNote',
  'cooldownUntil', 'failureMessage', 'failedAt', 'validationCount',
  'lastValidatedAt', 'consecutiveFailures', 'appliedValidationIds', 'userModifiedAt',
]);

export function projectReviewQueueCandidates<
  T extends { id: string; status: string; contentPurgedAt?: string; updatedAt?: string; createdAt?: string; capabilities?: RecallCandidateCapabilities },
>(candidates: readonly T[], activity = false): Array<Partial<T> & { id: string; status: string; capabilities?: RecallCandidateCapabilities }> {
  const byRecency = (a: T, b: T) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
  const actionable = candidates.filter((c) => !c.contentPurgedAt && ['observed', 'weak_observation', 'pending_review', 'failed'].includes(String(c.status)));
  const actionableIds = new Set(actionable.map((c) => c.id));
  const snoozed = candidates.filter((c) => c.capabilities?.isSnoozed === true && !actionableIds.has(c.id));
  const terminal = candidates
    .filter((c) => !c.contentPurgedAt && ['expired', 'superseded'].includes(String(c.status)))
    .sort(byRecency).slice(0, activity ? candidates.length : REVIEW_QUEUE_TERMINAL_LIMIT);
  const processed = candidates
    .filter((c) => (c.contentPurgedAt || ['confirmed', 'rejected', 'ignored'].includes(String(c.status)) || (activity && String(c.status) === 'integrated')))
    .sort(byRecency).slice(0, activity ? candidates.length : REVIEW_QUEUE_PROCESSED_LIMIT);
  const queue = [...actionable, ...snoozed, ...terminal, ...processed];
  return queue.map((candidate) => {
    const projected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(candidate)) {
      if (!REVIEW_QUEUE_OMIT_FIELDS.has(key)) projected[key] = value;
    }
    return projected as Partial<T> & { id: string; status: string; capabilities?: RecallCandidateCapabilities };
  });
}

/** 终态候选被写操作命中时的稳定错误码。UI 靠 code 翻译，不靠 message 文本。 */
export const RECALL_CANDIDATE_TERMINAL_ERROR_CODE = 'recall_candidate_terminal';
/** 批量晋升里"这条不允许晋升"的稳定错误码。 */
export const RECALL_CANDIDATE_NOT_PROMOTABLE_ERROR_CODE = 'recall_candidate_not_promotable';

/**
 * 候选写路径上其余失败的稳定错误码。
 *
 * 与上面两个同一套判据：**UI 靠 code 翻译，不靠 message 文本**。message 是内部
 * 契约语言（"candidate evidence is insufficient for review"），过去被渲染层原样
 * 弹给用户；一旦有人改措辞，UI 文案还会跟着散掉。
 */
export type RecallCandidateErrorCode =
  | 'skill_candidate_requires_user_confirmation'
  | 'recall_candidate_not_found'
  | 'recall_candidate_duplicate'
  | 'recall_candidate_handoff_incomplete'
  | 'recall_candidate_evidence_insufficient'
  | 'recall_candidate_risk_gate'
  | 'recall_candidate_non_asset_decision'
  | 'recall_candidate_security_blocked'
  | 'recall_candidate_scope_policy_mismatch'
  /** 存量正文超过存储契约；先缩短或拆分再保存，不能静默截断。 */
  | 'recall_candidate_content_too_long'
  /** 编辑时新加的证据引用在来源目录里查不到——不接受用户自造的 id。 */
  | 'recall_candidate_unknown_source'
  /** 版本组防分裂：create 候选与现有资产语义高度相似，等用户
   *  决定"保存为新条目（forceCreateSimilar 重试）还是改为更新"。 */
  | 'recall_candidate_similar_asset'
  /** 确认期间候选正文/范围/条件/证据或目标被另一入口改动；
   *  必须重新展示当前内容再确认，不能沿用旧快照落库。 */
  | 'recall_candidate_changed_during_confirmation'
  | 'recall_capture_not_review_ready'
  | 'ontology_meaning_unresolved'
  | 'recall_capture_writing'
  /** 两家迁移后旧资产目标已退役：新知识只能进 ontology/skill。 */
  | 'two_homes_target_retired';

/** 打码的候选错误。message 保持原样（日志/契约仍读它），code 供 UI 翻译。 */
export function recallCandidateError(
  code: RecallCandidateErrorCode,
  message: string,
): Error & { code: RecallCandidateErrorCode } {
  const error = new Error(message) as Error & { code: RecallCandidateErrorCode };
  error.code = code;
  return error;
}

export class RecallCandidateStateError extends Error {
  readonly code: string;
  readonly status: RecallCandidateStatus;
  constructor(code: string, message: string, status: RecallCandidateStatus) {
    super(message);
    this.name = 'RecallCandidateStateError';
    this.code = code;
    this.status = status;
  }
}
