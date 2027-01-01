import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  confirmSkillEvolutionProposal,
  directInboxActions,
  isSkillEvolutionPending,
  promoteSkillEvolutionProposal,
  readCognitionInbox,
  readCognitionInboxBundle,
  readSkillEvolutionProposals,
  rejectSkillEvolutionProposal,
  resolveInboxItem,
  updateInboxProposal,
  type InboxAction,
  type InboxItem,
  type InboxProposalUpdateInput,
  type ScanProposalDetail,
  type SkillEvolutionProposal,
  type SkillForkSource,
  type SkillPatchDiffItem,
  type SkillVerification,
} from '../api/cognitionWorkspace';
import {
  confirmBotKstarEnvelope,
  listBotKstarEnvelopes,
  listPendingBotKstarEnvelopes,
  triggerBotKstarEnvelopeReview,
  type BotKstarEnvelope,
} from '../api/kstar';
import { listAgents } from '../api/agents';
import { listSpaces } from '../api/spaces';
import type { useI18n } from '../i18n';
import { CognitionSplitShell } from './CognitionSplitShell';
import { ContactsDialog } from './ContactsDialog';
import { Glyph, Icon } from './Icon';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import './cognition-growth.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type Props = { t: T; accountGeneration: AccountGeneration };
export type GrowthTab = 'attention' | 'done' | 'reviews';
type ActiveTab = 'attention' | 'done';
type Phase = 'loading' | 'ready' | 'failed';
type Loadable<V> = { phase: Phase; items: V[]; error: string };
type EvolutionAction = 'confirm' | 'promote' | 'reject';
type Category = 'ontology' | 'skill' | 'review' | 'other';
type ProgressInfo = { current: number; total: number };

const MD_ONTOLOGY_REF_RE = /^(?:md|md-(?:rule|entity|concept)):/;
const NUMERIC_ID_RE = /^\d+$/;
const RAW_TECHNICAL_ID_RE = /^(?:sp_|bot_|agent_|usr_|u_|conv_|env_|sk_)[A-Za-z0-9_-]{3,}$/i;
const RAW_UUID_OR_HEX_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,})$/i;
const OPAQUE_SLUG_ID_RE = /^[a-z0-9]+[-_][a-z0-9_-]{6,}$/i;
const PERSONAL_SPACE_FILTER = '__personal__';

function inboxOntologyTargetRef(item: InboxItem): string | undefined {
  const hit = (item.assetIds ?? []).find(id => MD_ONTOLOGY_REF_RE.test(id));
  return hit || undefined;
}

function isPersonalRawSpaceId(rawId: string | undefined, spaceNames: ReadonlyMap<string, string>): boolean {
  const id = rawId?.trim();
  if (!id || spaceNames.has(id)) return false;
  return NUMERIC_ID_RE.test(id) || id === 'personal' || id === 'default';
}

function isRawTechnicalId(id: string): boolean {
  return NUMERIC_ID_RE.test(id)
    || RAW_TECHNICAL_ID_RE.test(id)
    || RAW_UUID_OR_HEX_RE.test(id)
    || OPAQUE_SLUG_ID_RE.test(id);
}

function resolveSpaceDisplayName(
  rawId: string | undefined,
  spaceNames: ReadonlyMap<string, string>,
  t: T,
  options?: { omitPersonal?: boolean },
): string {
  const id = rawId?.trim();
  if (!id) return '';
  const known = spaceNames.get(id)?.trim();
  if (known) return known;
  if (NUMERIC_ID_RE.test(id) || id === 'personal' || id === 'default') {
    return options?.omitPersonal ? '' : t('cognition.approval_space_personal', '个人空间');
  }
  if (isRawTechnicalId(id)) return '';
  return id;
}

function resolveBotDisplayName(
  rawId: string | undefined,
  botNames: ReadonlyMap<string, string>,
): string {
  const id = rawId?.trim();
  if (!id) return '';
  const known = botNames.get(id)?.trim();
  if (known) return known;
  if (isRawTechnicalId(id)) return '';
  return id;
}

function spaceFilterBucket(rawId: string | undefined, spaceNames: ReadonlyMap<string, string>): string | undefined {
  const id = rawId?.trim();
  if (!id) return undefined;
  if (spaceNames.has(id)) return id;
  if (isPersonalRawSpaceId(id, spaceNames)) return PERSONAL_SPACE_FILTER;
  if (isRawTechnicalId(id)) return undefined;
  return id;
}

