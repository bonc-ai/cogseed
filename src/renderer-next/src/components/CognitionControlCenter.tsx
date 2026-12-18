import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  readCognitionObservabilitySummary, readNightlyRun, readNightlyStatus, startNightlyRun, stopNightlyRun,
  writeNightlySettings,
  type NightlyRunItem, type NightlySettings, type NightlyStatus, type ObservabilitySummary,
} from '../api/cognitionWorkspace';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { KstarReviewsPanel } from './KstarReviewsPanel';
import { Icon } from './Icon';
import { SharedButton, SharedField } from './SharedFormControls';
import './cognition-control.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type SubTab = 'nightly' | 'reviews';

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
  if (!row.failed) return 'completed';
  return row.evaluated ? 'partial' : 'failed';
};

const NIGHTLY_FILTERS = [
  { value: 'focus', key: 'focus', label: '仅看重点' },
  { value: '', key: 'all', label: '全部明细' },
  { value: 'awaiting_confirmation', key: 'awaiting', label: '待处理' },
  { value: 'blocked', key: 'blocked', label: '阻塞' },
  { value: 'failed', key: 'failed', label: '失败' },
  { value: 'skipped', key: 'skipped', label: '已跳过' },
];

function nightlyOutcomeLabel(t: T, item: NightlyRunItem) {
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

const NIGHTLY_REASON_LABELS = new Map([
  ['model_not_configured', 'model'], ['already_applied', 'applied'], ['already_no_change', 'no_change'],
  ['already_evaluated', 'already_evaluated'], ['provider_error', 'provider_error'],
  ['retry_exhausted', 'retry'], ['invalid_ontology_proposal', 'invalid_proposal'],
  ['model_declined', 'declined'], ['no_reusable_lesson', 'no_lesson'], ['no_evolution_signal', 'no_signal'],
  ['evolution_failed', 'failed'], ['low_reuse_value', 'low_value'], ['candidate_unparsable', 'unparsable'],
  ['candidate_quality', 'quality'], ['model_no_candidate', 'no_candidate'], ['unknown message', 'unknown_message'],
  ['summary_model_failed', 'summary_model'], ['summary_output_invalid', 'summary_invalid'],
  ['summary_budget_exhausted', 'summary_budget'], ['summary compression budget exhausted', 'summary_budget'],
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

function runSummaryText(t: T, row: NightlyStatus['recentRuns'][number], counts?: NightlyStatus['recentRuns'][number]['counts']): string {
  const conv = counts?.conversations ?? row.evaluated;
  const cand = counts?.candidates ?? 0;
  const find = counts?.findings ?? 0;
  const parts: string[] = [];
  if (conv > 0) parts.push(t('cognition.nightly_summary_conv', '检查 {n} 条', { n: String(conv) }));
  if (cand > 0) parts.push(t('cognition.nightly_summary_cand', '形成 {n} 建议', { n: String(cand) }));
  if (find > 0) parts.push(t('cognition.nightly_summary_find', '巡检 {n} 发现', { n: String(find) }));
  if (row.skipped > 0) parts.push(t('cognition.nightly_summary_skip', '跳过 {n}', { n: String(row.skipped) }));
  if (row.failed > 0) parts.push(t('cognition.nightly_summary_fail', '失败 {n}', { n: String(row.failed) }));
  return parts.join(' · ') || t('cognition.nightly_summary_none', '无变更记录');
}

function NightlyRunItems({
  row,
  t,
  accountGeneration,
  latest,
  initialFilter = 'focus',
  openApproval,
  openSkill,
}: {
  row: NightlyStatus['recentRuns'][number];
  t: T;
  accountGeneration: AccountGeneration;
  latest?: NightlyStatus['lastRun'];
  initialFilter?: string;
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
}) {
  const runId = row.runId;
  const reader = useCallback(() => latest?.runId === runId
    ? Promise.resolve(latest) : readNightlyRun(runId), [latest, runId]);
  const { state, reload } = useControlRead(accountGeneration, reader);
  const [filter, setFilter] = useState(initialFilter);

  useEffect(() => {
    setFilter(initialFilter);
  }, [initialFilter]);

  const items = state.phase === 'ready' ? state.value.items || [] : [];
  const filtered = filter === 'focus'
    ? items.filter(isFocusItem)
    : filter
      ? items.filter(item => item.outcome === filter)
      : items;
  const counts = (latest?.runId === runId && latest.counts) || row.counts;
  const metrics = [
    ['conversations', counts?.conversations],
    ['candidates', counts?.candidates],
    ['findings', counts?.findings],
    ['awaiting', counts?.pending ?? counts?.awaiting],
    ['skipped', row.skipped],
    ['failed', row.failed],
  ] as const;

  return (
    <div className="cognition-nightly-run-detail" data-cognition-nightly-run-detail={runId}>
      <div className="cognition-nightly-detail-top">
        <dl className="cognition-workspace-facts">
          {metrics.map(([key, count]) => count !== undefined && (
            <div className="cognition-ontology-fact" key={key}>
              <dt>{t(`cognition.nightly_metric_${key}`)}</dt><dd>{count}</dd>
            </div>
          ))}
        </dl>
        {state.phase === 'ready' && items.length > 0 && (
          <SharedField
            id={`cognition-nightly-outcome-${runId}`}
            kind="select"
            value={filter}
            onChange={setFilter}
            ariaLabel={t('cognition.nightly_filter', '筛选')}
            attrs={{ 'data-cognition-nightly-run-filter': true }}
            options={NIGHTLY_FILTERS.map(({ value, key, label }) => ({
              value,
              label: t(`cognition.nightly_filter_${key}`, label),
            }))}
          />
        )}
      </div>

      {state.phase === 'loading' && <p className="state-row" role="status">{t('cognition.nightly_loading', '正在读取运行记录…')}</p>}
      {state.phase === 'failed' && (
        <div className="plugin-install-error" role="alert">
          {state.error}
          <SharedButton role="ghost" className="text-button" label={t('rendererNext.retry', '重试')}
            attrs={{ 'data-cognition-nightly-run-retry': true }} onClick={() => void reload()} />
        </div>
      )}
      {state.phase === 'ready' && !items.length && (
        <p role="status" className="section-empty" data-cognition-nightly-run-empty>
          {!state.value.items || row.evaluated > 0
            ? t('cognition.nightly_legacy_no_items', '这轮运行只有汇总计数，没有逐条明细。')
            : t('cognition.nightly_no_items', '当前筛选下没有记录。')}
        </p>
      )}

      {state.phase === 'ready' && items.length > 0 && !filtered.length && (
        <div className="cognition-control-focus-empty" role="status">
          <p>
            {filter === 'focus'
              ? t('cognition.nightly_focus_empty', '本轮没有新的待处理建议或失败项（其余 {n} 条为此前已评估跳过）。', { n: String(items.length) })
              : t('cognition.nightly_no_items', '当前筛选下没有记录。')}
          </p>
          <button type="button" className="text-button" onClick={() => setFilter('')}>
            {t('cognition.nightly_show_all_items', '查看全部 {n} 条明细', { n: String(items.length) })}
          </button>
        </div>
      )}

      {filtered.length > 0 && (
        <ul className="cognition-workspace-list">
          {filtered.map((item, index) => {
            const stage = item.stage || 'evolution';
            const targetCandidates = item.targets?.flatMap(target => target.status === 'awaiting_confirmation' && target.candidateId
              ? [target.candidateId] : []) || [];
            const candidates = [...new Set([...(item.candidateIds || []), ...targetCandidates])];
            const skills = [...new Set(item.targets?.flatMap(target => target.skillId ? [target.skillId] : []))];
            return (
              <li key={`${item.at}:${index}`} data-cognition-nightly-item={item.outcome}>
                <div className="cognition-workspace-row-copy">
                  <h4>{item.title}</h4>
                  <p>
                    <span className="cognition-status-pill" data-state={item.outcome === 'failed' ? 'failed' : item.outcome === 'blocked' ? 'paused' : 'idle'}>
                      {nightlyOutcomeLabel(t, item)}
                    </span>
                    {' · '}{t(`cognition.nightly_stage_${stage}`, stage)}
                  </p>
                  {item.reasons.length > 0 && (
                    <p className="cognition-workspace-note">
                      {[...new Set(item.reasons.map(reason => nightlyReasonLabel(t, reason)))].join(' · ')}
                    </p>
                  )}
                </div>
                <div className="plugin-header-actions">
                  {candidates.length > 0 && (
                    <SharedButton role="ghost" className="text-button"
                      label={t('cognition.nightly_go_candidate', '去确认')}
                      attrs={{ 'data-cognition-nightly-candidate': candidates[0] }}
                      onClick={() => openApproval(candidates[0])} />
                  )}
                  {item.findingKey && (
                    <SharedButton role="ghost" className="text-button"
                      label={t('cognition.nightly_go_finding', '查看发现')} onClick={() => openApproval()} />
                  )}
                  {skills.map(skillId => (
                    <SharedButton key={skillId} role="ghost" className="text-button"
                      label={t('cognition.nightly_go_skill', '查看技能')} onClick={() => openSkill(skillId)} />
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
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

function ObservabilityDiagnostics({
  t,
  accountGeneration,
  summary,
  stale,
  onOpenChange,
  onLoaded,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  summary: ObservabilitySummary | null;
  stale: boolean;
  onOpenChange: (open: boolean) => void;
  onLoaded: (next: ObservabilitySummary | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const mounted = useRef(true);
  const token = useRef(0);

  const load = useCallback(async () => {
    const req = ++token.current;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && token.current === req && account === accountGeneration.current;
    setLoading(true);
    try {
      const next = await readCognitionObservabilitySummary();
      if (isCurrent()) {
        onLoaded(next);
        setLoading(false);
      }
    } catch {
      if (isCurrent()) setLoading(false);
    }
  }, [accountGeneration, onLoaded]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const s = summary;
  const ont = s?.writeStability.ontologyMd;
  const eaProps = s?.evolutionApproval.proposals;
  const eaRevs = s?.evolutionApproval.reviews;

  return (
    <details
      className="cognition-control-diagnostics"
      data-cognition-observability
      open={open}
      onToggle={event => {
        const nextOpen = event.currentTarget.open;
        setOpen(nextOpen);
        onOpenChange(nextOpen);
        if (nextOpen && (!s || stale) && !loading) void load();
      }}
    >
      <summary>
        <span>{t('cognition.obs_fold_title', '高级诊断与运行观测')}</span>
        <span className="cognition-workspace-note">
          {t('cognition.obs_fold_hint', '包含检索采纳、写入稳定性、观察期回滚与耗时等底层指标')}
        </span>
      </summary>

      <div className="cognition-control-diagnostics-body">
        <div className="cognition-workspace-heading">
          <span className="cognition-workspace-note">
            {s?.asOf ? t('cognition.obs_updated_at', '更新于 {time}', { time: dateLabel(s.asOf) }) : ''}
          </span>
          <SharedButton role="ghost" className="text-button" icon="refresh"
            label={t('common.refresh', '刷新')} disabled={loading}
            onClick={() => void load()} attrs={{ 'data-cognition-obs-refresh': '' }} />
        </div>

        {loading && !s && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
        {!loading && !s && (
          <p className="cognition-workspace-note">
            {t('cognition.obs_unavailable', '当前暂无运行观测样本；完成任务执行或夜间整理后，这里会汇总只读指标。')}
          </p>
        )}

        {s && (
          <div className="cognition-obs-grid">
            <div className="cognition-obs-box">
              <h4>{t('cognition.obs_retrieval', '检索与采纳')}</h4>
              <dl className="cognition-obs-kv">
                <div><dt>{t('cognition.obs_exposure', '常驻曝光')}</dt><dd>{fmtNum(s.retrieval.standingExposureCount)}</dd></div>
                <div><dt>{t('cognition.obs_read_receipts', '读回执 / 记录')}</dt><dd>{`${fmtNum(s.retrieval.readReceiptCount)} / ${fmtNum(s.retrieval.readRecordCount)}`}</dd></div>
                <div><dt>{t('cognition.obs_adoption_rate', '采纳引用率')}</dt><dd>{fmtRate(s.retrieval.adoptionRate)}</dd></div>
                <div><dt>{t('cognition.obs_empty_queries', '空检索')}</dt><dd>{fmtNum(s.retrieval.emptyResultCount)}</dd></div>
              </dl>
            </div>
            <div className="cognition-obs-box">
              <h4>{t('cognition.obs_write_stability', '写入稳定性')}</h4>
              <dl className="cognition-obs-kv">
                <div><dt>{t('cognition.obs_ont_versions', '本体快照 / 回退')}</dt><dd>{`${fmtNum(ont?.totalVersions)} / ${fmtNum(ont?.rollbackCount)}`}</dd></div>
                <div><dt>{t('cognition.obs_ont_proposals', '扫描提案 (过/代/拒)')}</dt><dd>{`${fmtNum(ont?.proposalOutcomes.applied)} / ${fmtNum(ont?.proposalOutcomes.superseded)} / ${fmtNum(ont?.proposalOutcomes.rejected)}`}</dd></div>
                <div><dt>{t('cognition.obs_skill_targets', '技能演进 (生效/待审/回退)')}</dt><dd>{`${fmtNum(s.writeStability.skills.evolutionTargets.applied)} / ${fmtNum(s.writeStability.skills.evolutionTargets.awaitingConfirmation)} / ${fmtNum(s.writeStability.skills.evolutionTargets.rolledBack)}`}</dd></div>
                <div><dt>{t('cognition.obs_direct_conflicts', '直写冲突 / 门禁拦截')}</dt><dd>{`${fmtNum(ont?.directWriteConflicts)} / ${fmtNum(ont?.gateBlocks)}`}</dd></div>
              </dl>
            </div>
            <div className="cognition-obs-box">
              <h4>{t('cognition.obs_evolution_approval', '演进审批与复盘')}</h4>
              <dl className="cognition-obs-kv">
                <div><dt>{t('cognition.obs_proposal_dist', '提案 (待审/过/拒/代)')}</dt><dd>{`${fmtNum(eaProps?.pendingReview)} / ${fmtNum(eaProps?.applied)} / ${fmtNum(eaProps?.rejected)} / ${fmtNum(eaProps?.superseded)}`}</dd></div>
                <div><dt>{t('cognition.obs_approval_rate', '批准率')}</dt><dd>{fmtRate(eaProps?.approvalRate)}</dd></div>
                <div><dt>{t('cognition.obs_reviews_total', '复盘 (已确认/待定)')}</dt><dd>{`${fmtNum(eaRevs?.confirmed)} / ${fmtNum(eaRevs?.pending)}`}</dd></div>
                <div><dt>{t('cognition.obs_labeled_approvals', '已标注审批样本')}</dt><dd>{fmtNum(eaProps?.labeledApprovalCount ?? eaRevs?.labeledApprovalCount)}</dd></div>
              </dl>
            </div>
            <div className="cognition-obs-box">
              <h4>{t('cognition.obs_regression_safety', '观察期安全')}</h4>
              <dl className="cognition-obs-kv">
                <div><dt>{t('cognition.obs_observed_total', '观察卡总数')}</dt><dd>{fmtNum(s.regressionSafety.observedTotal)}</dd></div>
                <div><dt>{t('cognition.obs_watching_healthy', '观察中 / 健康')}</dt><dd>{`${fmtNum(s.regressionSafety.watching)} / ${fmtNum(s.regressionSafety.healthy)}`}</dd></div>
                <div><dt>{t('cognition.obs_rolled_back', '已回滚 / 受阻')}</dt><dd>{`${fmtNum(s.regressionSafety.rolledBack)} / ${fmtNum(s.regressionSafety.rollbackBlocked)}`}</dd></div>
                <div><dt>{t('cognition.obs_rollback_rate', '回滚率')}</dt><dd>{fmtRate(s.regressionSafety.rollbackRate)}</dd></div>
              </dl>
            </div>
            <div className="cognition-obs-box">
              <h4>{t('cognition.obs_latency_cost', '耗时与运行')}</h4>
              <dl className="cognition-obs-kv">
                <div><dt>{t('cognition.obs_turns', '运行轮次 / 失败')}</dt><dd>{`${fmtNum(s.latencyAndCost.turnCount)} / ${fmtNum(s.latencyAndCost.failedTurns)}`}</dd></div>
                <div><dt>{t('cognition.obs_p95', '耗时 P95 (样本)')}</dt><dd>{`${fmtMs(s.latencyAndCost.durationP95Ms)} (${fmtNum(s.latencyAndCost.durationSampleCount)})`}</dd></div>
                <div><dt>{t('cognition.obs_tools', '工具重试 / 失败')}</dt><dd>{`${fmtNum(s.latencyAndCost.toolRetryCount)} / ${fmtNum(s.latencyAndCost.toolFailureCount)}`}</dd></div>
                <div><dt>{t('cognition.obs_episodes', '复盘 / 需求样本')}</dt><dd>{`${fmtNum(s.latencyAndCost.episodeCount)} / ${fmtNum(s.latencyAndCost.requirementCount)}`}</dd></div>
              </dl>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

export function CognitionControlCenter({
  t,
  accountGeneration,
  openApproval,
  openSkill,
  initialSubTab = 'nightly',
  subTabSeq = 0,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
  initialSubTab?: SubTab;
  subTabSeq?: number;
  onPendingCountChange?: (count: number) => void;
  onOpenReviews?: () => void;
}) {
  const { state, reload, mounted } = useControlRead(accountGeneration, readNightlyStatus);
  const { busy, error, clearError, write } = useControlWrite(accountGeneration, mounted);
  const [subTab, setSubTab] = useState<SubTab>(initialSubTab);
  const [enable, setEnable] = useState(false);
  const [history, setHistory] = useState<string>();
  const [historyFilter, setHistoryFilter] = useState('focus');
  const [obsSummary, setObsSummary] = useState<ObservabilitySummary | null>(null);
  const [obsStale, setObsStale] = useState(false);
  const obsOpenRef = useRef(false);
  const obsTokenRef = useRef(0);
  const [startInput, setStartInput] = useState('02:00');
  const [endInput, setEndInput] = useState('06:00');
  const [windowError, setWindowError] = useState('');

  const value = state.phase === 'ready' ? state.value : undefined;
  const selectedRun = history ?? value?.lastRun?.runId;

  const refreshObs = useCallback(async () => {
    const req = ++obsTokenRef.current;
    const account = accountGeneration.current;
    try {
      const summary = await readCognitionObservabilitySummary();
      if (mounted.current && obsTokenRef.current === req && account === accountGeneration.current) {
        setObsSummary(summary);
        setObsStale(false);
      }
    } catch {
      // Keep the last readable observability snapshot on transient read failure.
    }
  }, [accountGeneration, mounted]);

  useEffect(() => {
    if (subTabSeq > 0) setSubTab(initialSubTab);
  }, [initialSubTab, subTabSeq]);

  useEffect(() => {
    if (value?.settings) {
      setStartInput(value.settings.nightlyStart);
      setEndInput(value.settings.nightlyEnd);
    }
  }, [value?.settings]);

  useEffect(() => {
    void refreshObs();
    return () => { obsTokenRef.current += 1; };
  }, [refreshObs]);

  useEffect(() => {
    let obsTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      if (event.collection === 'evolution-nightly' || event.collection === 'capture-settings') void reload(true);
      if (obsOpenRef.current) {
        if (obsTimer) clearTimeout(obsTimer);
        obsTimer = setTimeout(() => void refreshObs(), 260);
      } else {
        setObsStale(true);
      }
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

  let runtimeText: ReactNode;
  if (value) {
    const { runtime, window: windowStatus } = value;
    runtimeText = runtime.running
      ? runtime.stopRequested ? t('cognition.nightly_stopping', '正在停止…')
        : t(`cognition.nightly_phase_${runtime.phase || ''}`, t('cognition.nightly_running', '运行中'))
      : windowStatus.state === 'paused' ? t('cognition.nightly_paused', '已暂停')
        : t(`cognition.nightly_state_${windowStatus.state}`, windowStatus.state);
  }

  const latestFailedRun = value?.recentRuns.find(r => r.failed > 0) ?? (value?.lastRun?.failed ? value.lastRun : undefined);

  return (
    <section className="recall-kstar cognition-workspace-view cognition-control-page">
      {state.phase === 'loading' && <p className="state-row" role="status">{t('cognition.nightly_loading', '正在读取运行记录…')}</p>}
      {state.phase === 'failed' && <p className="plugin-install-error" role="alert">{state.error}</p>}
      {error && !enable && <p className="plugin-install-error" role="alert">{error}</p>}

      {value && (
        <>
          {/* 1. 顶部紧凑控制条 */}
          <section className="cognition-control-bar" data-cognition-nightly-window={value.settings.nightlyStart}>
            <div className="cognition-control-main">
              <div className="cognition-control-title-row">
                <h3>{t('cognition.nightly_title', '夜间整理')}</h3>
                <span className="cognition-status-pill" data-state={value.runtime.running ? 'running' : value.window.state}>
                  {runtimeText}
                </span>
                {value.runtime.running && value.runtime.total > 0 && (
                  <span className="cognition-workspace-note">{`${value.runtime.done}/${value.runtime.total}`}</span>
                )}
                {value.runtime.running && value.runtime.currentTitle && (
                  <span className="cognition-workspace-note">{value.runtime.currentTitle}</span>
                )}
              </div>
              <p className="cognition-workspace-note">
                {t('cognition.nightly_hint', '每晚在指定时间窗口自动查看近期对话，对照已有本体与技能，生成待审批提案。')}
              </p>

              <div className="cognition-control-settings-row">
                <label className="cognition-workspace-switch">
                  <input
                    type="checkbox"
                    checked={value.settings.enabled}
                    disabled={busy}
                    onChange={event => event.currentTarget.checked ? setEnable(true) : void updateSettings({ enabled: false })}
                  />
                  {t('cognition.nightly_switch', '允许自动运行')}
                </label>

                <form className="cognition-window-inline" onSubmit={submitWindow}>
                  <span className="cognition-workspace-note">{t('cognition.settings_window_inline', '每日窗口')}</span>
                  <input type="time" value={startInput} onChange={e => setStartInput(e.currentTarget.value)}
                    aria-label={t('cognition.settings_window_start', '开始时间')} required data-cognition-window-start />
                  <span className="cognition-workspace-note">–</span>
                  <input type="time" value={endInput} onChange={e => setEndInput(e.currentTarget.value)}
                    aria-label={t('cognition.settings_window_end', '结束时间')} required data-cognition-window-end />
                  <button type="submit" className="secondary-button" disabled={busy || !dirtyWindow} data-cognition-window-save>
                    {t('cognition.settings_window_save', '保存')}
                  </button>
                </form>

                {value.window.nextRunAt && (
                  <span className="cognition-workspace-note">
                    {t('cognition.settings_window_next', '下次运行：{time}', { time: dateLabel(value.window.nextRunAt) })}
                  </span>
                )}
              </div>
              {windowError && <p className="plugin-install-error" role="alert">{windowError}</p>}
            </div>

            <div className="cognition-control-actions">
              <button
                type="button"
                className={value.runtime.running ? 'secondary-button' : 'primary-button'}
                disabled={busy || (value.runtime.running && value.runtime.stopRequested)}
                onClick={() => void execute(value.runtime.running)}
              >
                {value.runtime.running ? t('cognition.nightly_stop', '停止本次') : t('cognition.nightly_run_now', '立即运行')}
              </button>
              <button
                type="button"
                className="icon-button"
                disabled={busy}
                onClick={() => void reload(true)}
                title={t('common.refresh', '刷新')}
                aria-label={t('common.refresh', '刷新')}
              >
                <Icon name="refresh" />
              </button>
            </div>
          </section>

          {latestFailedRun && (
            <div className="cognition-control-alert" role="status">
              <span>
                {t('cognition.control_failure_banner', '最近一轮整理存在 {n} 项失败，可展开明细排查原因。', {
                  n: String(latestFailedRun.failed),
                })}
              </span>
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setSubTab('nightly');
                  setHistory(latestFailedRun.runId);
                  setHistoryFilter('failed');
                }}
              >
                {t('cognition.control_locate_failure', '查看失败项')}
              </button>
            </div>
          )}

          {/* 2. 中层记录区：整理历史 / 任务复盘历史 */}
          <section className="cognition-workspace-block">
            <div className="cognition-control-subnav">
              <div className="cognition-control-tabs" role="tablist" aria-label={t('cognition.control_records_tabs', '运行记录视图')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'nightly'}
                  data-cognition-control-tab="nightly"
                  className={`cognition-skills-subtab${subTab === 'nightly' ? ' is-active' : ''}`}
                  onClick={() => setSubTab('nightly')}
                >
                  {t('cognition.nightly_history', '整理历史')}
                  {value.recentRuns.length > 0 && <span className="cognition-count-badge">{value.recentRuns.length}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'reviews'}
                  data-cognition-control-tab="reviews"
                  className={`cognition-skills-subtab${subTab === 'reviews' ? ' is-active' : ''}`}
                  onClick={() => setSubTab('reviews')}
                >
                  {t('cognition.control_reviews_history', '任务复盘历史')}
                  {obsSummary?.latencyAndCost.episodeCount !== undefined && (
                    <span className="cognition-count-badge">{obsSummary.latencyAndCost.episodeCount}</span>
                  )}
                </button>
              </div>
            </div>

            {subTab === 'nightly' ? (
              <>
                {!value.recentRuns.length && (
                  <div className="section-empty">
                    <h4>{t('cognition.nightly_empty_title', '还没有运行记录')}</h4>
                    <p>{t('cognition.nightly_empty_hint', '首次运行后，这里会列出每轮整理的结果和原因。')}</p>
                  </div>
                )}
                <ul className="cognition-workspace-list cognition-control-run-list">
                  {value.recentRuns.map(row => {
                    const expanded = selectedRun === row.runId;
                    const counts = (value.lastRun?.runId === row.runId && value.lastRun.counts) || row.counts;
                    const rowState = localizedHistoryState(row);
                    return (
                      <li key={row.runId} className={`cognition-control-run-item${expanded ? ' is-expanded' : ''}`}>
                        <div className="cognition-control-run-row">
                          <div className="cognition-workspace-row-copy">
                            <div className="cognition-control-run-head">
                              <h4><time dateTime={row.startedAt}>{dateLabel(row.startedAt)}</time></h4>
                              <span className="cognition-status-pill" data-state={rowState}>
                                {t(`cognition.nightly_state_${rowState}`, rowState)}
                              </span>
                              <span className="cognition-pill">
                                {t(`cognition.nightly_trigger_${row.trigger === 'nightly' ? 'auto' : row.trigger}`, row.trigger)}
                              </span>
                            </div>
                            <p className="cognition-workspace-note">{runSummaryText(t, row, counts)}</p>
                          </div>
                          {row.runId && (
                            <SharedButton
                              role="secondary"
                              className={`secondary-button cognition-control-run-toggle${expanded ? ' is-open' : ''}`}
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
                            t={t}
                            accountGeneration={accountGeneration}
                            initialFilter={historyFilter}
                            openApproval={openApproval}
                            openSkill={openSkill}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <KstarReviewsPanel t={t} accountGeneration={accountGeneration} />
            )}
          </section>

          {/* 3. 底部默认折叠的 20 项底层运行观测 */}
          <ObservabilityDiagnostics
            t={t}
            accountGeneration={accountGeneration}
            summary={obsSummary}
            stale={obsStale}
            onOpenChange={nextOpen => { obsOpenRef.current = nextOpen; }}
            onLoaded={next => {
              setObsSummary(next);
              setObsStale(false);
            }}
          />
        </>
      )}

      {enable && (
        <ContactsDialog
          title={t('cognition.nightly_switch', '允许自动运行')}
          description={t('cognition.nightly_enable_confirm', '开启自动运行会使用模型额度。')}
          initialFocus="[data-cognition-nightly-cancel]"
          onClose={() => { if (!busy) { setEnable(false); clearError(); } }}
          footer={<>
            <button type="button" className="secondary-button" disabled={busy} data-cognition-nightly-cancel
              onClick={() => { setEnable(false); clearError(); }}>{t('common.cancel', '取消')}</button>
            <button type="button" className="primary-button" disabled={busy}
              onClick={() => void updateSettings({ enabled: true })}>{t('common.confirm', '确认')}</button>
          </>}
        >
          {error && <p className="plugin-install-error" role="alert">{error}</p>}
        </ContactsDialog>
      )}
    </section>
  );
}
