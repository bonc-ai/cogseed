import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  confirmBotKstarEnvelope,
  listBotKstarEnvelopes,
  triggerBotKstarEnvelopeReview,
  type BotKstarEnvelope,
} from '../api/kstar';
import { listAgents } from '../api/agents';
import { listSpaces } from '../api/spaces';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import { SharedSegments } from './SharedPageParts';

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

function outcomeLabel(t: T, outcome: string): string {
  const labels: Record<string, string> = {
    better_than_expected: 'better',
    met_expected: 'met',
    worse_than_expected: 'worse',
    unclear: 'unclear',
  };
  const label = Object.hasOwn(labels, outcome) ? labels[outcome] : undefined;
  return label ? t(`cognition.review_outcome_${label}`, outcome) : outcome;
}

function confirmationLabel(t: T, env: BotKstarEnvelope): string {
  const status = env.userConfirmation?.status;
  if (status === 'pending') return t('rendererNext.kstar.reviewState.needs_confirmation', '待确认');
  if (status === 'met') return t('rendererNext.kstar.verdictMet', '符合预期');
  if (status === 'missed') return t('rendererNext.kstar.verdictNotMet', '未达预期');
  if (status === 'skipped') return t('rendererNext.kstar.reviewState.skipped', '已跳过');
  if (env.review?.status === 'completed') return t('rendererNext.kstar.reviewState.inferred', '自动复盘');
  return '';
}

function envelopeTone(env: BotKstarEnvelope): 'completed' | 'failed' | 'paused' | 'running' | undefined {
  const status = env.userConfirmation?.status;
  if (status === 'met') return 'completed';
  if (status === 'missed') return 'failed';
  if (status === 'pending') return 'paused';
  if (env.terminalVerdict?.verdict === 'met') return 'completed';
  if (env.terminalVerdict?.verdict === 'not_met') return 'failed';
  if (env.terminalVerdict?.verdict === 'partial') return 'paused';
  if (env.phase === 'open' || env.phase === 'executing') return 'running';
  return undefined;
}