type UnifiedPendingItem =
  | {
    key: string;
    category: Category;
    tag: string;
    tone: Category;
    title: string;
    summary: string;
    meta: string;
    at: string;
    hardEvidence?: string;
    sourceBotId?: string;
    sourceSpaceId?: string;
    sourceTriggerKind?: 'interactive' | 'routine' | 'delegated';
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
    sourceBotId?: string;
    sourceSpaceId?: string;
    sourceTriggerKind?: 'interactive' | 'routine' | 'delegated';
    kind: 'envelope_review';
    envelope: BotKstarEnvelope;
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

type UnifiedDoneItem =
  | {
    key: string;
    statusText: string;
    title: string;
    summary: string;
    at: string;
    searchText: string;
    kind: 'inbox';
    item: InboxItem;
  }
  | {
    key: string;
    statusText: string;
    title: string;
    summary: string;
    at: string;
    searchText: string;
    kind: 'evolution';
    proposal: SkillEvolutionProposal;
  };

function resolvedInboxStatusLabel(t: T, item: InboxItem): string {
  const status = item.status || item.scan?.status;
  if (status === 'applied') {
    if (item.scan?.action === 'archive_delete') {
      return t('cognition.asset_status.archived', '已归档');
    }
    const isSkill = item.scan?.target?.kind === 'skill'
      || item.scan?.targetRecordKind === 'skill'
      || item.scan?.createRecord?.kind === 'skill'
      || Boolean(item.scan?.skillPatch)
      || Boolean(item.scan?.skillPatches?.length);
    if (isSkill) return t('cognition.activity_outcome_update', '已更新');
    return t('cognition.activity_outcome_integrated', '已纳入本体');
  }
  if (status === 'rejected') return t('cognition.activity_outcome_rejected', '已拒绝');
  if (status === 'superseded') return t('cognition.candidate_status_expired', '已失效');
  return t('cognition.activity_outcome_confirmed', '已保存');
}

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

function compactDateLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return value;
  const date = new Date(at);
  return date.toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function sortTimestamp(value?: string): number {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function useLoadable<V>(accountGeneration: AccountGeneration, reader: () => Promise<V[]>) {
  const [state, setState] = useState<Loadable<V>>({ phase: 'loading', items: [], error: '' });
  const mounted = useRef(false);
  const token = useRef(0);
  const reload = useCallback(async (background = false): Promise<V[] | null> => {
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

type LoadableValue<V> = { phase: Phase; value: V; error: string };
type InboxBundle = { items: InboxItem[]; resolved: InboxItem[] };
const EMPTY_INBOX_BUNDLE: InboxBundle = { items: [], resolved: [] };
const hasInboxBundleData = (bundle: InboxBundle) => bundle.items.length > 0 || bundle.resolved.length > 0;

function useLoadableValue<V>(
  accountGeneration: AccountGeneration,
  initialValue: V,
  reader: () => Promise<V>,
  hasValue: (value: V) => boolean,
) {
  const [state, setState] = useState<LoadableValue<V>>({ phase: 'loading', value: initialValue, error: '' });
  const mounted = useRef(false);
  const token = useRef(0);
  const reload = useCallback(async (background = false, failureMessage?: string): Promise<V | null> => {
    const request = ++token.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token.current === request && account === accountGeneration.current;
    if (!background) setState(previous => ({ ...previous, phase: 'loading', error: '' }));
    try {
      const value = await reader();
      if (!current()) return null;
      setState({ phase: 'ready', value, error: '' });
      return value;
    } catch (cause) {
      if (!current()) return null;
      const error = failureMessage ?? errorText(cause);
      setState(previous => hasValue(previous.value)
        ? { phase: 'ready', value: previous.value, error }
        : { phase: 'failed', value: initialValue, error });
      return null;
    }
  }, [accountGeneration, hasValue, initialValue, reader]);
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

function MetaLine({ parts }: { parts: Array<ReactNode | null | undefined | false> }) {
  const visible = parts.filter(Boolean);
  if (!visible.length) return null;
  return (
    <div className="cognition-meta-line">
      {visible.map((part, idx) => (
        <span key={idx} className="cognition-meta-item">
          {idx > 0 && <span className="cognition-meta-sep" aria-hidden="true">·</span>}
          {part}
        </span>
      ))}
    </div>
  );
}

function sharedProposalErrorText(t: T, code: string): string | null {
  if (code === 'retired')
    return t('cognition.proposal_error_retired', '旧版结构化本体写入已下线，请刷新后使用 ONTOLOGY.md 提案通道');
  if (code === 'source_changed')
    return t('cognition.proposal_error_source_changed', '来源证据已变更或不可用，无法直接应用此提案');
  if (code === 'baseline_changed')
    return t('cognition.proposal_error_baseline_changed', '目标本体已变更或存在同名冲突，这条旧提案无法直接套用；请拒绝后等待下次整理重新生成。');
  if (code === 'target_missing' || code === 'not_found')
    return t('cognition.proposal_error_target_missing', '目标本体不存在或已被删除');
  if (code === 'proposal_binding_invalid')
    return t('cognition.proposal_error_binding_invalid', '提案绑定信息已失效，请重新触发扫描');
  if (code === 'scope_changed')
    return t('cognition.proposal_error_scope_changed', '目标本体权限或范围已变更，无法直接写入');
  if (code === 'gate_blocked')
    return t('cognition.candidate_error_security_blocked', '内容被认知安全闸门拦下，不能沉淀为资产。');
  return null;
}

function inboxErrorText(t: T, cause: unknown): string {
  const code = errorCode(cause);
  const shared = sharedProposalErrorText(t, code);
  if (shared) return shared;
  if (code === 'promotion_gate_rejected')
    return t('cognition.inbox_error_gate_rejected', '保留的这一条还需要完成确认检查。');
  if (code === 'version_conflict')
    return t('cognition.inbox_error_version_conflict', '这条资产刚被别的改动更新过（版本冲突），请重试。');
  if (code === 'unsupported_item_kind')
    return t('cognition.inbox_error_item_kind_unsupported', '这条待办指向的对象已不存在或不能再在这里处置，请刷新列表查看最新状态。');
  if (code === 'unsupported_action')
    return t('cognition.inbox_error_action_unsupported', '这个操作不适用于这条待办，请刷新后查看最新状态。');
  return errorText(cause);
}

function inboxActionLabel(t: T, action: InboxAction, item: InboxItem): string {
  if (action === 'approve') return t('cognition.scan_adjustment_approve', '批准并写入');
  if (action === 'reject' && item.kind === 'scan_adjustment') return t('cognition.scan_adjustment_reject', '拒绝');
  return t('cognition.inbox_action_reject', '拒绝');
}

function isSkillCodeProposal(scan?: ScanProposalDetail): boolean {
  if (!scan) return false;
  if (scan.skillPatches && scan.skillPatches.length > 0) return true;
  return Boolean(scan.skillPatch && /^(?:scripts\/|evals\/)/.test(scan.skillPatch.file));
}

function canEditInboxItem(item: InboxItem): boolean {
  const actions = directInboxActions(item);
  if (!actions.length) return false;
  if (isSkillCodeProposal(item.scan)) return false;
  return item.scan?.action !== 'archive_delete' && item.scan?.action !== 'merge';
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

function normCompare(value?: string): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function duplicatesTitle(value: string, title: string): boolean {
  const v = normCompare(value);
  const t = normCompare(title);
  if (!v || !t) return false;
  return v === t || t.includes(v);
}

function duplicatesTarget(value: string, moduleTitle?: string, targetTitle?: string): boolean {
  const v = normCompare(value);
  if (!v) return false;
  const m = normCompare(moduleTitle);
  const tt = normCompare(targetTitle);
  return (Boolean(m) && (v === m || m.includes(v))) || (Boolean(tt) && (v === tt || tt.includes(v)));
}

const CREATE_PREVIEW_ORDER: Record<string, number> = {
  name: 0,
  module: 1,
  condition: 2,
  requirement: 3,
  body: 4,
  description: 5,
  conversationGuidance: 6,
  value: 7,
  exception: 8,
};

const PROSE_FIELD_KEYS = new Set(['requirement', 'body', 'description', 'conversationGuidance']);

function formatNonZeroEvidenceCounts(t: T, counts: NonNullable<ScanProposalDetail['evidenceCounts']>): string {
  const parts: string[] = [];
  if (counts.conversations > 0) parts.push(`${t('cognition.source_conversation', '会话')} ${counts.conversations}`);
  if (counts.reviews > 0) parts.push(`${t('cognition.source_kstar_review', '任务复盘')} ${counts.reviews}`);
  if (counts.usage > 0) parts.push(`${t('cognition.asset_usage_section', '使用记录')} ${counts.usage}`);
  if (counts.structural > 0) parts.push(`${t('cognition.formation_structure', '结构')} ${counts.structural}`);
  return parts.join(' · ');
}

type ParsedReviewEvidence = {
  goal?: string;
  conclusion?: string;
  lesson?: string;
};

function parseStructuredEvidenceText(raw: string): ParsedReviewEvidence | null {
  const text = raw.trim();
  if (!text) return null;
  const pattern = /(?:^|(?<=[\s\n\r；;。！？]))((?:任务)?目标|复盘结论|经验提炼|提炼经验)\s*[：:]\s*/g;
  const matches: Array<{ field: keyof ParsedReviewEvidence; labelStart: number; valueStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const label = match[1];
    const field: keyof ParsedReviewEvidence = label.endsWith('目标')
      ? 'goal'
      : label === '复盘结论'
        ? 'conclusion'
        : 'lesson';
    matches.push({
      field,
      labelStart: match.index,
      valueStart: match.index + match[0].length,
    });
  }
  if (matches.length < 2) return null;
  const parsed: ParsedReviewEvidence = {};
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].labelStart : text.length;
    const val = text.slice(cur.valueStart, end).trim().replace(/[；;]\s*$/, '').trim();
    if (val && !parsed[cur.field]) parsed[cur.field] = val;
  }
  const filled = [parsed.goal, parsed.conclusion, parsed.lesson].filter(Boolean).length;
  return filled >= 2 ? parsed : null;
}

function resolveEvidenceTitle(t: T, ev: { kind: string; title?: string }): string {
  const raw = (ev.title || '').trim();
  const isTrivialDirective = raw.length > 0 && raw.length < 16 && raw.endsWith('。');
  if (raw && !isTrivialDirective) return raw;
  return ev.kind === 'review'
    ? t('cognition.source_kstar_review', '任务复盘')
    : t('cognition.source_conversation', '历史对话');
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value && value.trim()) return value;
  }
  return '';
}

export function initialProposalEditValues(item: InboxItem): {
  summary: string;
  title: string;
  body: string;
  condition: string;
  exception: string;
  showTitle: boolean;
  hasBody: boolean;
  hasRuleFields: boolean;
} {
  const scan = item.scan;
  const patchByKey = new Map((scan?.patch ?? []).map(row => [row.key, row.value]));
  const body = firstNonEmpty(
    patchByKey.get('requirement'),
    patchByKey.get('body'),
    scan?.createRecord?.body,
    scan?.createRecord?.requirement,
    scan?.skillPatch?.replace,
    scan?.skillPatch?.content,
    patchByKey.get('description'),
  );
  const title = firstNonEmpty(
    patchByKey.get('name'),
    scan?.createRecord?.name,
    scan?.target?.title,
  );
  const condition = patchByKey.get('condition') ?? '';
  const exception = patchByKey.get('exception') ?? '';
  const hasRuleFields = scan?.targetRecordKind === 'rule'
    || patchByKey.has('requirement')
    || patchByKey.has('condition')
    || patchByKey.has('exception');
  return {
    summary: item.detail || item.title || '',
    title,
    body,
    condition,
    exception,
    showTitle: !scan?.skillPatch && Boolean(title),
    hasBody: Boolean(body) || Boolean(scan?.skillPatch) || Boolean(scan?.skillPatches?.length) || Boolean(scan?.createRecord) || hasRuleFields,
    hasRuleFields,
  };
}

const SKILL_VERIFICATION_GATE_LABELS: Record<string, [string, string]> = {
  bounds: ['cognition.skill_gate_bounds', '边界合规'],
  syntax: ['cognition.skill_gate_syntax', '语法校验'],
  security_no_escalation: ['cognition.skill_gate_security', '安全未扩权'],
  sandbox_eval: ['cognition.skill_gate_sandbox_eval', '沙箱实测'],
  baseline_repro: ['cognition.skill_gate_baseline_repro', '基线复现'],
  structure: ['cognition.growth_evolution_gate_structure', '结构校验'],
};

type CodeDiffRow =
  | { kind: 'context' | 'del' | 'add'; text: string; oldLine?: number; newLine?: number }
  | { kind: 'skip'; count: number };

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function computeCodeLineDiff(beforeText: string, afterText: string): {
  rows: CodeDiffRow[];
  addedCount: number;
  removedCount: number;
} {
  const oldLines = splitDiffLines(beforeText);
  const newLines = splitDiffLines(afterText);
  const raw: Array<Exclude<CodeDiffRow, { kind: 'skip' }>> = [];
  let addedCount = 0;
  let removedCount = 0;

  if (!oldLines.length && !newLines.length) {
    return { rows: [], addedCount: 0, removedCount: 0 };
  }

  if (!oldLines.length) {
    for (let i = 0; i < newLines.length; i += 1) {
      raw.push({ kind: 'add', text: newLines[i], newLine: i + 1 });
    }
    return { rows: raw, addedCount: newLines.length, removedCount: 0 };
  }

  if (!newLines.length) {
    for (let i = 0; i < oldLines.length; i += 1) {
      raw.push({ kind: 'del', text: oldLines[i], oldLine: i + 1 });
    }
    return { rows: raw, addedCount: 0, removedCount: oldLines.length };
  }

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  for (let i = 0; i < prefix; i += 1) {
    raw.push({ kind: 'context', text: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const m = oldMid.length;
  const n = newMid.length;

  if (m > 0 || n > 0) {
    if (m * n <= 250_000) {
      const cols = n + 1;
      const dp = new Uint32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * cols;
        const nextRowOffset = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (oldMid[i] === newMid[j]) {
            dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
          } else {
            const down = dp[nextRowOffset + j];
            const right = dp[rowOffset + j + 1];
            dp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (oldMid[i] === newMid[j]) {
          raw.push({ kind: 'context', text: oldMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          raw.push({ kind: 'del', text: oldMid[i], oldLine: prefix + i + 1 });
          removedCount += 1;
          i += 1;
        } else {
          raw.push({ kind: 'add', text: newMid[j], newLine: prefix + j + 1 });
          addedCount += 1;
          j += 1;
        }
      }
      while (i < m) {
        raw.push({ kind: 'del', text: oldMid[i], oldLine: prefix + i + 1 });
        removedCount += 1;
        i += 1;
      }
      while (j < n) {
        raw.push({ kind: 'add', text: newMid[j], newLine: prefix + j + 1 });
        addedCount += 1;
        j += 1;
      }
    } else {
      for (let i = 0; i < m; i += 1) {
        raw.push({ kind: 'del', text: oldMid[i], oldLine: prefix + i + 1 });
        removedCount += 1;
      }
      for (let j = 0; j < n; j += 1) {
        raw.push({ kind: 'add', text: newMid[j], newLine: prefix + j + 1 });
        addedCount += 1;
      }
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    const oldIdx = oldLines.length - suffix + i;
    const newIdx = newLines.length - suffix + i;
    raw.push({ kind: 'context', text: oldLines[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  if (raw.length <= 60 || (addedCount === 0 && removedCount === 0)) {
    return { rows: raw, addedCount, removedCount };
  }

  const contextRadius = 3;
  const keep = new Uint8Array(raw.length);
  for (let idx = 0; idx < raw.length; idx += 1) {
    if (raw[idx].kind !== 'context') {
      const start = Math.max(0, idx - contextRadius);
      const end = Math.min(raw.length - 1, idx + contextRadius);
      for (let k = start; k <= end; k += 1) keep[k] = 1;
    }
  }

  const folded: CodeDiffRow[] = [];
  let idx = 0;
  while (idx < raw.length) {
    if (keep[idx]) {
      folded.push(raw[idx]);
      idx += 1;
      continue;
    }
    let end = idx;
    while (end < raw.length && !keep[end]) end += 1;
    const skipped = end - idx;
    if (skipped <= 2) {
      for (let k = idx; k < end; k += 1) folded.push(raw[k]);
    } else {
      folded.push({ kind: 'skip', count: skipped });
    }
    idx = end;
  }

  return { rows: folded, addedCount, removedCount };
}

function SkillForkCallout({ t, fork }: { t: T; fork: SkillForkSource }) {
  const kindLabel = fork.sourceKind === 'marketplace'
    ? t('cognition.skill_fork_kind_marketplace', '官方市场技能')
    : t('cognition.skill_fork_kind_system', '系统内置技能');
  const ver = fork.sourceVersion?.trim();
  const formattedVer = ver ? (ver.startsWith('v') ? ver : `v${ver}`) : '';
  const source = formattedVer ? `${fork.sourceTitle} · ${formattedVer}` : fork.sourceTitle;
  return (
    <div className="cognition-growth-fork-note" data-cognition-skill-fork>
      <Glyph name="git-branch" className="cognition-growth-fork-icon" />
      <p>
        {t('cognition.skill_fork_callout', '批准后将先基于{kind}「{source}」派生个人认知副本再写入改动，原技能保持不变。', {
          kind: kindLabel,
          source,
        })}
      </p>
    </div>
  );
}

function SkillVerificationStrip({ t, verification }: { t: T; verification: SkillVerification }) {
  const evalSummary = verification.evalSummary;
  const caseResults = evalSummary?.caseResults ?? [];
  const failedDetails = verification.gates.filter(gate => !gate.ok && gate.detail.trim());

  return (
    <section
      className={`cognition-review-section cognition-growth-gate-strip${verification.allPassed ? '' : ' is-failed'}`}
      data-cognition-skill-gates={verification.allPassed ? 'passed' : 'failed'}
    >
      <div className="cognition-review-section-head">
        <h4>{t('cognition.skill_verification_title', '自动门禁体检')}</h4>
        {verification.verifiedAt && (
          <time className="cognition-workspace-note" dateTime={verification.verifiedAt}>
            {compactDateLabel(verification.verifiedAt)}
          </time>
        )}
      </div>

      {verification.plainExplanation && (
        <p className="cognition-gate-explanation">{verification.plainExplanation}</p>
      )}

      <div className="cognition-gate-chips">
        {verification.gates.map(gate => {
          const entry = SKILL_VERIFICATION_GATE_LABELS[gate.gate];
          const label = entry ? t(entry[0], entry[1]) : gate.gate;
          return (
            <span
              key={gate.gate}
              className={`cognition-gate-chip ${gate.ok ? 'is-ok' : 'is-fail'}`}
              title={gate.detail || undefined}
              data-cognition-skill-gate={gate.gate}
            >
              <Glyph name={gate.ok ? 'check' : 'x'} className="cognition-gate-chip-icon" />
              <span>{label}</span>
            </span>
          );
        })}

        {evalSummary && evalSummary.total > 0 && (
          <span
            className={`cognition-gate-chip ${evalSummary.passed === evalSummary.total ? 'is-ok' : 'is-fail'}`}
            data-cognition-skill-eval-summary
          >
            <Glyph
              name={evalSummary.passed === evalSummary.total ? 'check' : 'x'}
              className="cognition-gate-chip-icon"
            />
            <span>
              {t('cognition.skill_gate_eval_summary', '实测 {passed}/{total} 通过', {
                passed: String(evalSummary.passed),
                total: String(evalSummary.total),
              })}
            </span>
          </span>
        )}

        {evalSummary?.baselineReproduced && (
          <span className="cognition-gate-chip is-accent" data-cognition-skill-baseline-repro>
            <Glyph name="check" className="cognition-gate-chip-icon" />
            <span>{t('cognition.skill_gate_baseline_reproduced', '旧版复现失败 → 新版通过')}</span>
          </span>
        )}
      </div>

      {failedDetails.length > 0 && (
        <ul className="cognition-gate-failures">
          {failedDetails.map(gate => {
            const entry = SKILL_VERIFICATION_GATE_LABELS[gate.gate];
            const label = entry ? t(entry[0], entry[1]) : gate.gate;
            return (
              <li key={gate.gate}>
                <strong>{label}</strong>：{gate.detail}
              </li>
            );
          })}
        </ul>
      )}

      {caseResults.length > 0 && (
        <details className="cognition-gate-cases">
          <summary className="cognition-gate-cases-summary">
            {t('cognition.skill_gate_cases_summary', '查看 {n} 条脚本实测用例明细', {
              n: String(caseResults.length),
            })}
          </summary>
          <ul className="cognition-gate-case-list">
            {caseResults.map(item => (
              <li key={`${item.id}:${item.script}`} className={`cognition-gate-case-row ${item.ok ? 'is-ok' : 'is-fail'}`}>
                <Glyph name={item.ok ? 'check' : 'x'} className="cognition-gate-case-icon" />
                <span className="cognition-gate-case-id">{item.id}</span>
                <code className="cognition-gate-case-script">{item.script}</code>
                <span className="cognition-gate-case-exit">
                  {t('cognition.skill_gate_case_exit', '退出码 {code}', { code: String(item.exitCode) })}
                </span>
                {item.detail && <span className="cognition-gate-case-detail">{item.detail}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function SkillPatchesDiffViewer({ t, patches }: { t: T; patches: SkillPatchDiffItem[] }) {
  const defaultIdx = useMemo(() => {
    const scriptIdx = patches.findIndex(item => item.file.startsWith('scripts/'));
    return scriptIdx >= 0 ? scriptIdx : 0;
  }, [patches]);

  const [selectedIdx, setSelectedIdx] = useState(defaultIdx);

  useEffect(() => {
    setSelectedIdx(prev => (prev >= 0 && prev < patches.length ? prev : defaultIdx));
  }, [defaultIdx, patches.length]);

  const diffs = useMemo(() => patches.map(patch => {
    const beforeText = patch.before ?? patch.find ?? '';
    const afterText = patch.after ?? patch.replace ?? patch.content ?? '';
    const computed = computeCodeLineDiff(beforeText, afterText);
    return {
      patch,
      rows: computed.rows,
      addedLines: patch.addedLines ?? computed.addedCount,
      removedLines: patch.removedLines ?? computed.removedCount,
    };
  }), [patches]);

  const safeIdx = selectedIdx >= 0 && selectedIdx < diffs.length ? selectedIdx : 0;
  const active = diffs[safeIdx];
  if (!active) return null;

  return (
    <div className="cognition-code-diff" data-cognition-code-diff-viewer>
      <div
        className="cognition-code-diff-tabs"
        role="tablist"
        aria-label={t('cognition.skill_patch_files_aria', '变更文件列表')}
      >
        {diffs.map((entry, idx) => {
          const isActive = idx === safeIdx;
          return (
            <button
              key={`${entry.patch.file}:${idx}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`cognition-code-diff-tab${isActive ? ' is-active' : ''}`}
              data-cognition-diff-file={entry.patch.file}
              onClick={() => setSelectedIdx(idx)}
            >
              <span className="cognition-code-diff-tab-name">{entry.patch.file}</span>
              {entry.patch.action === 'create' && (
                <span className="cognition-code-diff-badge">
                  {t('cognition.skill_patch_action_create', '新建')}
                </span>
              )}
              {(entry.addedLines > 0 || entry.removedLines > 0) && (
                <span className="cognition-code-diff-stat">
                  {entry.addedLines > 0 && (
                    <span className="cognition-code-diff-stat-add">+{entry.addedLines}</span>
                  )}
                  {entry.removedLines > 0 && (
                    <span className="cognition-code-diff-stat-del">-{entry.removedLines}</span>
                  )}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {active.rows.length > 0 ? (
        <pre className="cognition-code-diff-pre" data-cognition-code-diff={active.patch.file}>
          <code>
            {active.rows.map((row, idx) => {
              if (row.kind === 'skip') {
                return (
                  <span key={`skip:${idx}`} className="cognition-code-diff-line is-skip">
                    <span className="cognition-code-diff-ln" aria-hidden="true">⋮</span>
                    <span className="cognition-code-diff-sign" aria-hidden="true"> </span>
                    <span className="cognition-code-diff-text">
                      {t('cognition.skill_diff_skipped_lines', '… 已折叠 {n} 行未变更代码 …', { n: String(row.count) })}
                    </span>
                  </span>
                );
              }
              const lineNo = row.kind === 'del' ? row.oldLine : row.newLine;
              const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';
              const kindCls = row.kind === 'add' ? 'is-add' : row.kind === 'del' ? 'is-del' : 'is-ctx';
              return (
                <span key={idx} className={`cognition-code-diff-line ${kindCls}`}>
                  <span className="cognition-code-diff-ln" aria-hidden="true">{lineNo ?? ''}</span>
                  <span className="cognition-code-diff-sign" aria-hidden="true">{sign}</span>
                  <span className="cognition-code-diff-text">{row.text}</span>
                </span>
              );
            })}
          </code>
        </pre>
      ) : (
        <p className="cognition-workspace-note cognition-code-diff-empty">
          {t('cognition.skill_diff_no_changes', '文件内容无行级差异。')}
        </p>
      )}
    </div>
  );
}

function InboxProposalEditor({
  t,
  formId,
  item,
  busy,
  error,
  onSave,
}: {
  t: T;
  formId: string;
  item: InboxItem;
  busy: boolean;
  error: string;
  onSave: (patch: InboxProposalUpdateInput) => void;
}) {
  const init = useMemo(() => initialProposalEditValues(item), [item]);
  const [summary, setSummary] = useState(init.summary);
  const [title, setTitle] = useState(init.title);
  const [body, setBody] = useState(init.body);
  const [condition, setCondition] = useState(init.condition);
  const [exception, setException] = useState(init.exception);
  const [formError, setFormError] = useState('');

  const submit = () => {
    if (!summary.trim()) {
      setFormError(t('cognition.growth_edit_name_required', '请填写调整说明或摘要。'));
      return;
    }
    const patch: InboxProposalUpdateInput = { summary: summary.trim() };
    if (init.showTitle && title.trim() && title.trim() !== init.title) patch.title = title.trim();
    if (init.hasBody && body.trim() && body.trim() !== init.body.trim()) patch.body = body.trim();
    if (init.hasRuleFields && condition.trim() !== init.condition) patch.condition = condition.trim();
    if (init.hasRuleFields && exception.trim() !== init.exception) patch.exception = exception.trim();
    setFormError('');
    onSave(patch);
  };

  return (
    <form
      id={formId}
      className="cognition-growth-editor"
      data-cognition-growth-editor
      onSubmit={event => { event.preventDefault(); if (!busy) submit(); }}
    >
      <p className="cognition-workspace-note">
        {t('cognition.growth_edit_hint', '修改会直接更新这条待审批提案并经过安全闸校验，原有来源证据保持不变。')}
      </p>
      {(formError || error) && <p className="plugin-install-error" role="alert">{formError || error}</p>}
      <div className="cognition-growth-field">
        <label htmlFor={`${formId}-summary`}>{t('cognition.review_reason_heading', '调整说明')}</label>
        <SharedField
          id={`${formId}-summary`}
          value={summary}
          disabled={busy}
          attrs={{ maxlength: 4_000, 'data-cognition-growth-field': 'summary' }}
          onChange={setSummary}
        />
      </div>
      {init.showTitle && (
        <div className="cognition-growth-field">
          <label htmlFor={`${formId}-title`}>{t('cognition.capture.name', '名称')}</label>
          <SharedField
            id={`${formId}-title`}
            value={title}
            disabled={busy}
            attrs={{ maxlength: 200, 'data-cognition-growth-field': 'title' }}
            onChange={setTitle}
          />
        </div>
      )}
      {init.hasBody && (
        <div className="cognition-growth-field">
          <label htmlFor={`${formId}-body`}>{t('cognition.capture.summary', '正文内容')}</label>
          <SharedField
            kind="textarea"
            id={`${formId}-body`}
            value={body}
            disabled={busy}
            attrs={{ maxlength: 16_000, rows: 6, 'data-cognition-growth-field': 'body' }}
            onChange={setBody}
          />
        </div>
      )}
      {init.hasRuleFields && (
        <>
          <div className="cognition-growth-field">
            <label htmlFor={`${formId}-condition`}>{t('cognition.formation_conditions', '适用条件')}</label>
            <SharedField
              id={`${formId}-condition`}
              value={condition}
              disabled={busy}
              attrs={{ maxlength: 1_000, 'data-cognition-growth-field': 'condition' }}
              onChange={setCondition}
            />
          </div>
          <div className="cognition-growth-field">
            <label htmlFor={`${formId}-exception`}>{t('cognition.formation_exception', '例外')}</label>
            <SharedField
              id={`${formId}-exception`}
              value={exception}
              disabled={busy}
              attrs={{ maxlength: 1_000, 'data-cognition-growth-field': 'exception' }}
              onChange={setException}
            />
          </div>
        </>
      )}
    </form>
  );
}

function InboxReviewWorkbench({
  t,
  item,
  busy,
  busyAction,
  error,
  editing,
  progress,
  onBack,
  onAction,
  onEdit,
  onCancelEdit,
  onSaveEdit,
  onOpenOntology,
}: {
  t: T;
  item: InboxItem;
  busy: boolean;
  busyAction?: InboxAction | null;
  error: string;
  editing: boolean;
  progress?: ProgressInfo;
  onBack: () => void;
  onAction: (action: InboxAction) => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (patch: InboxProposalUpdateInput) => void;
  onOpenOntology?: (recordId?: string, version?: number) => void;
}) {
  const scan = item.scan;
  const actions = directInboxActions(item);
  const isResolved = !actions.length;
  const hasSkillCodePatches = isSkillCodeProposal(scan);
  const hasAnySkillPatch = Boolean(scan?.skillPatches?.length) || Boolean(scan?.skillPatch);
  const canEdit = canEditInboxItem(item);
  const ontologyTargetRef = inboxOntologyTargetRef(item);
  const isCreate = scan?.action === 'create';
  const editFormId = `cognition-growth-edit-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

  const targetSummary = scan?.target
    ? [
      scan.moduleTitle && scan.moduleTitle !== scan.target.title ? scan.moduleTitle : '',
      scan.target.title || '',
      scan.target.version ? `v${scan.target.version}` : '',
    ].filter(Boolean).join(' · ')
    : (scan?.moduleTitle || '');

  const mergeLabel = scan?.mergeInto
    ? `${scan.mergeInto.title || ''}${scan.mergeInto.version ? ` · v${scan.mergeInto.version}` : ''}`
    : '';

  const counts = scan?.evidenceCounts;
  const evidenceCountText = counts ? formatNonZeroEvidenceCounts(t, counts) : '';
  const evidenceItems = scan?.evidenceItems ?? [];

  const createPreview = useMemo(() => {
    if (!scan || !isCreate) return null;
    const rawPatch = scan.patch ?? [];
    const dedupedPatch = rawPatch
      .filter(row => {
        if (row.structured) return true;
        if (!row.value.trim()) return false;
        if (row.key === 'name' && duplicatesTitle(row.value, item.title)) return false;
        if (row.key === 'module' && duplicatesTarget(row.value, scan.moduleTitle, scan.target?.title)) return false;
        return true;
      })
      .sort((a, b) => (CREATE_PREVIEW_ORDER[a.key] ?? 50) - (CREATE_PREVIEW_ORDER[b.key] ?? 50));

    const seenNorms = new Set(dedupedPatch.map(row => normCompare(row.value)).filter(Boolean));
    const extraRecordRows: Array<{ key: string; label: string; value: string; prose?: boolean }> = [];
    if (scan.createRecord) {
      const createBody = scan.createRecord.body?.trim() ? scan.createRecord.body : scan.createRecord.requirement;
      const candidates: Array<{ key: string; label: string; value?: string; prose?: boolean }> = [
        { key: 'name', label: t('cognition.capture.name', '名称'), value: scan.createRecord.name },
        { key: 'description', label: t('cognition.formation_description', '说明'), value: scan.createRecord.description, prose: true },
        { key: 'body', label: t('cognition.capture.summary', '正文内容'), value: createBody, prose: true },
        { key: 'value', label: t('cognition.formation_value', '取值'), value: scan.createRecord.value },
      ];
      for (const entry of candidates) {
        const val = String(entry.value || '').trim();
        if (!val) continue;
        if (entry.key === 'name' && duplicatesTitle(val, item.title)) continue;
        const norm = normCompare(val);
        if (seenNorms.has(norm)) continue;
        seenNorms.add(norm);
        extraRecordRows.push({ key: entry.key, label: entry.label, value: val, prose: entry.prose });
      }
    }

    const moduleFromPatch = rawPatch.find(r => r.key === 'module')?.value?.trim();
    const previewTarget = scan.moduleTitle || scan.target?.title || moduleFromPatch || '';
    const proseCount = dedupedPatch.filter(r => PROSE_FIELD_KEYS.has(r.key)).length
      + extraRecordRows.filter(r => r.prose).length;
    return { dedupedPatch, extraRecordRows, previewTarget, proseCount };
  }, [isCreate, item.title, scan, t]);

  const nonCreateRecordFields = useMemo(() => {
    if (!scan?.createRecord || isCreate) return [];
    const createBody = scan.createRecord.body?.trim() ? scan.createRecord.body : scan.createRecord.requirement;
    const rows: Array<{ key: string; label: string; value: string; prose?: boolean }> = [
      { key: 'name', label: t('cognition.capture.name', '名称'), value: String(scan.createRecord.name || '').trim() },
      { key: 'description', label: t('cognition.formation_description', '说明'), value: String(scan.createRecord.description || '').trim(), prose: true },
      { key: 'body', label: t('cognition.capture.summary', '正文内容'), value: String(createBody || '').trim(), prose: true },
      { key: 'value', label: t('cognition.formation_value', '取值'), value: String(scan.createRecord.value || '').trim() },
    ];
    return rows.filter(row => row.value);
  }, [isCreate, scan?.createRecord, t]);

  const hasReject = actions.includes('reject');
  const hasApprove = actions.includes('approve');

  return (
    <div className="cognition-review-workbench" data-cognition-inbox-workbench={item.id}>
      <div className="cognition-review-body">
        <div className="cognition-review-content">
          <SharedButton
            role="ghost"
            size="sm"
            className="cognition-growth-back"
            icon="chevron-left"
            label={t('common.back', '返回')}
            onClick={onBack}
          />

          <header className="cognition-review-head">
            <MetaLine
              parts={[
                <span key="action" className="cognition-text-status" data-state="active">
                  {scan ? scanActionLabel(t, scan.action) : t('cognition.growth_other_badge', '待处理')}
                </span>,
                (item.status || scan?.status) && (item.status || scan?.status) !== 'pending_review' && (
                  <span key="status" className="cognition-text-status">{resolvedInboxStatusLabel(t, item)}</span>
                ),
                targetSummary && <span key="target">{targetSummary}</span>,
                ontologyTargetRef && onOpenOntology && (
                  <Button
                    key="open-ontology"
                    role="ghost"
                    size="sm"
                    className="cognition-inline-link"
                    attrs={{ 'data-cognition-inbox-open-ontology': ontologyTargetRef }}
                    label={t('chat.cognition_save.open_ontology', '查看本体')}
                    onClick={() => onOpenOntology(ontologyTargetRef)}
                  />
                ),
                item.at && <time key="time" dateTime={item.at}>{dateLabel(item.at)}</time>,
                scan?.evidenceGrade === 'hard' && (
                  <span key="hard" className="cognition-growth-evidence-badge">
                    {t('cognition.hard_evidence_hint', '硬证据优先核对')}
                  </span>
                ),
              ]}
            />
            <h3>{item.title}</h3>
          </header>

          {editing ? (
            <InboxProposalEditor
              t={t}
              formId={editFormId}
              item={item}
              busy={busy}
              error={error}
              onSave={onSaveEdit}
            />
          ) : (
            <>
              {error && <p className="plugin-install-error" role="alert">{error}</p>}

              {item.detail && item.detail !== item.title && (
                <section className="cognition-review-section">
                  <h4>{t('cognition.review_reason_heading', '调整原因')}</h4>
                  <p className="cognition-review-rationale">{item.detail}</p>
                </section>
              )}

              {scan?.skillForkSource && (
                <SkillForkCallout t={t} fork={scan.skillForkSource} />
              )}

              {scan?.skillVerification && (
                <SkillVerificationStrip t={t} verification={scan.skillVerification} />
              )}

              {scan && (
                <section className="cognition-review-section" data-cognition-scan-diff>
                  <div className="cognition-review-section-head">
                    <h4>
                      {isCreate && createPreview?.previewTarget
                        ? t('cognition.approval_preview_write', '拟写入「{target}」的内容预览', { target: createPreview.previewTarget })
                        : t('cognition.detail_changes', '变更对照')}
                    </h4>
                    {mergeLabel && (
                      <span className="cognition-workspace-note">
                        {t('cognition.growth_scan_merge_keep', '并入')}：{mergeLabel}
                      </span>
                    )}
                  </div>

                  {isCreate && createPreview && (createPreview.dedupedPatch.length > 0 || createPreview.extraRecordRows.length > 0) ? (
                    <div className="cognition-preview-card">
                      {createPreview.dedupedPatch.map(row => {
                        if (row.structured) {
                          return (
                            <div key={row.key} className="cognition-preview-field" data-cognition-scan-field={row.key}>
                              <span className="cognition-preview-label">{scanFieldLabel(t, row.key)}</span>
                              <p className="cognition-workspace-note">
                                {t('cognition.growth_scan_field_structured', '结构化取值已变更，请在批准前确认对象范围。')}
                              </p>
                            </div>
                          );
                        }
                        if (row.key === 'name') {
                          return (
                            <div key={row.key} className="cognition-preview-heading" data-cognition-scan-field={row.key}>
                              {row.value}
                            </div>
                          );
                        }
                        if (PROSE_FIELD_KEYS.has(row.key)) {
                          return (
                            <div key={row.key} className="cognition-preview-prose" data-cognition-scan-field={row.key}>
                              {createPreview.proseCount > 1 && (
                                <span className="cognition-preview-label">{scanFieldLabel(t, row.key)}</span>
                              )}
                              <p>{row.value}</p>
                            </div>
                          );
                        }
                        return (
                          <div key={row.key} className="cognition-preview-meta-row" data-cognition-scan-field={row.key}>
                            <span className="cognition-preview-label">{scanFieldLabel(t, row.key)}</span>
                            <span className="cognition-preview-val">{row.value}</span>
                          </div>
                        );
                      })}
                      {createPreview.extraRecordRows.map(entry => (
                        entry.prose ? (
                          <div key={`rec:${entry.key}`} className="cognition-preview-prose" data-cognition-scan-field={entry.key}>
                            {createPreview.proseCount > 1 && (
                              <span className="cognition-preview-label">{entry.label}</span>
                            )}
                            <p>{entry.value}</p>
                          </div>
                        ) : (
                          <div key={`rec:${entry.key}`} className="cognition-preview-meta-row" data-cognition-scan-field={entry.key}>
                            <span className="cognition-preview-label">{entry.label}</span>
                            <span className="cognition-preview-val">{entry.value}</span>
                          </div>
                        )
                      ))}
                    </div>
                  ) : (
                    <>
                      {nonCreateRecordFields.length > 0 && (
                        <div className="cognition-preview-card">
                          {nonCreateRecordFields.map(entry => (
                            entry.prose ? (
                              <div key={entry.key} className="cognition-preview-prose" data-cognition-scan-field={entry.key}>
                                <span className="cognition-preview-label">{entry.label}</span>
                                <p>{entry.value}</p>
                              </div>
                            ) : (
                              <div key={entry.key} className="cognition-preview-meta-row" data-cognition-scan-field={entry.key}>
                                <span className="cognition-preview-label">{entry.label}</span>
                                <span className="cognition-preview-val">{entry.value}</span>
                              </div>
                            )
                          ))}
                        </div>
                      )}

                      {!isCreate && scan.patch && scan.patch.length > 0 && (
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
                    </>
                  )}

                  {scan.skillPatches && scan.skillPatches.length > 0 ? (
                    <SkillPatchesDiffViewer t={t} patches={scan.skillPatches} />
                  ) : scan.skillPatch ? (
                    <div className="cognition-diff-field">
                      <div className="cognition-diff-field-title">
                        {t('cognition.growth_scan_skill_patch', '技能文件变更')} · <code>{scan.skillPatch.file}</code>
                      </div>
                      <div className="cognition-diff-pair">
                        {scan.skillPatch.find && (
                          <div className="cognition-diff-box is-del">
                            <span className="cognition-diff-tag">- {t('cognition.formation_before', '修改前')}</span>
                            <pre className="cognition-diff-pre">{scan.skillPatch.find}</pre>
                          </div>
                        )}
                        {(scan.skillPatch.replace || scan.skillPatch.content) && (
                          <div className="cognition-diff-box is-add">
                            <span className="cognition-diff-tag">+ {t('cognition.formation_after', '修改后')}</span>
                            <pre className="cognition-diff-pre">{scan.skillPatch.replace || scan.skillPatch.content}</pre>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {hasSkillCodePatches && !isResolved && (
                    <p className="cognition-workspace-note">
                      {t('cognition.skill_code_patch_no_edit_hint', '脚本代码变更已通过自动门禁校验；为保持实测结果一致，不支持在此直接手改代码。')}
                    </p>
                  )}

                  {isCreate && createPreview && !createPreview.dedupedPatch.length && !createPreview.extraRecordRows.length && !hasAnySkillPatch && (
                    <div className="cognition-preview-card">
                      <div className="cognition-preview-heading">{item.title}</div>
                    </div>
                  )}

                  {!isCreate && !nonCreateRecordFields.length && !scan.patch?.length && !hasAnySkillPatch && (
                    <p className="cognition-workspace-note">
                      {isResolved
                        ? t('cognition.growth_done_readonly', '已处理的建议只读；结果以这里读回的状态为准。')
                        : t('cognition.scan_no_diff_preview', '本次操作将按上述调整原因执行归档或合并。')}
                    </p>
                  )}
                </section>
              )}

              {(evidenceCountText || evidenceItems.length > 0 || (scan?.evidenceLabels?.length ?? 0) > 0) && (
                <section className="cognition-review-section cognition-review-evidence-section">
                  <div className="cognition-review-section-head">
                    <h4>{t('cognition.growth_scan_evidence_title', '判断依据与出处')}</h4>
                    {evidenceCountText && (
                      <span className="cognition-workspace-note">{evidenceCountText}</span>
                    )}
                  </div>
                  {evidenceItems.length > 0 ? (
                    <ul className="cognition-growth-evidence-list">
                      {evidenceItems.map((ev, idx) => {
                        const title = resolveEvidenceTitle(t, ev);
                        const kindLabel = ev.kind === 'review'
                          ? t('cognition.source_kstar_review', '任务复盘')
                          : t('cognition.source_conversation', '会话');
                        const metaText = [
                          title !== kindLabel ? kindLabel : '',
                          ev.outcome ? outcomeLabel(t, ev.outcome) : '',
                          ev.turns ? `${ev.turns} 轮` : '',
                        ].filter(Boolean).join(' · ');
                        const parsed = ev.text ? parseStructuredEvidenceText(ev.text) : null;
                        return (
                          <li key={idx}>
                            <div className="cognition-growth-evidence-head">
                              <strong>{title}</strong>
                              {metaText && <span className="cognition-workspace-note">{metaText}</span>}
                            </div>
                            {parsed ? (
                              <dl className="cognition-evidence-dl">
                                {parsed.goal && (
                                  <div className="cognition-evidence-dl-row">
                                    <dt>{t('cognition.approval_evidence_goal', '任务目标')}</dt>
                                    <dd>{parsed.goal}</dd>
                                  </div>
                                )}
                                {parsed.conclusion && (
                                  <div className="cognition-evidence-dl-row">
                                    <dt>{t('cognition.approval_evidence_conclusion', '复盘结论')}</dt>
                                    <dd>{parsed.conclusion}</dd>
                                  </div>
                                )}
                                {parsed.lesson && (
                                  <div className="cognition-evidence-dl-row">
                                    <dt>{t('cognition.approval_evidence_lesson', '提炼经验')}</dt>
                                    <dd>{parsed.lesson}</dd>
                                  </div>
                                )}
                              </dl>
                            ) : ev.text ? (
                              <blockquote className="cognition-growth-excerpt"><p>{ev.text}</p></blockquote>
                            ) : null}
                          </li>
                        );
                      })}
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
            </>
          )}
        </div>
      </div>

      <footer className="cognition-review-footer">
        {editing ? (
          <>
            <span className="cognition-review-footer-meta">
              {progress && progress.total > 0 && t('cognition.approval_progress', '第 {current} / {total} 条', {
                current: String(progress.current),
                total: String(progress.total),
              })}
            </span>
            <div className="cognition-growth-actions">
              <Button
                role="secondary"
                size="sm"
                disabled={busy}
                attrs={{ 'data-cognition-growth-action': 'cancel-edit' }}
                label={t('common.cancel', '取消')}
                onClick={onCancelEdit}
              />
              <Button
                role="primary"
                size="sm"
                submitForm={editFormId}
                disabled={busy}
                loading={busy}
                attrs={{ 'data-cognition-growth-action': 'save-edit' }}
                label={busy ? t('common.loading', '加载中…') : t('cognition.activity_save_validate', '保存修改并校验')}
              />
            </div>
          </>
        ) : actions.length > 0 ? (
          <>
            <div className="cognition-review-footer-meta">
              {progress && progress.total > 0 && (
                <span>
                  {t('cognition.approval_progress', '第 {current} / {total} 条', {
                    current: String(progress.current),
                    total: String(progress.total),
                  })}
                </span>
              )}
              <span className="cognition-shortcut-hint">
                {progress && progress.total > 0 && (
                  <span className="cognition-meta-sep" aria-hidden="true">·</span>
                )}
                <span>
                  {canEdit
                    ? t('cognition.approval_shortcut_hint', '↑↓ 切换 · E 修改')
                    : t('cognition.approval_shortcut_hint_nav', '↑↓ 切换')}
                </span>
              </span>
            </div>
            <div className="cognition-growth-actions">
              {hasReject && (
                <Button
                  role="danger"
                  size="sm"
                  disabled={busy}
                  loading={busy && busyAction === 'reject'}
                  attrs={{ 'data-cognition-inbox-action': 'reject' }}
                  label={inboxActionLabel(t, 'reject', item)}
                  onClick={() => onAction('reject')}
                />
              )}
              {canEdit && (
                <Button
                  role="secondary"
                  size="sm"
                  disabled={busy}
                  attrs={{ 'data-cognition-growth-action': 'edit' }}
                  label={t('cognition.activity_edit_content', '修改内容')}
                  onClick={onEdit}
                />
              )}
              {hasApprove && (
                <Button
                  role="primary"
                  size="sm"
                  disabled={busy}
                  loading={busy && busyAction === 'approve'}
                  attrs={{ 'data-cognition-inbox-action': 'approve' }}
                  label={inboxActionLabel(t, 'approve', item)}
                  onClick={() => onAction('approve')}
                />
              )}
            </div>
          </>
        ) : (
          <p className="cognition-review-footer-meta">
            {(item.status || scan?.status) && (item.status || scan?.status) !== 'pending_review'
              ? `${resolvedInboxStatusLabel(t, item)}${item.resolvedAt || scan?.resolvedAt ? ` · ${dateLabel(item.resolvedAt || scan?.resolvedAt)}` : ''}`
              : t('cognition.growth_no_actions', '这条建议目前只能查看，暂时不能在这里处理。')}
          </p>
        )}
      </footer>
    </div>
  );
}

function EnvelopeReviewWorkbench({
  t,
  envelope,
  botName,
  spaceName,
  busy,
  error,
  progress,
  onBack,
  onVerdict,
  onTriggerReview,
}: {
  t: T;
  envelope: BotKstarEnvelope;
  botName?: string;
  spaceName?: string;
  busy: boolean;
  error: string;
  progress?: ProgressInfo;
  onBack: () => void;
  onVerdict: (verdict: 'met' | 'missed' | 'skipped', note: string) => void;
  onTriggerReview: () => void;
}) {
  const [note, setNote] = useState('');

  const triggerLabel = envelope.triggerKind === 'routine'
    ? t('cognition.source_routine', 'Routine')
    : envelope.triggerKind === 'delegated'
      ? t('cognition.source_delegated', '多BOT协作')
      : t('cognition.kstar_trigger_interactive', '交互任务');

  const failedTools = envelope.evidence.toolCalls.filter(c => c.status === 'error').length;

  return (
    <div className="cognition-review-workbench" data-cognition-envelope-review={envelope.id}>
      <div className="cognition-review-body">
        <div className="cognition-review-content">
          <SharedButton
            role="ghost"
            size="sm"
            className="cognition-growth-back"
            icon="chevron-left"
            label={t('common.back', '返回')}
            onClick={onBack}
          />

          <header className="cognition-review-head">
            <MetaLine
              parts={[
                <span key="kind" className="cognition-text-status" data-state="paused">
                  {t('cognition.review_kind_badge', '复盘裁决')}
                </span>,
                <span key="trigger">{triggerLabel}</span>,
                botName && <span key="bot">{botName}</span>,
                spaceName && <span key="space">{spaceName}</span>,
                (envelope.closedAt || envelope.updatedAt || envelope.createdAt) && (
                  <time key="time" dateTime={envelope.closedAt || envelope.updatedAt || envelope.createdAt}>
                    {dateLabel(envelope.closedAt || envelope.updatedAt || envelope.createdAt)}
                  </time>
                ),
                envelope.review?.evidenceGrade === 'hard' && (
                  <span key="hard" className="cognition-growth-evidence-badge">
                    {t('cognition.hard_evidence_hint', '硬证据优先核对')}
                  </span>
                ),
              ]}
            />
            <h3>{envelope.title || envelope.goalText || t('rendererNext.kstar.untitled', '未命名任务')}</h3>
          </header>

          {error && <p className="plugin-install-error" role="alert">{error}</p>}

          {(envelope.review?.expectedResult || envelope.forecast?.summary) && (
            <section className="cognition-review-section">
              <h4>{t('cognition.kstar_expected_ledger', '预期账（R_hat）')}</h4>
              <p className="cognition-review-rationale">{envelope.review?.expectedResult || envelope.forecast?.summary}</p>
            </section>
          )}

          <section className="cognition-review-section">
            <h4>{t('cognition.kstar_actual_ledger', '实绩账（A/R）')}</h4>
            <dl className="cognition-evidence-dl">
              <div className="cognition-evidence-dl-row">
                <dt>{t('cognition.kstar_final_status', '执行状态')}</dt>
                <dd>{envelope.evidence.finalStatus || envelope.phase}</dd>
              </div>
              <div className="cognition-evidence-dl-row">
                <dt>{t('cognition.kstar_tool_receipts', '工具调用 / 失败')}</dt>
                <dd>{`${envelope.evidence.toolCalls.length} / ${failedTools}`}</dd>
              </div>
              {envelope.evidence.producedFiles.length > 0 && (
                <div className="cognition-evidence-dl-row">
                  <dt>{t('cognition.kstar_produced_files', '产出文件')}</dt>
                  <dd>{envelope.evidence.producedFiles.slice(0, 5).join(' · ')}</dd>
                </div>
              )}
            </dl>
          </section>

          {envelope.review && (
            <section className="cognition-review-section">
              <h4>{t('cognition.kstar_async_review', '后台复盘结论')}</h4>
              {envelope.review.reason && <p className="cognition-review-rationale">{envelope.review.reason}</p>}
              {envelope.review.lesson && <p className="cognition-workspace-note">{envelope.review.lesson}</p>}
              {envelope.review.heldReason && <p className="cognition-workspace-note">{envelope.review.heldReason}</p>}
            </section>
          )}

          <section className="cognition-review-section cognition-growth-field">
            <label htmlFor={`envelope-review-note-${envelope.id}`}>
              {t('rendererNext.kstar.reasonOptional', '补充说明（可选）')}
            </label>
            <SharedField
              kind="textarea"
              id={`envelope-review-note-${envelope.id}`}
              value={note}
              onChange={setNote}
              disabled={busy}
              placeholder={t('cognition.kstar_confirm_note_ph', '如有偏差，写明哪里不符预期，复盘会据此生成改进提案…')}
              attrs={{ rows: 2 }}
            />
          </section>
        </div>
      </div>

      <footer className="cognition-review-footer">
        <div className="cognition-review-footer-meta">
          {progress && progress.total > 0 && (
            <span>
              {t('cognition.approval_progress', '第 {current} / {total} 条', {
                current: String(progress.current),
                total: String(progress.total),
              })}
            </span>
          )}
        </div>
        <div className="cognition-growth-actions">
          {(!envelope.review || envelope.review.status === 'held' || envelope.review.status === 'pending') && (
            <SharedButton
              role="ghost"
              size="sm"
              label={t('cognition.kstar_manual_review', '立即复盘')}
              disabled={busy}
              attrs={{ 'data-envelope-review-trigger': '' }}
              onClick={onTriggerReview}
            />
          )}
          <SharedButton
            role="ghost"
            size="sm"
            label={t('rendererNext.kstar.verdictSkip', '跳过确认')}
            disabled={busy}
            attrs={{ 'data-envelope-verdict': 'skipped' }}
            onClick={() => onVerdict('skipped', note)}
          />
          <SharedButton
            role="secondary"
            size="sm"
            label={t('rendererNext.kstar.verdictNotMet', '未达预期')}
            disabled={busy}
            attrs={{ 'data-envelope-verdict': 'missed' }}
            onClick={() => onVerdict('missed', note)}
          />
          <SharedButton
            role="primary"
            size="sm"
            label={t('rendererNext.kstar.verdictMet', '符合预期')}
            disabled={busy}
            attrs={{ 'data-envelope-verdict': 'met' }}
            onClick={() => onVerdict('met', note)}
          />
        </div>
      </footer>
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
  progress,
  onBack,
  onAction,
}: {
  t: T;
  proposal: SkillEvolutionProposal;
  busy: boolean;
  error: string;
  progress?: ProgressInfo;
  onBack: () => void;
  onAction: (action: EvolutionAction) => void;
}) {
  const actionable = proposal.status === 'staged' || proposal.status === 'confirmed';
  return (
    <div className="cognition-review-workbench" data-cognition-evolution-id={proposal.id} data-cognition-evolution-status={proposal.status}>
      <div className="cognition-review-body">
        <div className="cognition-review-content">
          <SharedButton
            role="ghost"
            size="sm"
            className="cognition-growth-back"
            icon="chevron-left"
            label={t('common.back', '返回')}
            onClick={onBack}
          />

          <header className="cognition-review-head">
            <MetaLine
              parts={[
                <span key="kind" className="cognition-text-status" data-state="active">
                  {t('skills.evolution.label', '技能演进')}
                </span>,
                <span key="status">{evolutionStatusLabel(t, proposal)}</span>,
                proposal.baseVersion && <span key="ver" className="cognition-pill is-version">v{proposal.baseVersion}</span>,
                proposal.createdAt && <time key="time" dateTime={proposal.createdAt}>{dateLabel(proposal.createdAt)}</time>,
              ]}
            />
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
                    <span
                      key={gate.gate}
                      className="cognition-text-status"
                      data-state={gate.ok ? 'completed' : 'failed'}
                    >
                      {label} · {t(gate.ok ? 'skills.evolution.gate_passed' : 'skills.evolution.gate_failed', gate.ok ? '通过' : '未通过')}
                    </span>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>

      <footer className="cognition-review-footer">
        <div className="cognition-review-footer-meta">
          {actionable && progress && progress.total > 0 ? (
            <span>
              {t('cognition.approval_progress', '第 {current} / {total} 条', {
                current: String(progress.current),
                total: String(progress.total),
              })}
            </span>
          ) : !actionable ? (
            <span>
              {evolutionStatusLabel(t, proposal)}
              {proposal.updatedAt || proposal.createdAt ? ` · ${dateLabel(proposal.updatedAt || proposal.createdAt)}` : ''}
            </span>
          ) : null}
        </div>
        {actionable && (
          <div className="cognition-growth-actions">
            <Button
              role="danger"
              size="sm"
              disabled={busy}
              attrs={{ 'data-cognition-evolution-action': 'reject' }}
              label={t('skills.evolution.reject', '拒绝')}
              onClick={() => onAction('reject')}
            />
            {proposal.status === 'staged' && (
              <Button
                role="primary"
                size="sm"
                disabled={busy}
                attrs={{ 'data-cognition-evolution-action': 'confirm' }}
                label={t('skills.evolution.confirm', '确认提案')}
                onClick={() => onAction('confirm')}
              />
            )}
            {proposal.status === 'confirmed' && (
              <Button
                role="primary"
                size="sm"
                disabled={busy}
                attrs={{ 'data-cognition-evolution-action': 'promote' }}
                label={t('skills.evolution.promote', '晋升到正文')}
                onClick={() => onAction('promote')}
              />
            )}
          </div>
        )}
      </footer>
    </div>
  );
}

function InboxActionDialog({ t, item, action, busy, error, onClose, onConfirm }: {
  t: T; item: InboxItem; action: InboxAction; busy: boolean; error: string;
  onClose: () => void; onConfirm: () => void;
}) {
  return <ContactsDialog title={inboxActionLabel(t, action, item)} onClose={onClose}
    initialFocus="[data-cognition-inbox-cancel]" footer={<>
      <Button label={t('common.cancel', '取消')} disabled={busy} attrs={{ 'data-cognition-inbox-cancel': '' }} onClick={onClose} />
      <Button role="primary" disabled={busy} attrs={{ 'data-cognition-inbox-confirm': '' }} onClick={onConfirm}
        label={busy ? t('common.loading', '加载中…') : t('common.confirm', '确认')} />
    </>}>
    <p><strong>{item.title}</strong></p>
    {item.detail && item.detail !== item.title && <p className="cognition-growth-dialog-copy">{item.detail}</p>}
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
      <Button label={t('common.cancel', '取消')} disabled={busy} attrs={{ 'data-cognition-evolution-cancel': '' }} onClick={onClose} />
      <Button role="primary" disabled={busy} attrs={{ 'data-cognition-evolution-confirm': '' }} onClick={onConfirm}
        label={busy ? t('common.loading', '加载中…') : confirmLabel} />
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
  const mounted = useRef(false);
  const inbox = useLoadableValue(accountGeneration, EMPTY_INBOX_BUNDLE, readCognitionInboxBundle, hasInboxBundleData);
  const resolvedInboxItems = inbox.state.value.resolved;
  const evolution = useLoadable(accountGeneration, readSkillEvolutionProposals);
  const readPendingEnvelopes = useCallback(async (): Promise<BotKstarEnvelope[]> => {
    const envelopes = await listBotKstarEnvelopes({ limit: 80 });
    return listPendingBotKstarEnvelopes(envelopes);
  }, []);
  const pendingEnvelopes = useLoadable(accountGeneration, readPendingEnvelopes);

  const [view, setView] = useState<ActiveTab>(initialView === 'done' ? 'done' : 'attention');
  const [botFilter, setBotFilter] = useState<string>('all');
  const [spaceFilter, setSpaceFilter] = useState<string>('all');
  const [filterOpen, setFilterOpen] = useState(false);
  const [reviewsOpen, setReviewsOpen] = useState(true);
  const [botNames, setBotNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [spaceNames, setSpaceNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  const [editingId, setEditingId] = useState('');
  const [inboxDecision, setInboxDecision] = useState<{ item: InboxItem; action: InboxAction } | null>(null);
  const [evolutionDecision, setEvolutionDecision] = useState<{ proposal: SkillEvolutionProposal; action: EvolutionAction } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [busyInboxAction, setBusyInboxAction] = useState<InboxAction | null>(null);
  const [error, setError] = useState('');
  const [errorTargetKey, setErrorTargetKey] = useState<string | null>(null);
  const [receipt, setReceipt] = useState('');
  const [receiptOntologyRef, setReceiptOntologyRef] = useState<string | undefined>(undefined);
  const writeLock = useRef(false);
  const [requestedId, setRequestedId] = useState(initialCandidateId);
  const detailRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterHostRef = useRef<HTMLDivElement>(null);
  const returnPoint = useRef<{ row: HTMLButtonElement; listTop: number; workspaceTop: number } | null>(null);
  const [missingCandidate, setMissingCandidate] = useState(false);

  const clearError = useCallback(() => {
    setError('');
    setErrorTargetKey(null);
  }, []);

  const setScopedError = useCallback((message: string, targetKey: string | null) => {
    setError(message);
    setErrorTargetKey(targetKey);
  }, []);

  const isCompact = useCallback(() => {
    const shell = detailRef.current?.closest('.cognition-split-shell');
    return Boolean(shell && getComputedStyle(shell).getPropertyValue('--approval-compact').trim() === '1');
  }, []);

  useLayoutEffect(() => {
    const point = returnPoint.current;
    if (!point) return;
    const workspace = detailRef.current?.closest('.workspace');
    if (selectedKey) {
      if (isCompact()) {
        if (workspace) workspace.scrollTop = 0;
        detailRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    returnPoint.current = null;
    if (!isCompact()) return;
    if (listRef.current) listRef.current.scrollTop = point.listTop;
    if (workspace) workspace.scrollTop = point.workspaceTop;
    if (point.row.isConnected) point.row.focus({ preventScroll: true });
  }, [isCompact, selectedKey]);

  useEffect(() => {
    if (!filterOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (filterHostRef.current && event.target instanceof Node && !filterHostRef.current.contains(event.target)) {
        setFilterOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') setFilterOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filterOpen]);

  function openReview(key: string, row: HTMLButtonElement) {
    returnPoint.current = {
      row, listTop: listRef.current?.scrollTop ?? 0, workspaceTop: row.closest('.workspace')?.scrollTop ?? 0,
    };
    if (selectedKey !== key) setEditingId('');
    setRequestedId(undefined);
    setMissingCandidate(false);
    selectedKeyRef.current = key;
    setSelectedKey(key);
    if (errorTargetKey !== key) clearError();
    setReceipt('');
    setReceiptOntologyRef(undefined);
  }

  function backToList() {
    selectedKeyRef.current = '';
    setSelectedKey('');
    setEditingId('');
    clearError();
  }

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const gen = accountGeneration.current;
    void Promise.all([
      listAgents().catch(() => []),
      listSpaces().catch(() => []),
    ]).then(([agentList, spaceList]) => {
      if (cancelled || gen !== accountGeneration.current) return;
      const botsMap = new Map<string, string>();
      for (const a of agentList || []) {
        if (a.agent_id && a.name) botsMap.set(a.agent_id, a.name);
      }
      setBotNames(botsMap);
      const spacesMap = new Map<string, string>();
      for (const s of spaceList || []) {
        if (s.space_id && s.name) spacesMap.set(s.space_id, s.name);
      }
      setSpaceNames(spacesMap);
    });
    return () => { cancelled = true; mounted.current = false; };
  }, [accountGeneration]);

  const pendingEvolution = useMemo(
    () => evolution.state.items.filter(isSkillEvolutionPending),
    [evolution.state.items],
  );
  const doneEvolution = useMemo(
    () => evolution.state.items.filter(proposal => !isSkillEvolutionPending(proposal)),
    [evolution.state.items],
  );

  const unifiedPending = useMemo<UnifiedPendingItem[]>(() => {
    const rows: UnifiedPendingItem[] = [];
    for (const item of inbox.state.value.items) {
      const targetKind = item.scan?.target?.kind || item.scan?.createRecord?.kind;
      const isSkill = targetKind === 'skill'
        || item.kind === 'skill_creation_suggested'
        || item.kind === 'skill_upgrade_suggested'
        || Boolean(item.scan?.skillPatches?.length)
        || Boolean(item.scan?.skillPatch);
      const isOnt = item.kind === 'scan_adjustment' || targetKind === 'ontology';
      const category: Category = isSkill ? 'skill' : isOnt ? 'ontology' : 'other';
      const tag = item.scan
        ? scanActionLabel(t, item.scan.action)
        : isSkill ? t('cognition.tab_skill', '认知技能') : t('cognition.growth_other_badge', '待处理');
      const targetTitle = item.scan?.moduleTitle || item.scan?.target?.title || '';
      const targetVer = item.scan?.target?.version ? `v${item.scan.target.version}` : '';
      const triggerBadge = item.scan?.sourceTriggerKind === 'routine'
        ? t('cognition.source_routine', 'Routine')
        : item.scan?.sourceTriggerKind === 'delegated'
          ? t('cognition.source_delegated', '多BOT协作')
          : '';
      const botDisplayName = resolveBotDisplayName(item.scan?.sourceBotId, botNames);
      const spaceDisplayName = resolveSpaceDisplayName(item.scan?.sourceSpaceId, spaceNames, t, { omitPersonal: true });
      const hardHint = item.scan?.evidenceGrade === 'hard'
        ? t('cognition.hard_evidence_hint', '硬证据优先核对')
        : undefined;
      rows.push({
        key: `inbox:${item.id}`,
        category,
        tag,
        tone: category,
        title: item.title,
        summary: item.detail && item.detail !== item.title ? item.detail : '',
        meta: [targetTitle, targetVer, triggerBadge, botDisplayName, spaceDisplayName, compactDateLabel(item.at)].filter(Boolean).join(' · '),
        at: item.at || '',
        ...(hardHint ? { hardEvidence: hardHint } : {}),
        ...(item.scan?.sourceBotId ? { sourceBotId: item.scan.sourceBotId } : {}),
        ...(item.scan?.sourceSpaceId ? { sourceSpaceId: item.scan.sourceSpaceId } : {}),
        ...(item.scan?.sourceTriggerKind ? { sourceTriggerKind: item.scan.sourceTriggerKind } : {}),
        kind: 'inbox',
        item,
      });
    }
    for (const env of pendingEnvelopes.state.items) {
      const triggerBadge = env.triggerKind === 'routine'
        ? t('cognition.source_routine', 'Routine')
        : env.triggerKind === 'delegated'
          ? t('cognition.source_delegated', '多BOT协作')
          : '';
      const botDisplayName = resolveBotDisplayName(env.botId, botNames);
      const spaceDisplayName = resolveSpaceDisplayName(env.spaceId, spaceNames, t, { omitPersonal: true });
      const hardHint = env.review?.evidenceGrade === 'hard'
        ? t('cognition.hard_evidence_hint', '硬证据优先核对')
        : undefined;
      rows.push({
        key: `envelope:${env.id}`,
        category: 'review',
        tag: t('cognition.review_kind_badge', '复盘裁决'),
        tone: 'review',
        title: env.title || env.goalText || t('rendererNext.kstar.untitled', '未命名任务'),
        summary: env.review?.reason || env.forecast?.summary || '',
        meta: [triggerBadge, botDisplayName, spaceDisplayName, compactDateLabel(env.closedAt || env.updatedAt || env.createdAt)].filter(Boolean).join(' · '),
        at: env.closedAt || env.updatedAt || env.createdAt || '',
        ...(hardHint ? { hardEvidence: hardHint } : {}),
        ...(env.botId ? { sourceBotId: env.botId } : {}),
        ...(env.spaceId ? { sourceSpaceId: env.spaceId } : {}),
        sourceTriggerKind: env.triggerKind,
        kind: 'envelope_review',
        envelope: env,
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
        meta: [evolutionStatusLabel(t, proposal), proposal.baseVersion ? `v${proposal.baseVersion}` : '', compactDateLabel(proposal.createdAt)].filter(Boolean).join(' · '),
        at: proposal.createdAt,
        kind: 'evolution',
        proposal,
      });
    }
    return rows.sort((a, b) => sortTimestamp(b.at) - sortTimestamp(a.at));
  }, [botNames, inbox.state.value.items, pendingEnvelopes.state.items, pendingEvolution, spaceNames, t]);

  const allPendingSourcesReady = inbox.state.phase === 'ready'
    && evolution.state.phase === 'ready'
    && pendingEnvelopes.state.phase === 'ready';

  useEffect(() => {
    if (!allPendingSourcesReady) return;
    onPendingCountChange?.(unifiedPending.length);
  }, [allPendingSourcesReady, onPendingCountChange, unifiedPending.length]);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matches = useCallback(
    (value: string) => !normalizedQuery || value.toLocaleLowerCase().includes(normalizedQuery),
    [normalizedQuery],
  );

  const botFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of unifiedPending) {
      if ((entry.kind === 'inbox' || entry.kind === 'envelope_review') && entry.sourceBotId) {
        const label = resolveBotDisplayName(entry.sourceBotId, botNames);
        if (label) seen.set(entry.sourceBotId, label);
      }
    }
    return [...seen.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label }));
  }, [botNames, unifiedPending]);

  const spaceFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of unifiedPending) {
      if ((entry.kind === 'inbox' || entry.kind === 'envelope_review') && entry.sourceSpaceId) {
        const bucket = spaceFilterBucket(entry.sourceSpaceId, spaceNames);
        if (!bucket) continue;
        const label = bucket === PERSONAL_SPACE_FILTER
          ? t('cognition.approval_space_personal', '个人空间')
          : (spaceNames.get(bucket) || bucket);
        seen.set(bucket, label);
      }
    }
    return [...seen.entries()]
      .sort((a, b) => {
        if (a[0] === PERSONAL_SPACE_FILTER) return -1;
        if (b[0] === PERSONAL_SPACE_FILTER) return 1;
        return a[1].localeCompare(b[1]);
      })
      .map(([value, label]) => ({ value, label }));
  }, [spaceNames, t, unifiedPending]);

  const visiblePending = useMemo(() => unifiedPending.filter(entry => {
    if (botFilter !== 'all') {
      const entryBot = entry.kind === 'inbox' || entry.kind === 'envelope_review' ? entry.sourceBotId : undefined;
      if (entryBot !== botFilter) return false;
    }
    if (spaceFilter !== 'all') {
      const rawSpace = entry.kind === 'inbox' || entry.kind === 'envelope_review' ? entry.sourceSpaceId : undefined;
      if (spaceFilterBucket(rawSpace, spaceNames) !== spaceFilter) return false;
    }
    return matches([entry.title, entry.summary, entry.meta, entry.tag].filter(Boolean).join(' '));
  }), [botFilter, matches, spaceFilter, spaceNames, unifiedPending]);

  const knowledgePending = useMemo(
    () => visiblePending.filter(entry => entry.category !== 'review'),
    [visiblePending],
  );
  const reviewPending = useMemo(
    () => visiblePending.filter(entry => entry.category === 'review'),
    [visiblePending],
  );
  const orderedPending = useMemo(
    () => [...knowledgePending, ...reviewPending],
    [knowledgePending, reviewPending],
  );
  const orderedPendingRef = useRef(orderedPending);
  orderedPendingRef.current = orderedPending;

  const effectiveReviewsOpen = reviewsOpen || knowledgePending.length === 0;
  const navigablePending = useMemo(
    () => (effectiveReviewsOpen ? orderedPending : knowledgePending),
    [effectiveReviewsOpen, knowledgePending, orderedPending],
  );

  const unifiedDone = useMemo<UnifiedDoneItem[]>(() => {
    const rows: UnifiedDoneItem[] = [];
    for (const item of resolvedInboxItems) {
      const statusText = resolvedInboxStatusLabel(t, item);
      const summary = item.detail && item.detail !== item.title ? item.detail : '';
      const targetTitle = item.scan?.moduleTitle || item.scan?.target?.title || '';
      rows.push({
        key: `inbox:${item.id}`,
        statusText,
        title: item.title,
        summary,
        at: item.resolvedAt || item.scan?.resolvedAt || item.at || '',
        searchText: [item.title, summary, targetTitle, statusText].filter(Boolean).join(' '),
        kind: 'inbox',
        item,
      });
    }
    for (const proposal of doneEvolution) {
      const statusText = evolutionStatusLabel(t, proposal);
      const title = proposal.title || proposal.skillId;
      rows.push({
        key: `evolution:${proposal.id}`,
        statusText,
        title,
        summary: proposal.rationale || '',
        at: proposal.updatedAt || proposal.createdAt || '',
        searchText: [title, proposal.skillId, proposal.rationale, statusText].filter(Boolean).join(' '),
        kind: 'evolution',
        proposal,
      });
    }
    return rows.sort((a, b) => sortTimestamp(b.at) - sortTimestamp(a.at));
  }, [doneEvolution, resolvedInboxItems, t]);

  const doneRows = useMemo(() => {
    const recent = unifiedDone.slice(0, 50);
    const target = initialCandidateId
      ? unifiedDone.find(entry => (
        (entry.kind === 'inbox' && (entry.item.id === `scan:${initialCandidateId}` || entry.item.id === initialCandidateId))
        || (entry.kind === 'evolution' && entry.proposal.id === initialCandidateId)
      ))
      : undefined;
    return target && !recent.includes(target) ? [target, ...recent.slice(0, 49)] : recent;
  }, [initialCandidateId, unifiedDone]);
  const visibleDone = useMemo(() => doneRows.filter(entry => matches(entry.searchText)), [doneRows, matches]);

  useEffect(() => {
    if (botFilter !== 'all' && !botFilterOptions.some(opt => opt.value === botFilter)) setBotFilter('all');
  }, [botFilter, botFilterOptions]);

  useEffect(() => {
    if (spaceFilter !== 'all' && !spaceFilterOptions.some(opt => opt.value === spaceFilter)) setSpaceFilter('all');
  }, [spaceFilter, spaceFilterOptions]);

  useEffect(() => {
    if (requestedId) {
      if (inbox.state.phase !== 'ready' || evolution.state.phase !== 'ready' || pendingEnvelopes.state.phase !== 'ready') return;
      const proposals = inbox.state.value.items.filter(item =>
        item.id === `scan:${requestedId}` || item.id === requestedId);
      const resolvedProposals = resolvedInboxItems.filter(item =>
        item.id === `scan:${requestedId}` || item.id === requestedId);
      const envMatches = pendingEnvelopes.state.items.filter(env => env.id === requestedId);
      const pendingEvoMatches = pendingEvolution.filter(proposal => proposal.id === requestedId);
      const doneEvoMatches = doneEvolution.filter(proposal => proposal.id === requestedId);
      const hits: Array<{ key: string; done: boolean; isReview?: boolean }> = [];
      for (const item of proposals) hits.push({ key: `inbox:${item.id}`, done: false });
      for (const item of resolvedProposals) hits.push({ key: `inbox:${item.id}`, done: true });
      for (const env of envMatches) hits.push({ key: `envelope:${env.id}`, done: false, isReview: true });
      for (const proposal of pendingEvoMatches) hits.push({ key: `evolution:${proposal.id}`, done: false });
      for (const proposal of doneEvoMatches) hits.push({ key: `evolution:${proposal.id}`, done: true });
      const found = hits.length === 1;
      setMissingCandidate(!found);
      setRequestedId(undefined);
      setSelectedKey(found ? hits[0].key : '');
      if (found) {
        setView(hits[0].done ? 'done' : 'attention');
        if (hits[0].isReview) setReviewsOpen(true);
        setBotFilter('all');
        setSpaceFilter('all');
        setQuery('');
      }
      return;
    }
    if (missingCandidate) return;
    const selectedVisible = view === 'attention'
      ? orderedPending.some(item => item.key === selectedKey)
      : visibleDone.some(item => item.key === selectedKey);
    if (selectedVisible) return;
    const first = view === 'attention' ? orderedPending[0]?.key : visibleDone[0]?.key;
    const panel = detailRef.current?.closest('.cognition-workspace-panel');
    if (!first || !isCompact() || !panel) {
      setSelectedKey(first || '');
      setEditingId('');
      return;
    }
    if (selectedKey) backToList();
    const observer = new ResizeObserver(() => {
      if (!isCompact()) setSelectedKey(first);
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [
    requestedId, missingCandidate, inbox.state.phase, inbox.state.value.items, evolution.state.phase,
    pendingEnvelopes.state.phase, pendingEnvelopes.state.items, resolvedInboxItems, pendingEvolution,
    doneEvolution, selectedKey, view, visibleDone, orderedPending, isCompact,
  ]);

  const selectedPendingIndex = useMemo(
    () => (view === 'attention' ? orderedPending.findIndex(entry => entry.key === selectedKey) : -1),
    [orderedPending, selectedKey, view],
  );
  const selectedPending = selectedPendingIndex >= 0 ? orderedPending[selectedPendingIndex] : undefined;
  const selectedDone = useMemo(
    () => (view === 'done' ? visibleDone.find(entry => entry.key === selectedKey) : undefined),
    [selectedKey, view, visibleDone],
  );

  const pendingProgress = useMemo<ProgressInfo | undefined>(() => {
    if (view !== 'attention' || selectedPendingIndex < 0 || !orderedPending.length) return undefined;
    return { current: selectedPendingIndex + 1, total: orderedPending.length };
  }, [orderedPending.length, selectedPendingIndex, view]);

  useEffect(() => {
    if (view !== 'attention' || inboxDecision || evolutionDecision || editingId || filterOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (
        target.isContentEditable
        || target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], dialog, [role="tablist"]')
      )) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')) return;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!navigablePending.length) return;
        event.preventDefault();
        const curIdx = navigablePending.findIndex(entry => entry.key === selectedKey);
        const nextIdx = event.key === 'ArrowDown'
          ? (curIdx < 0 ? 0 : Math.min(curIdx + 1, navigablePending.length - 1))
          : (curIdx <= 0 ? 0 : curIdx - 1);
        const next = navigablePending[nextIdx];
        if (!next || next.key === selectedKey) return;
        setEditingId('');
        setRequestedId(undefined);
        setMissingCandidate(false);
        selectedKeyRef.current = next.key;
        setSelectedKey(next.key);
        if (errorTargetKey !== next.key) clearError();
        setReceipt('');
        setReceiptOntologyRef(undefined);
        requestAnimationFrame(() => {
          listRef.current?.querySelector<HTMLElement>(`[data-cognition-row-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: 'nearest' });
        });
        return;
      }

      if ((event.key === 'e' || event.key === 'E') && busyKey !== selectedKey && selectedPending?.kind === 'inbox' && canEditInboxItem(selectedPending.item)) {
        event.preventDefault();
        setEditingId(selectedPending.item.id);
        clearError();
        setReceipt('');
        setReceiptOntologyRef(undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busyKey, clearError, editingId, errorTargetKey, evolutionDecision, filterOpen, inboxDecision, navigablePending, selectedKey, selectedPending, view]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      const collection = String(event.collection || '');
      if (!['ontology', 'cognition-scan', 'kstar-envelope', 'skill-evolution'].includes(collection)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void inbox.reload(true);
        void evolution.reload(true);
        void pendingEnvelopes.reload(true);
      }, 250);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [evolution.reload, inbox.reload, pendingEnvelopes.reload]);

  const changeView = useCallback((next: ActiveTab) => {
    returnPoint.current = null;
    setView(next);
    setFilterOpen(false);
    setRequestedId(undefined);
    setMissingCandidate(false);
    selectedKeyRef.current = '';
    setSelectedKey('');
    setEditingId('');
    setInboxDecision(null);
    setEvolutionDecision(null);
    clearError();
    setReceipt('');
    setReceiptOntologyRef(undefined);
  }, [clearError]);

  useEffect(() => {
    if (!viewSeq || !initialView) return;
    changeView(initialView === 'done' ? 'done' : 'attention');
    setRequestedId(initialCandidateId);
  }, [changeView, initialView, initialCandidateId, viewSeq]);

  const refresh = () => {
    setReceipt('');
    setReceiptOntologyRef(undefined);
    clearError();
    void inbox.reload();
    void evolution.reload();
    void pendingEnvelopes.reload();
  };

  const nextKeyAfter = useCallback((resolvedKey: string) => {
    if (isCompact()) return '';
    const list = orderedPendingRef.current;
    const idx = list.findIndex(entry => entry.key === resolvedKey);
    if (idx < 0) return '';
    return list[idx + 1]?.key ?? list[idx - 1]?.key ?? '';
  }, [isCompact]);

  const runEvolutionAction = useCallback(async (
    proposal: SkillEvolutionProposal,
    action: EvolutionAction,
  ) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const targetKey = `evolution:${proposal.id}`;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusyKey(targetKey);
    clearError();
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
      setEvolutionDecision(prev => (prev?.proposal.id === proposal.id ? null : prev));
      if ((action === 'reject' || action === 'promote') && selectedKeyRef.current === targetKey) {
        const nextKey = nextKeyAfter(targetKey);
        selectedKeyRef.current = nextKey;
        setSelectedKey(nextKey);
      }
      setReceipt(action === 'confirm'
        ? t('cognition.growth_evolution_confirmed', '技能演进提案已确认；仍待显式写入正文。')
        : action === 'reject'
          ? t('cognition.growth_evolution_rejected', '已拒绝该技能演进提案。')
          : t('cognition.growth_evolution_promoted', '技能演进已晋升到正文，读回版本：{version}。', {
            version: fresh?.promotedVersion || promotedVersion || '—',
          }));
      void evolution.reload(true);
    } catch (cause) {
      if (current()) setScopedError(evolutionErrorText(t, cause), targetKey);
    } finally {
      writeLock.current = false;
      if (current()) setBusyKey(prev => (prev === targetKey ? null : prev));
    }
  }, [accountGeneration, clearError, evolution.reload, nextKeyAfter, setScopedError, t]);

  const runInboxAction = useCallback(async (item: InboxItem, action: InboxAction) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const targetKey = `inbox:${item.id}`;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusyKey(targetKey);
    setBusyInboxAction(action);
    clearError();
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
      setInboxDecision(prev => (prev?.item.id === item.id ? null : prev));
      setEditingId(prev => (prev === item.id ? '' : prev));
      if (selectedKeyRef.current === targetKey) {
        const nextKey = nextKeyAfter(targetKey);
        selectedKeyRef.current = nextKey;
        setSelectedKey(nextKey);
        setReceipt(action === 'approve'
          ? t('cognition.inbox_approved_receipt', '已批准并写入对应知识。')
          : t('cognition.inbox_resolved', '已处理。'));
        if (action === 'approve') setReceiptOntologyRef(inboxOntologyTargetRef(item));
      }
      void inbox.reload(true);
      void pendingEnvelopes.reload(true);
    } catch (cause) {
      if (current()) setScopedError(inboxErrorText(t, cause), targetKey);
    } finally {
      writeLock.current = false;
      if (current()) {
        setBusyKey(prev => (prev === targetKey ? null : prev));
        setBusyInboxAction(null);
      }
    }
  }, [accountGeneration, clearError, inbox.reload, nextKeyAfter, pendingEnvelopes.reload, setScopedError, t]);

  const runInboxUpdate = useCallback(async (item: InboxItem, patch: InboxProposalUpdateInput) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const targetKey = `inbox:${item.id}`;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusyKey(targetKey);
    clearError();
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      await updateInboxProposal(item.id, patch);
      if (!current()) return;
      const readbackFailed = t('cognition.growth_readback_failed', '写入已提交，但读回清单失败；请刷新核对。');
      const refreshed = await inbox.reload(true, readbackFailed);
      // A failed or superseded read is not confirmation. Preserve the draft for retry.
      if (!current() || !refreshed || selectedKeyRef.current !== targetKey) return;
      if (!refreshed.items.some(entry => entry.id === item.id)) throw new Error(readbackFailed);
      setEditingId(prev => (prev === item.id ? '' : prev));
      setReceipt(t('cognition.growth_edit_receipt', '修改已保存并读回。'));
    } catch (cause) {
      if (current()) setScopedError(inboxErrorText(t, cause), targetKey);
    } finally {
      writeLock.current = false;
      if (current()) setBusyKey(prev => (prev === targetKey ? null : prev));
    }
  }, [accountGeneration, clearError, inbox.reload, setScopedError, t]);

  const runEnvelopeAction = useCallback(async (
    envelope: BotKstarEnvelope,
    action: 'met' | 'missed' | 'skipped' | 'review',
    note: string,
  ) => {
    if (writeLock.current) return;
    const account = accountGeneration.current;
    const targetKey = `envelope:${envelope.id}`;
    const current = () => mounted.current && account === accountGeneration.current;
    writeLock.current = true;
    setBusyKey(targetKey);
    clearError();
    setReceipt('');
    setReceiptOntologyRef(undefined);
    try {
      if (action === 'review') {
        await triggerBotKstarEnvelopeReview(envelope.id);
      } else {
        await confirmBotKstarEnvelope({
          envelopeId: envelope.id,
          verdict: action,
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(envelope.conversationId ? { conversationId: envelope.conversationId } : {}),
        });
      }
      if (!current()) return;
      const nextReceipt = action === 'review'
        ? t('cognition.kstar_review_triggered', '已触发复盘分析并刷新状态。')
        : action === 'met'
          ? t('cognition.review_confirmed_met', '已确认本次任务符合预期。')
          : action === 'missed'
            ? t('cognition.review_confirmed_missed', '已记录偏差，后台复盘将生成待审批改进提案。')
            : t('cognition.review_confirmed_skipped', '已跳过本次复盘确认。');
      setReceipt(nextReceipt);
      setReceiptOntologyRef(undefined);
      if (action === 'review' || action === 'missed') void inbox.reload(true);
      if (action !== 'review' && selectedKeyRef.current === targetKey) {
        const nextKey = nextKeyAfter(targetKey);
        selectedKeyRef.current = nextKey;
        setSelectedKey(nextKey);
      }
      await pendingEnvelopes.reload(true);
    } catch (cause) {
      if (current()) setScopedError(errorText(cause), targetKey);
    } finally {
      writeLock.current = false;
      if (current()) setBusyKey(prev => (prev === targetKey ? null : prev));
    }
  }, [accountGeneration, clearError, inbox.reload, nextKeyAfter, pendingEnvelopes.reload, setScopedError, t]);

  const closeDialogs = () => {
    const dialogKey = inboxDecision
      ? `inbox:${inboxDecision.item.id}`
      : evolutionDecision
        ? `evolution:${evolutionDecision.proposal.id}`
        : null;
    if (dialogKey && busyKey === dialogKey) return;
    setInboxDecision(null);
    setEvolutionDecision(null);
    clearError();
  };

  const initialLoading = inbox.state.phase === 'loading'
    && evolution.state.phase === 'loading'
    && pendingEnvelopes.state.phase === 'loading';

  const anyError = inbox.state.error || evolution.state.error || pendingEnvelopes.state.error;
  const showFilterPopover = view === 'attention' && (botFilterOptions.length > 0 || spaceFilterOptions.length > 0);
  const activeFilterCount = (botFilter !== 'all' ? 1 : 0) + (spaceFilter !== 'all' ? 1 : 0);

  const renderPendingRow = (entry: UnifiedPendingItem) => {
    const isSelected = selectedKey === entry.key;
    return (
      <li
        key={entry.key}
        className="cognition-growth-list-item"
        data-cognition-inbox-id={entry.kind === 'inbox' ? entry.item.id : undefined}
        data-cognition-evolution-id={entry.kind === 'evolution' ? entry.proposal.id : undefined}
      >
        <button
          type="button"
          className={`cognition-index-row${isSelected ? ' is-selected' : ''}`}
          aria-pressed={isSelected}
          data-cognition-row-key={entry.key}
          onClick={event => openReview(entry.key, event.currentTarget)}
        >
          <span className="cognition-growth-row-top">
            <span className={`cognition-growth-row-kind is-${entry.tone}`}>{entry.tag}</span>
            {entry.hardEvidence && <span className="cognition-growth-evidence-badge">{entry.hardEvidence}</span>}
          </span>
          <span className="cognition-growth-row-title">{entry.title}</span>
          {entry.meta && <span className="cognition-growth-row-meta">{entry.meta}</span>}
        </button>
      </li>
    );
  };

  const leftPane = (
    <div className="cognition-growth-queue">
      <div className="cognition-index-bar cognition-growth-index-bar">
        <SharedField
          id="cognition-approval-search"
          type="search"
          className="cognition-workspace-search"
          value={query}
          ariaLabel={t('cognition.activity_search', '搜索变化内容或适用范围')}
          placeholder={t('cognition.activity_search_placeholder', '搜索标题、摘要或目标…')}
          onChange={setQuery}
        />
        {showFilterPopover && (
          <div ref={filterHostRef} className="cognition-growth-filter-host">
            <SharedButton
              role="secondary"
              size="sm"
              className={[
                'cognition-growth-filter-trigger',
                filterOpen && 'is-open',
                activeFilterCount > 0 && 'is-filtered',
              ].filter(Boolean).join(' ')}
              iconEnd="chevron-down"
              attrs={{
                'aria-expanded': filterOpen ? 'true' : 'false',
                'aria-haspopup': 'true',
                'data-cognition-approval-filter-btn': '',
              }}
              label={activeFilterCount > 0
                ? `${t('cognition.approval_filter_btn', '筛选')} · ${activeFilterCount}`
                : t('cognition.approval_filter_btn', '筛选')}
              onClick={() => setFilterOpen(open => !open)}
            />
            {filterOpen && (
              <div className="cognition-growth-filter-popover" role="group" aria-label={t('cognition.approval_filter_btn', '筛选')}>
                {botFilterOptions.length > 0 && (
                  <div className="cognition-growth-filter-row">
                    <label htmlFor="cognition-approval-bot-filter">{t('cognition.approval_bot_filter', '按 Bot 筛选')}</label>
                    <SharedField
                      kind="select"
                      id="cognition-approval-bot-filter"
                      ariaLabel={t('cognition.approval_bot_filter', '按 Bot 筛选')}
                      value={botFilter}
                      options={[
                        { value: 'all', label: t('cognition.approval_bot_all', '全部 Bot') },
                        ...botFilterOptions,
                      ]}
                      onChange={setBotFilter}
                    />
                  </div>
                )}
                {spaceFilterOptions.length > 0 && (
                  <div className="cognition-growth-filter-row">
                    <label htmlFor="cognition-approval-space-filter">{t('cognition.approval_space_filter', '按空间筛选')}</label>
                    <SharedField
                      kind="select"
                      id="cognition-approval-space-filter"
                      ariaLabel={t('cognition.approval_space_filter', '按空间筛选')}
                      value={spaceFilter}
                      options={[
                        { value: 'all', label: t('cognition.approval_space_all', '全部空间') },
                        ...spaceFilterOptions,
                      ]}
                      onChange={setSpaceFilter}
                    />
                  </div>
                )}
                <div className="cognition-growth-filter-footer">
                  <Button
                    role="ghost"
                    size="sm"
                    disabled={activeFilterCount === 0}
                    label={t('cognition.approval_filter_reset', '重置筛选')}
                    onClick={() => {
                      setBotFilter('all');
                      setSpaceFilter('all');
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}
        <button
          type="button"
          className="icon-button"
          disabled={busyKey !== null || initialLoading}
          onClick={refresh}
          title={t('common.refresh', '刷新')}
          aria-label={t('common.refresh', '刷新')}
        >
          <Icon name="refresh" />
        </button>
      </div>

      <div ref={listRef} className="cognition-index-scroll">
        {view === 'attention' ? (
          <>
            {initialLoading && !unifiedPending.length && (
              <p className="state-row cognition-growth-queue-msg" role="status">{t('common.loading', '加载中…')}</p>
            )}

            {!initialLoading && !unifiedPending.length && (
              <div className="cognition-growth-empty-card" data-cognition-growth-empty>
                <Icon name="check-circle" />
                <h3>{t('cognition.approval_all_clear_title', '全部审批已处理')}</h3>
                <p>{t('cognition.approval_all_clear_desc', '新的对话整理或夜间巡检产生待确认内容时，会集中出现在这里。')}</p>
              </div>
            )}

            {unifiedPending.length > 0 && !orderedPending.length && (
              <p className="section-empty cognition-growth-queue-msg">
                {t('cognition.activity_search_empty', '没有匹配的变化，请调整搜索或筛选条件。')}
              </p>
            )}

            {knowledgePending.length > 0 && (
              <div className="cognition-growth-group">
                <div className="cognition-index-group-label cognition-growth-group-head">
                  <span>{t('cognition.approval_group_knowledge', '知识变更')}</span>
                  <span className="cognition-count-badge">{knowledgePending.length}</span>
                </div>
                <ul className="cognition-growth-list">
                  {knowledgePending.map(renderPendingRow)}
                </ul>
              </div>
            )}

            {reviewPending.length > 0 && (
              <div className="cognition-growth-group">
                <button
                  type="button"
                  className="cognition-index-group-toggle"
                  aria-expanded={effectiveReviewsOpen}
                  onClick={() => setReviewsOpen(open => !open)}
                >
                  <Glyph
                    name={effectiveReviewsOpen ? 'chevron-down' : 'chevron-right'}
                    className="cognition-index-group-chevron"
                  />
                  <span>{t('cognition.approval_group_reviews', '任务复盘确认')}</span>
                  <span className="cognition-count-badge">{reviewPending.length}</span>
                </button>
                {effectiveReviewsOpen && (
                  <ul className="cognition-growth-list">
                    {reviewPending.map(renderPendingRow)}
                  </ul>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {initialLoading && !unifiedDone.length && (
              <p className="state-row cognition-growth-queue-msg" role="status">{t('common.loading', '加载中…')}</p>
            )}
            {!initialLoading && !unifiedDone.length && (
              <p className="section-empty cognition-growth-queue-msg" data-cognition-growth-done-empty>
                {t('cognition.growth_done_empty', '还没有处理记录')}
              </p>
            )}
            {unifiedDone.length > 0 && !visibleDone.length && (
              <p className="section-empty cognition-growth-queue-msg">
                {t('cognition.activity_search_empty', '没有匹配的变化，请调整搜索条件。')}
              </p>
            )}
            {visibleDone.length > 0 && (
              <ul className="cognition-growth-list">
                {visibleDone.map(entry => {
                  const isSelected = selectedKey === entry.key;
                  return (
                    <li
                      key={entry.key}
                      className="cognition-growth-list-item"
                      data-cognition-inbox-id={entry.kind === 'inbox' ? entry.item.id : undefined}
                      data-cognition-evolution-id={entry.kind === 'evolution' ? entry.proposal.id : undefined}
                    >
                      <button
                        type="button"
                        className={`cognition-index-row${isSelected ? ' is-selected' : ''}`}
                        aria-pressed={isSelected}
                        data-cognition-row-key={entry.key}
                        onClick={event => openReview(entry.key, event.currentTarget)}
                      >
                        <span className="cognition-growth-row-top">
                          <span className="cognition-growth-row-kind">{entry.statusText}</span>
                          {entry.at && (
                            <time className="cognition-growth-row-time" dateTime={entry.at}>
                              {compactDateLabel(entry.at)}
                            </time>
                          )}
                        </span>
                        <span className="cognition-growth-row-title">{entry.title}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {unifiedDone.length > doneRows.length && (
              <p className="cognition-workspace-note cognition-growth-queue-msg">
                {t('cognition.growth_done_more', '只显示最近 50 条处理记录。')}
              </p>
            )}
          </>
        )}
      </div>

      <div
        className="cognition-growth-index-foot"
        role="tablist"
        aria-label={t('cognition.growth_views', '待审批与已处理')}
      >
        <button
          type="button"
          role="tab"
          aria-selected={view === 'attention'}
          className={`cognition-growth-foot-toggle${view === 'attention' ? ' is-active' : ''}`}
          data-cognition-growth-tab="attention"
          onClick={() => changeView('attention')}
        >
          {t('cognition.growth_view_pending', '待审批')}
          <span className="cognition-growth-foot-count">{unifiedPending.length}</span>
        </button>
        <span className="cognition-meta-sep" aria-hidden="true">·</span>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'done'}
          className={`cognition-growth-foot-toggle${view === 'done' ? ' is-active' : ''}`}
          data-cognition-growth-tab="done"
          onClick={() => changeView('done')}
        >
          {t('cognition.growth_view_done', '已处理')}
          <span className="cognition-growth-foot-count">{unifiedDone.length}</span>
        </button>
      </div>
    </div>
  );

  const activeWorkbenchKey = selectedPending?.key ?? selectedDone?.key ?? '';
  const errorShownInWorkbench = Boolean(error && activeWorkbenchKey && (!errorTargetKey || errorTargetKey === activeWorkbenchKey));
  const errorShownInDialog = Boolean(
    error && (
      (inboxDecision && (!errorTargetKey || errorTargetKey === `inbox:${inboxDecision.item.id}`))
      || (evolutionDecision && (!errorTargetKey || errorTargetKey === `evolution:${evolutionDecision.proposal.id}`))
    ),
  );

  const rightPane = (
    <section
      ref={detailRef}
      tabIndex={-1}
      className="cognition-growth-detail"
      data-cognition-growth-detail
      aria-label={t('cognition.detail_content_label', '审阅工作台')}
    >
      {(() => {
        const activeInboxItem = selectedPending?.kind === 'inbox'
          ? selectedPending.item
          : selectedDone?.kind === 'inbox'
            ? selectedDone.item
            : null;
        if (!activeInboxItem) return null;
        const activeKey = `inbox:${activeInboxItem.id}`;
        const itemBusy = busyKey === activeKey;
        const itemError = !errorTargetKey || errorTargetKey === activeKey ? error : '';
        return (
          <InboxReviewWorkbench
            key={activeInboxItem.id}
            t={t}
            item={activeInboxItem}
            busy={itemBusy}
            busyAction={itemBusy ? busyInboxAction : null}
            error={itemError}
            editing={editingId === activeInboxItem.id}
            progress={selectedPending ? pendingProgress : undefined}
            onBack={backToList}
            onAction={action => {
              clearError();
              setReceipt('');
              setReceiptOntologyRef(undefined);
              const scanAction = activeInboxItem.scan?.action;
              if (scanAction === 'archive_delete' || scanAction === 'merge') {
                setInboxDecision({ item: activeInboxItem, action });
              } else {
                void runInboxAction(activeInboxItem, action);
              }
            }}
            onEdit={() => { setEditingId(activeInboxItem.id); clearError(); setReceipt(''); setReceiptOntologyRef(undefined); }}
            onCancelEdit={() => { setEditingId(''); clearError(); }}
            onSaveEdit={patch => void runInboxUpdate(activeInboxItem, patch)}
            onOpenOntology={onOpenOntology}
          />
        );
      })()}

      {selectedPending?.kind === 'envelope_review' && (() => {
        const activeKey = `envelope:${selectedPending.envelope.id}`;
        const itemBusy = busyKey === activeKey;
        const itemError = !errorTargetKey || errorTargetKey === activeKey ? error : '';
        return (
          <EnvelopeReviewWorkbench
            key={selectedPending.envelope.id}
            t={t}
            envelope={selectedPending.envelope}
            botName={resolveBotDisplayName(selectedPending.envelope.botId, botNames) || undefined}
            spaceName={resolveSpaceDisplayName(selectedPending.envelope.spaceId, spaceNames, t) || undefined}
            busy={itemBusy}
            error={itemError}
            progress={pendingProgress}
            onBack={backToList}
            onVerdict={(verdict, note) => void runEnvelopeAction(selectedPending.envelope, verdict, note)}
            onTriggerReview={() => void runEnvelopeAction(selectedPending.envelope, 'review', '')}
          />
        );
      })()}

      {(() => {
        const activeEvolutionProposal = selectedPending?.kind === 'evolution'
          ? selectedPending.proposal
          : selectedDone?.kind === 'evolution'
            ? selectedDone.proposal
            : null;
        if (!activeEvolutionProposal) return null;
        const activeKey = `evolution:${activeEvolutionProposal.id}`;
        const itemBusy = busyKey === activeKey;
        const itemError = !errorTargetKey || errorTargetKey === activeKey ? error : '';
        return (
          <EvolutionReviewWorkbench
            t={t}
            proposal={activeEvolutionProposal}
            busy={itemBusy}
            error={itemError}
            progress={selectedPending ? pendingProgress : undefined}
            onBack={backToList}
            onAction={action => {
              clearError(); setReceipt(''); setReceiptOntologyRef(undefined); setEvolutionDecision({ proposal: activeEvolutionProposal, action });
            }}
          />
        );
      })()}

      {!selectedPending && !selectedDone && (
        <div className="cognition-growth-detail-placeholder">
          <Icon name="mail" />
          <p className="section-empty">
            {view === 'attention' && !unifiedPending.length
              ? t('cognition.approval_detail_clear', '当前没有需要你审阅的内容。')
              : t('cognition.growth_detail_empty', '从左侧选择一条待审条目，在这里核对变更与依据。')}
          </p>
        </div>
      )}
    </section>
  );

  return (
    <section className="recall-kstar cognition-workspace-view cognition-growth-page" data-cognition-growth>
      {missingCandidate && (
        <div data-missing-candidate className="cognition-growth-banner is-error" role="alert">
          <span>{t('cognition.candidate_error_not_found', '这条提案已经不在了，可能已被处理或已过期。')}</span>
        </div>
      )}
      {receipt && (
        <div className="cognition-growth-banner is-ok" role="status" data-cognition-growth-receipt>
          <span>{receipt}</span>
          {receiptOntologyRef && onOpenOntology && (
            <Button
              role="ghost"
              size="sm"
              className="cognition-inline-link"
              attrs={{ 'data-cognition-growth-receipt-ontology': receiptOntologyRef }}
              label={t('chat.cognition_save.open_ontology', '查看本体')}
              onClick={() => onOpenOntology(receiptOntologyRef)}
            />
          )}
        </div>
      )}
      {anyError && (
        <div className="cognition-growth-banner is-error" role="alert">
          <span>{anyError}</span>
          <Button
            role="ghost"
            size="sm"
            className="cognition-inline-link"
            label={t('rendererNext.retry', '重试')}
            onClick={refresh}
          />
        </div>
      )}
      {error && !errorShownInDialog && !errorShownInWorkbench && (
        <div className="cognition-growth-banner is-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <CognitionSplitShell
        storageKey="cognition-approval"
        defaultLeftWidth={304}
        minLeftWidth={240}
        maxLeftWidth={440}
        className="cognition-growth-shell"
        hasSelection={Boolean(selectedKey)}
        selectionAttrName="data-cognition-growth-has-selection"
        left={leftPane}
        right={rightPane}
      />

      {inboxDecision && (() => {
        const dialogKey = `inbox:${inboxDecision.item.id}`;
        return (
          <InboxActionDialog t={t} item={inboxDecision.item} action={inboxDecision.action}
            busy={busyKey === dialogKey}
            error={!errorTargetKey || errorTargetKey === dialogKey ? error : ''}
            onClose={closeDialogs}
            onConfirm={() => void runInboxAction(inboxDecision.item, inboxDecision.action)} />
        );
      })()}
      {evolutionDecision && (() => {
        const dialogKey = `evolution:${evolutionDecision.proposal.id}`;
        return (
          <EvolutionDialog t={t} proposal={evolutionDecision.proposal} action={evolutionDecision.action}
            busy={busyKey === dialogKey}
            error={!errorTargetKey || errorTargetKey === dialogKey ? error : ''}
            onClose={closeDialogs}
            onConfirm={() => void runEvolutionAction(evolutionDecision.proposal, evolutionDecision.action)} />
        );
      })()}
    </section>
  );
}
