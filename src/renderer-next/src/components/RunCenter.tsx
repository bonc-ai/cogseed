import { WakeApprovals } from './WakeApprovals';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { failureCategory, replacementAttempt, buildAttemptModels, buildRunModels, userStateForTask } from './runModels';
import { acknowledgeRunCenterReview, actOnRunCenterTask, readRunCenterBoard, readRunCenterRuntime, readRunCenterTask, runCenterTaskTitle, watchRunCenterBoard, type BoardTask, type BoardGroup, type RunCenterTask, type RunCenterTaskAction, type RuntimeStatus } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { NavigationTabs } from './NavigationTabs';
import { P3394Executions } from './P3394Executions';
import { P3394ProtocolEvidence } from './P3394ProtocolEvidence';
import { RunCenterAgents } from './RunCenterAgents';
import { RunCenterCollaboration } from './RunCenterCollaboration';
import { RunCenterCreate } from './RunCenterCreate';
import { RunCenterSteer } from './RunCenterSteer';
import { SharedButton } from './SharedFormControls';
import './run-center.css';

type T = ReturnType<typeof useI18n>['t'];
type TaskAction = RunCenterTaskAction | 'acknowledge-review';
type LoadState = 'loading' | 'ready' | 'error';
function statusText(task: Pick<RunCenterTask, 'reviewStatus' | 'status'>, t: T) {
  if (task.reviewStatus === 'acknowledged') return t('rendererNext.execution.acknowledged', '已阅，结果未核实');
  return task.reviewStatus === 'waiting_confirmation' ? t('rendererNext.execution.review', '待复核')
    : t(`run_center.status_${task.status}`, task.status);
}
function archiveText(status: NonNullable<RunCenterTask['libraryArchive']>, t: T) {
  if (status.state === 'archived') return t('rendererNext.archive.archived', '已归档到资料库');
  if (status.state === 'failed') return t('rendererNext.archive.failed', '资料库归档失败');
  return t('rendererNext.archive.unconfirmed', '资料库归档待核实');
}
const TABS = ['tasks', 'agents', 'collaboration', 'executions'] as const;
type Tab = typeof TABS[number];
type Mode = 'board' | 'queue';
const ACTIONS = [
  { action: 'start', flag: 'start', label: 'start_planned', fallback: '开始运行' },
  { action: 'retry', flag: 'retry', label: 'retry', fallback: '重试' },
  { action: 'resume', flag: 'resume', label: 'resume', fallback: '继续' },
  { action: 'recover-result', flag: 'recoverResult', label: 'recover_result', fallback: '恢复写回' },
  { action: 'archive', flag: 'archive', label: 'remove_from_list', fallback: '从列表移除' },
] as const;

const timeWindows = { all: 0, today: 1, '7d': 7, '30d': 30 };

const OVERVIEW_COLUMNS = ['attention', 'running', 'pending'] as const;
const RECENT_TASK_LIMIT = 6;
function taskDisplayColumn(task: BoardTask, active: boolean): BoardTask['column'] {
  if (task.column !== 'archived') {
    if (userStateForTask(task).attention) return 'attention';
    return active ? 'running' : task.column;
  }
  // The host uses its fallback column for background runs that are still executing.
  if (task.status === 'background') return 'running';
  return task.column;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTaskTime(value: string) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString(document.documentElement.lang || undefined, {
    dateStyle: 'short', timeStyle: 'short',
  }) : value;
}

