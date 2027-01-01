import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  readCognitionObservabilitySummary, readNightlyRun, readNightlyStatus, startNightlyRun, stopNightlyRun,
  writeNightlySettings,
  type NightlyRunItem, type NightlySettings, type NightlyStatus, type ObservabilitySummary,
} from '../api/cognitionWorkspace';
import { listBotKstarEnvelopes } from '../api/kstar';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { KstarReviewsPanel } from './KstarReviewsPanel';
import { Button, SharedButton, SharedField, Switch } from './SharedFormControls';
import { SharedSegments } from './SharedPageParts';
import './cognition-control.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type SubTab = 'nightly' | 'reviews';
type RunListFilter = 'all' | 'output' | 'issue';
type RunItemFilter = 'focus' | 'all' | 'no_change' | 'skipped' | 'blocked' | 'failed';

type ReadState<V> =
  | { phase: 'loading' }
  | { phase: 'failed'; error: string }
  | { phase: 'ready'; value: V };

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function dateLabel(at?: string) {
  if (!at) return '';
  const timestamp = Date.parse(at);
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : at;
}

function shortDateLabel(at?: string) {
  if (!at) return '';
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) return at;
  return new Date(timestamp).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function durationSecOf(startedAt?: string, finishedAt?: string): number | null {
  if (!startedAt || !finishedAt) return null;
  const s = Date.parse(startedAt);
  const f = Date.parse(finishedAt);
  if (!Number.isFinite(s) || !Number.isFinite(f) || f < s) return null;
  return Math.max(1, Math.round((f - s) / 1000));
}

function cleanModelDisplay(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^cp:[^/]+\s*\/\s*/i, '').trim();
  return stripped || trimmed;
}

function useControlRead<V>(accountGeneration: AccountGeneration, reader: () => Promise<V>) {
  const [state, setState] = useState<ReadState<V>>({ phase: 'loading' });
  const mounted = useRef(false);
  const token = useRef(0);
  const reload = useCallback(async (background = false) => {
    const request = ++token.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token.current === request && account === accountGeneration.current;
    if (!background) setState({ phase: 'loading' });
    try {
      const value = await reader();
      if (!current()) return;
      setState({ phase: 'ready', value });
      return value;
    } catch (cause) {
      if (current()) setState({ phase: 'failed', error: errorText(cause) });
    }
  }, [accountGeneration, reader]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => { mounted.current = false; token.current += 1; };
  }, [reload]);
  return { state, reload, mounted };
}

function useControlWrite(accountGeneration: AccountGeneration, mounted: { current: boolean }) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const write = async (run: (current: () => boolean) => Promise<void>) => {
    if (lock.current) return;
    const generation = accountGeneration.current;
    const current = () => mounted.current && generation === accountGeneration.current;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await run(current);
    } catch (cause) {
      if (current()) setError(errorText(cause));
    } finally {
      lock.current = false;
      if (current()) setBusy(false);
    }
  };
  return { busy, error, clearError: () => setError(''), write };
}

const localizedHistoryState = (row: NightlyStatus['recentRuns'][number]) => {
  if (row.interrupted) return 'interrupted';
  if (row.aborted) return 'aborted';
  if (row.failed) return row.evaluated ? 'partial' : 'failed';
  if (row.status === 'held' || ((row.counts?.blocked ?? row.blocked ?? 0) > 0 && !row.evaluated)) return 'held';
  return 'completed';
};

function nightlyOutcomeLabel(t: T, item: NightlyRunItem) {
  if (item.outcome === 'rejected') return t('cognition.candidate_rejected', '已拒绝');
  if (item.outcome === 'superseded') return t('cognition.nightly_reason_superseded', '已被更新的演进取代');
  if (item.stage === 'conversation') {
    if (item.outcome === 'awaiting_confirmation') return t('cognition.nightly_outcome_formed', '已形成建议');
    if (item.outcome === 'no_change') return t('cognition.nightly_outcome_no_content', '无留存内容');
  }
  if (item.stage === 'inspection' && item.outcome === 'awaiting_confirmation') {
    return t('cognition.nightly_outcome_inspection', '巡检发现 · 待处理');
  }
  const key = item.outcome === 'awaiting_confirmation' ? 'awaiting' : item.outcome;
  return t(`cognition.nightly_outcome_${key}`, item.outcome);
}

function nightlyOutcomeState(outcome: string): string {
  if (outcome === 'failed') return 'failed';
  if (outcome === 'blocked') return 'held';
  if (outcome === 'awaiting_confirmation' || outcome === 'applied') return 'active';
  return 'neutral';
}

const NIGHTLY_REASON_LABELS = new Map([
  ['model_not_configured', 'model'], ['already_applied', 'applied'], ['already_no_change', 'no_change'],
  ['already_evaluated', 'already_evaluated'], ['provider_error', 'provider_error'],
  ['retry_exhausted', 'retry'], ['invalid_ontology_proposal', 'invalid_proposal'],
  ['model_declined', 'declined'], ['no_reusable_lesson', 'no_lesson'], ['no_evolution_signal', 'no_signal'],
  ['evolution_failed', 'failed'], ['low_reuse_value', 'low_value'], ['candidate_unparsable', 'unparsable'],
  ['candidate_quality', 'quality'], ['model_no_candidate', 'no_candidate'], ['unknown message', 'unknown_message'],
  ['summary_model_failed', 'summary_model'], ['summary_output_invalid', 'summary_invalid'],
  ['summary_budget_exhausted', 'summary_budget'], ['summary compression budget exhausted', 'summary_budget'],
  ['background_model_unavailable', 'model'],
  ['output too large', 'summary_budget'], ['compression input too large', 'summary_budget'],
  ['checkpoint summary exceeds budget', 'summary_budget'], ['checkpoint merge exceeds budget', 'summary_budget'],
  ['value_judgment_failed', 'value_failed'], ['extraction_context_too_large', 'context_large'],
  ['candidate_save_failed', 'candidate_save'], ['invalid_model_output', 'invalid_output'],
  ['model_timeout', 'timeout'], ['model_auth_required', 'auth'], ['inspection_baseline_stale', 'baseline_stale'],
  ['stock_model_unavailable', 'stock_model'], ['stock_proposal_retired', 'stock_retired'],
  ['candidate_support_unavailable', 'support'], ['capture_task_failed', 'task_failed'],
  ['auto_apply_cap', 'apply_cap'], ['backlog_remaining', 'backlog'],
  ['review_not_draftable', 'review_waiting'], ['review_confirmation_pending', 'review_waiting'],
  ['background_model_allowance_missing', 'no_allowance'], ['background_learning_disabled', 'learning_off'],
  ['capture_model_failure_hold', 'model_hold'], ['no_review', 'no_review'], ['no_episode', 'no_episode'],
  ['cognition_scan_owns_adjustment', 'cognition_scan_owns_adjustment'],
  ['scan_create', 'scan_create'], ['scan_modify', 'scan_modify'],
  ['scan_merge', 'scan_merge'], ['scan_archive_delete', 'scan_archive_delete'],
  ['worse_than_expected', 'worse_than_expected'],
  ['met_expected', 'met_expected'],
  ['better_than_expected', 'better_than_expected'],
  ['unclear', 'unclear'],
]);

function translateReasonToken(t: T, raw: string): string {
  const clean = raw.trim();
  const key = NIGHTLY_REASON_LABELS.get(clean) || clean;
  return t(`cognition.nightly_reason_${key}`, clean);
}

function nightlyReasonLabel(t: T, reason: string) {
  const idx = reason.indexOf(':');
  if (idx > 0) {
    const head = translateReasonToken(t, reason.slice(0, idx));
    const tail = translateReasonToken(t, reason.slice(idx + 1));
    return tail && tail !== head ? `${head}（${tail}）` : head;
  }
  return translateReasonToken(t, reason);
}

function isFocusItem(item: NightlyRunItem): boolean {
  if (item.outcome === 'failed' || item.outcome === 'blocked' || item.outcome === 'awaiting_confirmation') return true;
  if ((item.candidateIds?.length ?? 0) > 0 || Boolean(item.findingKey)) return true;
  if (item.targets?.some(target => target.status === 'awaiting_confirmation')) return true;
  return false;
}

function runHasOutput(row: NightlyStatus['recentRuns'][number], counts?: NightlyStatus['recentRuns'][number]['counts']): boolean {
  return (counts?.candidates ?? 0) > 0
    || (counts?.findings ?? 0) > 0
    || (counts?.pending ?? counts?.awaiting ?? 0) > 0;
}

