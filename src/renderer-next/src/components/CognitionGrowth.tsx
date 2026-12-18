import { SharedTabs } from './SharedPageParts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildGrowthQueue, buildGrowthUpdatePayload, confirmSkillEvolutionProposal, deferCognitionCandidate,
  directInboxActions, growthCandidateTitle, growthContentCategory, growthOntologyRecheckRequired,
  growthReadbackMatches, growthUpdateReadbackMatches, isSkillEvolutionPending, promoteCognitionCandidate,
  promoteSkillEvolutionProposal, readCognitionGrowthCandidate, readCognitionGrowthCandidates, readCognitionGrowthEvidence,
  readCognitionInbox, readCognitionSourceMessage, readSkillEvolutionProposals, rejectCognitionCandidate,
  rejectSkillEvolutionProposal, resolveInboxItem, updateCognitionCandidate,
  type GrowthCandidate, type GrowthCandidateEdit, type GrowthEvidence, type InboxAction, type InboxItem,
  type SkillEvolutionProposal,
} from '../api/cognitionWorkspace';
import {
  confirmKstarReview, listKstarEpisodes, readKstarEpisode, readKstarReviewState, readKstarTrace,
  type KstarEpisodeDetail, type KstarEpisodeReview, type KstarEpisodeRow, type KstarReviewState,
  type KstarTrace, type KstarVerdict,
} from '../api/kstar';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { SharedButton } from './SharedFormControls';
import './cognition-growth.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type Props = { t: T; accountGeneration: AccountGeneration };
export type GrowthTab = 'attention' | 'done' | 'reviews';
type ActiveTab = 'attention' | 'done';
type Phase = 'loading' | 'ready' | 'failed';
type Loadable<T> = { phase: Phase; items: T[]; error: string };
type CandidateAction = 'promote' | 'reject' | 'defer';
type EvolutionAction = 'confirm' | 'promote' | 'reject';
type TypeFilter = 'all' | 'ontology' | 'skill' | 'review' | 'other';

const MD_ONTOLOGY_REF_RE = /^(?:md|md-(?:rule|entity|concept)):/;

function normalizeOntologyModuleRef(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (MD_ONTOLOGY_REF_RE.test(clean)) return clean;
  if (clean === 'mod-personal') return 'md:personal';
  if (clean.startsWith('mod-')) return `md:${clean.slice(4)}`;
  return `md:${clean}`;
}

function inboxOntologyTargetRef(item: InboxItem): string | undefined {
  const hit = (item.assetIds ?? []).find(id => MD_ONTOLOGY_REF_RE.test(id));
  return hit || undefined;
}

function candidateOntologyTargetRef(candidate: GrowthCandidate): string | undefined {
  const recordIds = candidate.ontologyHandoff?.recordIds ?? [];
  const mdRecord = recordIds.find(id => MD_ONTOLOGY_REF_RE.test(id));
  if (mdRecord) return mdRecord;
  const moduleId = candidate.ontologyHandoff?.moduleIds?.[0];
  if (moduleId) return normalizeOntologyModuleRef(moduleId);
  if (candidate.promotedAssetId && MD_ONTOLOGY_REF_RE.test(candidate.promotedAssetId)) return candidate.promotedAssetId;
  if (candidate.targetAssetId && MD_ONTOLOGY_REF_RE.test(candidate.targetAssetId)) return candidate.targetAssetId;
  if (recordIds[0]) return recordIds[0];
  return undefined;
}

type UnifiedPendingItem =
  | {
    key: string;
    category: Exclude<TypeFilter, 'all'>;
    tag: string;
    tone: 'ontology' | 'skill' | 'review' | 'other';
    title: string;
    summary: string;
    meta: string;
    at: string;
    hardEvidence?: string;
    kind: 'inbox';
    item: InboxItem;
  }
  | {
    key: string;
    category: 'review';
    tag: string;
    tone: 'review';
    title: string;
    summary: string;
    meta: string;
    at: string;
    hardEvidence?: string;
    kind: 'review';
    episode: KstarEpisodeRow;
  }
  | {
    key: string;
    category: Exclude<TypeFilter, 'all'>;
    tag: string;
    tone: 'ontology' | 'skill' | 'other';
    title: string;
    summary: string;
    meta: string;
    at: string;
    hardEvidence?: string;
    kind: 'candidate';
    candidate: GrowthCandidate;
  }
  | {
    key: string;
    category: 'skill';
    tag: string;
    tone: 'skill';
    title: string;
    summary: string;
    meta: string;
    at: string;
    hardEvidence?: string;
    kind: 'evolution';
    proposal: SkillEvolutionProposal;
  };

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function errorCode(cause: unknown): string {
  return String((cause as { code?: unknown } | undefined)?.code || '');
}

function dateLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : value;
}

function sortTimestamp(value?: string): number {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function useLoadable<T>(accountGeneration: AccountGeneration, reader: () => Promise<T[]>) {
  const [state, setState] = useState<Loadable<T>>({ phase: 'loading', items: [], error: '' });
  const mounted = useRef(false);
  const token = useRef(0);
  const reload = useCallback(async (background = false): Promise<T[] | null> => {
    const request = ++token.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token.current === request && account === accountGeneration.current;
    if (!background) setState(previous => ({ ...previous, phase: 'loading', error: '' }));
    try {
      const items = await reader();
      if (!current()) return null;
      setState({ phase: 'ready', items, error: '' });
      return items;
    } catch (cause) {
      if (!current()) return null;
      setState(previous => previous.items.length
        ? { phase: 'ready', items: previous.items, error: errorText(cause) }
        : { phase: 'failed', items: [], error: errorText(cause) });
      return null;
    }
  }, [accountGeneration, reader]);
  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
      token.current += 1;
    };
  }, [reload]);
  return { state, reload };
}

function GrowthTabs({ t, value, attentionCount, doneCount, onChange }: {
  t: T; value: ActiveTab; attentionCount: number; doneCount: number; onChange: (next: ActiveTab) => void;
}) {
  return <SharedTabs<ActiveTab> className="cognition-growth-tabs" label={t('cognition.growth_views', '待审批与已处理')}
    value={value} onChange={onChange} items={[
        {
          value: 'attention',
          label: t('cognition.growth_view_pending', '待审批'),
          count: attentionCount,
          attrs: { 'data-cognition-growth-tab': 'attention' },
        },
        {
          value: 'done',
          label: t('cognition.growth_view_done', '已处理'),
          count: doneCount,
          attrs: { 'data-cognition-growth-tab': 'done' },
        },
    ]} />;
}

function scopeValues(candidate: GrowthCandidate): string[] {
  return String(candidate.suggestedScope || '').split(',').map(value => value.trim()).filter(Boolean);
}

function scopeLabel(t: T, candidate: GrowthCandidate): string {
  const values = scopeValues(candidate);
  if (!values.length) return t('cognition.activity_scope_unknown', '范围待核对');
  const labels: Record<string, [string, string]> = {
    general: ['cognition.capture.scope_general', '跨任务通用'],
    personal: ['cognition.capture.scope_personal', '个人偏好与身份'],
    report: ['cognition.capture.scope_report', '报告'],
    code: ['cognition.capture.scope_code', '编程'],
    review: ['cognition.capture.scope_review', '审查与评审'],
    product: ['cognition.capture.scope_product', '产品工作'],
  };
  return values.map(value => {
    const entry = labels[value.toLocaleLowerCase()];
    return entry ? t(entry[0], entry[1]) : value;
  }).join('、');
}

function typeLabel(t: T, candidate: GrowthCandidate): string {
  const labels: Record<string, [string, string]> = {
    cognition: ['cognition.growth_type_cognition', '认知内容'],
    personal: ['ws.asset_type.personal', '个人身份与偏好'],
    rule: ['ws.asset_type.rule', '决策规则与方法'],
    template: ['ws.asset_type.template', '文档模板及项目事实'],
    skill_method: ['ws.asset_type.skill_method', '可复用的技能'],
    fact: ['cognition.asset_category_fact', '事实与知识'],
  };
  const entry = labels[String(candidate.suggestedType || '')];
  return entry ? t(entry[0], entry[1]) : t('cognition.growth_type_other', '其他');
}

function riskLabel(t: T, candidate: GrowthCandidate): string {
  const labels: Record<string, [string, string]> = {
    low: ['cognition.capture.risk_low', '低'],
    medium: ['cognition.capture.risk_medium', '中'],
    high: ['cognition.capture.risk_high', '高'],
  };
  const entry = labels[String(candidate.risk || '')];
  return entry ? t(entry[0], entry[1]) : t('cognition.growth_type_other', '其他');
}

function statusLabel(t: T, candidate: GrowthCandidate): string {
  if (candidate.contentPurgedAt) return t('cognition.content_purged', '内容已清除');
  if (candidate.ontologyHandoff?.status === 'integrated' || candidate.status === 'integrated')
    return t('cognition.activity_outcome_integrated', '已纳入本体');
  if (candidate.status === 'confirmed') return t('cognition.activity_outcome_confirmed', '已保存');
  if (candidate.status === 'rejected') return t('cognition.activity_outcome_rejected', '已拒绝');
  if (candidate.status === 'ignored') return t('cognition.activity_outcome_ignored', '已忽略');
  if (candidate.status === 'expired') return t('cognition.activity_outcome_expired', '已过期');
  if (candidate.status === 'superseded') return t('cognition.candidate_status_expired', '已失效');
  if (candidate.status === 'failed') return t('cognition.candidate_status_failed', '处理失败');
  if (candidate.status === 'deferred' || candidate.capabilities.isSnoozed)
    return t('cognition.activity_deferred_result', '稍后 · 待处理');
  if (candidate.capabilities.displayState === 'retired')
    return t('cognition.candidate_status_retired', '旧资产候选');
  if (candidate.capabilities.displayState === 'weak_evidence')
    return t('cognition.candidate_status_weak_evidence', '证据不足');
  if (candidate.capabilities.eligibility === 'ineligible')
    return t('cognition.activity_attention_content', '需修改内容后重核');
  return t('cognition.candidate_status_pending', '待确认');
}

function reasonLabel(t: T, candidate: GrowthCandidate): string {
  if (candidate.contentPurgedAt) return t('cognition.content_purged', '内容已清除');
  if (candidate.capabilities.isSnoozed) return t('cognition.activity_deferred_result', '稍后 · 待处理');
  if (candidate.ontologyHandoff || ['confirmed', 'integrated', 'rejected', 'ignored', 'expired', 'superseded'].includes(candidate.status))
    return statusLabel(t, candidate);
  const reasons = candidate.capabilities.ineligibleReasons ?? [];
  if (reasons.includes('type_conflicts_with_existing'))
    return t('cognition.activity_attention_conflict', '需裁定冲突');
  if (reasons.some(reason => ['rule_boundary_required', 'rule_missing_boundary'].includes(reason)))
    return t('cognition.activity_attention_boundary', '需补充边界');
  if (candidate.capabilities.displayState === 'weak_evidence' || reasons.includes('evidence_missing'))
    return t('cognition.activity_attention_evidence', '需补充或核对证据');
  if (candidate.capabilities.eligibility === 'ineligible')
    return t('cognition.activity_attention_content', '需修改内容后重核');
  const labels: Record<string, [string, string]> = {
    create: ['cognition.activity_decision_create', '确认保存'],
    update: ['cognition.activity_decision_update', '核对更新'],
    limit_scope: ['cognition.activity_decision_limit_scope', '核对范围'],
    pause: ['cognition.activity_decision_pause', '确认停用'],
    keep_current: ['cognition.activity_decision_keep_current', '确认保留现有内容'],
    reject: ['cognition.activity_decision_reject', '确认忽略'],
  };
  const entry = labels[String(candidate.suggestedAction || 'create')];
  return entry ? t(entry[0], entry[1]) : t('cognition.activity_check', '需要核对');
}

function sourceLabel(t: T, candidate: GrowthCandidate): string {
  if (candidate.origin === 'manual') return t('cognition.source_manual', '手动输入');
  const signal = candidate.learningSignal as { source?: unknown } | null | undefined;
  if (signal && String(signal.source || '') === 'preference_scan')
    return t('cognition.source_pref_scan', '偏好扫描');
  if (signal || candidate.learningProvenance || candidate.origin === 'kstar')
    return t('cognition.source_kstar_review', '任务复盘');
  if (candidate.origin === 'teaching') return t('cognition.source_teaching', '教学记录');
  return t('cognition.source_capture', '会话整理');
}

function promoteLabel(t: T, candidate: GrowthCandidate): string {
  if (candidate.proposalTarget === 'ontology') return t('cognition.ontology_proposal_save', '批准并写入本体');
  if (['update', 'limit_scope'].includes(String(candidate.suggestedAction || '')) && candidate.targetAssetId)
    return t('recall.asset_approval.confirm', '保存更新');
  return t('cognition.candidate_save_and_use', '批准保存');
}

function sourceKindLabel(t: T, ref: GrowthEvidence['ref']): string {
  const kind = String(ref.kind || '');
  if (kind === 'conversation' || kind === 'message') return t('cognition.source_conversation', '会话');
  if (kind === 'artifact_file' || kind === 'artifact') return t('cognition.source_artifact', 'Artifact 与文件');
  if (kind === 'execution_evaluation' || kind === 'execution') return t('cognition.growth_source_execution', '任务复盘');
  if (kind === 'user_teaching_signal') return t('cognition.growth_source_teaching', '教学记录');
  if (kind === 'authorized_external_system') return t('cognition.growth_source_external', '外部系统');
  return t('cognition.evidence_fallback', '来源记录');
}

