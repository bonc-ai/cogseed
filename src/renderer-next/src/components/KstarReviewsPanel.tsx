import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  confirmKstarReview,
  listKstarEpisodes,
  readKstarEpisode,
  readKstarReviewState,
  readKstarTrace,
  type KstarEpisodeDetail,
  type KstarEpisodeReview,
  type KstarEpisodeRow,
  type KstarReviewState,
  type KstarTrace,
  type KstarVerdict,
} from '../api/kstar';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
type ReviewFilter = 'all' | 'pending' | 'confirmed';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : value;
}

function verdictLabel(t: T, verdict: KstarVerdict): string {
  if (verdict === 'met') return t('rendererNext.kstar.verdictMet', '符合预期');
  if (verdict === 'partial') return t('rendererNext.kstar.verdictPartial', '部分符合');
  if (verdict === 'not_met') return t('rendererNext.kstar.verdictNotMet', '未达预期');
  return t('rendererNext.kstar.verdictSkip', '跳过确认');
}

function outcomeLabel(t: T, outcome: string) {
  const labels: Record<string, string> = {
    better_than_expected: 'better',
    met_expected: 'met',
    worse_than_expected: 'worse',
    unclear: 'unclear',
  };
  const label = Object.hasOwn(labels, outcome) ? labels[outcome] : undefined;
  return label ? t(`cognition.review_outcome_${label}`) : outcome;
}

function reviewLabel(t: T, review: KstarReviewState | undefined, error: string): string {
  if (error) return t('rendererNext.kstar.reviewUnavailable', '审阅状态不可用');
  if (review === undefined) return t('rendererNext.kstar.reviewLoading', '正在读取审阅状态…');
  if (review === null) return t('rendererNext.kstar.noReview', '无审阅记录');
  if (!review.reviewState) return t('rendererNext.kstar.reviewRecorded', '已记录');
  return t(`rendererNext.kstar.reviewState.${review.reviewState}`, review.reviewState);
}

function rowReviewStateLabel(t: T, row: KstarEpisodeRow): string {
  if (row.canConfirm) return t('rendererNext.kstar.reviewState.needs_confirmation', '待确认');
  if (row.reviewState === 'confirmed') return t('rendererNext.kstar.reviewState.confirmed', '已确认');
  if (row.reviewState === 'inferred') return t('rendererNext.kstar.reviewState.inferred', '自动推断');
  if (row.reviewState === 'unknown') return t('rendererNext.kstar.reviewState.unknown', '已跳过');
  return '';
}

function episodeStatusLabel(t: T, status?: string): string {
  if (status === 'completed') return t('rendererNext.kstar.statusCompleted', '已完成');
  if (status === 'failed') return t('rendererNext.kstar.statusFailed', '失败');
  if (status === 'running') return t('rendererNext.kstar.statusRunning', '进行中');
  if (status === 'cancelled') return t('rendererNext.kstar.statusCancelled', '已取消');
  return status || t('rendererNext.kstar.statusUnknown', '未知');
}

function episodeSummaryPreview(summary?: string): { text: string; hasToolMarkup: boolean } {
  if (!summary) return { text: '', hasToolMarkup: false };
  const hasToolMarkup = /<\s*[|｜]+\s*DSML/i.test(summary);
  const text = summary
    .replace(/<\s*[|｜]+\s*DSML[\s\S]*$/i, '')
    .replace(/^(?:commander|assistant|system|user)\s*:\s*/i, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, hasToolMarkup };
}