export function RunCenter({ t, accountGeneration, initialTaskId, agents = [] }: {
  t: T;
  accountGeneration: { current: number };
  initialTaskId?: string;
  agents?: readonly { agent_id: string; name: string }[];
}) {
  const [tab, setTab] = useState<Tab>('tasks');
  const tabs = useMemo(() => TABS.map(value => ({
    value,
    label: value === 'executions'
      ? t('rendererNext.p3394.title', '本机执行记录')
      : t(`run_center.view_${value}`, { tasks: '任务', agents: '智能体', collaboration: '协作' }[value]),
    attrs: { id: `run-center-tab-${value}`, 'aria-controls': `run-center-panel-${value}`, 'data-run-center-tab': value },
  })), [t]);
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [groups, setGroups] = useState<BoardGroup[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunCenterTask | null>(null);
  const [detailState, setDetailState] = useState<LoadState>('loading');
  const [detailError, setDetailError] = useState('');
  const [actionBusy, setActionBusy] = useState<TaskAction | null>(null);
  const [reviewConflict, setReviewConflict] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [mode, setMode] = useState<Mode>('board');
  const [search, setSearch] = useState('');
  const [source, setSource] = useState('');
  const [agent, setAgent] = useState('');
  const [time, setTime] = useState<keyof typeof timeWindows>('all');
  const [archived, setArchived] = useState(false);
  const actionInFlight = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const boardRequest = useRef(0);
  const detailRequest = useRef(0);
  const mounted = useRef(false);
  const requestedTask = useRef(initialTaskId);

  const loadBoard = useCallback(async (background = false) => {
    const request = ++boardRequest.current;
    const account = accountGeneration.current;
    if (!background) setState('loading');
    setError('');
    try {
      const [nextBoard, nextRuntime] = await Promise.all([readRunCenterBoard(), readRunCenterRuntime()]);
      if (request !== boardRequest.current || account !== accountGeneration.current) return;
      setTasks(nextBoard.tasks);
      setGroups(nextBoard.groups ?? []);
      setRuntime(nextRuntime);
      setState('ready');
    } catch (cause) {
      if (request !== boardRequest.current || account !== accountGeneration.current) return;
      setError(errorText(cause));
      setState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    void loadBoard();
    const account = accountGeneration.current;
    let timer: number | undefined;
    const stream = watchRunCenterBoard(() => {
      if (account !== accountGeneration.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (account === accountGeneration.current) void loadBoard(true);
      }, 150);
    });
    void stream?.promise.catch(() => undefined);
    return () => {
      stream?.cancel();
      window.clearTimeout(timer);
    };
  }, [accountGeneration, loadBoard]);

  const selectTask = useCallback(async (taskId: string) => {
    const request = ++detailRequest.current;
    const account = accountGeneration.current;
    setSelectedId(taskId);
    setDetailState('loading');
    setDetailError('');
    setReviewConflict(false);
    setActionError('');
    try {
      const next = await readRunCenterTask(taskId);
      if (request !== detailRequest.current || account !== accountGeneration.current) return;
      setDetail(next);
      setDetailState('ready');
    } catch (cause) {
      if (request !== detailRequest.current || account !== accountGeneration.current) return;
      setDetail(null);
      setDetailError(errorText(cause));
      setDetailState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    const id = requestedTask.current;
    if (!id || state !== 'ready' || !tasks.some(task => task.taskId === id)) return;
    requestedTask.current = undefined;
    void selectTask(id);
  }, [selectTask, state, tasks]);

  const previousSelection = useRef<{ account: number; task: BoardTask } | null>(null);
  useEffect(() => {
    if (state !== 'ready') return;
    const previous = previousSelection.current;
    const current = tasks.find(task => task.taskId === selectedId);
    previousSelection.current = current ? { account: accountGeneration.current, task: current } : null;
    if (!selectedId || current) return;
    const replacement = previous?.account === accountGeneration.current && previous.task.taskId === selectedId
      ? replacementAttempt(previous.task, tasks) : null;
    if (replacement) {
      void selectTask(replacement.taskId);
      return;
    }
    detailRequest.current += 1;
    setSelectedId(null);
    setDetail(null);
  }, [accountGeneration, selectTask, selectedId, state, tasks]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; boardRequest.current += 1; detailRequest.current += 1; };
  }, []);

  const runModels = useMemo(() => buildRunModels({ tasks, groups }), [tasks, groups]);
  const detailRun = runModels.find(run => run.members.some(task => task.taskId === selectedId));
  const attempts = detailRun ? buildAttemptModels(detailRun) : [];

  const selectedArchive = tasks.find(task => task.taskId === selectedId)?.libraryArchive;
  const archive = selectedArchive && (!detail?.libraryArchive || selectedArchive.revision > detail.libraryArchive.revision
    || (selectedArchive.revision === detail.libraryArchive.revision && selectedArchive.state === 'archived'))
    ? selectedArchive : detail?.libraryArchive;
  const abortTarget = detail?.taskId === selectedId && detail.actions?.abort
    && (detail.runtimeKind === 'cogseed-native' || (detail.runtimeKind === 'group-chat' && !detail.parentTaskId))
    ? detail : null;

  async function applyTaskAction(action: TaskAction) {
    if (!detail || detail.taskId !== selectedId || detailState !== 'ready' || actionInFlight.current) return;
    if (reviewConflict || (action === 'acknowledge-review' && (!detail.canAcknowledgeReview || !detail.reviewVersion))) return;
    if (action === 'abort') {
      if (!abortTarget) return;
      const confirmation = abortTarget.runtimeKind === 'group-chat'
        ? t('rendererNext.runCenter.abortGroupConfirm', '确定中止这次群聊运行吗？')
        : t('run_center.abort_confirm', '确定中止这个任务吗？');
      if (!window.confirm(confirmation)) return;
    }
    const account = accountGeneration.current;
    const selection = detailRequest.current;
    const taskId = detail.taskId;
    actionInFlight.current = true;
    setActionBusy(action);
    setActionError('');
    try {
      const updated = action === 'acknowledge-review'
        ? await acknowledgeRunCenterReview(taskId, detail.reviewVersion!)
        : await actOnRunCenterTask(taskId, action, archive?.revision);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (selection === detailRequest.current) {
        if (!updated) setReviewConflict(true);
        else if (action === 'archive' && (mode !== 'queue' || !archived)) closeTask();
        else setDetail(updated);
      }
      await loadBoard();
    } catch (cause) {
      if (!mounted.current || account !== accountGeneration.current) return;
      if (selection === detailRequest.current) setActionError(action === 'retry-archive'
        ? t('rendererNext.archive.error', '未能补归档，请核对原空间、文件和回执。')
        : action === 'acknowledge-review'
        ? t('rendererNext.review.failed', '未能确认已阅，请重新读取任务。') : errorText(cause));
      await loadBoard();
    } finally {
      actionInFlight.current = false;
      if (mounted.current && account === accountGeneration.current) setActionBusy(null);
    }
  }

  function openTask(taskId: string) {
    setTab('tasks');
    void selectTask(taskId);
    requestAnimationFrame(() => {
      const back = detailRef.current?.querySelector<HTMLElement>('.run-center-back');
      if (back && back.getClientRects().length) back.focus();
    });
  }

  function closeTask() {
    detailRequest.current += 1;
    setSelectedId(null);
    setDetail(null);
    requestAnimationFrame(() => {
      const items = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-run-center-task-id]');
      const previous = Array.from(items ?? []).find(item => item.dataset.runCenterTaskId === selectedId);
      (previous ?? listRef.current?.querySelector<HTMLInputElement>('input'))?.focus();
    });
  }

  async function created(taskId: string) {
    const account = accountGeneration.current;
    setShowCreate(false);
    setSearch('');
    setSource('');
    setAgent('');
    setTime('all');
    await loadBoard();
    if (mounted.current && account === accountGeneration.current) openTask(taskId);
  }

  const sourceKinds = [...new Set(tasks.map(task => task.sourceKind))];
  const taskAgents = [...new Set(tasks.map(task => task.agentId || 'commander'))];
  const agentNames = new Map(agents.map(agent => [agent.agent_id, agent.name]));
  const agentName = (id = 'commander') => agentNames.get(id)
    || (id === 'commander' ? t('run_center.commander', '指挥者') : id);
  const query = search.trim().toLocaleLowerCase();
  const hasFilters = Boolean(query || source || agent || time !== 'all');
  const earliest = Date.now() - timeWindows[time] * 86_400_000;
  const activeIds = new Set(runtime?.activeTaskIds || []);
  const displayColumn = (task: BoardTask) => taskDisplayColumn(task, activeIds.has(task.taskId));
  const visibleTasks = tasks.filter(task => (displayColumn(task) !== 'archived'
    || (mode === 'queue' && (archived || task.status === 'cancelled')))
    && (!source || task.sourceKind === source) && (!agent || (task.agentId || 'commander') === agent)
    && (time === 'all' || Date.parse(task.updatedAt) >= earliest)
    && (!query || [runCenterTaskTitle(task, t), task.sessionTitle, task.taskId, task.agentId, agentName(task.agentId)]
      .some(value => value?.toLocaleLowerCase().includes(query))))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const recentTasks = visibleTasks.filter(task => displayColumn(task) === 'completed');

  function taskButton(task: BoardTask) {
    const suggestedAction = userStateForTask(task).action;
    const suggested = ACTIONS.find(item => item.action !== 'archive' && item.action === suggestedAction && task.actions?.[item.flag]);
    const action = suggested || ACTIONS.find(item => item.action !== 'archive' && task.actions?.[item.flag]);
    return (
      <button key={task.taskId} type="button" className={`run-center-task${selectedId === task.taskId ? ' is-selected' : ''}`}
        data-run-center-task-id={task.taskId} aria-current={selectedId === task.taskId || undefined}
        onClick={() => openTask(task.taskId)}>
        <span className="run-center-task-title">{runCenterTaskTitle(task, t)}</span>
        <span className="run-center-task-meta">
          <span>{statusText(task, t)}</span>
          {task.libraryArchive && <span>{archiveText(task.libraryArchive, t)}</span>}
          {activeIds.has(task.taskId) && task.status !== 'running'
            && <span className="run-center-active">{t('rendererNext.runCenter.active', '运行中')}</span>}
          {action && <span className="run-center-task-action">{t(`run_center.${action.label}`, action.fallback)}</span>}
        </span>
        <span className="run-center-task-meta">
          <span>{agentName(task.agentId)}</span>
          <span>{t(`run_center.source_${task.sourceKind}`, task.sourceKind)}</span>
          <time dateTime={task.updatedAt}>{formatTaskTime(task.updatedAt)}</time>
        </span>
      </button>
    );
  }

  return (
    <div className="module-layout run-center-module" data-run-center>
      <NavigationTabs label={t('sidebar.run_center', '运行与协作')} value={tab} items={tabs} onChange={setTab} />
      <section className="run-center module-content" aria-labelledby="run-center-tab-tasks"
        id="run-center-panel-tasks" role="tabpanel" hidden={tab !== 'tasks'}>
        <header className="plugin-header">
          <h2 id="run-center-title">{t('run_center.view_tasks', '任务')}</h2>
          <div className="plugin-header-actions">
            <button type="button" className="text-button" data-run-center-create onClick={() => setShowCreate(true)}>
              <Icon name="plus" />{t('run_center.create_task', '新建任务')}
            </button>
            <button type="button" className="icon-button" data-run-center-refresh aria-label={t('common.refresh', '刷新')}
              title={t('common.refresh', '刷新')} onClick={() => void loadBoard()} disabled={state === 'loading'}>
              <Icon name="refresh" />
            </button>
          </div>
        </header>
        {tab === 'tasks' && <WakeApprovals t={t} tasks={tasks} accountGeneration={accountGeneration}
          openTask={openTask} onDecision={() => void loadBoard(true)} />}

        {state === 'loading' && !tasks.length && <div className="state-row" role="status" data-run-center-status="loading"><Icon name="loader" />{t('rendererNext.runCenter.loading', '正在读取运行中心…')}</div>}
        {state === 'error' && (
          <div className="state-card plugin-error" role="alert" data-run-center-status="error">
            <Icon name="x-circle" />
            <div><strong>{t('rendererNext.runCenter.failed', '读取运行中心失败')}</strong><p>{error}</p></div>
            <button type="button" className="text-button" data-run-center-retry onClick={() => void loadBoard()}>{t('rendererNext.retry', '重试')}</button>
          </div>
        )}
        {runtime && (
          <div className="run-center-runtime" data-run-center-runtime>
            <strong>{t('rendererNext.runCenter.runtime', 'Runtime')}</strong>
            <span>{runtime.backend} · {t('rendererNext.runCenter.activeCount', '{count} 个活跃任务', { count: runtime.activeTaskCount })}</span>
          </div>
        )}
        {state === 'ready' && !tasks.length && (
          <div className="empty-thread" data-run-center-status="empty">
            <Icon name="activity" />
            <h3>{t('run_center.empty', '暂无运行记录')}</h3>
          </div>
        )}
        {(tasks.length > 0 || selectedId) && (
          <div className="run-center-layout" data-selection={Boolean(selectedId)}>
            <div ref={listRef} className="run-center-board run-center-list">
              <div className="run-center-toolbar">
                <input type="search" value={search} onChange={event => setSearch(event.target.value)}
                  aria-label={t('run_center.search_placeholder', '搜索运行')} placeholder={t('run_center.search_placeholder', '搜索运行')} />
                <select value={source} onChange={event => setSource(event.target.value)} aria-label={t('run_center.source_filter', '按来源筛选')}>
                  <option value="">{t('run_center.source_all', '全部来源')}</option>
                  {sourceKinds.map(value => <option key={value} value={value}>{t(`run_center.source_${value}`, value)}</option>)}
                </select>
                <select value={agent} onChange={event => setAgent(event.target.value)} aria-label={t('run_center.run_agent_filter', '按智能体筛选')}>
                  <option value="">{t('run_center.run_agent_all', '全部智能体')}</option>
                  {taskAgents.map(value => <option key={value} value={value}>{agentName(value)}</option>)}
                </select>
                <select value={time} onChange={event => setTime(event.target.value as keyof typeof timeWindows)}
                  aria-label={t('run_center.time_filter', '按时间筛选')}>
                  {Object.keys(timeWindows).map(value => <option key={value} value={value}>{t(`run_center.time_${value}`, value)}</option>)}
                </select>
                <div className="run-center-mode" role="group" aria-label={t('run_center.display_mode', '运行显示方式')}>
                  <SharedButton role="ghost" label={t('run_center.mode_board', '看板')} className="text-button"
                    attrs={{ 'data-run-center-mode': 'board', 'aria-pressed': String(mode === 'board') }}
                    onClick={() => setMode('board')} />
                  <SharedButton role="ghost" label={t('rendererNext.runCenter.fullQueue', '完整队列')} className="text-button"
                    attrs={{ 'data-run-center-mode': 'queue', 'aria-pressed': String(mode === 'queue') }}
                    onClick={() => setMode('queue')} />
                </div>
                {mode === 'queue' && <SharedButton role="ghost" icon="archive"
                  label={t('run_center.include_archived', '包含归档')} className="text-button run-center-archive-toggle"
                  attrs={{ 'data-run-center-archive-scope': true, 'aria-pressed': String(archived) }}
                  onClick={() => setArchived(value => !value)} />}
              </div>
              {mode === 'board' && <div className="run-center-overview">
                <div className="run-center-columns">
                  {OVERVIEW_COLUMNS.map(column => {
                    const columnTasks = visibleTasks.filter(task => displayColumn(task) === column);
                    const orderedTasks = column === 'attention'
                      ? columnTasks.sort((left, right) => userStateForTask(left).priority
                        - userStateForTask(right).priority)
                      : columnTasks;
                    return <section className="run-center-column" key={column} data-run-center-column={column}>
                      <h3 className="run-center-column-head">
                        <span>{t(`rendererNext.runCenter.column.${column}`, column)}</span>
                        <span className="count">{columnTasks.length}</span>
                      </h3>
                      {orderedTasks.map(taskButton)}
                    </section>;
                  })}
                </div>
                {recentTasks.length > 0 && <section className="run-center-column run-center-recent" data-run-center-column="completed">
                  <h3 className="run-center-column-head">{t('sidebar.recent_tasks', '最近任务')}</h3>
                  {(hasFilters ? recentTasks : recentTasks.slice(0, RECENT_TASK_LIMIT)).map(taskButton)}
                </section>}
              </div>}
              {mode === 'queue' && visibleTasks.length > 0 && <div className="run-center-queue">
                {visibleTasks.map(taskButton)}
              </div>}
              {!visibleTasks.some(task => mode === 'queue' || displayColumn(task) !== 'archived')
                && <p className="section-empty">{t('run_center.no_matches', '没有匹配的运行记录')}</p>}
            </div>
            <aside ref={detailRef} className="plugin-detail run-center-detail" data-run-center-detail aria-label={t('rendererNext.runCenter.detail', '运行详情')}>
              {selectedId && <button className="text-button run-center-back" type="button" onClick={closeTask}>
                {t('run_center.back_to_runs', '返回运行队列')}
              </button>}
              {!selectedId && <p className="section-empty">{t('rendererNext.runCenter.select', '选择一个任务查看详情。')}</p>}
              {selectedId && detailState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.runCenter.detailLoading', '正在读取任务详情…')}</div>}
              {selectedId && detailState === 'error' && (
                <div className="state-card plugin-error" role="alert"><Icon name="x-circle" />
                  <div><strong>{t('rendererNext.runCenter.detailFailed', '读取任务详情失败')}</strong><p>{detailError}</p></div>
                  <button type="button" className="text-button" data-run-center-detail-retry onClick={() => void selectTask(selectedId)}>{t('rendererNext.retry', '重试')}</button>
                </div>
              )}
              {selectedId && detailState === 'ready' && detail && (
                <>
                  <div className="plugin-detail-head"><h3>{runCenterTaskTitle(detail, t)}</h3>
                    <span className="plugin-status">{statusText(detail, t)}</span></div>
                  <dl className="plugin-facts">
                    <dt>{t('rendererNext.runCenter.taskId', '任务')}</dt><dd>{detail.taskId}</dd>
                    <dt>{t('rendererNext.runCenter.source', '来源')}</dt><dd>{t(`run_center.source_${detail.sourceKind}`, detail.sourceKind)}</dd>
                    <dt>{t('rendererNext.runCenter.agent', '助手')}</dt><dd>{agentName(detail.agentId)}</dd>
                    <dt>{t('rendererNext.runCenter.updated', '更新')}</dt>
                    <dd><time dateTime={detail.updatedAt}>{formatTaskTime(detail.updatedAt)}</time></dd>
                    <dt>{t('rendererNext.runCenter.state', '状态')}</dt><dd>{detail.reviewStatus || detail.status === 'awaiting_reconciliation' ? statusText(detail, t) : detail.executionState || detail.status}</dd>
                    {detail.reviewReasons?.map(reason => <Fragment key={reason}>
                      <dt>{t('rendererNext.review.reason', '复核原因')}</dt>
                      <dd data-review-reason={reason}>{t(`rendererNext.review.reason.${reason}`)}</dd>
                    </Fragment>)}
                    {detail.errorCode && <><dt>{t('rendererNext.runCenter.error', '错误')}</dt><dd data-failure-category={failureCategory(detail.errorCode)}>
                      {detail.errorCode}
                      {failureCategory(detail.errorCode) !== 'other' && <p>{t(`run_center.error_help_${detail.errorCode}`)}</p>}
                    </dd></>}
                    <dt>{t('rendererNext.runCenter.runtime', 'Runtime')}</dt>
                    <dd>{activeIds.has(detail.taskId) ? t('rendererNext.runCenter.active', '运行中') : t('rendererNext.runCenter.inactive', '未在活跃 Runtime 中')}</dd>
                  </dl>
                  {detail.status === 'awaiting_reconciliation' && <p role="status">
                    {t('run_center.recovery_awaiting_reconciliation')}
                  </p>}
                  {attempts.length > 1 && <section className="run-center-section" aria-label={t('run_center.inspector_attempts', '执行尝试')}>
                    <h4>{t('run_center.inspector_attempts', '执行尝试')}</h4>
                    <ul>{attempts.map((attempt, index) => <li className="run-center-line" key={attempt.key}>
                      <button type="button" className="text-button" aria-current={attempt.members.some(task => task.taskId === selectedId) || undefined}
                        onClick={() => openTask(attempt.representative.taskId)}>
                        {t('run_center.inspector_attempt_index', '第 {count} 次', { count: attempts.length - index })}
                      </button>
                      <span>{statusText(attempt, t)}</span>
                    </li>)}</ul>
                  </section>}
                  {detail.reviewStatus === 'acknowledged' && <p role="status" data-review-acknowledged>
                    {t('rendererNext.review.receipt', '已标为已阅。结果仍未核实，交付状态不变。')}
                  </p>}
                  {reviewConflict && <p className="plugin-install-error" role="alert" data-review-conflict>
                    {t('rendererNext.review.conflict', '复核记录已变化，请先重新读取任务。')}
                  </p>}
                  {archive && <p role="status" data-task-archive={archive.state}>
                    {archiveText(archive, t)}
                    {archive.state !== 'archived' && ` · ${t('rendererNext.archive.hint', '请先核对资料库。补归档只处理原文件，不会重跑任务。')}`}
                  </p>}
                  <div className="run-center-actions">
                    {archive && archive.state !== 'archived' && archive.revision > 0 && <SharedButton
                      label={t('rendererNext.archive.retry', '仅补归档')} disabled={Boolean(actionBusy) || reviewConflict}
                      loading={actionBusy === 'retry-archive'} attrs={{ 'data-run-center-task-action': 'retry-archive' }}
                      onClick={() => void applyTaskAction('retry-archive')} />}
                    {reviewConflict || (actionError && detail.canAcknowledgeReview) ? <SharedButton label={t('rendererNext.review.reload', '重新读取')}
                      attrs={{ 'data-review-reload': true }} onClick={() => void selectTask(detail.taskId)} />
                      : detail.canAcknowledgeReview && detail.reviewVersion && <SharedButton
                        label={t('rendererNext.review.confirm', '确认已阅')} disabled={Boolean(actionBusy)}
                        loading={actionBusy === 'acknowledge-review'}
                        attrs={{ 'data-run-center-task-action': 'acknowledge-review' }}
                        onClick={() => void applyTaskAction('acknowledge-review')} />}
                    {ACTIONS.filter(item => detail.actions?.[item.flag]).map(item => (
                      <button key={item.action} type="button" className="text-button" disabled={Boolean(actionBusy) || reviewConflict}
                        data-run-center-task-action={item.action} onClick={() => void applyTaskAction(item.action)}>
                        {actionBusy === item.action ? t('run_center.action_working', '处理中…') : t(`run_center.${item.label}`, item.fallback)}
                      </button>
                    ))}
                    {abortTarget && <button type="button" className="text-button" data-run-center-abort
                      onClick={() => void applyTaskAction('abort')} disabled={Boolean(actionBusy)}>
                      {actionBusy === 'abort' ? t('run_center.action_working', '处理中…') : t('run_center.abort', '中止')}
                    </button>}
                  </div>
                  {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
                  <RunCenterSteer key={detail.taskId} t={t} task={detail} active={activeIds.has(detail.taskId)}
                    accountGeneration={accountGeneration} />
                  {detail.resultDeliveryState && <p className="section-empty">
                    {t('run_center.label_delivery', '结果写回')} · {t(`run_center.delivery_${detail.resultDeliveryState}`, detail.resultDeliveryState)}
                  </p>}
                  {detail.conversationId && (
                    <P3394ProtocolEvidence key={JSON.stringify([detail.taskId, detail.conversationId, detail.spaceId])}
                      taskId={detail.taskId} cid={detail.conversationId} spaceId={detail.spaceId}
                      t={t} accountGeneration={accountGeneration} />
                  )}
                </>
              )}
            </aside>
          </div>
        )}
      </section>
      <section className="run-center module-content" id="run-center-panel-agents" role="tabpanel"
        aria-labelledby="run-center-tab-agents" hidden={tab !== 'agents'}>
        {tab === 'agents' && <RunCenterAgents t={t} accountGeneration={accountGeneration} onTask={openTask} />}
      </section>
      <section className="run-center module-content" id="run-center-panel-collaboration" role="tabpanel"
        aria-labelledby="run-center-tab-collaboration" hidden={tab !== 'collaboration'}>
        {tab === 'collaboration' && <RunCenterCollaboration t={t} accountGeneration={accountGeneration} tasks={tasks}
          loading={state === 'loading'} error={error} onRefresh={loadBoard} />}
      </section>
      {showCreate && <RunCenterCreate t={t} accountGeneration={accountGeneration} onClose={() => setShowCreate(false)}
        onCreated={id => void created(id)} />}
      <div className="run-center module-content" id="run-center-panel-executions" role="tabpanel"
        aria-labelledby="run-center-tab-executions" hidden={tab !== 'executions'}>
        {tab === 'executions' && <P3394Executions t={t} accountGeneration={accountGeneration} />}
      </div>
    </div>
  );
}