function runHasIssue(row: NightlyStatus['recentRuns'][number], counts?: NightlyStatus['recentRuns'][number]['counts']): boolean {
  const rowState = localizedHistoryState(row);
  return rowState === 'held' || rowState === 'failed' || rowState === 'partial'
    || (counts?.blocked ?? row.blocked ?? 0) > 0 || row.failed > 0;
}

function runSummaryText(t: T, row: NightlyStatus['recentRuns'][number], counts?: NightlyStatus['recentRuns'][number]['counts']): string {
  const conv = counts?.conversations ?? 0;
  const inspected = counts?.inspected ?? 0;
  const evaluated = row.evaluated ?? 0;
  const cand = counts?.candidates ?? 0;
  const find = counts?.findings ?? 0;
  const awaiting = counts?.pending ?? counts?.awaiting ?? 0;
  const blocked = counts?.blocked ?? row.blocked ?? 0;
  const isCleanInspect = inspected > 0 && conv === 0 && evaluated === 0 && cand === 0
    && find === 0 && awaiting === 0 && blocked === 0 && row.skipped === 0 && row.failed === 0;
  if (isCleanInspect) {
    return t('cognition.control_last_run_healthy', '检视 {n} 项资产 · 状态健康，无需介入', { n: String(inspected) });
  }
  const parts: string[] = [];
  if (conv > 0) parts.push(t('cognition.nightly_summary_conv_exact', '扫描对话 {n}', { n: String(conv) }));
  if (inspected > 0) parts.push(t('cognition.nightly_summary_inspected', '检视资产 {n}', { n: String(inspected) }));
  if (evaluated > 0) parts.push(t('cognition.nightly_summary_evaluated', '复盘评估 {n}', { n: String(evaluated) }));
  if (cand > 0) parts.push(t('cognition.nightly_summary_cand', '形成 {n} 建议', { n: String(cand) }));
  if (find > 0) parts.push(t('cognition.nightly_summary_find', '巡检 {n} 发现', { n: String(find) }));
  if (awaiting > 0 && cand === 0 && find === 0) parts.push(t('cognition.nightly_summary_awaiting', '待确认 {n}', { n: String(awaiting) }));
  if (blocked > 0) {
    const blockedText = t('cognition.nightly_summary_blocked', '阻塞 {n}', { n: String(blocked) });
    parts.push(row.reason ? `${blockedText}（${nightlyReasonLabel(t, row.reason)}）` : blockedText);
  }
  if (row.skipped > 0) parts.push(t('cognition.nightly_summary_skip', '跳过 {n}', { n: String(row.skipped) }));
  if (row.failed > 0) parts.push(t('cognition.nightly_summary_fail', '失败 {n}', { n: String(row.failed) }));
  return parts.join(' · ') || t('cognition.nightly_summary_none', '无变更记录');
}

function fmtNum(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n)) : '—';
}

function fmtRate(v: unknown): string {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  return Number.isFinite(n) ? `${Math.round(n * 100)}%` : '—';
}