export function KstarReviewsPanel({ t, accountGeneration }: {
  t: T;
  accountGeneration: { current: number };
  onOpenAssets?: () => void;
}) {
  const [episodes, setEpisodes] = useState<KstarEpisodeRow[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [episode, setEpisode] = useState<KstarEpisodeDetail | null>(null);
  const [review, setReview] = useState<KstarEpisodeReview>(null);
  const [reviewState, setReviewState] = useState<KstarReviewState>();
  const [reviewError, setReviewError] = useState('');
  const [trace, setTrace] = useState<KstarTrace | null>(null);
  const [traceError, setTraceError] = useState('');
  const [decision, setDecision] = useState<{ verdict: KstarVerdict; revision: string } | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewActionError, setReviewActionError] = useState('');
  const [reviewReceipt, setReviewReceipt] = useState('');
  const [detailState, setDetailState] = useState<LoadState>('loading');
  const [detailError, setDetailError] = useState('');
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const reviewRequest = useRef(0);
  const reviewLock = useRef(false);
  const mounted = useRef(true);
  const entryButton = useRef<HTMLButtonElement | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const loadList = useCallback(async () => {
    const request = ++listRequest.current;
    const account = accountGeneration.current;
    setState('loading');
    setError('');
    try {
      const result = await listKstarEpisodes(80);
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setEpisodes(result.episodes);
      setState('ready');
      setSelectedId((current) => current && result.episodes.some((row) => row.id === current) ? current : null);
    } catch (cause) {
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setEpisodes([]);
      setError(errorText(cause));
      setState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void loadList();
    return () => { mounted.current = false; listRequest.current += 1; detailRequest.current += 1; };
  }, [loadList]);

  const loadTrace = useCallback(async (ref: NonNullable<KstarEpisodeDetail['traceRef']>, request: number, account: number) => {
    const current = () => mounted.current && request === detailRequest.current && account === accountGeneration.current;
    setTraceError('');
    try {
      const result = await readKstarTrace(ref);
      if (current()) setTrace(result);
    } catch (cause) {
      if (current()) setTraceError(errorText(cause));
    }
  }, [accountGeneration]);

  const selectEpisode = useCallback(async (episodeId: string) => {
    const request = ++detailRequest.current;
    const account = accountGeneration.current;
    setSelectedId(episodeId);
    setEpisode(null);
    setReview(null);
    setReviewState(undefined);
    setReviewError('');
    setTrace(null);
    setTraceError('');
    setDecision(null);
    setDecisionReason('');
    setReviewActionError('');
    setReviewReceipt('');
    reviewRequest.current += 1;
    setDetailState('loading');
    setDetailError('');
    try {
      const result = await readKstarEpisode(episodeId);
      if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
      if (result.episode.id !== episodeId) throw new Error('KSTAR episode ID mismatch');
      setEpisode(result.episode);
      setReview(result.review);
      setDetailState('ready');
      if (result.episode.traceRef) void loadTrace(result.episode.traceRef, request, account);
      try {
        const reviewResult = await readKstarReviewState(episodeId);
        if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
        setReviewState(reviewResult.review);
      } catch (cause) {
        if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
        setReviewError(errorText(cause));
      }
    } catch (cause) {
      if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
      setEpisode(null);
      setDetailError(errorText(cause));
      setDetailState('error');
    }
  }, [accountGeneration, loadTrace]);

  useEffect(() => {
    if (selectedId && state === 'ready' && !episodes.some((row) => row.id === selectedId)) {
      setSelectedId(null);
      setEpisode(null);
    }
  }, [episodes, selectedId, state]);

  useLayoutEffect(() => {
    if (selectedId && backButton.current?.getClientRects().length) backButton.current.focus();
    if (!selectedId) entryButton.current?.focus();
  }, [selectedId]);

  const openDecision = (verdict: KstarVerdict) => {
    if (!reviewState?.canConfirm || !reviewState.revision) return;
    setDecision({ verdict, revision: reviewState.revision });
    setDecisionReason('');
    setReviewActionError('');
    setReviewReceipt('');
  };

  const submitDecision = async () => {
    const episodeId = selectedIdRef.current;
    if (!episodeId || !decision || reviewLock.current) return;
    const { verdict, revision } = decision;
    const account = accountGeneration.current;
    const request = ++reviewRequest.current;
    const isCurrent = () => mounted.current && request === reviewRequest.current
      && account === accountGeneration.current && selectedIdRef.current === episodeId;
    reviewLock.current = true;
    setReviewBusy(true);
    setReviewActionError('');
    setReviewReceipt('');
    try {
      const receipt = await confirmKstarReview(episodeId, verdict, revision, decisionReason.trim());
      if (!isCurrent()) return;
      const latest = await readKstarReviewState(episodeId);
      if (!isCurrent()) return;
      setReviewState(latest.review);
      setDecision(null);
      const expected = verdict === 'skip' ? 'unknown' : 'confirmed';
      if (latest.review?.reviewState !== expected || latest.review.revision !== receipt.revision) {
        setReviewActionError(t('rendererNext.kstar.reviewStateMismatch', '已收到写入回执，当前审阅状态与决定不一致。'));
        return;
      }
      setReviewReceipt(t('rendererNext.kstar.reviewReceipt', '已记录：{verdict} · 原审阅状态 {state}', {
        verdict: verdictLabel(t, verdict), state: reviewLabel(t, latest.review, ''),
      }));
    } catch (cause) {
      if (!isCurrent()) return;
      setDecision(null);
      setReviewState(undefined);
      const code = (cause as { code?: string } | undefined)?.code;
      setReviewActionError(code === 'E_KSTAR_REVIEW_CHANGED'
        ? t('rendererNext.kstar.reviewStale', '审阅已更新，请核对最新内容后重新决定。')
        : errorText(cause));
      try {
        const latest = await readKstarReviewState(episodeId);
        if (isCurrent()) setReviewState(latest.review);
      } catch (readError) {
        if (isCurrent()) setReviewError(errorText(readError));
      }
    } finally {
      reviewLock.current = false;
      if (mounted.current && account === accountGeneration.current) setReviewBusy(false);
    }
  };

  const query = search.trim().toLocaleLowerCase();
  const visibleEpisodes = useMemo(() => episodes.filter(row => {
    if (filter === 'pending' && !row.canConfirm) return false;
    if (filter === 'confirmed' && row.reviewState !== 'confirmed') return false;
    if (!query) return true;
    return [row.goal, row.summary, row.id].some(val => String(val || '').toLocaleLowerCase().includes(query));
  }), [episodes, filter, query]);

  const displayReview = reviewState?.revision ? reviewState : review;
  const { expectedResult, actualResult } = displayReview ?? {};

  return (
    <div className="kstar-reviews-panel" data-kstar aria-label={t('rendererNext.kstar.title', '任务复盘历史')}>
      <div className="kstar-reviews-bar">
        <div className="kstar-reviews-filters">
          <input
            type="search"
            className="cognition-workspace-search"
            value={search}
            aria-label={t('cognition.kstar_search_ph', '搜索任务目标或复盘摘要…')}
            placeholder={t('cognition.kstar_search_ph', '搜索任务目标或复盘摘要…')}
            onChange={event => setSearch(event.currentTarget.value)}
          />
          <div className="cognition-control-pills" role="group" aria-label={t('cognition.kstar_filter_aria', '按审阅状态筛选')}>
            {([
              ['all', t('cognition.approval_filter_all', '全部')],
              ['pending', t('rendererNext.kstar.reviewState.needs_confirmation', '待确认')],
              ['confirmed', t('rendererNext.kstar.reviewState.confirmed', '已确认')],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`cognition-growth-filter-pill${filter === key ? ' is-active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="icon-button" data-kstar-refresh aria-label={t('rendererNext.refreshKstarReviews', '刷新 KSTAR 复盘')}
          title={t('rendererNext.refreshKstarReviews', '刷新 KSTAR 复盘')} onClick={() => void loadList()} disabled={state === 'loading'}>
          <Icon name="refresh" />
        </button>
      </div>

      {state === 'loading' && <div className="state-row" role="status" data-kstar-status="loading"><Icon name="loader" />{t('rendererNext.kstar.loading', '正在读取任务复盘…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-kstar-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.kstar.failed', '读取任务复盘失败')}</strong><p>{error}</p></div>
          <button type="button" className="text-button" data-kstar-retry onClick={() => void loadList()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {state === 'ready' && !episodes.length && (
        <div className="empty-thread" data-kstar-status="empty">
          <Icon name="git-branch" />
          <h3>{t('rendererNext.kstar.empty', '还没有任务复盘')}</h3>
        </div>
      )}
      {state === 'ready' && episodes.length > 0 && (
        <div className="recall-kstar-layout" data-kstar-has-selection={Boolean(selectedId)}>
          <nav className="recall-kstar-list" aria-label={t('rendererNext.kstar.list', '任务复盘列表')}>
            {!visibleEpisodes.length && <p className="section-empty">{t('cognition.ontmd_search_empty', '没有找到匹配内容')}</p>}
            {visibleEpisodes.map((row) => {
              const { text: summaryPreview, hasToolMarkup } = episodeSummaryPreview(row.summary);
              const revBadge = rowReviewStateLabel(t, row);
              return (
                <button key={row.id} type="button" className={`recall-kstar-card${selectedId === row.id ? ' is-selected' : ''}`}
                  data-kstar-episode-id={row.id} aria-current={selectedId === row.id ? 'true' : undefined}
                  disabled={reviewBusy} onClick={event => { entryButton.current = event.currentTarget; void selectEpisode(row.id); }}>
                  <strong className="recall-kstar-card-title">{row.goal || t('rendererNext.kstar.untitled', '未命名任务')}</strong>
                  <span className="recall-kstar-card-summary">
                    {summaryPreview || (hasToolMarkup
                      ? t('rendererNext.kstar.toolRunSummary', '工具执行记录，点击右侧查看详情')
                      : t('rendererNext.kstar.noSummary', '暂无结构化摘要'))}
                  </span>
                  <span className="recall-kstar-meta">
                    <span className="cognition-status-pill" data-state={row.status || 'unknown'}>{episodeStatusLabel(t, row.status)}</span>
                    {revBadge && <span className="cognition-pill">{revBadge}</span>}
                    <span>{timeLabel(row.createdAt)}</span>
                  </span>
                </button>
              );
            })}
          </nav>
          <section className="plugin-detail recall-kstar-detail" data-kstar-detail aria-label={t('rendererNext.kstar.detail', '复盘详情')}>
            {selectedId && <button type="button" className="text-button recall-kstar-back" ref={backButton} data-kstar-back
              disabled={reviewBusy} onClick={() => { detailRequest.current += 1; reviewRequest.current += 1; setDecision(null); setSelectedId(null); }}>
              <Icon name="chevron-left" />{t('rendererNext.kstar.backToReviews', '返回复盘列表')}
            </button>}
            {!selectedId && <p className="section-empty">{t('rendererNext.kstar.select', '选择一条复盘查看真实详情。')}</p>}
            {selectedId && detailState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.kstar.detailLoading', '正在读取复盘详情…')}</div>}
            {selectedId && detailState === 'error' && (
              <div className="state-card plugin-error" role="alert" data-kstar-detail-status="error">
                <Icon name="x-circle" />
                <div><strong>{t('rendererNext.kstar.detailFailed', '读取复盘详情失败')}</strong><p>{detailError}</p></div>
                <button type="button" className="text-button" data-kstar-detail-retry onClick={() => void selectEpisode(selectedId)}>{t('rendererNext.retry', '重试')}</button>
              </div>
            )}
            {selectedId && detailState === 'ready' && episode && (
              <>
                <div className="plugin-detail-head">
                  <h3>{episode.goal || t('rendererNext.kstar.untitled', '未命名任务')}</h3>
                  <span className="cognition-status-pill" data-state={episode.status || 'unknown'}>{episodeStatusLabel(t, episode.status)}</span>
                </div>
                <p className="cognition-workspace-note">
                  {[timeLabel(episode.at), `${t('rendererNext.kstar.review', '审阅状态')}：${reviewLabel(t, reviewState, reviewError)}`].filter(Boolean).join(' · ')}
                </p>

                {(expectedResult || actualResult) && (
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
                )}

                <dl className="plugin-facts">
                  <dt>{t('rendererNext.kstar.conclusion', '交付结论')}</dt><dd className="recall-kstar-text">{episode.finalText || t('rendererNext.kstar.noConclusion', '暂无结论')}</dd>
                  <dt>{t('rendererNext.kstar.review', '审阅状态')}</dt><dd data-kstar-review-state aria-live="polite">{reviewLabel(t, reviewState, reviewError)}</dd>
                  {displayReview?.outcome && <><dt>{t('rendererNext.kstar.outcome', '复盘结论')}</dt><dd>{outcomeLabel(t, displayReview.outcome)}</dd></>}
                  {displayReview?.attribution && <><dt>{t('rendererNext.kstar.attribution', '归因')}</dt><dd className="recall-kstar-text">{t(`cognition.attribution_${displayReview.attribution}`, displayReview.attribution)}</dd></>}
                  {displayReview?.lesson && <><dt>{t('rendererNext.kstar.lesson', '可复用结论')}</dt><dd className="recall-kstar-text">{displayReview.lesson}</dd></>}
                  {reviewError && <><dt>{t('rendererNext.kstar.reviewError', '审阅状态错误')}</dt><dd>{reviewError}</dd></>}
                </dl>

                <section className="kstar-review-panel" data-kstar-review-panel aria-live="polite">
                  <div className="kstar-review-head">
                    <h4>{t('rendererNext.kstar.reviewDecision', '审阅决定')}</h4>
                    <span className="kstar-review-current">{reviewLabel(t, reviewState, reviewError)}</span>
                  </div>
                  {!reviewError && reviewState?.canConfirm && reviewState.revision ? (
                    <>
                      <p className="thread-subtitle">{t('rendererNext.kstar.reviewHint', '提交时会核对当前审阅内容，避免覆盖其他决定。')}</p>
                      <div className="kstar-review-buttons">
                        <button type="button" className="primary-button" data-kstar-verdict="met" disabled={reviewBusy}
                          onClick={() => openDecision('met')}>{t('rendererNext.kstar.verdictMet', '符合预期')}</button>
                        <button type="button" className="secondary-button" data-kstar-verdict="partial" disabled={reviewBusy}
                          onClick={() => openDecision('partial')}>{t('rendererNext.kstar.verdictPartial', '部分符合')}</button>
                        <button type="button" className="secondary-button" data-kstar-verdict="not_met" disabled={reviewBusy}
                          onClick={() => openDecision('not_met')}>{t('rendererNext.kstar.verdictNotMet', '未达预期')}</button>
                        <button type="button" className="text-button" data-kstar-verdict="skip" disabled={reviewBusy}
                          onClick={() => openDecision('skip')}>{t('rendererNext.kstar.verdictSkip', '跳过确认')}</button>
                      </div>
                    </>
                  ) : reviewState === undefined && !reviewError ? (
                    <p className="section-empty" data-kstar-review-readonly="loading">{t('rendererNext.kstar.reviewLoading', '正在读取审阅状态…')}</p>
                  ) : reviewState === null ? (
                    <p className="section-empty" data-kstar-review-readonly="missing">{t('rendererNext.kstar.reviewMissing', '该复盘没有可写审阅记录。')}</p>
                  ) : reviewError ? (
                    <p className="plugin-install-error" role="alert" data-kstar-review-readonly="error">{t('rendererNext.kstar.reviewReadFailed', '审阅状态读取失败；不提供写入动作。')} <button type="button" className="text-button" onClick={() => void selectEpisode(selectedId)}>{t('rendererNext.retry', '重试')}</button></p>
                  ) : (
                    <p className="section-empty" data-kstar-review-readonly="terminal">{t('rendererNext.kstar.reviewReadOnly', '该审阅当前只读。')}</p>
                  )}
                  {reviewActionError && <p className="plugin-install-error" role="alert" data-kstar-review-error>{reviewActionError}</p>}
                  {reviewReceipt && <p className="task-continuation-ok" role="status" data-kstar-review-receipt>{reviewReceipt}</p>}
                </section>

                <details className="cognition-review-trace-fold" open={Boolean(traceError) || undefined} data-kstar-trace>
                  <summary>{t('cognition.review_trace_fold', '技术溯源（会话与轨迹）')}</summary>
                  <dl className="plugin-facts">
                    <dt>{t('rendererNext.kstar.session', '会话')}</dt><dd>{episode.sessionId || '—'}</dd>
                    {displayReview?.confidence !== undefined && <><dt>{t('rendererNext.kstar.confidence', '置信度')}</dt><dd>{displayReview.confidence}</dd></>}
                  </dl>
                  {traceError && episode.traceRef && <div className="plugin-install-error" role="alert" data-kstar-trace-status="error">
                    <p>{t('rendererNext.kstar.traceFailed', '来源链读取失败')} · {traceError}</p>
                    <SharedButton role="ghost" className="text-button" label={t('rendererNext.retry', '重试')}
                      attrs={{ 'data-kstar-trace-retry': true }}
                      onClick={() => { if (episode.traceRef) void loadTrace(episode.traceRef, detailRequest.current, accountGeneration.current); }} />
                  </div>}
                  {!traceError && !trace && episode.traceRef && <p className="section-empty">{t('rendererNext.kstar.traceLoading', '正在读取来源链…')}</p>}
                  {!episode.traceRef && <p className="section-empty" data-kstar-trace-status="unbound">{t('rendererNext.kstar.traceUnbound', '原记录没有可定位的任务或会话。')}</p>}
                  {trace && trace.nodes.length === 0 && <p className="section-empty" data-kstar-trace-status="empty">{t('rendererNext.kstar.traceEmpty', '原记录没有可读轨迹。')}</p>}
                  {trace && trace.nodes.length > 0 && <div className="kstar-trace-list">
                    {trace.nodes.slice(0, 10).map((node, index) => (
                      <div className="kstar-trace-row" key={`${node.stage}:${node.primaryId || index}`} data-kstar-trace-stage={node.stage}>
                        <span className="kstar-trace-stage">{node.stage}</span>
                        <span className="kstar-trace-status">{node.status}</span>
                        <span className="kstar-trace-summary">{[node.source, node.primaryId, node.summary].filter(Boolean).join(' · ') || '—'}</span>
                      </div>
                    ))}
                  </div>}
                </details>
              </>
            )}
          </section>
        </div>
      )}

      {decision && (
        <ContactsDialog
          title={t('rendererNext.kstar.decisionTitle', '确认审阅决定')}
          description={t('rendererNext.kstar.decisionDescription', '请核对预期结果和实际结果。')}
          onClose={() => { if (!reviewBusy) { setDecision(null); setReviewActionError(''); } }}
          initialFocus="[data-kstar-decision-cancel]"
          footer={<>
            <button type="button" className="secondary-button" data-kstar-decision-cancel disabled={reviewBusy}
              onClick={() => { if (!reviewBusy) { setDecision(null); setReviewActionError(''); } }}>{t('common.cancel', '取消')}</button>
            <button type="button" className="primary-button" data-kstar-decision-confirm disabled={reviewBusy}
              onClick={() => void submitDecision()}>{reviewBusy ? t('rendererNext.kstar.reviewSubmitting', '正在写入…') : t('rendererNext.kstar.reviewSubmit', '提交决定')}</button>
          </>}>
          <div className="kstar-decision" data-kstar-decision-dialog data-kstar-decision={decision.verdict}>
            <p><strong>{t('rendererNext.kstar.selectedVerdict', '所选处置：')}</strong>{verdictLabel(t, decision.verdict)}</p>
            {expectedResult && <p className="kstar-decision-evidence"><strong>{t('rendererNext.kstar.expected', '预期结果')}</strong> {expectedResult}</p>}
            {actualResult && <p className="kstar-decision-evidence"><strong>{t('rendererNext.kstar.actual', '实际结果')}</strong> {actualResult}</p>}
            {decision.verdict !== 'met' && (
              <>
                <label htmlFor="kstar-decision-reason">{t('rendererNext.kstar.reasonOptional', '说明（可选）')}</label>
                <textarea id="kstar-decision-reason" data-kstar-decision-reason rows={3} value={decisionReason}
                  disabled={reviewBusy} onChange={(event) => setDecisionReason(event.target.value)} />
              </>
            )}
            {reviewActionError && <p className="plugin-install-error" role="alert" data-kstar-decision-error>{reviewActionError}</p>}
          </div>
        </ContactsDialog>
      )}
    </div>
  );
}