function evidenceStateText(t: T, item: GrowthEvidence): string {
  if (item.state === 'available') return '';
  if (item.state === 'unavailable') return t('cognition.source_unavailable_label', '来源记录不可用');
  if (item.state === 'missing') return t('cognition.growth_evidence_missing', '来源记录不存在');
  if (item.state === 'read_failed') return t('cognition.activity_source_unavailable', '当前无法读取此来源，不能核对原文；其他可用来源仍可逐项查看。');
  if (item.state === 'changed') return t('cognition.activity_source_changed', '来源内容发生变化，需要重新核对原文。');
  if (item.state === 'ambiguous') return t('cognition.activity_source_ambiguous', '找到多处相同原文，尚未确定引用位置。');
  if (item.state === 'unmatched') return t('cognition.activity_source_unmatched', '来源线索已保留，但未在对应消息或附件中找到原文。');
  if (item.state === 'unrecorded') return t('cognition.growth_evidence_no_excerpt', '此来源未保留可读的原文摘录。');
  return '';
}

function sharedProposalErrorText(t: T, code: string): string | null {
  if (code === 'retired')
    return t('cognition.proposal_error_retired', '旧版结构化本体写入已下线，请刷新后使用 ONTOLOGY.md 提案通道');
  if (code === 'source_changed')
    return t('cognition.proposal_error_source_changed', '来源证据已变更或不可用，无法直接应用此提案');
  if (code === 'baseline_changed')
    return t('cognition.proposal_error_baseline_changed', '目标本体已更新到新版本，请刷新后重新核对再批准');
  if (code === 'target_missing' || code === 'not_found')
    return t('cognition.proposal_error_target_missing', '目标本体不存在或已被删除');
  if (code === 'proposal_binding_invalid')
    return t('cognition.proposal_error_binding_invalid', '提案绑定信息已失效，请重新触发扫描');
  if (code === 'scope_changed')
    return t('cognition.proposal_error_scope_changed', '目标本体权限或范围已变更，无法直接写入');
  return null;
}

function candidateErrorText(t: T, cause: unknown): string {
  const code = errorCode(cause);
  if (!code) return errorText(cause);
  const shared = sharedProposalErrorText(t, code);
  if (shared) return shared;
  if (code === 'two_homes_target_retired')
    return t('cognition.candidate_error_two_homes_retired', '资产库已退役：新知识只能保存到本体或技能包，这条旧资产候选不能再确认。');
  if (code === 'recall_candidate_terminal')
    return t('cognition.candidate_error_terminal', '这条候选已经处理过了（已确认、已拒绝或已失效），不能再改。');
  if (code === 'recall_candidate_evidence_insufficient')
    return t('cognition.candidate_error_evidence_insufficient', '证据不足：补上可追溯的证据引用后才能确认。');
  if (code === 'recall_candidate_risk_gate')
    return t('cognition.candidate_error_risk_gate', '这是高风险变更，需要你单独确认后才能保存。');
  if (code === 'recall_candidate_not_found')
    return t('cognition.candidate_error_not_found', '这条候选已经不在了，可能已被处理或已过期。');
  if (code === 'recall_candidate_content_too_long')
    return t('cognition.candidate_error_content_too_long', '内容太长，先精简后再保存。');
  if (code === 'ontology_meaning_unresolved')
    return t('cognition.candidate_error_ontology_unresolved', '本体建议还有未明确的含义，先核对再保存。');
  if (code === 'recall_candidate_similar_asset')
    return t('cognition.candidate_error_similar_asset', '检测到与现有资产高度相似——确认是新条目，还是同一条的修订（改为更新）。');
  if (code === 'recall_candidate_duplicate')
    return t('cognition.candidate_error_duplicate', '已经有一条内容相同的候选，先去处理那一条。');
  if (code === 'recall_candidate_unknown_source')
    return t('cognition.candidate_error_unknown_source', '有一条证据引用在来源列表里找不到，不能保存。证据只能从真实来源中选取。');
  if (code === 'recall_candidate_handoff_incomplete')
    return t('cognition.candidate_error_handoff_incomplete', '上一次确认没有走完，资产还没落定。先重试确认，再修改内容。');
  if (code === 'recall_candidate_scope_policy_mismatch')
    return t('cognition.candidate_error_scope_mismatch', '这条建议与目标资产的使用范围不一致，不能合并更新。请保存为新资产，或选择范围相同的目标。');
  if (code === 'recall_candidate_security_blocked')
    return t('cognition.candidate_error_security_blocked', '内容被认知安全闸门拦下，不能沉淀为资产。');
  if (code === 'recall_capture_not_review_ready')
    return t('cognition.candidate_error_capture_not_review_ready', '它所属的整理任务还没到可复核状态，稍后再确认。');
  if (code === 'recall_capture_writing')
    return t('cognition.candidate_error_capture_writing', '它所属的整理任务正在写入，等这一次写完再试。');
  return t('cognition.candidate_error_generic', '这次操作没有完成，请稍后重试。');
}

function inboxErrorText(t: T, cause: unknown): string {
  const code = errorCode(cause);
  const shared = sharedProposalErrorText(t, code);
  if (shared) return shared;
  if (code === 'promotion_gate_rejected')
    return t('cognition.inbox_error_gate_rejected', '选边已生效，但保留的这一条还需要完成确认检查。');
  if (code === 'version_conflict')
    return t('cognition.inbox_error_version_conflict', '这条资产刚被别的改动更新过（版本冲突），请重试。');
  if (code === 'unsupported_item_kind')
    return t('cognition.inbox_error_item_kind_unsupported', '这条待办指向的对象已不存在或不能再在这里处置，请刷新列表查看最新状态。');
  if (code === 'unsupported_action')
    return t('cognition.inbox_error_action_unsupported', '这个操作不适用于这条待办，请刷新后查看最新状态。');
  return errorText(cause);
}

function inboxActionLabel(t: T, action: InboxAction, item: InboxItem): string {
  if (action === 'claim') return t('cognition.inbox_action_claim', '保留这一条');
  if (action === 'approve') return t('cognition.scan_adjustment_approve', '批准并写入');
  if (action === 'reject' && item.kind === 'scan_adjustment') return t('cognition.scan_adjustment_reject', '拒绝');
  if (action === 'reject') return t('cognition.inbox_action_reject', '拒绝');
  return t('cognition.inbox_action_ignore', '忽略');
}

function verdictLabel(t: T, verdict: KstarVerdict): string {
  if (verdict === 'met') return t('rendererNext.kstar.verdictMet', '符合预期');
  if (verdict === 'partial') return t('rendererNext.kstar.verdictPartial', '部分符合');
  if (verdict === 'not_met') return t('rendererNext.kstar.verdictNotMet', '未达预期');
  return t('rendererNext.kstar.verdictSkip', '跳过确认');
}

function outcomeLabel(t: T, outcome?: string) {
  if (!outcome) return '';
  const labels: Record<string, string> = {
    better_than_expected: 'better',
    met_expected: 'met',
    worse_than_expected: 'worse',
    unclear: 'unclear',
  };
  const label = Object.hasOwn(labels, outcome) ? labels[outcome] : undefined;
  return label ? t(`cognition.review_outcome_${label}`, outcome) : outcome;
}

function episodeStatusLabel(t: T, status?: string): string {
  if (status === 'completed') return t('rendererNext.kstar.statusCompleted', '已完成');
  if (status === 'failed') return t('rendererNext.kstar.statusFailed', '失败');
  if (status === 'running') return t('rendererNext.kstar.statusRunning', '进行中');
  if (status === 'cancelled') return t('rendererNext.kstar.statusCancelled', '已取消');
  return status || t('rendererNext.kstar.statusUnknown', '未知');
}

type SourceTarget = {
  conversationId: string;
  messageId: string;
  title?: string;
  location?: string;
};

function EvidenceBlock({ t, candidate, state, onRetry, onOpenSource }: {
  t: T;
  candidate: GrowthCandidate;
  state: { id: string; phase: Phase; items: GrowthEvidence[]; error: string } | null;
  onRetry: () => void;
  onOpenSource: (target: SourceTarget) => void;
}) {
  const loaded = state && state.id === candidate.id ? state : null;
  const count = loaded?.phase === 'ready' ? loaded.items.length : 0;
  return <section className="cognition-growth-evidence" data-cognition-growth-evidence>
    <div className="cognition-growth-evidence-head">
      <h4>{t('cognition.growth_evidence_title', '来源证据')}</h4>
      {count > 0 && <span className="cognition-count-badge">{count}</span>}
    </div>
    {(!loaded || loaded.phase === 'loading')
      && <p className="state-row" role="status">{t('cognition.growth_evidence_loading', '正在读取来源证据…')}</p>}
    {loaded?.phase === 'failed' && <>
      <p className="plugin-install-error" role="alert">{t('cognition.growth_evidence_failed', '来源证据读取失败')} · {loaded.error}</p>
      <button type="button" className="text-button" onClick={onRetry}>{t('rendererNext.retry', '重试')}</button>
    </>}
    {loaded?.phase === 'ready' && loaded.items.length === 0
      && <p className="section-empty">{t('cognition.growth_evidence_empty', '没有可核对的来源记录')}</p>}
    {loaded?.phase === 'ready' && loaded.items.length > 0
      && <ul className="cognition-growth-evidence-list">
        {loaded.items.map((item, index) => {
          const title = item.title || item.ref.title
            || (item.ref.kind === 'conversation'
              ? t('cognition.evidence_conversation_generic', '一段对话')
              : t('cognition.evidence_fallback', '来源记录'));
          const stateText = evidenceStateText(t, item);
          const excerpt = item.state === 'available' ? String(item.excerpt || '').trim() : '';
          const openTarget = item.state === 'available' ? item.openTarget : undefined;
          const sourceLines = item.state === 'available' && item.location
            ? t('cognition.activity_source_lines', '原文第 {start}–{end} 行', {
              start: String(item.location.startLine), end: String(item.location.endLine),
            })
            : '';
          return <li key={`${item.ref.kind || 'source'}:${item.ref.id || index}:${index}`}>
            <div className="cognition-growth-evidence-head">
              <strong>{title}</strong>
              <span className="cognition-workspace-note">{sourceKindLabel(t, item.ref)}</span>
            </div>
            {stateText && <p className="cognition-workspace-note">{stateText}</p>}
            {!stateText && !excerpt
              && <p className="cognition-workspace-note">{t('cognition.growth_evidence_no_excerpt', '此来源未保留可读的原文摘录。')}</p>}
            {excerpt && (excerpt.length > 600
              ? <details className="cognition-growth-excerpt">
                <summary>{excerpt.slice(0, 240)}…</summary>
                <p>{excerpt}</p>
              </details>
              : <blockquote className="cognition-growth-excerpt">
                {item.excerptKind === 'conversation_context'
                  && <span className="cognition-growth-excerpt-label">{t('cognition.prototype_context_excerpt', '来源对话节选（供核对）')}</span>}
                <p>{excerpt}</p>
              </blockquote>)}
            {sourceLines && <p className="cognition-workspace-note"
              data-cognition-growth-source-location={`${item.location?.startLine}:${item.location?.endLine}`}>{sourceLines}</p>}
            {!sourceLines && item.state === 'available' && <p className="cognition-workspace-note"
              data-cognition-growth-source-location={openTarget ? 'message' : 'missing'}>
              {openTarget
                ? t('cognition.growth_evidence_location_partial', '来源可定位到对话消息，但未记录行号。')
                : t('cognition.growth_evidence_location_missing', '来源未记录可定位位置。')}
            </p>}
            {openTarget?.attachmentName && <p className="cognition-workspace-note">
              {t('cognition.growth_evidence_attachment', '附件：{name}', { name: openTarget.attachmentName })}
            </p>}
            {openTarget && <button type="button" className="text-button"
              data-cognition-source-open={openTarget.messageId}
              onClick={() => onOpenSource({
                conversationId: openTarget.conversationId,
                messageId: openTarget.messageId,
                title,
                ...(sourceLines ? { location: sourceLines } : {}),
              })}>
              {t('cognition.growth_source_open', '查看原文')}
            </button>}
          </li>;
        })}
      </ul>}
  </section>;
}

const CONTENT_CATEGORIES = [
  ['rule', 'cognition.content_category_rule', '规则'],
  ['preference', 'cognition.content_category_preference', '偏好'],
  ['template', 'cognition.content_category_template', '模板'],
  ['method', 'cognition.content_category_method', '方法'],
  ['lesson', 'cognition.content_category_lesson', '经验教训'],
  ['unclassified', 'cognition.content_category_unclassified', '待分类'],
] as const;