export function KstarReviewsPanel({
  t,
  accountGeneration,
  focusConversationId,
  onClearFocusConversation,
}: {
  t: T;
  accountGeneration: { current: number };
  onOpenAssets?: () => void;
  focusConversationId?: string;
  onClearFocusConversation?: () => void;
}) {
  const [envelopes, setEnvelopes] = useState<BotKstarEnvelope[]>([]);
  const [botNames, setBotNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [spaceNames, setSpaceNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [selectedEnvelopeId, setSelectedEnvelopeId] = useState<string | null>(null);
  const [botFilter, setBotFilter] = useState<string>('all');
  const [spaceFilter, setSpaceFilter] = useState<string>('all');
  const [triggerFilter, setTriggerFilter] = useState<'all' | 'interactive' | 'routine' | 'delegated'>('all');
  const [confirmNote, setConfirmNote] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionReceipt, setActionReceipt] = useState('');
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [search, setSearch] = useState('');
  const listRequest = useRef(0);
  const mounted = useRef(true);

  const loadList = useCallback(async (background = false) => {
    const request = ++listRequest.current;
    const account = accountGeneration.current;
    if (!background) setState('loading');
    setError('');
    try {
      const [botEnvelopes, agentList, spaceList] = await Promise.all([
        listBotKstarEnvelopes({ limit: 200 }),
        listAgents().catch(() => []),
        listSpaces().catch(() => []),
      ]);
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      if (agentList?.length) {
        const map = new Map<string, string>();
        for (const a of agentList) {
          if (a.agent_id && a.name) map.set(a.agent_id, a.name);
        }
        setBotNames(map);
      }
      if (spaceList?.length) {
        const map = new Map<string, string>();
        for (const s of spaceList) {
          if (s.space_id && s.name) map.set(s.space_id, s.name);
        }
        setSpaceNames(map);
      }
      setEnvelopes(botEnvelopes);
      setState('ready');
      setSelectedEnvelopeId((current) => current && botEnvelopes.some((row) => row.id === current) ? current : null);
    } catch (cause) {
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      if (!background) {
        setEnvelopes([]);
        setError(errorText(cause));
        setState('error');
      }
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void loadList();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      if (event.collection === 'kstar-envelope') {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { void loadList(true); }, 250);
      }
    });
    return () => {
      mounted.current = false;
      listRequest.current += 1;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [loadList]);

  useEffect(() => {
    if (!focusConversationId || !envelopes.length) return;
    const match = envelopes.find(env => env.conversationId === focusConversationId);
    if (match) setSelectedEnvelopeId(match.id);
  }, [envelopes, focusConversationId]);

  const query = search.trim().toLocaleLowerCase();

  const presentBotIds = useMemo(() => {
    const ids = new Set<string>();
    for (const env of envelopes) {
      if (env.botId) ids.add(env.botId);
    }
    return [...ids].sort();
  }, [envelopes]);

  const presentSpaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const env of envelopes) {
      if (env.spaceId) ids.add(env.spaceId);
    }
    return [...ids].sort();
  }, [envelopes]);

  useEffect(() => {
    if (botFilter !== 'all' && !presentBotIds.includes(botFilter)) setBotFilter('all');
  }, [botFilter, presentBotIds]);

  useEffect(() => {
    if (spaceFilter !== 'all' && !presentSpaceIds.includes(spaceFilter)) setSpaceFilter('all');
  }, [presentSpaceIds, spaceFilter]);

  const baseEnvelopes = useMemo(
    () => (focusConversationId
      ? envelopes.filter(env => env.conversationId === focusConversationId)
      : envelopes),
    [envelopes, focusConversationId],
  );

  const visibleEnvelopes = useMemo(() => baseEnvelopes.filter(env => {
    if (filter === 'pending' && env.userConfirmation?.status !== 'pending') return false;
    if (filter === 'confirmed' && !['met', 'missed'].includes(env.userConfirmation?.status || '')) return false;
    if (botFilter !== 'all' && env.botId !== botFilter) return false;
    if (spaceFilter !== 'all' && env.spaceId !== spaceFilter) return false;
    if (triggerFilter !== 'all' && env.triggerKind !== triggerFilter) return false;
    if (!query) return true;
    const spaceName = env.spaceId ? (spaceNames.get(env.spaceId) || '') : '';
    const botName = env.botId ? (botNames.get(env.botId) || '') : '';
    return [env.title, env.goalText, env.botId, botName, env.spaceId, spaceName, env.review?.reason, env.review?.lesson, env.id]
      .some(val => String(val || '').toLocaleLowerCase().includes(query));
  }), [baseEnvelopes, botFilter, botNames, filter, query, spaceFilter, spaceNames, triggerFilter]);

  const pendingCount = useMemo(
    () => baseEnvelopes.filter(env => env.userConfirmation?.status === 'pending').length,
    [baseEnvelopes],
  );
  const confirmedCount = useMemo(
    () => baseEnvelopes.filter(env => ['met', 'missed'].includes(env.userConfirmation?.status || '')).length,
    [baseEnvelopes],
  );

  const toggleEnvelope = (id: string) => {
    setSelectedEnvelopeId(prev => (prev === id ? null : id));
    setConfirmNote('');
    setActionError('');
    setActionReceipt('');
  };

  const actOnEnvelope = async (envelope: BotKstarEnvelope, action: 'met' | 'missed' | 'skipped' | 'review') => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError('');
    setActionReceipt('');
    try {
      if (action === 'review') {
        await triggerBotKstarEnvelopeReview(envelope.id);
        if (mounted.current) setActionReceipt(t('cognition.kstar_review_triggered', '已触发复盘分析并刷新状态。'));
      } else {
        await confirmBotKstarEnvelope({
          envelopeId: envelope.id,
          verdict: action,
          ...(confirmNote.trim() ? { note: confirmNote.trim() } : {}),
          ...(envelope.conversationId ? { conversationId: envelope.conversationId } : {}),
        });
        if (mounted.current) {
          setConfirmNote('');
          setActionReceipt(
            action === 'met'
              ? t('cognition.review_confirmed_met', '已确认本次任务符合预期。')
              : action === 'missed'
                ? t('cognition.review_confirmed_missed', '已记录偏差，后台复盘将生成待审批改进提案。')
                : t('cognition.review_confirmed_skipped', '已跳过本次复盘确认。'),
          );
        }
      }
      await loadList(true);
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  return (
    <div className="kstar-reviews-panel" data-kstar aria-label={t('rendererNext.kstar.title', '任务复盘历史')}>
      {focusConversationId && (
        <div className="cognition-kstar-focus-banner" role="status">
          <span>{t('cognition.kstar_filter_banner', '已按关联会话筛选任务复盘')}</span>
          <SharedButton
            role="ghost"
            size="sm"
            className="text-button"
            label={t('cognition.kstar_filter_clear', '显示全部')}
            onClick={() => onClearFocusConversation?.()}
          />
        </div>
      )}

      <div className="kstar-reviews-bar">
        <div className="kstar-reviews-filters">
          <SharedField
            id="kstar-reviews-search"
            type="search"
            className="cognition-workspace-search"
            value={search}
            ariaLabel={t('cognition.kstar_search_ph', '搜索任务目标或复盘摘要…')}
            placeholder={t('cognition.kstar_search_ph', '搜索任务目标或复盘摘要…')}
            attrs={{ 'data-kstar-search': '' }}
            onChange={setSearch}
          />
          <SharedSegments
            label={t('cognition.kstar_filter_aria', '按审阅状态筛选')}
            value={filter}
            items={[
              { value: 'all', label: t('cognition.approval_filter_all', '全部'), count: baseEnvelopes.length, attrs: { 'data-kstar-filter': 'all' } },
              { value: 'pending', label: t('rendererNext.kstar.reviewState.needs_confirmation', '待确认'), count: pendingCount, attrs: { 'data-kstar-filter': 'pending' } },
              { value: 'confirmed', label: t('rendererNext.kstar.reviewState.confirmed', '已确认'), count: confirmedCount, attrs: { 'data-kstar-filter': 'confirmed' } },
            ]}
            onChange={setFilter}
          />
          {envelopes.length > 0 && (
            <>
              <SharedField
                kind="select"
                id="kstar-reviews-trigger-filter"
                ariaLabel={t('cognition.kstar_trigger_filter', '按触发来源筛选')}
                value={triggerFilter}
                options={[
                  { value: 'all', label: t('cognition.kstar_trigger_all', '全部来源') },
                  { value: 'interactive', label: t('cognition.kstar_trigger_interactive', '交互任务') },
                  { value: 'routine', label: t('cognition.kstar_trigger_routine', 'Routine 定时任务') },
                  { value: 'delegated', label: t('cognition.kstar_trigger_delegated', '多 BOT 协作') },
                ]}
                onChange={val => setTriggerFilter(val as typeof triggerFilter)}
              />
              {presentBotIds.length > 0 && (
                <SharedField
                  kind="select"
                  id="kstar-reviews-bot-filter"
                  ariaLabel={t('cognition.approval_bot_filter', '按 Bot 筛选')}
                  value={botFilter}
                  options={[
                    { value: 'all', label: t('cognition.approval_bot_all', '全部 Bot') },
                    ...presentBotIds.map(id => ({ value: id, label: botNames.get(id) || `Bot: ${id}` })),
                  ]}
                  onChange={setBotFilter}
                />
              )}
              {presentSpaceIds.length > 0 && (
                <SharedField
                  kind="select"
                  id="kstar-reviews-space-filter"
                  ariaLabel={t('cognition.approval_space_filter', '按空间筛选')}
                  value={spaceFilter}
                  options={[
                    { value: 'all', label: t('cognition.approval_space_all', '全部空间') },
                    ...presentSpaceIds.map(id => ({ value: id, label: spaceNames.get(id) || id })),
                  ]}
                  onChange={setSpaceFilter}
                />
              )}
            </>
          )}
        </div>
        <Button
          iconOnly
          icon="refresh"
          label={t('rendererNext.refreshKstarReviews', '刷新 KSTAR 复盘')}
          attrs={{ 'data-kstar-refresh': '' }}
          onClick={() => void loadList()}
          disabled={state === 'loading'}
        />
      </div>

      {state === 'loading' && (
        <div className="state-row" role="status" data-kstar-status="loading">
          <Icon name="loader" />
          {t('rendererNext.kstar.loading', '正在读取任务复盘…')}
        </div>
      )}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-kstar-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.kstar.failed', '读取任务复盘失败')}</strong><p>{error}</p></div>
          <Button
            size="sm"
            role="secondary"
            label={t('rendererNext.retry', '重试')}
            attrs={{ 'data-kstar-retry': '' }}
            onClick={() => void loadList()}
          />
        </div>
      )}
      {state === 'ready' && !envelopes.length && (
        <div className="empty-thread" data-kstar-status="empty">
          <Icon name="git-branch" />
          <h3>{t('rendererNext.kstar.empty', '还没有任务复盘')}</h3>
        </div>
      )}
      {state === 'ready' && envelopes.length > 0 && (
        <div className="kstar-vertical-list recall-kstar-list" role="region" aria-label={t('rendererNext.kstar.list', '任务复盘列表')}>
          {!visibleEnvelopes.length && (
            <p className="section-empty">{t('cognition.ontmd_search_empty', '没有找到匹配内容')}</p>
          )}
          {visibleEnvelopes.map(env => {
            const expanded = selectedEnvelopeId === env.id;
            const title = env.title || env.goalText || t('rendererNext.kstar.untitled', '未命名任务');
            const badge = confirmationLabel(t, env)
              || (env.review?.outcome ? outcomeLabel(t, env.review.outcome) : '')
              || t('rendererNext.kstar.reviewState.unknown', '未判定');
            const expectedText = env.review?.expectedResult || env.forecast?.summary || '';
            const actualText = env.review?.actualResult || env.evidence?.finalText || '';
            const tone = envelopeTone(env);

            return (
              <article
                key={`env:${env.id}`}
                className={`kstar-vrow${expanded ? ' is-open' : ''}`}
              >
                <button
                  type="button"
                  className={`kstar-vrow-head recall-kstar-card${expanded ? ' is-selected' : ''}`}
                  data-kstar-envelope-id={env.id}
                  aria-expanded={expanded}
                  disabled={actionBusy}
                  onClick={() => toggleEnvelope(env.id)}
                >
                  <div className="kstar-vrow-copy">
                    <strong className="kstar-vrow-title">{title}</strong>
                    <span className="kstar-vrow-meta">
                      <span className="cognition-status-pill" data-state={tone}>{badge}</span>
                      {env.botId && (
                        <>
                          <span className="cognition-meta-sep" aria-hidden="true">·</span>
                          <span>{botNames.get(env.botId) || `Bot: ${env.botId}`}</span>
                        </>
                      )}
                      {env.spaceId && (
                        <>
                          <span className="cognition-meta-sep" aria-hidden="true">·</span>
                          <span>{spaceNames.get(env.spaceId) || env.spaceId}</span>
                        </>
                      )}
                      {env.updatedAt && (
                        <>
                          <span className="cognition-meta-sep" aria-hidden="true">·</span>
                          <time className="recall-kstar-meta-time" dateTime={env.updatedAt}>{timeLabel(env.updatedAt)}</time>
                        </>
                      )}
                    </span>
                  </div>
                  <span className={`kstar-vrow-toggle${expanded ? ' is-open' : ''}`}>
                    <span>{expanded ? t('cognition.kstar_row_collapse', '收起') : t('cognition.kstar_row_expand', '详情')}</span>
                    <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
                  </span>
                </button>

                {expanded && (
                  <section
                    className={`kstar-vrow-detail${tone === 'failed' ? ' is-danger' : ''}`}
                    data-kstar-detail
                    data-bot-envelope-detail={env.id}
                    aria-label={t('rendererNext.kstar.detail', '复盘详情')}
                  >
                    {(expectedText || actualText) && (
                      <div className="kstar-vrow-compare">
                        <div className="kstar-vrow-compare-col">
                          <span className="kstar-vrow-compare-label">{t('rendererNext.kstar.expected', '预期结果')}</span>
                          <p>{expectedText || t('cognition.activity_not_recorded', '未记录')}</p>
                        </div>
                        <div className="kstar-vrow-compare-col">
                          <span className="kstar-vrow-compare-label">{t('rendererNext.kstar.actual', '实际结果')}</span>
                          <p>{actualText || t('cognition.activity_not_recorded', '未记录')}</p>
                        </div>
                      </div>
                    )}

                    <dl className="kstar-detail-facts">
                      <div className="kstar-detail-fact">
                        <dt>{t('cognition.kstar_trigger', '来源')}</dt>
                        <dd>
                          {[
                            env.triggerKind === 'routine'
                              ? t('cognition.kstar_trigger_routine', 'Routine 定时任务')
                              : env.triggerKind === 'delegated'
                                ? t('cognition.kstar_trigger_delegated', '多 BOT 协作')
                                : t('cognition.kstar_trigger_interactive', '交互任务'),
                            env.botId ? (botNames.get(env.botId) || `Bot: ${env.botId}`) : '',
                            env.spaceId
                              ? t('cognition.kstar_space_label', '空间：{space}', { space: spaceNames.get(env.spaceId) || env.spaceId })
                              : '',
                          ].filter(Boolean).join(' · ')}
                        </dd>
                      </div>
                      <div className="kstar-detail-fact">
                        <dt>{t('cognition.kstar_actual_ledger', '实绩账 (A / R)')}</dt>
                        <dd>
                          {t('cognition.kstar_envelope_evidence', '工具调用 {tools} 次 · 产出 {files} 项', {
                            tools: String(env.evidence.toolCalls.length),
                            files: String(env.evidence.producedFiles.length),
                          })}
                          {env.evidence.failureCode
                            ? ` · ${t('cognition.kstar_failure_code', '失败码 {code}', { code: env.evidence.failureCode })}`
                            : ''}
                          {env.terminalVerdict?.verdict && (
                            <>
                              {' · '}
                              {env.terminalVerdict.verdict === 'met'
                                ? t('cognition.kstar_verdict_met', '客观达标')
                                : env.terminalVerdict.verdict === 'partial'
                                  ? t('cognition.kstar_verdict_partial', '部分达成')
                                  : env.terminalVerdict.verdict === 'not_met'
                                    ? t('cognition.kstar_verdict_not_met', '未达标')
                                    : t('cognition.kstar_verdict_unknown', '待确认')}
                            </>
                          )}
                        </dd>
                      </div>
                      {env.review?.outcome && (
                        <div className="kstar-detail-fact">
                          <dt>{t('rendererNext.kstar.outcome', '复盘结论')}</dt>
                          <dd>
                            {outcomeLabel(t, env.review.outcome)}
                            {env.review.attribution
                              ? ` · ${t('rendererNext.kstar.attribution', '归因')}：${t(`cognition.attribution_${env.review.attribution}`, env.review.attribution)}`
                              : ''}
                          </dd>
                        </div>
                      )}
                      {env.review?.reason && (
                        <div className="kstar-detail-fact">
                          <dt>{t('cognition.kstar_review_summary', '复盘说明')}</dt>
                          <dd>{env.review.reason}</dd>
                        </div>
                      )}
                      {env.review?.lesson && (
                        <div className="kstar-detail-fact">
                          <dt>{t('rendererNext.kstar.lesson', '可复用结论')}</dt>
                          <dd className="kstar-detail-lesson">{env.review.lesson}</dd>
                        </div>
                      )}
                    </dl>

                    {env.userConfirmation?.status === 'pending' && (
                      <div className="kstar-review-panel" data-kstar-review-panel>
                        <label htmlFor={`kstar-panel-note-${env.id}`}>
                          {t('rendererNext.kstar.reasonOptional', '说明（可选）')}
                        </label>
                        <SharedField
                          kind="textarea"
                          id={`kstar-panel-note-${env.id}`}
                          value={confirmNote}
                          onChange={setConfirmNote}
                          disabled={actionBusy}
                          placeholder={t('cognition.kstar_confirm_note_ph', '如有偏差，写明哪里不符预期，复盘会据此生成改进提案…')}
                          attrs={{ rows: 2 }}
                        />
                      </div>
                    )}

                    {(env.userConfirmation?.status === 'pending' || (env.learningPolicy === 'allowed' && env.phase === 'closed')) && (
                      <div className="kstar-review-actions">
                        {env.userConfirmation?.status === 'pending' && (
                          <>
                            <SharedButton
                              role="primary"
                              size="sm"
                              label={t('chat.kstar_inline.met', '已达预期')}
                              disabled={actionBusy}
                              attrs={{ 'data-kstar-verdict': 'met' }}
                              onClick={() => void actOnEnvelope(env, 'met')}
                            />
                            <SharedButton
                              role="secondary"
                              size="sm"
                              label={t('chat.kstar_inline.missed', '有偏差')}
                              disabled={actionBusy}
                              attrs={{ 'data-kstar-verdict': 'missed' }}
                              onClick={() => void actOnEnvelope(env, 'missed')}
                            />
                            <SharedButton
                              role="ghost"
                              size="sm"
                              label={t('rendererNext.kstar.verdictSkip', '跳过确认')}
                              disabled={actionBusy}
                              attrs={{ 'data-kstar-verdict': 'skipped' }}
                              onClick={() => void actOnEnvelope(env, 'skipped')}
                            />
                          </>
                        )}
                        {env.learningPolicy === 'allowed' && env.phase === 'closed' && (
                          <SharedButton
                            role="ghost"
                            size="sm"
                            label={t('cognition.kstar_rerun_review', '重新复盘')}
                            loading={actionBusy}
                            disabled={actionBusy}
                            onClick={() => void actOnEnvelope(env, 'review')}
                          />
                        )}
                      </div>
                    )}
                    {actionError && <p className="plugin-install-error" role="alert" data-kstar-review-error>{actionError}</p>}
                    {actionReceipt && <p className="task-continuation-ok" role="status" data-kstar-review-receipt>{actionReceipt}</p>}

                    <details className="cognition-review-trace-fold" data-kstar-trace>
                      <summary>{t('cognition.review_trace_fold', '技术溯源（会话与轨迹）')}</summary>
                      <dl className="plugin-facts">
                        <dt>Envelope ID</dt><dd>{env.id}</dd>
                        {env.conversationId && <><dt>{t('rendererNext.kstar.session', '会话')}</dt><dd>{env.conversationId}</dd></>}
                        {env.review?.confidence !== undefined && <><dt>{t('rendererNext.kstar.confidence', '置信度')}</dt><dd>{env.review.confidence}</dd></>}
                        {env.knowledge.l1RuleIds.length > 0 && <><dt>L1 规则</dt><dd>{env.knowledge.l1RuleIds.join(', ')}</dd></>}
                        {env.knowledge.invokedSkills.length > 0 && (
                          <>
                            <dt>调用技能</dt>
                            <dd>{env.knowledge.invokedSkills.map(s => `${s.skillId}${s.version ? `@${s.version}` : ''}`).join(', ')}</dd>
                          </>
                        )}
                      </dl>
                    </details>
                  </section>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