function fmtMs(v: unknown): string {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return n >= 1_000 ? `${(n / 1_000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function NightlyItemRow({
  item,
  t,
  openApproval,
  openSkill,
  openReviewByConversation,
}: {
  item: NightlyRunItem;
  t: T;
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
  openReviewByConversation: (conversationId: string) => void;
}) {
  const stage = item.stage || 'evolution';
  const targetCandidates = item.targets?.flatMap(target => (target.status === 'awaiting_confirmation' && target.candidateId
    ? [target.candidateId] : [])) || [];
  const candidates = [...new Set([...(item.candidateIds || []), ...targetCandidates])];
  const skills = [...new Set(item.targets?.flatMap(target => (target.skillId ? [target.skillId] : [])))];
  const reasonsText = [...new Set(item.reasons.map(reason => nightlyReasonLabel(t, reason)))].filter(Boolean).join(' · ');

  return (
    <li data-cognition-nightly-item={item.outcome}>
      <div className="cognition-workspace-row-copy">
        <h4>{item.title}</h4>
        <p className="cognition-meta-line">
          <span className="cognition-text-status" data-state={nightlyOutcomeState(item.outcome)}>
            {nightlyOutcomeLabel(t, item)}
          </span>
          <span className="cognition-meta-sep" aria-hidden="true">·</span>
          <span>{t(`cognition.nightly_stage_${stage}`, stage)}</span>
          {reasonsText && (
            <>
              <span className="cognition-meta-sep" aria-hidden="true">·</span>
              <span>{reasonsText}</span>
            </>
          )}
        </p>
      </div>
      <div className="cognition-nightly-item-actions">
        {stage === 'evolution' && item.conversationId && (
          <SharedButton
            role="ghost"
            size="sm"
            className="text-button cognition-nightly-item-link"
            label={t('cognition.nightly_go_review', '查看复盘')}
            onClick={() => openReviewByConversation(item.conversationId!)}
          />
        )}
        {candidates.length > 0 && (
          <SharedButton
            role="ghost"
            size="sm"
            className="text-button cognition-nightly-item-link"
            label={t('cognition.nightly_go_candidate', '去确认')}
            attrs={{ 'data-cognition-nightly-candidate': candidates[0] }}
            onClick={() => openApproval(candidates[0])}
          />
        )}
        {item.findingKey && (
          <SharedButton
            role="ghost"
            size="sm"
            className="text-button"
            label={t('cognition.nightly_go_finding', '查看发现')}
            onClick={() => openApproval()}
          />
        )}
        {skills.map(skillId => (
          <SharedButton
            key={skillId}
            role="ghost"
            size="sm"
            className="text-button"
            label={t('cognition.nightly_go_skill', '查看技能')}
            onClick={() => openSkill(skillId)}
          />
        ))}
      </div>
    </li>
  );
}

function NightlyRunItems({
  row,
  t,
  accountGeneration,
  latest,
  latestIsHealthy,
  initialFilter = 'focus',
  openApproval,
  openSkill,
  openReviewByConversation,
}: {
  row: NightlyStatus['recentRuns'][number];
  t: T;
  accountGeneration: AccountGeneration;
  latest?: NightlyStatus['lastRun'];
  latestIsHealthy: boolean;
  initialFilter?: RunItemFilter;
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
  openReviewByConversation: (conversationId: string) => void;
}) {
  const runId = row.runId;
  const reader = useCallback(() => (latest?.runId === runId
    ? Promise.resolve(latest) : readNightlyRun(runId)), [latest, runId]);
  const { state, reload } = useControlRead(accountGeneration, reader);
  const [filter, setFilter] = useState<RunItemFilter>(initialFilter);

  useEffect(() => {
    setFilter(initialFilter);
  }, [initialFilter]);

  const items = state.phase === 'ready' ? state.value.items || [] : [];
  const counts = (latest?.runId === runId && latest.counts) || row.counts;
  const focusCount = items.filter(isFocusItem).length;
  const failedCount = items.filter(item => item.outcome === 'failed').length;
  const blockedItemCount = items.filter(item => item.outcome === 'blocked').length;
  const noChangeCount = items.filter(item => item.outcome === 'no_change').length;
  const skippedCount = items.filter(item => item.outcome === 'skipped').length;
  const blockedCount = counts?.blocked ?? row.blocked ?? 0;

  const effectiveFilter: RunItemFilter = filter === 'focus' && focusCount === 0 && items.length > 0 ? 'all' : filter;
  const filtered = effectiveFilter === 'focus'
    ? items.filter(isFocusItem)
    : effectiveFilter === 'all'
      ? items
      : items.filter(item => item.outcome === effectiveFilter);

  const rowState = localizedHistoryState(row);
  const isHistoricalHeld = rowState === 'held' && latestIsHealthy && latest?.runId !== runId;

  const conv = counts?.conversations ?? 0;
  const inspected = counts?.inspected ?? 0;
  const evaluated = row.evaluated ?? 0;
  const cand = counts?.candidates ?? 0;
  const awaiting = counts?.pending ?? counts?.awaiting ?? 0;

  const stage1Text = inspected > 0 || conv > 0
    ? [
      inspected > 0 ? t('cognition.nightly_summary_inspected', '检视资产 {n}', { n: String(inspected) }) : '',
      conv > 0 ? t('cognition.nightly_summary_conv_exact', '扫描对话 {n}', { n: String(conv) }) : '',
    ].filter(Boolean).join(' · ')
    : t('cognition.nightly_stage_no_scan', '无新增扫描');

  const stage2Text = evaluated > 0
    ? t('cognition.nightly_summary_evaluated', '复盘评估 {n}', { n: String(evaluated) })
    : t('cognition.nightly_stage_no_review', '无待补跑复盘');

  const stage3Parts: string[] = [];
  if (cand > 0) stage3Parts.push(t('cognition.nightly_summary_cand', '形成 {n} 建议', { n: String(cand) }));
  if (awaiting > 0 && cand === 0) stage3Parts.push(t('cognition.nightly_summary_awaiting', '待确认 {n}', { n: String(awaiting) }));
  if (blockedCount > 0) stage3Parts.push(t('cognition.nightly_summary_blocked', '阻塞 {n}', { n: String(blockedCount) }));
  if (row.failed > 0) stage3Parts.push(t('cognition.nightly_summary_fail', '失败 {n}', { n: String(row.failed) }));
  if (!stage3Parts.length && row.skipped > 0) stage3Parts.push(t('cognition.nightly_summary_skip', '跳过 {n}', { n: String(row.skipped) }));
  const stage3Text = stage3Parts.join(' · ') || t('cognition.nightly_stage_clean', '零异常 · 无需介入');
  const stage3State = row.failed > 0 ? 'failed' : blockedCount > 0 ? 'held' : (cand + awaiting > 0 ? 'active' : 'neutral');

  const filterItems: Array<{ value: RunItemFilter; label: string; count: number }> = [];
  if (focusCount > 0) filterItems.push({ value: 'focus', label: t('cognition.nightly_filter_focus', '仅看重点'), count: focusCount });
  filterItems.push({ value: 'all', label: t('cognition.nightly_filter_all', '全部明细'), count: items.length });
  if (failedCount > 0 || filter === 'failed') {
    filterItems.push({ value: 'failed', label: t('cognition.nightly_filter_failed', '失败'), count: failedCount });
  }
  if (blockedItemCount > 0 || filter === 'blocked') {
    filterItems.push({ value: 'blocked', label: t('cognition.nightly_filter_blocked', '阻塞'), count: blockedItemCount });
  }
  if (noChangeCount > 0) filterItems.push({ value: 'no_change', label: t('cognition.nightly_filter_no_change', '无变更'), count: noChangeCount });
  if (skippedCount > 0) filterItems.push({ value: 'skipped', label: t('cognition.nightly_filter_skipped', '已跳过'), count: skippedCount });

  return (
    <div
      className={`cognition-nightly-run-detail${rowState === 'held' ? ' is-warn' : ''}`}
      data-cognition-nightly-run-detail={runId}
    >
      {isHistoricalHeld && (
        <p className="cognition-control-historical-note" role="status">
          {t('cognition.nightly_historical_held', '历史诊断：本轮曾因「{reason}」标记为阻塞；后续轮次已恢复正常，无需处理。', {
            reason: row.reason ? nightlyReasonLabel(t, row.reason) : t('cognition.nightly_state_held', '有阻塞'),
          })}
        </p>
      )}

      <div className="cognition-nightly-stages">
        <div className="cognition-nightly-stage-cell">
          <span className="cognition-nightly-stage-k">{t('cognition.nightly_stage_summary_scan', '01 扫描检视')}</span>
          <span className={`cognition-nightly-stage-v${inspected === 0 && conv === 0 ? ' is-muted' : ''}`}>{stage1Text}</span>
        </div>
        <span className="cognition-nightly-stage-sep" aria-hidden="true">|</span>
        <div className="cognition-nightly-stage-cell">
          <span className="cognition-nightly-stage-k">{t('cognition.nightly_stage_summary_review', '02 复盘评估')}</span>
          <span className={`cognition-nightly-stage-v${evaluated === 0 ? ' is-muted' : ''}`}>{stage2Text}</span>
        </div>
        <span className="cognition-nightly-stage-sep" aria-hidden="true">|</span>
        <div className="cognition-nightly-stage-cell">
          <span className="cognition-nightly-stage-k">{t('cognition.nightly_stage_summary_output', '03 产出处置')}</span>
          <span className="cognition-nightly-stage-v cognition-text-status" data-state={stage3State}>{stage3Text}</span>
        </div>
      </div>

      {state.phase === 'loading' && (
        <p className="state-row" role="status">{t('cognition.nightly_loading', '正在读取运行记录…')}</p>
      )}
      {state.phase === 'failed' && (
        <div className="plugin-install-error" role="alert">
          <span>{state.error}</span>
          <SharedButton
            role="ghost"
            size="sm"
            className="text-button"
            label={t('rendererNext.retry', '重试')}
            attrs={{ 'data-cognition-nightly-run-retry': true }}
            onClick={() => void reload()}
          />
        </div>
      )}
      {state.phase === 'ready' && !items.length && (
        <p role="status" className="cognition-nightly-verdict" data-cognition-nightly-run-empty>
          {!state.value.items || row.evaluated > 0
            ? t('cognition.nightly_legacy_no_items', '这轮运行只有汇总计数，没有逐条明细。')
            : inspected > 0
              ? t('cognition.nightly_healthy_verdict', '本轮巡检完成，共检视 {n} 项现有本体与认知技能资产，未发现重复、冲突或过时条目，无需人工介入。', { n: String(inspected) })
              : t('cognition.nightly_clean_verdict', '本轮已完成例行检查，没有产生需要人工确认的新提案或异常记录。')}
        </p>
      )}

      {state.phase === 'ready' && items.length > 0 && (
        <>
          <div className="cognition-nightly-item-toolbar">
            <SharedSegments
              label={t('cognition.nightly_filter', '筛选')}
              value={effectiveFilter}
              items={filterItems}
              onChange={setFilter}
            />
            {effectiveFilter === 'focus' && skippedCount > 0 && (
              <span className="cognition-workspace-note">
                {t('cognition.nightly_hidden_skipped', '已自动隐藏 {n} 条已跳过记录', { n: String(skippedCount) })}
              </span>
            )}
          </div>

          {!filtered.length ? (
            <div className="cognition-control-focus-empty" role="status">
              <p>{t('cognition.nightly_no_items', '当前筛选下没有记录。')}</p>
              <SharedButton
                role="ghost"
                size="sm"
                className="text-button"
                label={t('cognition.nightly_show_all_items', '查看全部 {n} 条明细', { n: String(items.length) })}
                onClick={() => setFilter('all')}
              />
            </div>
          ) : (
            <ul className="cognition-workspace-list cognition-nightly-item-list">
              {filtered.map((item, index) => (
                <NightlyItemRow
                  key={`${item.at}:${index}`}
                  item={item}
                  t={t}
                  openApproval={openApproval}
                  openSkill={openSkill}
                  openReviewByConversation={openReviewByConversation}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function ObservabilityOverview({
  t,
  summary,
  loading,
}: {
  t: T;
  summary: ObservabilitySummary | null;
  loading: boolean;
}) {
  const s = summary;
  const ont = s?.writeStability.ontologyMd;
  const eaProps = s?.evolutionApproval.proposals;
  const eaRevs = s?.evolutionApproval.reviews;
  const skillUsage = s?.writeStability.skills.taskUsage;

  const outcomeCounts = eaRevs?.byOutcome ?? {};
  const goodCount = (outcomeCounts.met_expected ?? 0) + (outcomeCounts.better_than_expected ?? 0);
  const worseCount = outcomeCounts.worse_than_expected ?? 0;
  const otherOutcomeCount = Math.max(0, (eaRevs?.total ?? 0) - goodCount - worseCount);
  const outcomeTotal = goodCount + worseCount + otherOutcomeCount;
  const goodPct = outcomeTotal > 0 ? Math.round((goodCount / outcomeTotal) * 100) : 0;
  const worsePct = outcomeTotal > 0 ? Math.round((worseCount / outcomeTotal) * 100) : 0;
  const otherPct = Math.max(0, 100 - goodPct - worsePct);

  const topAttributions = Object.entries(eaRevs?.byAttribution ?? {})
    .filter(([key, count]) => key !== 'unclear' && key !== 'unknown' && count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([key, count]) => `${t(`cognition.attribution_${key}`, key)} ${count}`)
    .join(' · ');

  return (
    <div className="cognition-control-diagnostics" data-cognition-observability>
      {loading && !s && (
        <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>
      )}
      {!loading && !s && (
        <p className="cognition-workspace-note">
          {t('cognition.obs_unavailable', '当前暂无运行观测样本；完成任务执行或夜间整理后，这里会汇总只读指标。')}
        </p>
      )}

      {s && (
        <div className="cognition-obs-2x2">
          <section className="cognition-obs-section">
            <div className="cognition-obs-section-head">
              <h4>{t('cognition.obs_retrieval', '检索与采纳')}</h4>
              <p>{t('cognition.obs_retrieval_desc', '沉淀进本体与技能的知识，实际干活时有没有被查到并用上')}</p>
            </div>
            <dl className="cognition-obs-kv">
              <div><dt>{t('cognition.obs_exposure', '常驻曝光')}</dt><dd>{fmtNum(s.retrieval.standingExposureCount)}</dd></div>
              <div><dt>{t('cognition.obs_read_receipts', '读回执 / 记录')}</dt><dd>{`${fmtNum(s.retrieval.readReceiptCount)} / ${fmtNum(s.retrieval.readRecordCount)}`}</dd></div>
              <div><dt>{t('cognition.obs_adoption_rate', '采纳引用率')}</dt><dd className="cognition-obs-strong">{fmtRate(s.retrieval.adoptionRate)}</dd></div>
              {skillUsage && (
                <div>
                  <dt>{t('cognition.obs_skill_usage', '技能任务调用 (技能 / 总次 / 成功)')}</dt>
                  <dd>{`${fmtNum(skillUsage.skillCount)} / ${fmtNum(skillUsage.totalTasks)} / ${fmtNum(skillUsage.succeededTasks)}`}</dd>
                </div>
              )}
              <div><dt>{t('cognition.obs_empty_queries', '空检索')}</dt><dd>{fmtNum(s.retrieval.emptyResultCount)}</dd></div>
            </dl>
          </section>

          <section className="cognition-obs-section">
            <div className="cognition-obs-section-head">
              <h4>{t('cognition.obs_evolution_approval', '演进审批与复盘')}</h4>
              <p>{t('cognition.obs_approval_desc', '后台提炼的建议认可度，以及任务复盘的结论与偏差归因')}</p>
            </div>
            <dl className="cognition-obs-kv">
              <div><dt>{t('cognition.obs_proposal_dist', '提案 (待审/过/拒/代)')}</dt><dd>{`${fmtNum(eaProps?.pendingReview)} / ${fmtNum(eaProps?.applied)} / ${fmtNum(eaProps?.rejected)} / ${fmtNum(eaProps?.superseded)}`}</dd></div>
              <div><dt>{t('cognition.obs_approval_rate', '批准率')}</dt><dd className="cognition-obs-strong">{fmtRate(eaProps?.approvalRate)}</dd></div>
              <div><dt>{t('cognition.obs_reviews_total', '复盘 (已确认/待定)')}</dt><dd>{`${fmtNum(eaRevs?.confirmed)} / ${fmtNum(eaRevs?.pending)}`}</dd></div>
            </dl>
            {outcomeTotal > 0 && (
              <div className="cognition-obs-breakdown">
                <div className="cognition-obs-breakdown-row">
                  <span>{t('cognition.obs_outcome_dist', '复盘结论分布')}</span>
                  <span>
                    {t('cognition.obs_outcome_dist_val', '符合/超出 {good} · 未达 {worse} · 待定 {other}', {
                      good: String(goodCount),
                      worse: String(worseCount),
                      other: String(otherOutcomeCount),
                    })}
                  </span>
                </div>
                <div className="cognition-obs-hbar" aria-hidden="true">
                  {goodPct > 0 && <span className="is-good" style={{ width: `${goodPct}%` }} />}
                  {worsePct > 0 && <span className="is-worse" style={{ width: `${worsePct}%` }} />}
                  {otherPct > 0 && <span className="is-other" style={{ width: `${otherPct}%` }} />}
                </div>
                {topAttributions && (
                  <div className="cognition-obs-breakdown-row">
                    <span>{t('cognition.obs_attribution_top', '主要偏差归因')}</span>
                    <span>{topAttributions}</span>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="cognition-obs-section">
            <div className="cognition-obs-section-head">
              <h4>{t('cognition.obs_safety_title', '写入稳定与观察期安全')}</h4>
              <p>{t('cognition.obs_safety_desc', '本体与技能更新是否顺畅，新版本若变差是否触发自动回滚兜底')}</p>
            </div>
            <dl className="cognition-obs-kv">
              <div>
                <dt>{ont?.byActor ? t('cognition.obs_ont_versions_actor', '本体快照 (直写 / 系统)') : t('cognition.obs_ont_versions', '本体快照 / 回退')}</dt>
                <dd>
                  {ont?.byActor
                    ? `${fmtNum(ont.totalVersions)} (${fmtNum(ont.byActor.user)} / ${fmtNum(ont.byActor.system)})`
                    : `${fmtNum(ont?.totalVersions)} / ${fmtNum(ont?.rollbackCount)}`}
                </dd>
              </div>
              <div><dt>{t('cognition.obs_watching_healthy', '观察中 / 健康')}</dt><dd>{`${fmtNum(s.regressionSafety.watching)} / ${fmtNum(s.regressionSafety.healthy)}`}</dd></div>
              <div><dt>{t('cognition.obs_rolled_back', '已回滚 / 受阻')}</dt><dd>{`${fmtNum(s.regressionSafety.rolledBack)} / ${fmtNum(s.regressionSafety.rollbackBlocked)}`}</dd></div>
              <div><dt>{t('cognition.obs_rollback_rate', '回滚率')}</dt><dd className="cognition-obs-strong">{fmtRate(s.regressionSafety.rollbackRate)}</dd></div>
              <div><dt>{t('cognition.obs_direct_conflicts', '直写冲突 / 门禁拦截')}</dt><dd>{`${fmtNum(ont?.directWriteConflicts)} / ${fmtNum(ont?.gateBlocks)}`}</dd></div>
            </dl>
          </section>

          <section className="cognition-obs-section">
            <div className="cognition-obs-section-head">
              <h4>{t('cognition.obs_reliability_title', '任务运行与工具可靠度')}</h4>
              <p>{t('cognition.obs_reliability_desc', '近 30 天 BOT 任务信封、单轮响应耗时与工具执行健康度')}</p>
            </div>
            <dl className="cognition-obs-kv">
              <div><dt>{t('cognition.obs_envelopes_total', '任务信封总数')}</dt><dd>{fmtNum(s.latencyAndCost.envelopeCount ?? 0)}</dd></div>
              <div><dt>{t('cognition.obs_turns', '运行轮次 / 失败')}</dt><dd>{`${fmtNum(s.latencyAndCost.turnCount)} / ${fmtNum(s.latencyAndCost.failedTurns)}`}</dd></div>
              <div><dt>{t('cognition.obs_p95', '耗时 P95 (样本)')}</dt><dd>{`${fmtMs(s.latencyAndCost.durationP95Ms)} (${fmtNum(s.latencyAndCost.durationSampleCount)})`}</dd></div>
              <div>
                <dt>{s.latencyAndCost.toolCallTotal !== undefined
                  ? t('cognition.obs_tools_full', '工具调用 / 重试 / 失败')
                  : t('cognition.obs_tools', '工具重试 / 失败')}
                </dt>
                <dd>
                  {s.latencyAndCost.toolCallTotal !== undefined
                    ? `${fmtNum(s.latencyAndCost.toolCallTotal)} / ${fmtNum(s.latencyAndCost.toolRetryCount)} / ${fmtNum(s.latencyAndCost.toolFailureCount)}`
                    : `${fmtNum(s.latencyAndCost.toolRetryCount)} / ${fmtNum(s.latencyAndCost.toolFailureCount)}`}
                </dd>
              </div>
            </dl>
          </section>
        </div>
      )}
    </div>
  );
}

export function CognitionControlCenter({
  t,
  accountGeneration,
  openApproval,
  openSkill,
  initialSubTab = 'nightly',
  subTabSeq = 0,
  pendingCount,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
  initialSubTab?: SubTab;
  subTabSeq?: number;
  pendingCount?: number;
  onPendingCountChange?: (count: number) => void;
  onOpenReviews?: () => void;
}) {
  const { state, reload, mounted } = useControlRead(accountGeneration, readNightlyStatus);
  const { busy, error, clearError, write } = useControlWrite(accountGeneration, mounted);
  const [subTab, setSubTab] = useState<SubTab>(initialSubTab);
  const [historyDrillOpen, setHistoryDrillOpen] = useState(false);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [enable, setEnable] = useState(false);
  const [history, setHistory] = useState<string>();
  const [runListFilter, setRunListFilter] = useState<RunListFilter>('all');
  const [historyFilter, setHistoryFilter] = useState<RunItemFilter>('focus');
  const [reviewFocusConversationId, setReviewFocusConversationId] = useState<string | undefined>();
  const [obsLoading, setObsLoading] = useState(false);
  const [obsSummary, setObsSummary] = useState<ObservabilitySummary | null>(null);
  const [botEnvelopeCount, setBotEnvelopeCount] = useState<number>(0);
  const obsTokenRef = useRef(0);
  const [startInput, setStartInput] = useState('02:00');
  const [endInput, setEndInput] = useState('06:00');
  const [windowError, setWindowError] = useState('');

  const value = state.phase === 'ready' ? state.value : undefined;
  const selectedRun = history ?? value?.lastRun?.runId ?? value?.recentRuns[0]?.runId;

  const refreshObs = useCallback(async (showSpinner = false) => {
    const req = ++obsTokenRef.current;
    const account = accountGeneration.current;
    if (showSpinner) setObsLoading(true);
    try {
      const summary = await readCognitionObservabilitySummary().catch(() => null);
      const fallbackEnvelopes = summary ? null : await listBotKstarEnvelopes({ limit: 200 }).catch(() => null);
      if (mounted.current && obsTokenRef.current === req && account === accountGeneration.current) {
        if (summary) {
          setObsSummary(summary);
          setBotEnvelopeCount(summary.latencyAndCost.envelopeCount ?? 0);
        } else if (fallbackEnvelopes) {
          setBotEnvelopeCount(fallbackEnvelopes.length);
        }
        if (showSpinner) setObsLoading(false);
      }
    } catch {
      if (mounted.current && obsTokenRef.current === req && account === accountGeneration.current && showSpinner) {
        setObsLoading(false);
      }
    }
  }, [accountGeneration, mounted]);

  useEffect(() => {
    if (subTabSeq > 0) {
      setSubTab(initialSubTab);
      setHistoryDrillOpen(false);
    }
  }, [initialSubTab, subTabSeq]);

  // Status pushes replace the settings object even when neither saved time changed.
  const savedStart = value?.settings.nightlyStart;
  const savedEnd = value?.settings.nightlyEnd;
  useEffect(() => {
    if (savedStart !== undefined) setStartInput(savedStart);
  }, [savedStart]);
  useEffect(() => {
    if (savedEnd !== undefined) setEndInput(savedEnd);
  }, [savedEnd]);

  useEffect(() => {
    void refreshObs();
    return () => { obsTokenRef.current += 1; };
  }, [refreshObs]);

  useEffect(() => {
    let obsTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      if (event.collection === 'evolution-nightly' || event.collection === 'capture-settings') void reload(true);
      if (obsTimer) clearTimeout(obsTimer);
      obsTimer = setTimeout(() => void refreshObs(), 260);
    });
    return () => {
      if (obsTimer) clearTimeout(obsTimer);
      stop?.();
    };
  }, [refreshObs, reload]);

  const updateSettings = (patch: Partial<NightlySettings>) => write(async current => {
    await writeNightlySettings(patch);
    if (!current()) return;
    setEnable(false);
    await reload(true);
  });

  const execute = (running: boolean) => write(async current => {
    if (running) {
      const result = await stopNightlyRun();
      if (!result.stopping) throw new Error(t('cognition.nightly_not_running', '当前没有正在运行的整理。'));
    } else {
      const result = await startNightlyRun();
      if (!result.accepted) throw new Error(t('cognition.nightly_already_running', '夜间整理正在运行，无需重复启动。'));
    }
    if (current()) await reload(true);
  });

  const dirtyWindow = Boolean(value && (startInput !== value.settings.nightlyStart || endInput !== value.settings.nightlyEnd));
  const submitWindow = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setWindowError('');
    if (!dirtyWindow || busy) return;
    if (startInput === endInput) {
      setWindowError(t('cognition.settings_window_same', '开始和结束时间不能相同'));
      return;
    }
    void updateSettings({ nightlyStart: startInput, nightlyEnd: endInput });
  };

  const configuredOptions = (value?.modelSelection?.configured ?? [])
    .filter(item => item.available !== false)
    .map(item => ({
      value: `${item.provider}::${item.model}`,
      label: cleanModelDisplay(item.label),
    }));
  const savedFirst = value?.settings.modelCandidates?.[0];
  const savedKey = savedFirst ? `${savedFirst.provider}::${savedFirst.model}` : '';
  const unavailableModelName = savedFirst ? cleanModelDisplay(savedFirst.model) : '';
  const isSavedModelUnavailable = Boolean(
    value?.modelSelection
    && savedFirst
    && !configuredOptions.some(opt => opt.value === savedKey),
  );
  const policyHeld = Boolean(
    value?.backgroundModelPolicy
    && !value.backgroundModelPolicy.authorized
    && value.backgroundModelPolicy.heldReason !== 'background_learning_disabled',
  );

  const activeModelLabel = useMemo(() => {
    if (!value?.modelSelection) return t('cognition.settings_bg_model_default', '跟随当前主对话模型（默认）');
    if (isSavedModelUnavailable && savedFirst) {
      return `${unavailableModelName} (${t('cognition.model_unavailable', '不可用')})`;
    }
    if (savedKey) {
      const hit = configuredOptions.find(opt => opt.value === savedKey);
      if (hit) return hit.label;
    }
    const eff = value.modelSelection.effective[0];
    return eff
      ? t('cognition.settings_bg_model_default_with_name', '跟随主对话模型（{model}）', { model: cleanModelDisplay(eff.label) })
      : t('cognition.settings_bg_model_default', '跟随当前主对话模型（默认）');
  }, [configuredOptions, isSavedModelUnavailable, savedFirst, savedKey, t, unavailableModelName, value?.modelSelection]);

  let headerState = 'idle';
  let runtimeText: ReactNode;
  if (value) {
    const { runtime, settings } = value;
    if (runtime.running) {
      headerState = 'running';
      runtimeText = runtime.stopRequested
        ? t('cognition.nightly_stopping', '正在停止…')
        : t(`cognition.nightly_phase_${runtime.phase || ''}`, t('cognition.nightly_running', '运行中'));
    } else if (isSavedModelUnavailable || policyHeld) {
      headerState = 'held';
      runtimeText = t('cognition.nightly_state_held', '有阻塞');
    } else if (!settings.enabled) {
      headerState = 'paused';
      runtimeText = t('cognition.control_auto_off', '自动运行已暂停');
    } else {
      headerState = 'active';
      runtimeText = t('cognition.control_auto_on', '自动运行已开启');
    }
  }

  const latestRun = value?.recentRuns[0] ?? value?.lastRun ?? undefined;
  const latestState = latestRun ? localizedHistoryState(latestRun) : 'idle';
  const latestIsHealthy = latestState === 'completed';
  const latestCounts = (latestRun && value?.lastRun?.runId === latestRun.runId && value.lastRun.counts) || latestRun?.counts;
  const latestDuration = durationSecOf(latestRun?.startedAt, latestRun?.finishedAt);
  const latestFocusItems = useMemo(() => {
    if (!latestRun || !value?.lastRun || value.lastRun.runId !== latestRun.runId) return [];
    return (value.lastRun.items || []).filter(isFocusItem).slice(0, 3);
  }, [latestRun, value?.lastRun]);

  const latestFailedRun = latestRun && latestRun.failed > 0 ? latestRun : undefined;
  const latestBlockedCount = latestRun
    ? (latestCounts?.blocked ?? latestRun.blocked ?? 0)
    : 0;
  const latestBlockedRun = !latestFailedRun && !isSavedModelUnavailable && latestRun && (latestRun.status === 'held' || latestBlockedCount > 0)
    ? latestRun
    : undefined;

  const noUsableModel = Boolean(
    value
    && !value.runtime.running
    && value.backgroundModelPolicy?.authorized === false
    && value.backgroundModelPolicy?.heldReason === 'background_model_unavailable',
  );

  const modelOptions = value?.modelSelection
    ? [
      {
        value: '',
        label: value.modelSelection.effective[0] && value.modelSelection.source === 'system-first'
          ? t('cognition.settings_bg_model_default_with_name', '跟随主对话模型（{model}）', {
            model: cleanModelDisplay(value.modelSelection.effective[0].label),
          })
          : t('cognition.settings_bg_model_default', '跟随当前主对话模型（默认）'),
      },
      ...(isSavedModelUnavailable && savedFirst
        ? [{
          value: savedKey,
          label: `${unavailableModelName} (${t('cognition.model_unavailable', '不可用')})`,
        }]
        : []),
      ...configuredOptions,
    ]
    : [];

  const filteredRuns = useMemo(() => {
    const list = value?.recentRuns ?? [];
    if (runListFilter === 'all') return list;
    return list.filter(row => {
      const counts = (value?.lastRun?.runId === row.runId && value.lastRun.counts) || row.counts;
      return runListFilter === 'output' ? runHasOutput(row, counts) : runHasIssue(row, counts);
    });
  }, [runListFilter, value?.lastRun, value?.recentRuns]);

  const openHistoryAt = (runId?: string, filter: RunItemFilter = 'focus') => {
    setSubTab('nightly');
    setHistoryDrillOpen(true);
    setRunListFilter('all');
    if (runId) setHistory(runId);
    setHistoryFilter(filter);
  };

  const openReviewByConversation = (conversationId: string) => {
    setReviewFocusConversationId(conversationId);
    setHistoryDrillOpen(false);
    setSubTab('reviews');
  };

  const obsProposalsPending = (obsSummary?.evolutionApproval.proposals.pendingReview ?? 0)
    + (obsSummary?.writeStability.skills.evolutionTargets.awaitingConfirmation ?? 0);
  const obsReviewsPending = obsSummary?.evolutionApproval.reviews.pending ?? 0;
  const totalPendingDisplay = pendingCount ?? (obsProposalsPending + obsReviewsPending);
  const reviewsBadgeCount = obsSummary?.latencyAndCost.envelopeCount
    ?? obsSummary?.evolutionApproval.reviews.total
    ?? (botEnvelopeCount > 0 ? botEnvelopeCount : undefined);

  const safety = obsSummary?.regressionSafety;
  const safetyLabel = !safety
    ? '—'
    : safety.rolledBack > 0
      ? t('cognition.control_pulse_safety_rolled', '已自动回滚 {n}', { n: String(safety.rolledBack) })
      : safety.watching > 0
        ? t('cognition.control_pulse_safety_watching', '观察中 {n}', { n: String(safety.watching) })
        : t('cognition.control_pulse_safety_ok', '安全');
  const safetyTone = !safety ? 'neutral' : safety.rolledBack > 0 ? 'held' : 'active';

  const progressPct = value?.runtime.running && value.runtime.total > 0
    ? Math.min(100, Math.max(8, Math.round((value.runtime.done / value.runtime.total) * 100)))
    : 35;

  return (
    <section className="recall-kstar cognition-workspace-view cognition-control-page">
      <div className="cognition-control-canvas">
        {state.phase === 'loading' && (
          <p className="state-row" role="status">{t('cognition.nightly_loading', '正在读取运行记录…')}</p>
        )}
        {state.phase === 'failed' && (
          <p className="plugin-install-error" role="alert">{state.error}</p>
        )}
        {error && !enable && (
          <p className="plugin-install-error" role="alert">{error}</p>
        )}

        {value && (
          <>
            {/* 1. Top Console Header + Collapsible Strategy Bar */}
            <div className="cognition-control-top">
              <header className="cognition-control-header">
                <div className="cognition-control-header-copy">
                  <div className="cognition-control-title-row">
                    <h2>{t('cognition.tab_control', '运行总控台')}</h2>
                    <span className="cognition-control-state-badge" data-state={headerState}>
                      <span className="cognition-control-dot" aria-hidden="true" />
                      <span>{runtimeText}</span>
                    </span>
                  </div>
                  <p className="cognition-control-subline">
                    {value.runtime.running ? (
                      <>
                        {value.runtime.total > 0 && <span>{`${value.runtime.done}/${value.runtime.total}`}</span>}
                        {value.runtime.currentTitle && (
                          <>
                            {value.runtime.total > 0 && <span className="cognition-meta-sep" aria-hidden="true">·</span>}
                            <span className="cognition-control-current-title">{value.runtime.currentTitle}</span>
                          </>
                        )}
                      </>
                    ) : value.settings.enabled ? (
                      <>
                        <span>
                          {t('cognition.control_summary_auto', '每日 {start}–{end} · 后台模型：{model}', {
                            start: value.settings.nightlyStart,
                            end: value.settings.nightlyEnd,
                            model: activeModelLabel,
                          })}
                        </span>
                        {value.window.nextRunAt && (
                          <>
                            <span className="cognition-meta-sep" aria-hidden="true">·</span>
                            <span>{t('cognition.settings_window_next', '下次运行：{time}', { time: dateLabel(value.window.nextRunAt) })}</span>
                          </>
                        )}
                      </>
                    ) : (
                      <span>
                        {t('cognition.control_summary_manual', '仅手动触发 · 后台模型：{model}', {
                          model: activeModelLabel,
                        })}
                      </span>
                    )}
                  </p>
                </div>

                <div className="cognition-control-actions">
                  <SharedButton
                    role="secondary"
                    size="sm"
                    icon="settings"
                    className={`secondary-button${strategyOpen ? ' is-active' : ''}`}
                    label={t('cognition.control_strategy_toggle', '调整策略')}
                    attrs={{ 'data-cognition-strategy-toggle': '', 'aria-expanded': String(strategyOpen) }}
                    onClick={() => setStrategyOpen(open => !open)}
                  />
                  <SharedButton
                    role={value.runtime.running ? 'secondary' : 'primary'}
                    size="sm"
                    className={value.runtime.running ? 'secondary-button' : 'primary-button'}
                    label={value.runtime.running ? t('cognition.nightly_stop', '停止本次') : t('cognition.nightly_run_now', '立即运行')}
                    disabled={busy || (value.runtime.running ? value.runtime.stopRequested : noUsableModel)}
                    title={noUsableModel ? t('cognition.policy_held_no_model', '提示：当前账号未配置可用对话模型，后台复盘与夜间整理暂无法运行。') : undefined}
                    attrs={{ 'data-cognition-nightly-run-now': '' }}
                    onClick={() => void execute(value.runtime.running)}
                  />
                  <SharedButton
                    role="ghost"
                    size="sm"
                    icon="refresh"
                    iconOnly
                    label={t('common.refresh', '刷新')}
                    disabled={busy}
                    attrs={{ 'data-cognition-control-refresh': '' }}
                    onClick={() => {
                      void reload(true);
                      void refreshObs(true);
                    }}
                  />
                </div>

                {value.runtime.running && (
                  <div className="cognition-control-progress" aria-hidden="true">
                    <span
                      className={`cognition-control-progress-fill${value.runtime.total === 0 ? ' is-indeterminate' : ''}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}
              </header>

              {(strategyOpen || windowError) && (
                <div className="cognition-control-strip" data-cognition-nightly-window={value.settings.nightlyStart}>
                  <div className="cognition-control-strip-fields">
                    <div className="cognition-control-switch-group">
                      <Switch
                        label={t('cognition.nightly_switch', '允许自动运行')}
                        checked={value.settings.enabled}
                        disabled={busy}
                        attrs={{ 'data-cognition-nightly-switch': '' }}
                        onChange={next => (next ? setEnable(true) : void updateSettings({ enabled: false }))}
                      />
                      <span className="cognition-control-strip-label">{t('cognition.nightly_switch', '允许自动运行')}</span>
                    </div>

                    <span className="cognition-control-strip-sep" aria-hidden="true" />

                    <form id="cognition-nightly-window-form" className="cognition-window-inline" onSubmit={submitWindow}>
                      <span className="cognition-control-strip-label">{t('cognition.settings_window_inline', '每日窗口')}</span>
                      <SharedField
                        id="cognition-window-start"
                        type="time"
                        className="cognition-window-time-input"
                        value={startInput}
                        onChange={setStartInput}
                        required
                        ariaLabel={t('cognition.settings_window_start', '开始时间')}
                        attrs={{ 'data-cognition-window-start': true }}
                      />
                      <span className="cognition-meta-sep" aria-hidden="true">–</span>
                      <SharedField
                        id="cognition-window-end"
                        type="time"
                        className="cognition-window-time-input"
                        value={endInput}
                        onChange={setEndInput}
                        required
                        ariaLabel={t('cognition.settings_window_end', '结束时间')}
                        attrs={{ 'data-cognition-window-end': true }}
                      />
                      <Button
                        role="secondary"
                        size="sm"
                        className="secondary-button"
                        submitForm="cognition-nightly-window-form"
                        disabled={busy || !dirtyWindow}
                        label={t('cognition.settings_window_save', '保存')}
                        attrs={{ 'data-cognition-window-save': '' }}
                      />
                    </form>

                    {value.modelSelection && (
                      <>
                        <span className="cognition-control-strip-sep" aria-hidden="true" />
                        <div className="cognition-model-policy-inline" data-cognition-model-policy>
                          <span className="cognition-control-strip-label">{t('cognition.settings_bg_model', '后台学习模型')}</span>
                          <SharedField
                            kind="select"
                            id="cognition-bg-model-select"
                            ariaLabel={t('cognition.settings_bg_model', '后台学习模型')}
                            disabled={busy}
                            value={savedKey}
                            options={modelOptions}
                            onChange={nextValue => {
                              if (!nextValue) {
                                void updateSettings({ modelCandidates: [] });
                                return;
                              }
                              const sep = nextValue.indexOf('::');
                              if (sep <= 0) return;
                              const provider = nextValue.slice(0, sep);
                              const model = nextValue.slice(sep + 2);
                              const remaining = (value.settings.modelCandidates || []).filter(
                                item => !(item.provider === provider && item.model === model),
                              );
                              void updateSettings({ modelCandidates: [{ provider, model }, ...remaining] });
                            }}
                          />
                        </div>
                      </>
                    )}
                  </div>

                  <SharedButton
                    role="ghost"
                    size="sm"
                    className="text-button"
                    label={t('cognition.control_strategy_collapse', '收起')}
                    onClick={() => setStrategyOpen(false)}
                  />
                </div>
              )}

              {windowError && <p className="plugin-install-error cognition-control-inline-error" role="alert">{windowError}</p>}

              {isSavedModelUnavailable && savedFirst && (
                <div
                  className="cognition-control-alert is-warn"
                  role="status"
                  data-cognition-model-unavailable
                  data-cognition-model-policy-held={value.backgroundModelPolicy?.heldReason || 'background_model_unavailable'}
                >
                  <span>
                    {t('cognition.nightly_model_unavailable_banner', '后台模型「{model}」当前不可用，近期整理已受阻。', {
                      model: unavailableModelName,
                    })}
                  </span>
                  <SharedButton
                    role="secondary"
                    size="sm"
                    className="secondary-button cognition-control-alert-action"
                    disabled={busy}
                    label={t('cognition.nightly_model_reset_default', '切换为跟随主对话模型')}
                    attrs={{ 'data-cognition-model-reset-default': '' }}
                    onClick={() => void updateSettings({ modelCandidates: [] })}
                  />
                </div>
              )}

              {!isSavedModelUnavailable && policyHeld && value.backgroundModelPolicy && (
                <div
                  className="cognition-control-alert is-warn"
                  role="status"
                  data-cognition-model-policy-held={value.backgroundModelPolicy.heldReason}
                >
                  <span>
                    {value.backgroundModelPolicy.heldReason === 'capture_model_failure_hold'
                      ? t('cognition.policy_held_failure', '提示：后台模型近期连续失败，当前处于熔断保护，可切换其他模型或稍后手动运行。')
                      : t('cognition.policy_held_no_model', '提示：当前账号未配置可用对话模型，后台复盘与夜间整理暂无法运行。')}
                  </span>
                </div>
              )}

              {latestFailedRun && (
                <div className="cognition-control-alert is-danger" role="status">
                  <span>
                    {t('cognition.control_failure_banner', '最近一轮整理存在 {n} 项失败，可展开明细排查原因。', {
                      n: String(latestFailedRun.failed),
                    })}
                  </span>
                  <SharedButton
                    role="ghost"
                    size="sm"
                    className="text-button"
                    label={t('cognition.control_locate_failure', '查看失败项')}
                    onClick={() => openHistoryAt(latestFailedRun.runId, 'failed')}
                  />
                </div>
              )}

              {latestBlockedRun && (
                <div className="cognition-control-alert is-warn" role="status">
                  <span>
                    {t('cognition.control_blocked_banner', '最近一轮整理存在 {n} 项阻塞，可展开明细排查原因。', {
                      n: String(Math.max(1, latestBlockedCount)),
                    })}
                  </span>
                  <SharedButton
                    role="ghost"
                    size="sm"
                    className="text-button"
                    label={t('cognition.control_locate_blocked', '查看阻塞项')}
                    onClick={() => openHistoryAt(latestBlockedRun.runId, 'blocked')}
                  />
                </div>
              )}
            </div>

            {/* 2. Clean 2-Tab Navigation Bar */}
            <section className="cognition-control-records">
              <div className="cognition-control-subnav">
                <div className="cognition-control-tabs" role="tablist" aria-label={t('cognition.control_records_tabs', '运行记录视图')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={subTab === 'nightly'}
                    data-cognition-control-tab="nightly"
                    className={`cognition-control-tab${subTab === 'nightly' ? ' is-active' : ''}`}
                    onClick={() => {
                      setSubTab('nightly');
                      setHistoryDrillOpen(false);
                    }}
                  >
                    <span>{t('cognition.control_tab_overview', '运行总览')}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={subTab === 'reviews'}
                    data-cognition-control-tab="reviews"
                    className={`cognition-control-tab${subTab === 'reviews' ? ' is-active' : ''}`}
                    onClick={() => {
                      setSubTab('reviews');
                      setHistoryDrillOpen(false);
                    }}
                  >
                    <span>{t('cognition.control_tab_reviews', '任务复盘')}</span>
                    {reviewsBadgeCount !== undefined && (
                      <span className="cognition-count-badge">{reviewsBadgeCount}</span>
                    )}
                  </button>
                </div>

                {subTab === 'nightly' && obsSummary?.asOf && !historyDrillOpen && (
                  <span className="cognition-control-updated">
                    {t('cognition.obs_updated_at', '更新于 {time}', { time: shortDateLabel(obsSummary.asOf) })}
                  </span>
                )}
              </div>

              {/* TAB 1A: Overview Homepage (Latest 1-line verdict + 4 Pulse KPIs + 2x2 Health Diagnostics) */}
              {subTab === 'nightly' && !historyDrillOpen && (
                <div className="cognition-control-overview">
                  {/* Latest-Run One-Liner Strip (Replaces 10-row log wall!) */}
                  <div className="cognition-latest-strip" data-cognition-latest-strip>
                    <div className="cognition-latest-strip-row">
                      {latestRun ? (
                        <div className="cognition-latest-strip-copy">
                          <strong>{t('cognition.control_last_run_label', '上次整理')}</strong>
                          <span className="cognition-meta-sep" aria-hidden="true">·</span>
                          <span>{shortDateLabel(latestRun.startedAt)}</span>
                          <span className="cognition-workspace-note">
                            ({t(`cognition.nightly_trigger_${latestRun.trigger === 'nightly' ? 'auto' : latestRun.trigger}`, latestRun.trigger)})
                          </span>
                          <span className="cognition-text-status" data-state={latestState}>
                            {t(`cognition.nightly_state_${latestState}`, latestState)}
                          </span>
                          <span className="cognition-meta-sep" aria-hidden="true">·</span>
                          <span className="cognition-latest-strip-summary">{runSummaryText(t, latestRun, latestCounts)}</span>
                          {latestDuration !== null && (
                            <span className="cognition-workspace-note">
                              （{t('cognition.control_duration_sec', '耗时 {n} 秒', { n: String(latestDuration) })}）
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="cognition-workspace-note">
                          {t('cognition.control_last_run_empty', '尚未执行过后台整理，可点击右上角「立即运行」首次检查现有资产。')}
                        </span>
                      )}

                      {value.recentRuns.length > 0 && (
                        <SharedButton
                          role="ghost"
                          size="sm"
                          iconEnd="chevron-right"
                          className="text-button cognition-nightly-item-link"
                          label={t('cognition.control_recent_history_link', '近期运行记录 ({n})', { n: String(value.recentRuns.length) })}
                          attrs={{ 'data-cognition-open-history': '' }}
                          onClick={() => openHistoryAt(latestRun?.runId, 'focus')}
                        />
                      )}
                    </div>

                    {latestFocusItems.length > 0 && (
                      <ul className="cognition-workspace-list cognition-latest-highlights">
                        {latestFocusItems.map((item, idx) => (
                          <NightlyItemRow
                            key={`${item.at}:${idx}`}
                            item={item}
                            t={t}
                            openApproval={openApproval}
                            openSkill={openSkill}
                            openReviewByConversation={openReviewByConversation}
                          />
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* 4-Column Flat Hairline Pulse Row */}
                  <div className="cognition-pulse-grid">
                    <button type="button" className="cognition-pulse-cell is-clickable" onClick={() => openApproval()}>
                      <span className="cognition-pulse-head">
                        <span>{t('cognition.control_pulse_pending', '待我处理')}</span>
                        <span className="cognition-pulse-cta">{t('cognition.control_pulse_go_approval', '去审批')} →</span>
                      </span>
                      <strong className="cognition-pulse-val">{fmtNum(totalPendingDisplay)}</strong>
                      <span className="cognition-pulse-sub">
                        {t('cognition.control_pulse_pending_sub', '知识提案 {p} · 复盘待定 {r}', {
                          p: String(obsProposalsPending),
                          r: String(obsReviewsPending),
                        })}
                      </span>
                    </button>

                    <div className="cognition-pulse-cell">
                      <span className="cognition-pulse-head">
                        <span>{t('cognition.control_pulse_adoption', '知识采纳率')}</span>
                      </span>
                      <strong className="cognition-pulse-val cognition-text-status" data-state="active">
                        {fmtRate(obsSummary?.retrieval.adoptionRate)}
                      </strong>
                      <span className="cognition-pulse-sub">
                        {t('cognition.control_pulse_adoption_sub', '常驻曝光 {e} · 按需读取 {r}', {
                          e: fmtNum(obsSummary?.retrieval.standingExposureCount),
                          r: fmtNum(obsSummary?.retrieval.readReceiptCount),
                        })}
                      </span>
                    </div>

                    <div className="cognition-pulse-cell">
                      <span className="cognition-pulse-head">
                        <span>{t('cognition.control_pulse_safety', '观察期安全')}</span>
                      </span>
                      <strong className="cognition-pulse-val cognition-text-status" data-state={safetyTone}>
                        {safetyLabel}
                      </strong>
                      <span className="cognition-pulse-sub">
                        {t('cognition.control_pulse_safety_sub', '本体 {v} 版 · 回滚 {r} · 冲突 {c}', {
                          v: fmtNum(obsSummary?.writeStability.ontologyMd.totalVersions),
                          r: fmtNum(obsSummary?.regressionSafety.rolledBack),
                          c: fmtNum(obsSummary?.writeStability.ontologyMd.directWriteConflicts),
                        })}
                      </span>
                    </div>

                    <button
                      type="button"
                      className="cognition-pulse-cell is-clickable"
                      onClick={() => {
                        setReviewFocusConversationId(undefined);
                        setSubTab('reviews');
                      }}
                    >
                      <span className="cognition-pulse-head">
                        <span>{t('cognition.control_pulse_reviews', '任务复盘')}</span>
                        <span className="cognition-pulse-cta">{t('cognition.control_pulse_go_reviews', '查看台账')} →</span>
                      </span>
                      <strong className="cognition-pulse-val">{fmtNum(reviewsBadgeCount ?? 0)}</strong>
                      <span className="cognition-pulse-sub">
                        {t('cognition.control_pulse_reviews_sub', '已确认 {c} · 耗时 P95 {p}', {
                          c: fmtNum(obsSummary?.evolutionApproval.reviews.confirmed),
                          p: fmtMs(obsSummary?.latencyAndCost.durationP95Ms),
                        })}
                      </span>
                    </button>
                  </div>

                  {/* Symmetrical 2x2 White-Paper Diagnostics */}
                  <ObservabilityOverview t={t} summary={obsSummary} loading={obsLoading} />
                </div>
              )}

              {/* TAB 1B: On-Demand Run History Drill-Down */}
              {subTab === 'nightly' && historyDrillOpen && (
                <div className="cognition-control-timeline" data-cognition-history-drill>
                  <div className="cognition-history-bar">
                    <div className="cognition-history-bar-left">
                      <SharedButton
                        role="secondary"
                        size="sm"
                        icon="chevron-left"
                        className="secondary-button"
                        label={t('cognition.control_back_overview', '返回运行总览')}
                        attrs={{ 'data-cognition-history-back': '' }}
                        onClick={() => setHistoryDrillOpen(false)}
                      />
                      <h3>{t('cognition.control_history_title', '近期整理记录')}</h3>
                      <span className="cognition-workspace-note">
                        {t('cognition.control_history_count', '共 {n} 轮', { n: String(filteredRuns.length) })}
                      </span>
                    </div>

                    <SharedSegments
                      label={t('cognition.nightly_filter', '筛选')}
                      value={runListFilter}
                      items={[
                        { value: 'all', label: t('cognition.control_run_filter_all', '全部') },
                        { value: 'output', label: t('cognition.control_run_filter_output', '有产出') },
                        { value: 'issue', label: t('cognition.control_run_filter_issue', '有异常') },
                      ]}
                      onChange={setRunListFilter}
                    />
                  </div>

                  {!filteredRuns.length ? (
                    <div className="section-empty cognition-control-empty">
                      <p>{t('cognition.control_run_filter_empty', '当前筛选下暂无整理记录。')}</p>
                    </div>
                  ) : (
                    <ul className="cognition-workspace-list cognition-control-run-list">
                      {filteredRuns.map(row => {
                        const expanded = selectedRun === row.runId;
                        const counts = (value.lastRun?.runId === row.runId && value.lastRun.counts) || row.counts;
                        const rowState = localizedHistoryState(row);
                        const dur = durationSecOf(row.startedAt, row.finishedAt);
                        return (
                          <li key={row.runId} className={`cognition-control-run-item${expanded ? ' is-expanded' : ''}`}>
                            <div className="cognition-control-run-row">
                              <div className="cognition-workspace-row-copy">
                                <div className="cognition-control-run-head">
                                  <h4><time dateTime={row.startedAt}>{dateLabel(row.startedAt)}</time></h4>
                                  <span className="cognition-meta-sep" aria-hidden="true">·</span>
                                  <span className="cognition-text-status" data-state={rowState}>
                                    {t(`cognition.nightly_state_${rowState}`, rowState)}
                                  </span>
                                  <span className="cognition-meta-sep" aria-hidden="true">·</span>
                                  <span className="cognition-workspace-note">
                                    {t(`cognition.nightly_trigger_${row.trigger === 'nightly' ? 'auto' : row.trigger}`, row.trigger)}
                                  </span>
                                  {dur !== null && (
                                    <>
                                      <span className="cognition-meta-sep" aria-hidden="true">·</span>
                                      <span className="cognition-workspace-note">
                                        {t('cognition.control_duration_sec', '耗时 {n} 秒', { n: String(dur) })}
                                      </span>
                                    </>
                                  )}
                                </div>
                                {!expanded && (
                                  <p className="cognition-workspace-note cognition-control-run-summary">
                                    {runSummaryText(t, row, counts)}
                                  </p>
                                )}
                              </div>
                              {row.runId && (
                                <SharedButton
                                  role="ghost"
                                  size="sm"
                                  iconEnd={expanded ? 'chevron-up' : 'chevron-down'}
                                  className={`cognition-control-run-toggle${expanded ? ' is-open' : ''}`}
                                  label={expanded ? t('cognition.ontmd_ver_hide', '收起') : t('cognition.nightly_items', '本轮明细')}
                                  attrs={{ 'aria-expanded': String(expanded), 'data-cognition-nightly-run': row.runId }}
                                  onClick={() => {
                                    setHistoryFilter('focus');
                                    setHistory(expanded ? '' : row.runId);
                                  }}
                                />
                              )}
                            </div>
                            {expanded && row.runId && (
                              <NightlyRunItems
                                key={row.runId}
                                row={row}
                                latest={value.lastRun}
                                latestIsHealthy={latestIsHealthy}
                                t={t}
                                accountGeneration={accountGeneration}
                                initialFilter={historyFilter}
                                openApproval={openApproval}
                                openSkill={openSkill}
                                openReviewByConversation={openReviewByConversation}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}

              {/* TAB 2: Pure Vertical Task Reviews */}
              {subTab === 'reviews' && (
                <KstarReviewsPanel
                  t={t}
                  accountGeneration={accountGeneration}
                  focusConversationId={reviewFocusConversationId}
                  onClearFocusConversation={() => setReviewFocusConversationId(undefined)}
                />
              )}
            </section>
          </>
        )}
      </div>

      {enable && (
        <ContactsDialog
          title={t('cognition.nightly_switch', '允许自动运行')}
          description={t('cognition.nightly_enable_confirm', '开启自动运行会使用模型额度。')}
          initialFocus="[data-cognition-nightly-cancel]"
          onClose={() => { if (!busy) { setEnable(false); clearError(); } }}
          footer={
            <>
              <Button
                label={t('common.cancel', '取消')}
                disabled={busy}
                attrs={{ 'data-cognition-nightly-cancel': '' }}
                onClick={() => { setEnable(false); clearError(); }}
              />
              <Button
                role="primary"
                disabled={busy}
                attrs={{ 'data-cognition-nightly-confirm': '' }}
                onClick={() => void updateSettings({ enabled: true })}
                label={t('common.confirm', '确认')}
              />
            </>
          }
        >
          {error && <p className="plugin-install-error" role="alert">{error}</p>}
        </ContactsDialog>
      )}
    </section>
  );
}