function editLines(value: string): string[] {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function SourceMessageDialog({ t, target, accountGeneration, onClose }: {
  t: T;
  target: SourceTarget;
  accountGeneration: AccountGeneration;
  onClose: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    phase: Phase;
    message?: Awaited<ReturnType<typeof readCognitionSourceMessage>>;
    error?: string;
  }>({ phase: 'loading' });

  useEffect(() => {
    let active = true;
    const account = accountGeneration.current;
    setState({ phase: 'loading' });
    readCognitionSourceMessage(target.conversationId, target.messageId)
      .then(message => {
        if (active && account === accountGeneration.current) setState({ phase: 'ready', message });
      })
      .catch(cause => {
        if (active && account === accountGeneration.current) setState({ phase: 'failed', error: errorText(cause) });
      });
    return () => { active = false; };
  }, [accountGeneration, attempt, target]);

  const message = state.message;
  const role = message?.from === 'user'
    ? t('rendererNext.roleUser', '用户')
    : message?.from === 'system'
      ? t('rendererNext.roleSystem', '系统')
      : t('rendererNext.roleAssistant', '助手');
  return <ContactsDialog title={t('cognition.growth_source_title', '来源原文')}
    description={target.title} onClose={onClose} initialFocus="[data-cognition-source-close]"
    footer={<button type="button" className="secondary-button" data-cognition-source-close onClick={onClose}>
      {t('common.close', '关闭')}
    </button>}>
    <div data-cognition-source-dialog>
      {state.phase === 'loading' && <p className="state-row" role="status">{t('cognition.growth_source_loading', '正在读取来源原文…')}</p>}
      {state.phase === 'failed' && <>
        <p className="plugin-install-error" role="alert">{t('cognition.growth_source_failed', '来源原文读取失败')} · {state.error}</p>
        <button type="button" className="text-button" data-cognition-source-retry
          onClick={() => setAttempt(value => value + 1)}>{t('rendererNext.retry', '重试')}</button>
      </>}
      {state.phase === 'ready' && message && !message.found && <p className="section-empty">
        {t('cognition.growth_source_not_found', '当前可读窗口里找不到这条来源消息；它可能超出最近 500 条或已被删除。')}
      </p>}
      {state.phase === 'ready' && message?.found && <>
        <p className="cognition-workspace-note">
          {[message.conversationTitle || target.title, role, message.at ? dateLabel(message.at) : ''].filter(Boolean).join(' · ')}
        </p>
        {target.location && <p className="cognition-workspace-note">{target.location}</p>}
        {message.deleted
          ? <p className="section-empty" role="status">{t('cognition.growth_source_deleted', '这条来源消息已删除。')}</p>
          : <blockquote className="cognition-growth-excerpt">
            <p>{message.text || t('cognition.growth_source_empty', '这条消息没有可读正文。')}</p>
          </blockquote>}
      </>}
    </div>
  </ContactsDialog>;
}

function CandidateEditor({ t, candidate, busy, error, onSave, onCancel }: {
  t: T;
  candidate: GrowthCandidate;
  busy: boolean;
  error: string;
  onSave: (edit: GrowthCandidateEdit) => void;
  onCancel: () => void;
}) {
  const ontology = candidate.proposalTarget === 'ontology';
  const [summary, setSummary] = useState(candidate.summary || '');
  const [judgment, setJudgment] = useState(candidate.judgment || '');
  const [value, setValue] = useState(candidate.value || '');
  const [contentCategory, setContentCategory] = useState(growthContentCategory(candidate));
  const [suggestedScope, setSuggestedScope] = useState(candidate.suggestedScope || '');
  const [applicable, setApplicable] = useState((candidate.applicableWhen ?? []).join('\n'));
  const [forbidden, setForbidden] = useState((candidate.forbiddenWhen ?? []).join('\n'));
  const [uncertainty, setUncertainty] = useState(candidate.uncertainty || '');
  const [formError, setFormError] = useState('');

  const validate = (): string => {
    if (!summary.trim()) return t('cognition.growth_edit_name_required', '请填写认知名称。');
    if (!judgment.trim()) return t('cognition.growth_edit_content_required', '请填写可复用内容。');
    if (summary.trim().length > 60) return t('cognition.growth_edit_name_too_long', '认知名称最多 60 个字符。');
    if (judgment.trim().length > 4_000) return t('cognition.growth_edit_content_too_long', '可复用内容最多 4000 个字符。');
    if (!ontology && !value.trim()) return t('cognition.growth_edit_value_required', '请填写用途。');
    if (!ontology && value.trim().length > 4_000) return t('cognition.growth_edit_value_too_long', '用途最多 4000 个字符。');
    if (!ontology && !suggestedScope.trim()) return t('cognition.candidate_scope_required', '先填写作用范围：没有范围的资产不会被带入任何任务。');
    if (!ontology && suggestedScope.trim().length > 500) return t('cognition.growth_edit_scope_too_long', '适用范围最多 500 个字符。');
    if (!ontology && editLines(applicable).length > 32) return t('cognition.growth_edit_conditions_limit', '适用场景最多 32 条。');
    if (!ontology && editLines(forbidden).length > 32) return t('cognition.growth_edit_conditions_limit', '禁用场景最多 32 条。');
    if (!ontology && [...editLines(applicable), ...editLines(forbidden)].some(line => line.length > 500))
      return t('cognition.growth_edit_condition_too_long', '每条适用或禁用场景最多 500 个字符。');
    if (!ontology && uncertainty.trim().length > 1_000) return t('cognition.growth_edit_uncertainty_too_long', '不确定性说明最多 1000 个字符。');
    return '';
  };

  const submit = () => {
    const invalid = validate();
    if (invalid) {
      setFormError(invalid);
      return;
    }
    setFormError('');
    onSave({
      summary: summary.trim(),
      judgment: judgment.trim(),
      value: ontology ? String(candidate.value || '') : value.trim(),
      suggestedScope: ontology ? String(candidate.suggestedScope || '') : suggestedScope.trim(),
      applicableWhen: ontology ? (candidate.applicableWhen ?? []) : editLines(applicable),
      forbiddenWhen: ontology ? (candidate.forbiddenWhen ?? []) : editLines(forbidden),
      uncertainty: ontology ? String(candidate.uncertainty || '') : uncertainty.trim(),
      ...(!ontology ? { contentCategory } : {}),
    });
  };

  return <form className="cognition-growth-editor" data-cognition-growth-editor
    onSubmit={event => { event.preventDefault(); if (!busy) submit(); }}>
    <p className="cognition-workspace-note">
      {ontology
        ? t('cognition.growth_edit_ontology_hint', '这里保存的是修改要求；保存后需要重新核对关联的本体建议，不能直接确认保存。')
        : t('cognition.growth_edit_hint', '保存会保留原有来源引用、目标与风险规格；不会改写来源证据。')}
    </p>
    {(formError || error) && <p className="plugin-install-error" role="alert">{formError || error}</p>}
    <label className="cognition-growth-field">
      <span>{t('cognition.capture.name', '认知名称')}</span>
      <input value={summary} maxLength={60} disabled={busy} data-cognition-growth-field="summary"
        onChange={event => setSummary(event.currentTarget.value)} />
    </label>
    <label className="cognition-growth-field">
      <span>{ontology ? t('cognition.ontology_edit_request', '修改要求') : t('cognition.capture.summary', '可复用内容')}</span>
      <textarea value={judgment} maxLength={4_000} rows={5} disabled={busy} data-cognition-growth-field="judgment"
        onChange={event => setJudgment(event.currentTarget.value)} />
    </label>
    {!ontology && <>
      <label className="cognition-growth-field">
        <span>{t('cognition.detail_future_use', '用途')}</span>
        <textarea value={value} maxLength={4_000} rows={3} disabled={busy} data-cognition-growth-field="value"
          onChange={event => setValue(event.currentTarget.value)} />
      </label>
      <label className="cognition-growth-field">
        <span>{t('cognition.content_category', '分类')}</span>
        <select value={contentCategory} disabled={busy} data-cognition-growth-field="contentCategory"
          onChange={event => setContentCategory(event.currentTarget.value)}>
          {CONTENT_CATEGORIES.map(([val, key, fallback]) =>
            <option key={val} value={val}>{t(key, fallback)}</option>)}
        </select>
      </label>
      <label className="cognition-growth-field">
        <span>{t('cognition.candidate_scope_domain', '适用任务')}</span>
        <input value={suggestedScope} maxLength={500} disabled={busy} data-cognition-growth-field="scope"
          onChange={event => setSuggestedScope(event.currentTarget.value)} />
      </label>
      <label className="cognition-growth-field">
        <span>{t('cognition.asset_version_applicable', '适用场景')}</span>
        <textarea value={applicable} rows={2} disabled={busy} data-cognition-growth-field="applicable"
          placeholder={t('cognition.growth_edit_lines_hint', '每行一条')}
          onChange={event => setApplicable(event.currentTarget.value)} />
      </label>
      <label className="cognition-growth-field">
        <span>{t('cognition.asset_version_forbidden', '禁用场景')}</span>
        <textarea value={forbidden} rows={2} disabled={busy} data-cognition-growth-field="forbidden"
          placeholder={t('cognition.growth_edit_lines_hint', '每行一条')}
          onChange={event => setForbidden(event.currentTarget.value)} />
      </label>
      <label className="cognition-growth-field">
        <span>{t('cognition.chain_uncertainty_label', '还不确定的地方')}</span>
        <textarea value={uncertainty} maxLength={1_000} rows={2} disabled={busy} data-cognition-growth-field="uncertainty"
          onChange={event => setUncertainty(event.currentTarget.value)} />
      </label>
    </>}
    <div className="cognition-growth-actions">
      <button type="submit" className="primary-button" disabled={busy} data-cognition-growth-action="save-edit">
        {busy ? t('common.loading', '加载中…') : t('cognition.activity_save_validate', '保存修改并校验')}
      </button>
      <button type="button" className="secondary-button" disabled={busy} data-cognition-growth-action="cancel-edit"
        onClick={onCancel}>{t('common.cancel', '取消')}</button>
    </div>
  </form>;
}

function hardEvidenceHint(t: T, candidate: GrowthCandidate): string {
  const raw = (candidate as { evidenceGate?: { tier?: unknown; distinctTaskCount?: unknown } }).evidenceGate;
  if (!raw || raw.tier !== 'hard_evidence') return '';
  const tasks = Number(raw.distinctTaskCount || 0);
  return tasks >= 2
    ? t('cognition.growth_hard_evidence_multi', '优先核对 · 跨 {n} 个任务硬证据', { n: String(tasks) })
    : t('cognition.growth_hard_evidence', '优先核对 · 含硬证据');
}

const SCAN_FIELD_LABELS: Record<string, [string, string]> = {
  name: ['cognition.capture.name', '认知名称'],
  module: ['cognition.growth_scan_field_module', '所属模块'],
  requirement: ['cognition.capture.summary', '规则正文'],
  conversationGuidance: ['cognition.growth_scan_field_guidance', '对话注入正文'],
  condition: ['cognition.formation_conditions', '适用条件'],
  exception: ['cognition.formation_exception', '例外'],
  strength: ['cognition.formation_strength', '采用要求'],
  effect: ['cognition.formation_effect', '对后续任务的影响'],
  access: ['cognition.formation_status', '状态与使用权限'],
  description: ['cognition.formation_description', '含义与说明'],
  aliases: ['cognition.formation_aliases', '其他名称'],
  type: ['cognition.type', '类型'],
  subject: ['cognition.formation_subject', '主体'],
  definition: ['cognition.formation_relation', '关系'],
  value: ['cognition.formation_value', '取值'],
  body: ['cognition.detail_content_label', '正文内容'],
};

function scanFieldLabel(t: T, key: string): string {
  const entry = SCAN_FIELD_LABELS[key];
  return entry ? t(entry[0], entry[1]) : t('cognition.growth_scan_field_other', '内容字段');
}

function scanActionLabel(t: T, action: string): string {
  if (action === 'modify') return t('cognition.scan_action_modify', '更新内容');
  if (action === 'create') return t('cognition.scan_action_create', '新增内容');
  if (action === 'merge') return t('cognition.scan_action_merge', '合并');
  if (action === 'archive_delete') return t('cognition.scan_action_archive', '归档 / 移出认知');
  return t('cognition.activity_check', '需要核对');
}

function InboxReviewWorkbench({ t, item, busy, error, onBack, onAction, onOpenOntology }: {
  t: T;
  item: InboxItem;
  busy: boolean;
  error: string;
  onBack: () => void;
  onAction: (action: InboxAction) => void;
  onOpenOntology?: (recordId?: string, version?: number) => void;
}) {
  const scan = item.scan;
  const actions = directInboxActions(item);
  const ontologyTargetRef = inboxOntologyTargetRef(item);
  const targetLabel = scan?.target
    ? `${scan.moduleTitle ? `${scan.moduleTitle} · ` : ''}${scan.target.title || ''}${scan.target.version ? ` · v${scan.target.version}` : ''}`
    : '';
  const mergeLabel = scan?.mergeInto
    ? `${scan.mergeInto.title || ''}${scan.mergeInto.version ? ` · v${scan.mergeInto.version}` : ''}`
    : '';
  const counts = scan?.evidenceCounts;
  const evidenceItems = scan?.evidenceItems ?? [];
  const createFields = scan?.createRecord
    ? [
      [t('cognition.capture.name', '名称'), scan.createRecord.name],
      [t('cognition.formation_description', '说明'), scan.createRecord.description],
      [t('cognition.capture.summary', '正文内容'), scan.createRecord.requirement],
      [t('cognition.formation_value', '取值'), scan.createRecord.value],
    ].filter(([, val]) => String(val || '').trim())
    : [];

  return (
    <div className="cognition-review-workbench" data-cognition-inbox-workbench={item.id}>
      <button type="button" className="text-button cognition-growth-back" onClick={onBack}>
        <Icon name="chevron-left" />{t('common.back', '返回')}
      </button>

      <header className="cognition-review-head">
        <div className="cognition-review-badges">
          <span className="cognition-review-kind-pill is-ontology">
            {scan ? scanActionLabel(t, scan.action) : t('cognition.growth_other_badge', '待处理')}
          </span>
          {targetLabel && <span className="cognition-pill">{targetLabel}</span>}
          {ontologyTargetRef && onOpenOntology && (
            <button
              type="button"
              className="text-button"
              data-cognition-inbox-open-ontology={ontologyTargetRef}
              onClick={() => onOpenOntology(ontologyTargetRef)}
            >
              {t('chat.cognition_save.open_ontology', '查看本体')}
            </button>
          )}
          {item.at && <span className="cognition-workspace-note">{dateLabel(item.at)}</span>}
        </div>
        <h3>{item.title}</h3>
      </header>

      {error && <p className="plugin-install-error" role="alert">{error}</p>}

      {item.detail && item.detail !== item.title && (
        <section className="cognition-review-section">
          <h4>{t('cognition.review_reason_heading', '调整原因')}</h4>
          <p className="cognition-review-rationale">{item.detail}</p>
        </section>
      )}

      {scan && (
        <section className="cognition-review-section" data-cognition-scan-diff>
          <div className="cognition-review-section-head">
            <h4>{t('cognition.detail_changes', '变更对照')}</h4>
            {mergeLabel && <span className="cognition-workspace-note">
              {t('cognition.growth_scan_merge_keep', '并入')}：{mergeLabel}
            </span>}
          </div>

          {createFields.length > 0 && (
            <dl className="cognition-review-create-card">
              {createFields.flatMap(([label, val]) => [
                <dt key={`dt:${label}`}>{label}</dt>,
                <dd key={`dd:${label}`}>{val}</dd>,
              ])}
            </dl>
          )}

          {scan.patch && scan.patch.length > 0 && (
            <div className="cognition-diff-fields">
              {scan.patch.map(row => {
                const hasBefore = row.before !== undefined;
                return (
                  <div key={row.key} className="cognition-diff-field" data-cognition-scan-field={row.key}>
                    <div className="cognition-diff-field-title">{scanFieldLabel(t, row.key)}</div>
                    {row.structured ? (
                      <p className="cognition-workspace-note">
                        {t('cognition.growth_scan_field_structured', '结构化取值已变更，请在批准前确认对象范围。')}
                      </p>
                    ) : hasBefore ? (
                      <div className="cognition-diff-pair">
                        <div className="cognition-diff-box is-del">
                          <span className="cognition-diff-tag">- {t('cognition.formation_before', '修改前')}</span>
                          <p>{row.before || t('cognition.diff_empty', '（空）')}</p>
                        </div>
                        <div className="cognition-diff-box is-add">
                          <span className="cognition-diff-tag">+ {t('cognition.formation_after', '修改后')}</span>
                          <p>{row.value || t('cognition.diff_removed', '（删除此项）')}</p>
                        </div>
                      </div>
                    ) : (
                      <div className="cognition-diff-box is-add">
                        <span className="cognition-diff-tag">+ {t('cognition.diff_added', '拟写入')}</span>
                        <p>{row.value || t('cognition.activity_not_recorded', '未记录')}</p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {scan.skillPatch && (
            <div className="cognition-diff-field">
              <div className="cognition-diff-field-title">
                {t('cognition.growth_scan_skill_patch', '技能文件变更')} · <code>{scan.skillPatch.file}</code>
              </div>
              <div className="cognition-diff-pair">
                {scan.skillPatch.find && (
                  <div className="cognition-diff-box is-del">
                    <span className="cognition-diff-tag">- {t('cognition.formation_before', '修改前')}</span>
                    <p>{scan.skillPatch.find}</p>
                  </div>
                )}
                {(scan.skillPatch.replace || scan.skillPatch.content) && (
                  <div className="cognition-diff-box is-add">
                    <span className="cognition-diff-tag">+ {t('cognition.formation_after', '修改后')}</span>
                    <p>{scan.skillPatch.replace || scan.skillPatch.content}</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {!createFields.length && !scan.patch?.length && !scan.skillPatch && (
            <p className="cognition-workspace-note">{t('cognition.scan_no_diff_preview', '本次操作将按上述调整原因执行归档或合并。')}</p>
          )}
        </section>
      )}

      {(counts || evidenceItems.length > 0 || (scan?.evidenceLabels?.length ?? 0) > 0) && (
        <section className="cognition-review-section">
          <div className="cognition-review-section-head">
            <h4>{t('cognition.growth_scan_evidence_title', '判断依据与出处')}</h4>
            {counts && (
              <span className="cognition-workspace-note">
                {t('cognition.growth_scan_evidence_counts', '对话 {conversations} · 复盘 {reviews} · 采用 {usage} · 结构 {structural}', {
                  conversations: String(counts.conversations),
                  reviews: String(counts.reviews),
                  usage: String(counts.usage),
                  structural: String(counts.structural),
                })}
              </span>
            )}
          </div>
          {evidenceItems.length > 0 ? (
            <ul className="cognition-growth-evidence-list">
              {evidenceItems.map((ev, idx) => (
                <li key={idx}>
                  <div className="cognition-growth-evidence-head">
                    <strong>{ev.title || (ev.kind === 'review' ? t('cognition.source_kstar_review', '任务复盘') : t('cognition.source_conversation', '历史对话'))}</strong>
                    <span className="cognition-workspace-note">
                      {[ev.kind === 'review' ? t('cognition.source_kstar_review', '复盘') : t('cognition.source_conversation', '对话'),
                        ev.outcome ? outcomeLabel(t, ev.outcome) : '',
                        ev.turns ? `${ev.turns} 轮` : ''].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  {ev.text && <blockquote className="cognition-growth-excerpt"><p>{ev.text}</p></blockquote>}
                </li>
              ))}
            </ul>
          ) : scan?.evidenceLabels?.length ? (
            <ul className="cognition-growth-evidence-list">
              {scan.evidenceLabels.map((label, idx) => (
                <li key={idx}><p className="cognition-workspace-note">{label}</p></li>
              ))}
            </ul>
          ) : null}
        </section>
      )}

      <footer className="cognition-review-footer">
        {actions.length > 0 ? (
          <div className="cognition-growth-actions">
            {actions.map(action => {
              const isPrimary = action === 'approve' || action === 'claim';
              const isDanger = action === 'reject';
              return (
                <button
                  key={action}
                  type="button"
                  className={isPrimary ? 'primary-button' : `secondary-button${isDanger ? ' cognition-action-danger' : ''}`}
                  disabled={busy}
                  data-cognition-inbox-action={action}
                  onClick={() => onAction(action)}
                >
                  {inboxActionLabel(t, action, item)}
                </button>
              );
            })}
          </div>
        ) : (
          <p className="cognition-workspace-note">{t('cognition.growth_no_actions', '这条建议目前只能查看，暂时不能在这里处理。')}</p>
        )}
      </footer>
    </div>
  );
}

function EpisodeReviewWorkbench({
  t,
  episodeRow,
  accountGeneration,
  busy,
  onBack,
  onCompleted,
}: {
  t: T;
  episodeRow: KstarEpisodeRow;
  accountGeneration: AccountGeneration;
  busy: boolean;
  onBack: () => void;
  onCompleted: (receipt: string) => void;
}) {
  const [loadState, setLoadState] = useState<Phase>('loading');
  const [loadError, setLoadError] = useState('');
  const [episode, setEpisode] = useState<KstarEpisodeDetail | null>(null);
  const [review, setReview] = useState<KstarEpisodeReview>(null);
  const [reviewState, setReviewState] = useState<KstarReviewState>();
  const [trace, setTrace] = useState<KstarTrace | null>(null);
  const [traceError, setTraceError] = useState('');
  const [decision, setDecision] = useState<{ verdict: KstarVerdict; revision: string } | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const mounted = useRef(true);
  const reqToken = useRef(0);
  const lock = useRef(false);

  const load = useCallback(async () => {
    const req = ++reqToken.current;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && req === reqToken.current && account === accountGeneration.current;
    setLoadState('loading');
    setLoadError('');
    setTrace(null);
    setTraceError('');
    try {
      const [epRes, revRes] = await Promise.all([
        readKstarEpisode(episodeRow.id),
        readKstarReviewState(episodeRow.id),
      ]);
      if (!isCurrent()) return;
      setEpisode(epRes.episode);
      setReview(epRes.review);
      setReviewState(revRes.review);
      setLoadState('ready');
      if (epRes.episode.traceRef) {
        readKstarTrace(epRes.episode.traceRef).then(
          tr => { if (isCurrent()) setTrace(tr); },
          err => { if (isCurrent()) setTraceError(errorText(err)); },
        );
      }
    } catch (cause) {
      if (!isCurrent()) return;
      setLoadError(errorText(cause));
      setLoadState('failed');
    }
  }, [accountGeneration, episodeRow.id]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      reqToken.current += 1;
    };
  }, [load]);

  const submitDecision = async () => {
    if (!decision || lock.current) return;
    lock.current = true;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && account === accountGeneration.current;
    setSubmitBusy(true);
    setSubmitError('');
    try {
      const receipt = await confirmKstarReview(episodeRow.id, decision.verdict, decision.revision, decisionReason.trim());
      if (!isCurrent()) return;
      const latest = await readKstarReviewState(episodeRow.id);
      if (!isCurrent()) return;
      const expected = decision.verdict === 'skip' ? 'unknown' : 'confirmed';
      if (latest.review?.reviewState !== expected || latest.review.revision !== receipt.revision) {
        setSubmitError(t('rendererNext.kstar.reviewStateMismatch', '已收到写入回执，当前审阅状态与决定不一致。'));
        return;
      }
      setDecision(null);
      onCompleted(t('rendererNext.kstar.reviewReceipt', '已裁决：{verdict}', {
        verdict: verdictLabel(t, decision.verdict),
      }));
    } catch (cause) {
      if (!isCurrent()) return;
      setSubmitError(errorText(cause));
      void load();
    } finally {
      lock.current = false;
      if (mounted.current && account === accountGeneration.current) setSubmitBusy(false);
    }
  };

  const displayReview = reviewState?.revision ? reviewState : review;
  const expectedResult = displayReview?.expectedResult || episodeRow.expectedResult;
  const actualResult = displayReview?.actualResult || episodeRow.actualResult;
  const canConfirm = Boolean(reviewState?.canConfirm && reviewState.revision);

  return (
    <div className="cognition-review-workbench" data-cognition-review-workbench={episodeRow.id}>
      <button type="button" className="text-button cognition-growth-back" onClick={onBack}>
        <Icon name="chevron-left" />{t('common.back', '返回')}
      </button>

      <header className="cognition-review-head">
        <div className="cognition-review-badges">
          <span className="cognition-review-kind-pill is-review">{t('cognition.review_kind_badge', '任务复盘裁决')}</span>
          <span className="cognition-status-pill" data-state={episode?.status || episodeRow.status || 'unknown'}>
            {episodeStatusLabel(t, episode?.status || episodeRow.status)}
          </span>
          {(episode?.at || episodeRow.createdAt) && (
            <span className="cognition-workspace-note">{dateLabel(episode?.at || episodeRow.createdAt)}</span>
          )}
        </div>
        <h3>{episode?.goal || episodeRow.goal || t('rendererNext.kstar.untitled', '未命名任务')}</h3>
      </header>

      {loadState === 'loading' && <p className="state-row" role="status">{t('rendererNext.kstar.detailLoading', '正在读取复盘详情…')}</p>}
      {loadState === 'failed' && (
        <div className="plugin-install-error" role="alert">
          {loadError}
          <button type="button" className="text-button" onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}

      {loadState === 'ready' && (
        <>
          {(expectedResult || actualResult) && (
            <section className="cognition-review-section">
              <h4>{t('cognition.review_compare_title', '预期与实际对照')}</h4>
              <div className="cognition-review-compare">
                <div className="cognition-review-compare-card">
                  <span>{t('rendererNext.kstar.expected', '预期结果')}</span>
                  <p>{expectedResult || t('cognition.activity_not_recorded', '未记录')}</p>
                </div>
                <div className="cognition-review-compare-card">
                  <span>{t('rendererNext.kstar.actual', '实际结果')}</span>
                  <p>{actualResult || t('cognition.activity_not_recorded', '未记录')}</p>
                </div>
              </div>
            </section>
          )}

          {episode?.finalText && (
            <section className="cognition-review-section">
              <h4>{t('rendererNext.kstar.conclusion', '交付结论')}</h4>
              <p className="cognition-review-rationale">{episode.finalText}</p>
            </section>
          )}

          {(displayReview?.outcome || displayReview?.attribution || displayReview?.lesson) && (
            <section className="cognition-review-section">
              <h4>{t('cognition.review_diagnosis_title', '复盘判断与沉淀')}</h4>
              <dl className="plugin-facts">
                {displayReview.outcome && <>
                  <dt>{t('rendererNext.kstar.outcome', '复盘结论')}</dt>
                  <dd>{outcomeLabel(t, displayReview.outcome)}</dd>
                </>}
                {displayReview.attribution && <>
                  <dt>{t('rendererNext.kstar.attribution', '归因')}</dt>
                  <dd>{t(`cognition.attribution_${displayReview.attribution}`, displayReview.attribution)}</dd>
                </>}
                {displayReview.lesson && <>
                  <dt>{t('rendererNext.kstar.lesson', '可复用经验')}</dt>
                  <dd>{displayReview.lesson}</dd>
                </>}
              </dl>
            </section>
          )}

          <details className="cognition-review-trace-fold">
            <summary>{t('cognition.review_trace_fold', '技术溯源（会话与轨迹）')}</summary>
            <dl className="plugin-facts">
              <dt>{t('rendererNext.kstar.session', '会话')}</dt><dd>{episode?.sessionId || '—'}</dd>
            </dl>
            {traceError && <p className="cognition-workspace-note">{traceError}</p>}
            {trace && trace.nodes.length > 0 && (
              <div className="kstar-trace-list">
                {trace.nodes.slice(0, 10).map((node, index) => (
                  <div className="kstar-trace-row" key={`${node.stage}:${node.primaryId || index}`}>
                    <span className="kstar-trace-stage">{node.stage}</span>
                    <span className="kstar-trace-status">{node.status}</span>
                    <span className="kstar-trace-summary">{[node.source, node.summary].filter(Boolean).join(' · ') || '—'}</span>
                  </div>
                ))}
              </div>
            )}
          </details>

          <footer className="cognition-review-footer">
            {canConfirm ? (
              <div className="cognition-growth-actions">
                <button type="button" className="primary-button" disabled={busy || submitBusy}
                  data-kstar-verdict="met" onClick={() => setDecision({ verdict: 'met', revision: reviewState!.revision! })}>
                  {t('rendererNext.kstar.verdictMet', '符合预期')}
                </button>
                <button type="button" className="secondary-button" disabled={busy || submitBusy}
                  data-kstar-verdict="partial" onClick={() => setDecision({ verdict: 'partial', revision: reviewState!.revision! })}>
                  {t('rendererNext.kstar.verdictPartial', '部分符合')}
                </button>
                <button type="button" className="secondary-button" disabled={busy || submitBusy}
                  data-kstar-verdict="not_met" onClick={() => setDecision({ verdict: 'not_met', revision: reviewState!.revision! })}>
                  {t('rendererNext.kstar.verdictNotMet', '未达预期')}
                </button>
                <button type="button" className="text-button" disabled={busy || submitBusy}
                  data-kstar-verdict="skip" onClick={() => setDecision({ verdict: 'skip', revision: reviewState!.revision! })}>
                  {t('rendererNext.kstar.verdictSkip', '跳过确认')}
                </button>
              </div>
            ) : (
              <p className="cognition-workspace-note">{t('rendererNext.kstar.reviewReadOnly', '该复盘当前不可再裁决。')}</p>
            )}
          </footer>
        </>
      )}

      {decision && (
        <ContactsDialog
          title={t('rendererNext.kstar.decisionTitle', '确认复盘裁决')}
          description={t('rendererNext.kstar.decisionDescription', '提交后会记录本次任务评估结论，供后续能力演进参考。')}
          onClose={() => { if (!submitBusy) { setDecision(null); setSubmitError(''); } }}
          initialFocus="[data-kstar-decision-cancel]"
          footer={<>
            <button type="button" className="secondary-button" data-kstar-decision-cancel disabled={submitBusy}
              onClick={() => { if (!submitBusy) { setDecision(null); setSubmitError(''); } }}>{t('common.cancel', '取消')}</button>
            <button type="button" className="primary-button" data-kstar-decision-confirm disabled={submitBusy}
              onClick={() => void submitDecision()}>{submitBusy ? t('rendererNext.kstar.reviewSubmitting', '正在写入…') : t('rendererNext.kstar.reviewSubmit', '提交裁决')}</button>
          </>}>
          <div className="kstar-decision" data-kstar-decision-dialog data-kstar-decision={decision.verdict}>
            <p><strong>{t('rendererNext.kstar.selectedVerdict', '所选裁决：')}</strong>{verdictLabel(t, decision.verdict)}</p>
            {decision.verdict !== 'met' && (
              <>
                <label htmlFor="kstar-decision-reason">{t('rendererNext.kstar.reasonOptional', '补充说明（可选）')}</label>
                <textarea id="kstar-decision-reason" data-kstar-decision-reason rows={3} value={decisionReason}
                  disabled={submitBusy} onChange={(event) => setDecisionReason(event.target.value)} />
              </>
            )}
            {submitError && <p className="plugin-install-error" role="alert" data-kstar-decision-error>{submitError}</p>}
          </div>
        </ContactsDialog>
      )}
    </div>
  );
}

const EVOLUTION_GATE_LABELS: Record<string, [string, string]> = {
  structure: ['cognition.growth_evolution_gate_structure', '结构校验'],
  eval_cases: ['cognition.growth_evolution_gate_eval', '回归用例'],
  security_scan: ['cognition.growth_evolution_gate_security', '安全扫描'],
  staged_ceiling: ['cognition.growth_evolution_gate_ceiling', '灰度上限'],
};

function evolutionStatusLabel(t: T, proposal: SkillEvolutionProposal): string {
  const key = `skills.evolution.status_${proposal.status}`;
  const labels: Record<string, string> = {
    staged: '待确认', confirmed: '已确认（待写入）', promoted: '已晋升',
    rejected: '已拒绝', rolled_back: '已回退',
  };
  return t(key, labels[proposal.status] || t('cognition.growth_evolution_status_unknown', '状态待核对'));
}

function evolutionErrorText(t: T, cause: unknown): string {
  const reason = errorText(cause);
  if (/proposal is not staged/i.test(reason)) return t('cognition.growth_evolution_not_staged', '这条提案已不在待确认状态，请刷新。');
  if (/proposal changed before confirmation|binding changed|confirmation record missing or changed/i.test(reason))
    return t('cognition.growth_evolution_changed', '提案在你确认前发生了变化，请刷新核对。');
  if (/proposal is not confirmed/i.test(reason)) return t('cognition.growth_evolution_not_confirmed', '这条提案还没有确认，不能直接写入技能正文。');
  if (/not confirmed|invalid user acknowledgement|confirmation owner mismatch/i.test(reason))
    return t('cognition.growth_evolution_not_confirmed', '没有完成确认，请重新核对后重试。');
  return errorCode(cause)
    ? t('cognition.growth_evolution_action_failed', '技能演进操作没有完成，请刷新后重试。')
    : t('skills.evolution.action_failed_with', '操作失败：{reason}', { reason });
}

function EvolutionReviewWorkbench({
  t,
  proposal,
  busy,
  error,
  onBack,
  onAction,
}: {
  t: T;
  proposal: SkillEvolutionProposal;
  busy: boolean;
  error: string;
  onBack: () => void;
  onAction: (action: EvolutionAction) => void;
}) {
  return (
    <div className="cognition-review-workbench" data-cognition-evolution-id={proposal.id} data-cognition-evolution-status={proposal.status}>
      <button type="button" className="text-button cognition-growth-back" onClick={onBack}>
        <Icon name="chevron-left" />{t('common.back', '返回')}
      </button>

      <header className="cognition-review-head">
        <div className="cognition-review-badges">
          <span className="cognition-review-kind-pill is-skill">{t('skills.evolution.label', '技能演进')}</span>
          <span className="cognition-pill">{evolutionStatusLabel(t, proposal)}</span>
          {proposal.baseVersion && <span className="cognition-pill is-version">v{proposal.baseVersion}</span>}
          {proposal.createdAt && <span className="cognition-workspace-note">{dateLabel(proposal.createdAt)}</span>}
        </div>
        <h3>{proposal.title || proposal.skillId}</h3>
      </header>

      {error && <p className="plugin-install-error" role="alert">{error}</p>}

      {proposal.rationale && (
        <section className="cognition-review-section">
          <h4>{t('cognition.review_reason_heading', '演进原因与改动说明')}</h4>
          <p className="cognition-review-rationale">{proposal.rationale}</p>
        </section>
      )}

      {proposal.gates.length > 0 && (
        <section className="cognition-review-section">
          <h4>{t('cognition.evolution_gates_title', '安全与质量门禁检查')}</h4>
          <div className="cognition-evolution-gates">
            {proposal.gates.map(gate => {
              const entry = EVOLUTION_GATE_LABELS[gate.gate];
              const label = entry ? t(entry[0], entry[1]) : gate.gate;
              return (
                <span key={gate.gate} className={`cognition-gate-pill ${gate.ok ? 'is-pass' : 'is-fail'}`}>
                  {label} · {t(gate.ok ? 'skills.evolution.gate_passed' : 'skills.evolution.gate_failed', gate.ok ? '通过' : '未通过')}
                </span>
              );
            })}
          </div>
        </section>
      )}

      <footer className="cognition-review-footer">
        <div className="cognition-growth-actions">
          {proposal.status === 'staged' && (
            <button type="button" className="primary-button" disabled={busy}
              data-cognition-evolution-action="confirm"
              onClick={() => onAction('confirm')}>
              {t('skills.evolution.confirm', '确认提案')}
            </button>
          )}
          {proposal.status === 'confirmed' && (
            <button type="button" className="primary-button" disabled={busy}
              data-cognition-evolution-action="promote"
              onClick={() => onAction('promote')}>
              {t('skills.evolution.promote', '晋升到正文')}
            </button>
          )}
          {(proposal.status === 'staged' || proposal.status === 'confirmed') && (
            <button type="button" className="secondary-button cognition-action-danger" disabled={busy}
              data-cognition-evolution-action="reject"
              onClick={() => onAction('reject')}>
              {t('skills.evolution.reject', '拒绝')}
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}

function CandidateDetail({ t, candidate, evidence, busy, error, editing, onAction, onRetryEvidence, onBack, onEdit, onCancelEdit, onSaveEdit, onOpenSource, onOpenOntology }: {
  t: T;
  candidate: GrowthCandidate;
  evidence: { id: string; phase: Phase; items: GrowthEvidence[]; error: string } | null;
  busy: boolean;
  error: string;
  editing: boolean;
  onAction: (action: CandidateAction) => void;
  onRetryEvidence: () => void;
  onBack: () => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (edit: GrowthCandidateEdit) => void;
  onOpenSource: (target: SourceTarget) => void;
  onOpenOntology?: (recordId?: string, version?: number) => void;
}) {
  const done = ['confirmed', 'integrated', 'rejected', 'ignored', 'expired', 'superseded'].includes(candidate.status)
    || Boolean(candidate.contentPurgedAt);
  const capabilities = candidate.capabilities;
  const recheckRequired = growthOntologyRecheckRequired(candidate);
  const canPromote = !done && !recheckRequired && capabilities.eligibility !== 'ineligible'
    && (capabilities.canPromote === true || capabilities.canConfirm === true);
  const canEdit = !done && capabilities.canEdit === true;
  const canDefer = !done && capabilities.canDefer === true;
  const canReject = !done && capabilities.canReject === true;
  const title = growthCandidateTitle(candidate) || t('cognition.candidate_untitled', '未命名候选');
  const at = done ? candidate.updatedAt || candidate.createdAt : candidate.createdAt || candidate.updatedAt;
  const target = candidate.proposalTarget === 'ontology'
    ? t('cognition.tab_ontology', '本体')
    : candidate.proposalTarget === 'skill'
      ? t('cognition.tab_skill', '认知技能')
      : '';
  const ontologyTargetRef = candidateOntologyTargetRef(candidate);
  const canOpenOntology = Boolean(
    onOpenOntology && (
      candidate.ontologyHandoff?.recordIds?.length
      || candidate.ontologyHandoff?.moduleIds?.length
      || ontologyTargetRef
      || candidate.proposalTarget === 'ontology'
    ),
  );
  return <div className="cognition-review-workbench" data-cognition-growth-detail-id={candidate.id}>
    <button type="button" className="text-button cognition-growth-back" onClick={onBack}>
      <Icon name="chevron-left" />{t('common.back', '返回')}
    </button>
    <header className="cognition-review-head">
      <div className="cognition-review-badges">
        <span className={`cognition-review-kind-pill ${candidate.proposalTarget === 'skill' ? 'is-skill' : 'is-ontology'}`}>
          {target || sourceLabel(t, candidate)}
        </span>
        <span className="cognition-pill">{statusLabel(t, candidate)}</span>
        {canOpenOntology && (
          <button
            type="button"
            className="text-button"
            data-cognition-candidate-open-ontology={ontologyTargetRef || ''}
            onClick={() => onOpenOntology?.(ontologyTargetRef)}
          >
            {t('chat.cognition_save.open_ontology', '查看本体')}
          </button>
        )}
        <span className="cognition-workspace-note">{[reasonLabel(t, candidate), dateLabel(at)].filter(Boolean).join(' · ')}</span>
      </div>
      <h3>{title}</h3>
    </header>
    {error && !editing && <p className="plugin-install-error" role="alert">{error}</p>}
    {recheckRequired && <p className="cognition-growth-warning" role="status">
      {(candidate.ontologyFormation?.blockedReasons ?? []).includes('candidate_edited_requires_ontology_review')
        ? t('cognition.formation_edited_review', '你已修改认知内容，关联本体建议仍基于旧内容；请重新核对整体变化后再确认。')
        : t('cognition.growth_ontology_blocked', '关联变化尚不能保存，需要重新核对或提取。')}
    </p>}
    {editing ? <CandidateEditor t={t} candidate={candidate} busy={busy} error={error}
      onSave={onSaveEdit} onCancel={onCancelEdit} /> : <>
      <dl className="plugin-facts">
        <dt>{t('cognition.asset_version_diff_scope', '适用范围')}</dt><dd>{scopeLabel(t, candidate)}</dd>
        <dt>{t('cognition.type', '类型')}</dt><dd>{typeLabel(t, candidate)}</dd>
        <dt>{t('cognition.capture.risk', '风险等级')}</dt><dd>{riskLabel(t, candidate)}</dd>
        {hardEvidenceHint(t, candidate) && <><dt>{t('cognition.growth_evidence_priority', '核对参考')}</dt><dd>{hardEvidenceHint(t, candidate)}</dd></>}
      </dl>
      <section className="cognition-review-section">
        <h4>{t('cognition.detail_content_label', '建议保存的内容')}</h4>
        <p className="cognition-review-rationale">{candidate.judgment || t('cognition.activity_not_recorded', '未记录')}</p>
        {candidate.value && <><h4>{t('cognition.detail_future_use', '用途')}</h4><p>{candidate.value}</p></>}
        {candidate.uncertainty && <><h4>{t('cognition.chain_uncertainty_label', '还不确定的地方')}</h4><p>{candidate.uncertainty}</p></>}
        {candidate.capabilities.eligibility === 'ineligible' && <p className="cognition-growth-warning" role="status">
          {t('cognition.growth_ineligible_hint', '这条内容还不够格成为正式认知；先修改到合格后再确认。')}
        </p>}
      </section>
    </>}
    <EvidenceBlock t={t} candidate={candidate} state={evidence} onRetry={onRetryEvidence} onOpenSource={onOpenSource} />
    {!editing && busy && <p className="cognition-workspace-note" role="status">{t('common.loading', '加载中…')}</p>}
    {!editing && !done && (canPromote || canEdit || canDefer || canReject) && (
      <footer className="cognition-review-footer">
        <div className="cognition-growth-actions">
          {canPromote && <button type="button" className="primary-button" disabled={busy}
            data-cognition-growth-action="promote" onClick={() => onAction('promote')}>{promoteLabel(t, candidate)}</button>}
          {canEdit && <button type="button" className="secondary-button" disabled={busy}
            data-cognition-growth-action="edit" onClick={onEdit}>{t('cognition.activity_edit_content', '修改内容')}</button>}
          {canDefer && <button type="button" className="secondary-button" disabled={busy}
            data-cognition-growth-action="defer" onClick={() => onAction('defer')}>{t('cognition.activity_defer', '稍后处理')}</button>}
          {canReject && <button type="button" className="secondary-button cognition-action-danger" disabled={busy}
            data-cognition-growth-action="reject" onClick={() => onAction('reject')}>{t('cognition.candidate_reject', '不保存')}</button>}
        </div>
      </footer>
    )}
    {!editing && !done && !canPromote && !canEdit && !canDefer && !canReject
      && <p className="section-empty">{t('cognition.growth_no_actions', '这条建议目前只能查看，暂时不能在这里处理。')}</p>}
    {!editing && done && <p className="cognition-workspace-note">{t('cognition.growth_done_readonly', '已处理的建议只读；结果以这里读回的状态为准。')}</p>}
  </div>;
}

function CandidateActionDialog({ t, candidate, action, busy, error, onClose, onConfirm }: {
  t: T; candidate: GrowthCandidate; action: CandidateAction; busy: boolean; error: string;
  onClose: () => void; onConfirm: () => void;
}) {
  const promote = action === 'promote';
  const title = promote
    ? t('cognition.growth_confirm_title', '确认保存这条认知')
    : t('cognition.growth_reject_title', '确认拒绝这条建议');
  const description = promote
    ? t('cognition.growth_promote_description', '请核对内容、适用范围与来源证据；保存结果以读回状态为准。')
    : t('cognition.growth_reject_description', '拒绝后这条建议会从待审批中移除；读回确认前不会显示为已拒绝。');
  return <ContactsDialog title={title} description={description} onClose={onClose}
    initialFocus="[data-cognition-growth-cancel]" footer={<>
      <button type="button" className="secondary-button" disabled={busy} data-cognition-growth-cancel onClick={onClose}>
        {t('common.cancel', '取消')}
      </button>
      <button type="button" className="primary-button" disabled={busy} data-cognition-growth-confirm onClick={onConfirm}>
        {busy ? t('common.loading', '加载中…') : promote ? promoteLabel(t, candidate) : t('cognition.growth_reject_confirm', '拒绝')}
      </button>
    </>}>
    <p><strong>{growthCandidateTitle(candidate) || t('cognition.candidate_untitled', '未命名候选')}</strong></p>
    <p className="cognition-workspace-note">
      {[scopeLabel(t, candidate), typeLabel(t, candidate), reasonLabel(t, candidate)].join(' · ')}
    </p>
    {candidate.judgment && <p className="cognition-growth-dialog-copy">{candidate.judgment.slice(0, 600)}</p>}
    {promote && candidate.risk === 'high'
      && <p className="cognition-growth-warning" role="status">{t('cognition.candidate_high_risk_confirm', '这是高风险资产变更。确认继续保存吗？')}</p>}
    {promote && candidate.capabilities.kstarDraftApproval === true
      && <p className="cognition-workspace-note">{t('cognition.activity_draft_review_hint', '批准此改动会同时确认对应的任务复盘。')}</p>}
    {error && <p className="plugin-install-error" role="alert">{error}</p>}
  </ContactsDialog>;
}

function InboxActionDialog({ t, item, action, busy, error, onClose, onConfirm }: {
  t: T; item: InboxItem; action: InboxAction; busy: boolean; error: string;
  onClose: () => void; onConfirm: () => void;
}) {
  return <ContactsDialog title={inboxActionLabel(t, action, item)} onClose={onClose}
    initialFocus="[data-cognition-inbox-cancel]" footer={<>
      <button type="button" className="secondary-button" disabled={busy} data-cognition-inbox-cancel onClick={onClose}>
        {t('common.cancel', '取消')}
      </button>
      <button type="button" className="primary-button" disabled={busy} data-cognition-inbox-confirm onClick={onConfirm}>
        {busy ? t('common.loading', '加载中…') : t('common.confirm', '确认')}
      </button>
    </>}>
    <p><strong>{item.title}</strong></p>
    {item.detail && item.detail !== item.title && <p className="cognition-growth-dialog-copy">{item.detail}</p>}
    {action === 'claim' && <p className="cognition-workspace-note">
      {t('cognition.growth_claim_note', '保留这条后，同组冲突的另一条会先被拒绝；保留的这条仍需通过完整确认检查。')}
    </p>}
    {error && <p className="plugin-install-error" role="alert">{error}</p>}
  </ContactsDialog>;
}

function EvolutionDialog({ t, proposal, action, busy, error, onClose, onConfirm }: {
  t: T; proposal: SkillEvolutionProposal; action: EvolutionAction; busy: boolean; error: string;
  onClose: () => void; onConfirm: () => void;
}) {
  const promote = action === 'promote';
  const reject = action === 'reject';
  const gates = proposal.gates.map(gate => {
    const entry = EVOLUTION_GATE_LABELS[gate.gate];
    return `${entry ? t(entry[0], entry[1]) : t('cognition.growth_evolution_gate_unknown', '检查项')}：${t(gate.ok ? 'skills.evolution.gate_passed' : 'skills.evolution.gate_failed', gate.ok ? '通过' : '未通过')}`;
  }).join(' · ');
  const title = reject
    ? t('skills.evolution.reject_title', '拒绝技能演进提案')
    : promote
      ? t('skills.evolution.promote', '晋升到正文')
      : t('skills.evolution.confirm', '确认提案');
  const description = reject
    ? t('cognition.growth_evolution_reject_description', '拒绝后这条提案会从待审批中移除，不会改动技能正文。')
    : promote
      ? t('cognition.growth_evolution_promote_description', '晋升会写入技能正文并生成新版本；请确认提案与检查结果。')
      : t('cognition.growth_evolution_confirm_description', '确认后提案仍停留在待写入状态，不会自动覆盖技能正文；之后还需要显式晋升。');
  const confirmLabel = reject
    ? t('skills.evolution.reject', '拒绝')
    : promote
      ? t('skills.evolution.promote', '晋升到正文')
      : t('skills.evolution.confirm', '确认提案');
  return <ContactsDialog
    title={title}
    description={description}
    onClose={onClose} initialFocus="[data-cognition-evolution-cancel]" footer={<>
      <button type="button" className="secondary-button" disabled={busy} data-cognition-evolution-cancel onClick={onClose}>
        {t('common.cancel', '取消')}
      </button>
      <button type="button" className="primary-button" disabled={busy} data-cognition-evolution-confirm onClick={onConfirm}>
        {busy ? t('common.loading', '加载中…') : confirmLabel}
      </button>
    </>}>
    <p><strong>{proposal.title || proposal.skillId}</strong></p>
    {proposal.rationale && <p className="cognition-growth-dialog-copy">{proposal.rationale}</p>}
    <p className="cognition-workspace-note">
      {[evolutionStatusLabel(t, proposal), proposal.baseVersion ? `v${proposal.baseVersion}` : '',
        proposal.evidenceRefs.length ? t('cognition.growth_evolution_evidence', '证据 {count} 项', { count: proposal.evidenceRefs.length }) : '']
        .filter(Boolean).join(' · ')}
    </p>
    {gates && <p className="cognition-workspace-note">{gates}</p>}
    {error && <p className="plugin-install-error" role="alert">{error}</p>}
  </ContactsDialog>;
}

export function CognitionGrowth({
  t,
  accountGeneration,
  initialCandidateId,
  initialView,
  viewSeq,
  onOpenOntology,
  onPendingCountChange,
}: Props & {
  initialCandidateId?: string;
  initialView?: GrowthTab;
  viewSeq?: number;
  onOpenOntology?: (recordId?: string, version?: number) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const candidates = useLoadable(accountGeneration, readCognitionGrowthCandidates);
  const inbox = useLoadable(accountGeneration, readCognitionInbox);
  const evolution = useLoadable(accountGeneration, readSkillEvolutionProposals);
  const readPendingEpisodes = useCallback(async () => {
    const res = await listKstarEpisodes(50);
    return res.episodes.filter(ep => ep.canConfirm === true);
  }, []);
  const pendingReviews = useLoadable(accountGeneration, readPendingEpisodes);

  const [view, setView] = useState<ActiveTab>(initialView === 'done' ? 'done' : 'attention');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [editingId, setEditingId] = useState('');
  const [evidence, setEvidence] = useState<{ id: string; phase: Phase; items: GrowthEvidence[]; error: string } | null>(null);
  const [candidateDecision, setCandidateDecision] = useState<{ candidate: GrowthCandidate; action: CandidateAction } | null>(null);
  const [inboxDecision, setInboxDecision] = useState<{ item: InboxItem; action: InboxAction } | null>(null);
  const [evolutionDecision, setEvolutionDecision] = useState<{ proposal: SkillEvolutionProposal; action: EvolutionAction } | null>(null);
  const [sourceTarget, setSourceTarget] = useState<SourceTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [receiptOntologyRef, setReceiptOntologyRef] = useState<string | undefined>(undefined);
  const mounted = useRef(false);
  const writeLock = useRef(false);
  const evidenceToken = useRef(0);
  // A directed review owns selection until the candidate queue has resolved.
  // An unrelated inbox response must never expose a different approval first.
  const [requestedId, setRequestedId] = useState(initialCandidateId);
  const detailRef = useRef<HTMLElement>(null);
  const [missingCandidate, setMissingCandidate] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const queue = useMemo(
    () => buildGrowthQueue(candidates.state.items, inbox.state.items),
    [candidates.state.items, inbox.state.items],
  );
  const pendingEvolution = useMemo(
    () => evolution.state.items.filter(isSkillEvolutionPending),
    [evolution.state.items],
  );

  const unifiedPending = useMemo<UnifiedPendingItem[]>(() => {
    const rows: UnifiedPendingItem[] = [];
    for (const item of queue.inboxRows) {
      const targetKind = item.scan?.target?.kind || item.scan?.createRecord?.kind;
      const isSkill = targetKind === 'skill' || item.kind === 'skill_creation_suggested' || item.kind === 'skill_upgrade_suggested';
      const isOnt = item.kind === 'scan_adjustment' || targetKind === 'ontology'
        || ['rule_scope_changed', 'template_updated', 'rule_boundary_missing'].includes(item.kind);
      const category: Exclude<TypeFilter, 'all'> = isSkill ? 'skill' : isOnt ? 'ontology' : 'other';
      const tag = item.scan
        ? scanActionLabel(t, item.scan.action)
        : isSkill ? t('cognition.tab_skill', '认知技能') : t('cognition.growth_other_badge', '待处理');
      const targetTitle = item.scan?.moduleTitle || item.scan?.target?.title || '';
      const targetVer = item.scan?.target?.version ? `v${item.scan.target.version}` : '';
      rows.push({
        key: `inbox:${item.id}`,
        category,
        tag,
        tone: isSkill ? 'skill' : isOnt ? 'ontology' : 'other',
        title: item.title,
        summary: item.detail && item.detail !== item.title ? item.detail : '',
        meta: [targetTitle, targetVer, dateLabel(item.at)].filter(Boolean).join(' · '),
        at: item.at || '',
        kind: 'inbox',
        item,
      });
    }
    for (const ep of pendingReviews.state.items) {
      rows.push({
        key: `review:${ep.id}`,
        category: 'review',
        tag: t('cognition.review_kind_badge', '复盘裁决'),
        tone: 'review',
        title: ep.goal || t('rendererNext.kstar.untitled', '未命名任务'),
        summary: ep.actualResult || ep.summary || '',
        meta: [episodeStatusLabel(t, ep.status), dateLabel(ep.createdAt)].filter(Boolean).join(' · '),
        at: ep.createdAt || '',
        kind: 'review',
        episode: ep,
      });
    }
    for (const candidate of queue.attention) {
      const isSkill = candidate.proposalTarget === 'skill' || candidate.suggestedType === 'skill_method';
      const isOnt = candidate.proposalTarget === 'ontology' || ['rule', 'personal', 'fact', 'cognition'].includes(String(candidate.suggestedType || ''));
      const category: Exclude<TypeFilter, 'all'> = isSkill ? 'skill' : isOnt ? 'ontology' : 'other';
      rows.push({
        key: `candidate:${candidate.id}`,
        category,
        tag: isSkill ? t('cognition.tab_skill', '技能建议') : t('cognition.growth_candidate_badge', '认知建议'),
        tone: isSkill ? 'skill' : isOnt ? 'ontology' : 'other',
        title: growthCandidateTitle(candidate) || t('cognition.candidate_untitled', '未命名候选'),
        summary: candidate.judgment || '',
        meta: [sourceLabel(t, candidate), scopeLabel(t, candidate), dateLabel(candidate.createdAt || candidate.updatedAt)].filter(Boolean).join(' · '),
        at: candidate.updatedAt || candidate.createdAt || '',
        hardEvidence: hardEvidenceHint(t, candidate) || undefined,
        kind: 'candidate',
        candidate,
      });
    }
    for (const proposal of pendingEvolution) {
      rows.push({
        key: `evolution:${proposal.id}`,
        category: 'skill',
        tag: t('skills.evolution.label', '技能演进'),
        tone: 'skill',
        title: proposal.title || proposal.skillId,
        summary: proposal.rationale || '',
        meta: [evolutionStatusLabel(t, proposal), proposal.baseVersion ? `v${proposal.baseVersion}` : '', dateLabel(proposal.createdAt)].filter(Boolean).join(' · '),
        at: proposal.createdAt,
        kind: 'evolution',
        proposal,
      });
    }
    return rows.sort((a, b) => sortTimestamp(b.at) - sortTimestamp(a.at));
  }, [pendingEvolution, pendingReviews.state.items, queue.attention, queue.inboxRows, t]);

  useEffect(() => {
    onPendingCountChange?.(unifiedPending.length);
  }, [onPendingCountChange, unifiedPending.length]);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matches = (value: string) => !normalizedQuery || value.toLocaleLowerCase().includes(normalizedQuery);

  const visiblePending = useMemo(() => unifiedPending.filter(entry => {
    if (typeFilter !== 'all' && entry.category !== typeFilter) return false;
    return matches([entry.title, entry.summary, entry.meta, entry.tag].filter(Boolean).join(' '));
  }), [normalizedQuery, typeFilter, unifiedPending]);

  const doneRows = useMemo(() => {
    const recent = queue.done.slice(0, 50);
    const target = queue.done.find(item => item.id === initialCandidateId);
    return target && !recent.includes(target) ? [target, ...recent.slice(0, 49)] : recent;
  }, [initialCandidateId, queue.done]);
  const visibleDone = useMemo(() => doneRows.filter(candidate => matches([
    growthCandidateTitle(candidate), candidate.judgment, candidate.value,
    scopeLabel(t, candidate), statusLabel(t, candidate),
  ].filter(Boolean).join(' '))), [doneRows, normalizedQuery, t]);

  const presentCategories = useMemo(() => {
    const set = new Set(unifiedPending.map(item => item.category));
    return set;
  }, [unifiedPending]);

  useEffect(() => {
    if (typeFilter !== 'all' && !presentCategories.has(typeFilter)) setTypeFilter('all');
  }, [presentCategories, typeFilter]);

  useEffect(() => {
    if (requestedId) {
      if (candidates.state.phase !== 'ready' || inbox.state.phase !== 'ready') return;
      const pending = queue.attention.some(candidate => candidate.id === requestedId);
      const done = queue.done.some(candidate => candidate.id === requestedId);
      const proposals = queue.inboxRows.filter(item =>
        item.id === `scan:${requestedId}` || item.candidateId === requestedId);
      const found = Number(pending) + Number(done) + proposals.length === 1;
      setMissingCandidate(!found);
      setRequestedId(undefined);
      const key = proposals.length ? `inbox:${proposals[0].id}` : `candidate:${requestedId}`;
      setSelectedKey(found ? key : '');
      if (found) {
        setView(done ? 'done' : 'attention');
        setTypeFilter('all');
        setQuery('');
      }
      return;
    }
    if (missingCandidate) return;
    if (view === 'attention') {
      if (!visiblePending.length) {
        if (selectedKey) setSelectedKey('');
        return;
      }
      if (!selectedKey || !visiblePending.some(item => item.key === selectedKey)) {
        setSelectedKey(visiblePending[0].key);
        setEditingId('');
      }
    } else {
      if (!visibleDone.length) {
        if (selectedKey) setSelectedKey('');
        return;
      }
      if (!selectedKey || !visibleDone.some(item => `candidate:${item.id}` === selectedKey)) {
        setSelectedKey(`candidate:${visibleDone[0].id}`);
        setEditingId('');
      }
    }
  }, [requestedId, missingCandidate, candidates.state.phase, inbox.state.phase, queue, selectedKey, view, visibleDone, visiblePending]);

  const selectedPending = useMemo(
    () => (view === 'attention' ? visiblePending.find(entry => entry.key === selectedKey) : undefined),
    [selectedKey, view, visiblePending],
  );
  const selectedDone = useMemo(
    () => (view === 'done' ? visibleDone.find(candidate => `candidate:${candidate.id}` === selectedKey) : undefined),
    [selectedKey, view, visibleDone],
  );
  const activeCandidate = selectedPending?.kind === 'candidate' ? selectedPending.candidate : selectedDone;
  const activeCandidateId = activeCandidate?.id || '';
  const selectedEvidence = evidence && evidence.id === activeCandidateId ? evidence : null;

  const loadEvidence = useCallback(async (candidateId: string) => {
    const request = ++evidenceToken.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && evidenceToken.current === request
      && account === accountGeneration.current;
    setEvidence({ id: candidateId, phase: 'loading', items: [], error: '' });
    try {
      const items = await readCognitionGrowthEvidence(candidateId);
      if (current()) setEvidence({ id: candidateId, phase: 'ready', items, error: '' });
    } catch (cause) {
      if (current()) setEvidence({ id: candidateId, phase: 'failed', items: [], error: errorText(cause) });
    }
  }, [accountGeneration]);

  useEffect(() => {
    if (!activeCandidateId) {
      evidenceToken.current += 1;
      setEvidence(null);
      return;
    }
    void loadEvidence(activeCandidateId);
    // Source controls can change from another window while the original
    // message is open. Drop that snapshot before reading its new visibility.
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      if (event.collection !== 'source-controls') return;
      setSourceTarget(null);
      void loadEvidence(activeCandidateId);
    });
    return () => { evidenceToken.current += 1; stop?.(); };
  }, [activeCandidateId, loadEvidence]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      const collection = String(event.collection || '');
      if (!['candidates', 'ability-assets', 'ability-asset-versions', 'ontology'].includes(collection)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void candidates.reload(true);
        void inbox.reload(true);
        void evolution.reload(true);
        void pendingReviews.reload(true);
      }, 250);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [candidates.reload, evolution.reload, inbox.reload, pendingReviews.reload]);

  const changeView = useCallback((next: ActiveTab) => {
    setView(next);
    setRequestedId(undefined);
    setMissingCandidate(false);
    setSelectedKey('');
    setEditingId('');
    setCandidateDecision(null);
    setInboxDecision(null);
    setEvolutionDecision(null);
    setSourceTarget(null);
    setError('');
    setReceipt('');
    setReceiptOntologyRef(undefined);
  }, []);

  useEffect(() => {
    if (!viewSeq || !initialView) return;
    changeView(initialView === 'done' ? 'done' : 'attention');
    setRequestedId(initialCandidateId);
  }, [changeView, initialView, initialCandidateId, viewSeq]);

  const refresh = () => {
    setReceipt('');
    setReceiptOntologyRef(undefined);
    setError('');
    void candidates.reload();
    void inbox.reload();
    void evolution.reload();
    void pendingReviews.reload();
  };

  const runCandidateAction = useCallback(async (candidate: GrowthCandidate, action: CandidateAction) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusy(true);
    setError('');
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      let promotedOntologyRef: string | undefined;
      if (action === 'promote') {
        const promoted = await promoteCognitionCandidate(candidate.id, { riskAcknowledged: candidate.risk === 'high' });
        const handoff = promoted.ontologyHandoff ?? promoted.candidate?.ontologyHandoff;
        const mdRecord = handoff?.recordIds?.find(id => MD_ONTOLOGY_REF_RE.test(id));
        const modId = handoff?.moduleIds?.[0];
        promotedOntologyRef = mdRecord || (modId ? normalizeOntologyModuleRef(modId) : undefined);
      } else if (action === 'reject') {
        await rejectCognitionCandidate(candidate.id);
      } else {
        await deferCognitionCandidate(candidate.id);
      }
      if (!current()) return;
      let fresh: GrowthCandidate;
      try {
        fresh = await readCognitionGrowthCandidate(candidate.id);
      } catch {
        throw new Error(t('cognition.growth_readback_failed', '写入已提交，但读回候选失败，请刷新核对。'));
      }
      if (!current()) return;
      const expectation = action === 'promote' ? 'promoted' : action === 'reject' ? 'rejected' : 'deferred';
      if (fresh.id !== candidate.id || !growthReadbackMatches(fresh, expectation)) {
        throw new Error(t('cognition.growth_readback_mismatch', '已收到写入回执，但读回状态仍是「{status}」，请刷新核对。', {
          status: statusLabel(t, fresh),
        }));
      }
      const freshStatus = statusLabel(t, fresh);
      setCandidateDecision(null);
      setEditingId('');
      setSelectedKey('');
      setReceipt(action === 'promote'
        ? t('cognition.growth_receipt_promote', '已保存：读回状态为「{status}」。', { status: freshStatus })
        : action === 'reject'
          ? t('cognition.growth_receipt_reject', '已拒绝：读回状态为「{status}」。', { status: freshStatus })
          : t('cognition.growth_receipt_defer', '已稍后处理：仍保留在待审批中。'));
      if (action === 'promote') {
        setReceiptOntologyRef(promotedOntologyRef ?? candidateOntologyTargetRef(fresh));
      }
      void candidates.reload(true);
      void inbox.reload(true);
    } catch (cause) {
      if (current()) setError(candidateErrorText(t, cause));
    } finally {
      writeLock.current = false;
      if (current()) setBusy(false);
    }
  }, [accountGeneration, candidates.reload, inbox.reload, t]);

  const runCandidateUpdate = useCallback(async (candidate: GrowthCandidate, edit: GrowthCandidateEdit) => {
    if (writeLock.current) return;
    let payload;
    try {
      payload = buildGrowthUpdatePayload(candidate, edit);
    } catch (cause) {
      setError(errorText(cause));
      return;
    }
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusy(true);
    setError('');
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      await updateCognitionCandidate(payload);
      if (!current()) return;
      let fresh: GrowthCandidate;
      try {
        fresh = await readCognitionGrowthCandidate(candidate.id);
      } catch {
        throw new Error(t('cognition.growth_readback_failed', '写入已提交，但读回候选失败，请刷新核对。'));
      }
      if (!current()) return;
      if (fresh.id !== candidate.id || !growthUpdateReadbackMatches(candidate, fresh, edit)) {
        throw new Error(t('cognition.growth_edit_readback_mismatch', '保存已提交，但读回内容或来源引用与提交不一致；请刷新核对。'));
      }
      setEditingId('');
      setReceipt(growthOntologyRecheckRequired(fresh)
        ? t('cognition.growth_edit_receipt_recheck', '修改已保存并读回；关联本体建议需要重新核对后才能确认。')
        : t('cognition.growth_edit_receipt', '修改已保存并读回。'));
      void candidates.reload(true);
    } catch (cause) {
      if (current()) setError(candidateErrorText(t, cause));
    } finally {
      writeLock.current = false;
      if (current()) setBusy(false);
    }
  }, [accountGeneration, candidates.reload, t]);

  const runEvolutionAction = useCallback(async (
    proposal: SkillEvolutionProposal,
    action: EvolutionAction,
  ) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusy(true);
    setError('');
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      let promotedVersion = '';
      if (action === 'confirm') {
        const result = await confirmSkillEvolutionProposal(proposal.skillId, proposal.id);
        if (!result.confirmed) throw new Error(result.reason || t('skills.evolution.action_failed', '操作失败，请稍后重试'));
      } else if (action === 'promote') {
        const result = await promoteSkillEvolutionProposal(proposal.skillId, proposal.id);
        if (!result.promoted) throw new Error(result.reason || t('skills.evolution.action_failed', '操作失败，请稍后重试'));
        promotedVersion = result.version || '';
      } else {
        await rejectSkillEvolutionProposal(proposal.skillId, proposal.id);
      }
      if (!current()) return;
      let refreshed: SkillEvolutionProposal[];
      try {
        refreshed = await readSkillEvolutionProposals();
      } catch {
        throw new Error(t('cognition.growth_readback_failed', '写入已提交，但读回清单失败；请刷新核对。'));
      }
      if (!current()) return;
      const fresh = refreshed.find(row => row.id === proposal.id && row.skillId === proposal.skillId);
      if (action === 'reject') {
        if (fresh && fresh.status !== 'rejected') {
          throw new Error(t('cognition.growth_evolution_readback_mismatch', '已收到回执，但读回状态仍是「{status}」，请刷新核对。', { status: evolutionStatusLabel(t, fresh) }));
        }
      } else {
        if (!fresh) throw new Error(t('cognition.growth_evolution_readback_missing', '已收到技能演进回执，但读回清单里找不到这条提案；请刷新核对。'));
        if (action === 'confirm' && fresh.status !== 'confirmed') {
          throw new Error(t('cognition.growth_evolution_readback_mismatch', '已收到回执，但读回状态仍是「{status}」，请刷新核对。', { status: evolutionStatusLabel(t, fresh) }));
        }
        if (action === 'promote' && fresh.status !== 'promoted') {
          throw new Error(t('cognition.growth_evolution_readback_mismatch', '已收到回执，但读回状态仍是「{status}」，请刷新核对。', { status: evolutionStatusLabel(t, fresh) }));
        }
      }
      setEvolutionDecision(null);
      if (action === 'reject') setSelectedKey('');
      setReceipt(action === 'confirm'
        ? t('cognition.growth_evolution_confirmed', '技能演进提案已确认；仍待显式写入正文。')
        : action === 'reject'
          ? t('cognition.growth_evolution_rejected', '已拒绝该技能演进提案。')
          : t('cognition.growth_evolution_promoted', '技能演进已晋升到正文，读回版本：{version}。', {
            version: fresh?.promotedVersion || promotedVersion || '—',
          }));
      void evolution.reload(true);
    } catch (cause) {
      if (current()) setError(evolutionErrorText(t, cause));
    } finally {
      writeLock.current = false;
      if (current()) setBusy(false);
    }
  }, [accountGeneration, evolution.reload, t]);

  const runInboxAction = useCallback(async (item: InboxItem, action: InboxAction) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusy(true);
    setError('');
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      await resolveInboxItem(item.id, action);
      if (!current()) return;
      let refreshed: InboxItem[];
      try {
        refreshed = await readCognitionInbox();
      } catch {
        throw new Error(t('cognition.growth_readback_failed', '写入已提交，但读回清单失败；请刷新核对。'));
      }
      if (!current()) return;
      if (refreshed.some(entry => entry.id === item.id))
        throw new Error(t('cognition.growth_inbox_still_pending', '已收到处理回执，但这条待办仍在清单里，请刷新核对。'));
      setInboxDecision(null);
      setEditingId('');
      setSelectedKey('');
      setReceipt(action === 'approve'
        ? t('cognition.inbox_approved_receipt', '已批准并写入对应知识。')
        : t('cognition.inbox_resolved', '已处理。'));
      if (action === 'approve') {
        setReceiptOntologyRef(inboxOntologyTargetRef(item));
      }
      void inbox.reload(true);
      void candidates.reload(true);
      void pendingReviews.reload(true);
    } catch (cause) {
      if (current()) {
        setError(inboxErrorText(t, cause));
        if (errorCode(cause) === 'promotion_gate_rejected') {
          void inbox.reload(true);
          void candidates.reload(true);
        }
      }
    } finally {
      writeLock.current = false;
      if (current()) setBusy(false);
    }
  }, [accountGeneration, candidates.reload, inbox.reload, pendingReviews.reload, t]);

  const closeDialogs = () => {
    if (busy) return;
    setCandidateDecision(null);
    setInboxDecision(null);
    setEvolutionDecision(null);
    setSourceTarget(null);
    setError('');
  };

  const initialLoading = candidates.state.phase === 'loading'
    && inbox.state.phase === 'loading'
    && evolution.state.phase === 'loading'
    && pendingReviews.state.phase === 'loading';

  const anyError = candidates.state.error || inbox.state.error || evolution.state.error || pendingReviews.state.error;

  const filterChips: Array<{ id: TypeFilter; label: string }> = [
    { id: 'all', label: t('cognition.approval_filter_all', '全部') },
    { id: 'ontology', label: t('cognition.approval_filter_ontology', '本体变更') },
    { id: 'skill', label: t('cognition.approval_filter_skill', '技能改进') },
    { id: 'review', label: t('cognition.approval_filter_review', '复盘裁决') },
    { id: 'other', label: t('cognition.approval_filter_other', '其他') },
  ];

  const showFilterChips = view === 'attention' && presentCategories.size >= 2;
  const showSearch = view === 'attention' ? unifiedPending.length > 0 : queue.done.length > 0;

  return <section className="recall-kstar cognition-workspace-view" data-cognition-growth>
    <div className="cognition-growth-toolbar">
      <GrowthTabs t={t} value={view} attentionCount={unifiedPending.length} doneCount={queue.done.length} onChange={changeView} />
      <div className="cognition-growth-toolbar-right">
        {showSearch && (
          <input type="search" className="cognition-workspace-search" value={query}
            aria-label={t('cognition.activity_search', '搜索变化内容或适用范围')}
            placeholder={t('cognition.activity_search_placeholder', '搜索标题、摘要或目标…')}
            onChange={event => setQuery(event.currentTarget.value)} />
        )}
        <SharedButton iconOnly label={t('common.refresh', '刷新')} className="icon-button" icon="refresh"
          disabled={busy || initialLoading} onClick={refresh} />
      </div>
    </div>

    {missingCandidate && <p data-missing-candidate className="plugin-install-error" role="alert">
      {t('cognition.candidate_error_not_found', '这条候选已经不在了，可能已被处理或已过期。')}
    </p>}
    {receipt && (
      <p className="task-continuation-ok" role="status" data-cognition-growth-receipt>
        <span>{receipt}</span>
        {receiptOntologyRef && onOpenOntology && (
          <>
            {' '}
            <button
              type="button"
              className="text-button"
              data-cognition-growth-receipt-ontology={receiptOntologyRef}
              onClick={() => onOpenOntology(receiptOntologyRef)}
            >
              {t('chat.cognition_save.open_ontology', '查看本体')}
            </button>
          </>
        )}
      </p>
    )}
    {anyError && (
      <p className="plugin-install-error" role="alert">
        {anyError}
        <button type="button" className="text-button" onClick={refresh}>{t('rendererNext.retry', '重试')}</button>
      </p>
    )}
    {error && !candidateDecision && !inboxDecision && !evolutionDecision && !selectedPending && !selectedDone && (
      <p className="plugin-install-error" role="alert">{error}</p>
    )}

    <div className="recall-kstar-layout cognition-growth-layout" data-cognition-growth-has-selection={Boolean(selectedKey)}>
      <div className="cognition-growth-queue">
        {view === 'attention' ? (
          <section className="cognition-growth-section">
            {showFilterChips && (
              <div className="cognition-growth-filters" role="group" aria-label={t('cognition.approval_filter_aria', '按类型筛选')}>
                {filterChips
                  .filter(chip => chip.id === 'all' || presentCategories.has(chip.id))
                  .map(chip => (
                    <button
                      key={chip.id}
                      type="button"
                      className={`cognition-growth-filter-pill${typeFilter === chip.id ? ' is-active' : ''}`}
                      onClick={() => setTypeFilter(chip.id)}
                    >
                      {chip.label}
                    </button>
                  ))}
              </div>
            )}

            {initialLoading && !unifiedPending.length && (
              <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>
            )}

            {!initialLoading && !unifiedPending.length && (
              <div className="cognition-growth-empty-card" data-cognition-growth-empty>
                <Icon name="check-circle" />
                <h3>{t('cognition.approval_all_clear_title', '全部审批已处理')}</h3>
                <p>{t('cognition.approval_all_clear_desc', '新的对话整理或夜间巡检产生待确认内容时，会集中出现在这里。')}</p>
              </div>
            )}

            {unifiedPending.length > 0 && !visiblePending.length && (
              <p className="section-empty">{t('cognition.activity_search_empty', '没有匹配的变化，请调整搜索或筛选条件。')}</p>
            )}

            {visiblePending.length > 0 && (
              <ul className="cognition-growth-list">
                {visiblePending.map(entry => {
                  const isSelected = selectedKey === entry.key;
                  return (
                    <li
                      key={entry.key}
                      className={`cognition-growth-item${isSelected ? ' is-selected' : ''}`}
                      data-cognition-inbox-id={entry.kind === 'inbox' ? entry.item.id : undefined}
                      data-cognition-growth-candidate-id={entry.kind === 'candidate' ? entry.candidate.id : undefined}
                      data-cognition-evolution-id={entry.kind === 'evolution' ? entry.proposal.id : undefined}
                    >
                      <button
                        type="button"
                        className="cognition-growth-item-main"
                        aria-pressed={isSelected}
                        onClick={() => {
                          if (selectedKey !== entry.key) setEditingId('');
                          setRequestedId(undefined);
                          setMissingCandidate(false);
                          setSelectedKey(entry.key);
                          setError('');
                          setReceipt('');
                          setReceiptOntologyRef(undefined);
                        }}
                      >
                        <span className="cognition-growth-item-head">
                          <span className={`cognition-review-kind-pill is-${entry.tone}`}>{entry.tag}</span>
                          {entry.hardEvidence && <span className="cognition-growth-evidence-badge">{entry.hardEvidence}</span>}
                        </span>
                        <strong className="cognition-growth-item-title">{entry.title}</strong>
                        {entry.summary && <span className="cognition-growth-item-copy">{entry.summary}</span>}
                        {entry.meta && <span className="cognition-growth-item-meta">{entry.meta}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ) : (
          <section className="cognition-growth-section">
            <div className="cognition-growth-section-head">
              <h3>{t('cognition.growth_view_done', '已处理')}</h3>
              <span className="cognition-count-badge">{queue.done.length}</span>
            </div>
            {candidates.state.phase === 'loading' && !candidates.state.items.length
              && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
            {candidates.state.phase === 'ready' && !queue.done.length
              && <p className="section-empty" data-cognition-growth-done-empty>{t('cognition.growth_done_empty', '还没有处理记录')}</p>}
            {queue.done.length > 0 && !visibleDone.length
              && <p className="section-empty">{t('cognition.activity_search_empty', '没有匹配的变化，请调整搜索条件。')}</p>}
            {visibleDone.length > 0 && (
              <ul className="cognition-growth-list">
                {visibleDone.map(candidate => {
                  const key = `candidate:${candidate.id}`;
                  const isSelected = selectedKey === key;
                  return (
                    <li
                      key={candidate.id}
                      className={`cognition-growth-item${isSelected ? ' is-selected' : ''}`}
                      data-cognition-growth-candidate-id={candidate.id}
                    >
                      <button
                        type="button"
                        className="cognition-growth-item-main"
                        aria-pressed={isSelected}
                        onClick={() => {
                          setRequestedId(undefined);
                          setMissingCandidate(false);
                          setSelectedKey(key);
                          setEditingId('');
                          setError('');
                          setReceipt('');
                          setReceiptOntologyRef(undefined);
                        }}
                      >
                        <span className="cognition-growth-item-head">
                          <span className="cognition-growth-item-status">{statusLabel(t, candidate)}</span>
                          <span className="cognition-growth-item-meta">
                            <time dateTime={candidate.updatedAt || candidate.createdAt}>{dateLabel(candidate.updatedAt || candidate.createdAt)}</time>
                          </span>
                        </span>
                        <strong className="cognition-growth-item-title">
                          {growthCandidateTitle(candidate) || t('cognition.candidate_untitled', '未命名候选')}
                        </strong>
                        {candidate.judgment && <span className="cognition-growth-item-copy">{candidate.judgment}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {queue.done.length > doneRows.length && (
              <p className="cognition-workspace-note">{t('cognition.growth_done_more', '只显示最近 50 条处理记录。')}</p>
            )}
          </section>
        )}
      </div>

      <section
        ref={detailRef}
        tabIndex={-1}
        className="plugin-detail cognition-growth-detail"
        data-cognition-growth-detail
        aria-label={t('cognition.detail_content_label', '审阅工作台')}
      >
        {selectedPending?.kind === 'inbox' && (
          <InboxReviewWorkbench
            t={t}
            item={selectedPending.item}
            busy={busy}
            error={error}
            onBack={() => { setSelectedKey(''); setError(''); }}
            onAction={action => { setError(''); setReceipt(''); setReceiptOntologyRef(undefined); setInboxDecision({ item: selectedPending.item, action }); }}
            onOpenOntology={onOpenOntology}
          />
        )}

        {selectedPending?.kind === 'review' && (
          <EpisodeReviewWorkbench
            key={selectedPending.episode.id}
            t={t}
            episodeRow={selectedPending.episode}
            accountGeneration={accountGeneration}
            busy={busy}
            onBack={() => { setSelectedKey(''); setError(''); }}
            onCompleted={nextReceipt => {
              setSelectedKey('');
              setReceipt(nextReceipt);
              setReceiptOntologyRef(undefined);
              void pendingReviews.reload(true);
            }}
          />
        )}

        {selectedPending?.kind === 'evolution' && (
          <EvolutionReviewWorkbench
            t={t}
            proposal={selectedPending.proposal}
            busy={busy}
            error={error}
            onBack={() => { setSelectedKey(''); setError(''); }}
            onAction={action => { setError(''); setReceipt(''); setReceiptOntologyRef(undefined); setEvolutionDecision({ proposal: selectedPending.proposal, action }); }}
          />
        )}

        {activeCandidate && (
          <CandidateDetail
            t={t}
            candidate={activeCandidate}
            evidence={selectedEvidence}
            busy={busy}
            error={error}
            editing={editingId === activeCandidate.id}
            onAction={action => {
              if (action === 'defer') {
                void runCandidateAction(activeCandidate, action);
                return;
              }
              setError('');
              setReceipt('');
              setReceiptOntologyRef(undefined);
              setCandidateDecision({ candidate: activeCandidate, action });
            }}
            onRetryEvidence={() => void loadEvidence(activeCandidate.id)}
            onBack={() => { setSelectedKey(''); setEditingId(''); setError(''); }}
            onEdit={() => { setEditingId(activeCandidate.id); setError(''); setReceipt(''); setReceiptOntologyRef(undefined); }}
            onCancelEdit={() => { setEditingId(''); setError(''); }}
            onSaveEdit={edit => void runCandidateUpdate(activeCandidate, edit)}
            onOpenSource={target => setSourceTarget(target)}
            onOpenOntology={onOpenOntology}
          />
        )}

        {!selectedPending && !activeCandidate && (
          <div className="cognition-growth-detail-placeholder">
            <Icon name="inbox" />
            <p className="section-empty">
              {view === 'attention' && !unifiedPending.length
                ? t('cognition.approval_detail_clear', '当前没有需要你审阅的内容。')
                : t('cognition.growth_detail_empty', '从左侧选择一条待审条目，在这里核对变更与依据。')}
            </p>
          </div>
        )}
      </section>
    </div>

    {candidateDecision && (
      <CandidateActionDialog t={t} candidate={candidateDecision.candidate} action={candidateDecision.action}
        busy={busy} error={error} onClose={closeDialogs}
        onConfirm={() => void runCandidateAction(candidateDecision.candidate, candidateDecision.action)} />
    )}
    {inboxDecision && (
      <InboxActionDialog t={t} item={inboxDecision.item} action={inboxDecision.action}
        busy={busy} error={error} onClose={closeDialogs}
        onConfirm={() => void runInboxAction(inboxDecision.item, inboxDecision.action)} />
    )}
    {evolutionDecision && (
      <EvolutionDialog t={t} proposal={evolutionDecision.proposal} action={evolutionDecision.action}
        busy={busy} error={error} onClose={closeDialogs}
        onConfirm={() => void runEvolutionAction(evolutionDecision.proposal, evolutionDecision.action)} />
    )}
    {sourceTarget && (
      <SourceMessageDialog t={t} target={sourceTarget} accountGeneration={accountGeneration}
        onClose={() => setSourceTarget(null)} />
    )}
  </section>;
}
