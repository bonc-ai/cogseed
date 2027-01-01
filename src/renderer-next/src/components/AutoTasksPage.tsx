import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  listAutoTasks, readAutoDevice, readAutoRoutineRuns, setAutoTaskEnabled, subscribeAutoEvents,
  readRoutineReplayCandidate, reconcileRoutine, replayAutoRoutine, runAutoRoutine,
  missedRunPolicy, type RoutinePolicy, type AutoDevice, type AutoLiveEvent, type AutoRoutineStatus, type AutoTask, type RoutineReplayIdentity,
} from '../api/auto';
import type { useI18n } from '../i18n';
import type { Bot } from '../api/directory';
import { RoutineOptions, AutoTaskRecommendations, AutoTaskTemplateDialog, type AutoTaskTemplate } from './AutoTaskTemplates';
import { HubTaskTemplates } from './HubTaskTemplates';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { Button } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'idle' | 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatLocal(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function formatUtc(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : value;
}

function scheduleText(task: AutoTask, t: T): string {
  const schedule = task.schedule;
  if (schedule.type === 'one_time') return t('auto.summary_one_time', '{when}', { when: formatLocal(schedule.at) });
  const hour = String(Math.max(0, Math.min(23, schedule.hour))).padStart(2, '0');
  const minute = String(Math.max(0, Math.min(59, schedule.minute))).padStart(2, '0');
  const time = `${hour}:${minute}`;
  if (schedule.type === 'daily') return t('auto.summary_daily', '每天 {time}', { time });
  if (schedule.type === 'weekly') {
    return t('auto.summary_weekly', '每{day} {time}', { day: t(`auto.weekday.${schedule.weekday}`, String(schedule.weekday)), time });
  }
  const day = schedule.day === 31 ? t('auto.day_last', '月底') : t('auto.day_value', '{day} 日', { day: schedule.day });
  return t('auto.summary_monthly', '每月 {day} {time}', { day, time });
}

function deviceLabel(task: AutoTask, device: AutoDevice | null, deviceError: string, t: T): string {
  if (!task.device_id) return t('rendererNext.auto.deviceUnbound', '未绑定设备');
  if (!deviceError && device && task.device_id === device.id) return `${t('auto.device_current', '本机')} · ${device.name}`;
  return task.device_name || t('rendererNext.auto.deviceUnknown', '设备信息不可用');
}

function phaseLabel(status: AutoRoutineStatus | undefined, t: T): string {
  if (!status) return t('rendererNext.auto.noReceipt', '暂无回执');
  if (status.phase === 'awaiting_reconciliation') return t('personal_bot.routine_awaiting', '执行结果待核对');
  if (status.phase === 'completed') return t('personal_bot.status.completed', '已完成');
  if (status.phase === 'failed') return t('personal_bot.status.failed', '失败');
  if (status.phase === 'cancelled') return t('personal_bot.status.cancelled', '已取消');
  if (status.phase === 'waiting_decision') return t('personal_bot.routine_phase.waiting_decision', '等待确认补跑');
  if (status.phase === 'reserved') return t('personal_bot.routine_phase.reserved', '已登记触发意图');
  if (status.phase === 'skipped') return t('personal_bot.routine_phase.skipped', '已跳过触发');
  if (status.phase === 'blocked') return t('personal_bot.routine_phase.blocked', '触发被阻止');
  return t(`personal_bot.routine_phase.${status.phase}`, status.phase);
}

function executionLabel(status: string | undefined, t: T): string {
  if (!status) return '';
  return t(`personal_bot.status.${status}`, status);
}

function receiptOf(task: AutoTask, runs: AutoRoutineStatus[]): AutoRoutineStatus | undefined {
  return runs[0] ?? task.routineStatus;
}

type ExecutionKind = 'trial' | 'replay';
type ExecutionIdentity = { kind: 'trial'; requestId: string } | { kind: 'replay'; candidate: RoutineReplayIdentity };
type ExecutionConfirmation = { task: AutoTask; account: number; deviceId: string; identity: ExecutionIdentity };
export type RoutineExecutionReceipt = {
  runKey: string;
  generation?: number;
  state: 'pending' | 'unknown' | 'accepted' | 'rejected';
  run?: AutoRoutineStatus;
  error?: string;
};

function taskInAssistantScope(task: AutoTask, assistant: Bot): boolean {
  const owner = task.personal_bot?.agentId
    ?? (task.recipient?.kind === 'agent' ? task.recipient.id : undefined);
  return owner === assistant.agent_id;
}

export function AutoTasksPage({ t, assistant, accountGeneration, executionReceipts, onExecutionReceipt }: {
  t: T;
  assistant: Bot | null;
  accountGeneration: { current: number };
  executionReceipts: ReadonlyMap<string, RoutineExecutionReceipt>;
  onExecutionReceipt: (key: string, receipt: RoutineExecutionReceipt) => void;
}) {
  const [tasks, setTasks] = useState<AutoTask[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [template, setTemplate] = useState<AutoTaskTemplate | null | undefined>();
  const visibleTasks = !assistant || showAll ? tasks : tasks.filter(task => taskInAssistantScope(task, assistant));
  const [listState, setListState] = useState<LoadState>('loading');
  const [listError, setListError] = useState('');
  const [device, setDevice] = useState<AutoDevice | null>(null);
  const [deviceError, setDeviceError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runs, setRuns] = useState<AutoRoutineStatus[]>([]);
  const [detailState, setDetailState] = useState<LoadState>('idle');
  const [detailError, setDetailError] = useState('');
  const [ledgerUnreadable, setLedgerUnreadable] = useState(false);
  const [eventError, setEventError] = useState('');
  const [toggle, setToggle] = useState<{ blocked: boolean; policy?: RoutinePolicy; task: AutoTask; next: boolean; deviceId: string | null } | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState('');
  const [toggleItems, setToggleItems] = useState<unknown[]>([]);
  const [toggleReceipt, setToggleReceipt] = useState('');
  const [executionConfirmation, setExecutionConfirmation] = useState<ExecutionConfirmation | null>(null);
  const [executionBusy, setExecutionBusy] = useState(false);
  const [executionError, setExecutionError] = useState('');
  const executionLock = useRef(false);
  const deviceRef = useRef(device);
  deviceRef.current = device;
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toggleRequest = useRef(0);
  const toggleLock = useRef(false);
  const mounted = useRef(true);
  const selectedRef = useRef<string | null>(null);
  const translate = useRef(t);
  translate.current = t;
  const selectedRow = visibleTasks.find(task => task.id === selectedId) ?? null;
  const detailRef = useRef<HTMLHeadingElement>(null);
  selectedRef.current = selectedId;

  const loadDevice = useCallback(async () => {
    const generation = accountGeneration.current;
    try {
      const next = await readAutoDevice();
      if (!mounted.current || generation !== accountGeneration.current) return;
      setDevice(next);
      setDeviceError('');
    } catch (cause) {
      if (!mounted.current || generation !== accountGeneration.current) return;
      setDevice(null);
      setDeviceError(errorText(cause));
    }
  }, [accountGeneration]);

  const loadDetail = useCallback(async (taskId: string, background = false) => {
    const request = ++detailRequest.current;
    const generation = accountGeneration.current;
    if (!background) setDetailState('loading');
    setDetailError('');
    try {
      const result = await readAutoRoutineRuns(taskId);
      if (!mounted.current || request !== detailRequest.current || generation !== accountGeneration.current
        || selectedRef.current !== taskId || result.routineId !== taskId) return;
      const hasIssues = Boolean(result.issues?.length);
      setLedgerUnreadable(hasIssues);
      setRuns(hasIssues ? result.runs.map(run => ({
        ...run, phase: 'awaiting_reconciliation', executionStatus: undefined, rootTaskId: undefined, conversationId: undefined,
      })) : result.runs);
      setDetailState('ready');
    } catch (cause) {
      if (!mounted.current || request !== detailRequest.current || generation !== accountGeneration.current
        || selectedRef.current !== taskId) return;
      setRuns([]);
      setDetailError(errorText(cause));
      setDetailState('error');
    }
  }, [accountGeneration]);

  const loadList = useCallback(async (background = false) => {
    const request = ++listRequest.current;
    const generation = accountGeneration.current;
    if (!background) setListState('loading');
    setListError('');
    try {
      const next = await listAutoTasks();
      if (!mounted.current || request !== listRequest.current || generation !== accountGeneration.current) return;
      setTasks(next);
      setListState('ready');
      if (selectedRef.current && !next.some(task => task.id === selectedRef.current)) {
        selectedRef.current = null;
        setSelectedId(null);
        setRuns([]);
        setDetailState('idle');
      } else if (next.some(task => task.id === selectedRef.current && task.personal_bot) && selectedRef.current) {
        void loadDetail(selectedRef.current, background);
      }
    } catch (cause) {
      if (!mounted.current || request !== listRequest.current || generation !== accountGeneration.current) return;
      if (!background) {
        setTasks([]);
        setListError(errorText(cause));
        setListState('error');
      } else {
        setEventError(translate.current('rendererNext.auto.eventsUnavailable', '实时刷新不可用；可手动刷新。'));
      }
    }
  }, [accountGeneration, loadDetail]);

  useEffect(() => {
    mounted.current = true;
    void loadList(false);
    void loadDevice();
    return () => {
      mounted.current = false;
      listRequest.current += 1;
      detailRequest.current += 1;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    };
  }, [loadDevice, loadList]);

  useEffect(() => {
    const generation = accountGeneration.current;
    let subscribed = true;
    const isCurrent = () => subscribed && mounted.current && generation === accountGeneration.current;
    const onStreamClosed = () => {
      if (isCurrent()) setEventError(translate.current('rendererNext.auto.eventsUnavailable', '实时刷新不可用，可手动刷新。'));
    };
    const handleEvent = (event: AutoLiveEvent) => {
      if (!isCurrent()) return;
      // `autoTasks.events` is account-filtered by the main process. The UI only
      // uses the event as a refresh signal; it never treats event text as a
      // receipt or as proof that a run completed.
      if (event.user_id === undefined || event.task_id === undefined) return;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = null;
        if (!isCurrent()) return;
        void loadList(true);
      }, 80);
    };
    let handle: { promise: Promise<void>; cancel(): void } | null = null;
    try {
      handle = subscribeAutoEvents(handleEvent, onStreamClosed);
      if (handle) {
        void handle.promise.then(onStreamClosed, onStreamClosed);
      } else {
        onStreamClosed();
      }
    } catch {
      onStreamClosed();
    }
    return () => {
      subscribed = false;
      if (handle) {
        try { handle.cancel(); } catch { /* ignore */ }
      }
    };
  }, [accountGeneration, loadList]);

  useLayoutEffect(() => {
    if (selectedId) detailRef.current?.focus();
  }, [selectedId]);

  const selectTask = useCallback((taskId: string) => {
    if (toggleLock.current || executionLock.current) return;
    setToggle(null);
    setExecutionConfirmation(null);
    setExecutionError('');
    setToggleError('');
    setToggleItems([]);
    setToggleReceipt('');
    selectedRef.current = taskId;
    setSelectedId(taskId);
    setRuns([]);
    setLedgerUnreadable(false);
    setDetailError('');
    if (tasks.find(task => task.id === taskId)?.personal_bot) void loadDetail(taskId);
    else setDetailState('idle');
  }, [loadDetail, tasks]);

  const closeDetail = useCallback(() => {
    if (executionLock.current) return;
    const id = selectedRef.current;
    selectedRef.current = null;
    setSelectedId(null);
    setRuns([]);
    setDetailState('idle');
    if (id) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-auto-task-id="${CSS.escape(id)}"]`)?.focus());
  }, []);

  const requestToggle = useCallback((task: AutoTask, next: boolean) => {
    if (toggleLock.current || executionLock.current) return;
    const personal = task.personal_bot;
    const missed = missedRunPolicy.safeParse(personal?.missed_run_policy ?? 'skip');
    const requiresDevice = next && personal && !personal.background_confirmed && (!device?.id || device.id !== task.device_id);
    const blocked = Boolean(requiresDevice || (next && personal && !missed.success));
    const policy = next && personal && missed.success && device?.id && device.id === task.device_id
      ? { missed: missed.data, background: personal.background_confirmed === true }
      : undefined;
    setToggle({ task, next, policy, blocked, deviceId: device?.id ?? null });
    setToggleError(requiresDevice ? t('rendererNext.auto.confirmOnDevice')
      : blocked ? t('personal_bot.routine_reason.routine_adoption_required') : '');
    setToggleItems([]);
    setToggleReceipt('');
  }, [device?.id, t]);

  const confirmToggle = useCallback(async () => {
    const pending = toggle;
    if (!pending || pending.blocked || toggleLock.current || toggleBusy || (pending.policy && !pending.policy.background)) return;
    const taskId = pending.task.id;
    const next = pending.next;
    const account = accountGeneration.current;
    // The selected object and device binding are part of the action identity.
    if (selectedRef.current !== taskId || account !== accountGeneration.current
      || pending.deviceId !== (device?.id ?? null)) {
      setToggle(null);
      setToggleError(t('rendererNext.auto.toggleContextChanged', '选中任务或当前设备已变化，未提交启停。'));
      return;
    }
    const request = ++toggleRequest.current;
    toggleLock.current = true;
    setToggleBusy(true);
    setToggleError('');
    setToggleItems([]);
    setToggleReceipt('');
    try {
      const result = await setAutoTaskEnabled(pending.task, next, pending.policy);
      if (!mounted.current || request !== toggleRequest.current || account !== accountGeneration.current
        || selectedRef.current !== taskId) return;
      if (!('task' in result)) {
        setToggleError(result.error === 'task_changed'
          ? t('rendererNext.auto.toggleContextChanged', '计划已更新，请刷新后重新确认。')
          : result.error || t('rendererNext.auto.toggleRejected', '宿主拒绝了这次启停。'));
        setToggleItems(result.items ?? []);
        // Re-read the owner's actual state even after a rejected request.
        try {
          const currentTasks = await listAutoTasks();
          if (mounted.current && account === accountGeneration.current) setTasks(currentTasks);
        } catch { /* keep the rejection visible */ }
        return;
      }
      // A mutation response is not success proof. Re-read the owning list and
      // require this exact task to carry the accepted state.
      const readback = ++listRequest.current;
      const currentTasks = await listAutoTasks();
      if (!mounted.current || request !== toggleRequest.current || account !== accountGeneration.current
        || selectedRef.current !== taskId) return;
      if (readback !== listRequest.current) {
        setToggleError(t('rendererNext.auto.toggleReadbackMismatch', '请刷新并核对当前启停状态。'));
        return;
      }
      const current = currentTasks.find(task => task.id === taskId);
      if (!current || current.enabled !== next || (pending.policy &&
        (!current.personal_bot?.background_confirmed || current.personal_bot.missed_run_policy !== pending.policy.missed
          || current.personal_bot.agentId !== pending.task.personal_bot?.agentId))) {
        setToggleError(t('rendererNext.auto.toggleReadbackMismatch', '宿主未读回新的启停状态，未显示成功。'));
        setTasks(currentTasks);
        return;
      }
      setTasks(currentTasks);
      setToggle(null);
      setToggleReceipt(next
        ? t('rendererNext.auto.toggleEnabledReceipt', '已读回：例程已启用。')
        : t('rendererNext.auto.toggleDisabledReceipt', '已读回：例程已暂停。'));
      if (current.personal_bot) await loadDetail(taskId, true);
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current && selectedRef.current === taskId) {
        setToggleError(errorText(cause));
        try {
          const currentTasks = await listAutoTasks();
          if (mounted.current && account === accountGeneration.current) setTasks(currentTasks);
        } catch { /* keep the write failure visible */ }
      }
    } finally {
      toggleLock.current = false;
      if (mounted.current && account === accountGeneration.current) setToggleBusy(false);
    }
  }, [accountGeneration, device, loadDetail, t, toggle, toggleBusy]);

  const executionKey = (taskId: string, kind: ExecutionKind) => `${taskId}/${kind}`;
  const receiptFor = (taskId: string, kind: ExecutionKind) => executionReceipts.get(executionKey(taskId, kind));
  const saveReceipt = (taskId: string, kind: ExecutionKind, receipt: RoutineExecutionReceipt) =>
    onExecutionReceipt(executionKey(taskId, kind), receipt);
  const canRun = Boolean(selectedRow?.personal_bot && device && !deviceError
    && (!selectedRow.device_id || selectedRow.device_id === device.id));
  const isUnsettled = (state: RoutineExecutionReceipt | undefined) =>
    state?.state === 'unknown' || state?.state === 'pending';
  const guardCurrent = (taskId: string, account: number, deviceId?: string) =>
    mounted.current && accountGeneration.current === account && selectedRef.current === taskId
    && (deviceId === undefined || deviceRef.current?.id === deviceId);
  const prepareExecution = async (kind: ExecutionKind) => {
    const task = selectedRow;
    if (!task || !device || !canRun || executionLock.current || toggleLock.current || isUnsettled(receiptFor(task.id, kind))) return;
    const account = accountGeneration.current;
    const deviceId = device.id;
    setExecutionError('');
    if (kind === 'trial') {
      setExecutionConfirmation({ task, account, deviceId, identity: { kind, requestId: crypto.randomUUID() } });
      return;
    }
    executionLock.current = true;
    setExecutionBusy(true);
    try {
      const candidate = await readRoutineReplayCandidate(task.id);
      if (!guardCurrent(task.id, account, deviceId)) return;
      if (!('runKey' in candidate)) {
        setExecutionError(t('personal_bot.routine_replay_none', '没有可补的触发点'));
        return;
      }
      setExecutionConfirmation({ task, account, deviceId, identity: { kind, candidate } });
    } catch (cause) {
      if (guardCurrent(task.id, account)) setExecutionError(errorText(cause));
    } finally {
      executionLock.current = false;
      if (mounted.current && account === accountGeneration.current) setExecutionBusy(false);
    }
  };
  const readExecution = async (routineId: string, attempt: RoutineExecutionReceipt, reconcile: boolean, isCurrent: () => boolean) => {
    if (reconcile) await reconcileRoutine(routineId);
    if (!isCurrent()) return;
    const ledger = await readAutoRoutineRuns(routineId);
    if (ledger.routineId !== routineId || ledger.issues?.length) return;
    return ledger.runs.find(run => run.runKey === attempt.runKey
      && (attempt.generation === undefined || run.generation === attempt.generation));
  };
  const submitExecution = async () => {
    const pending = executionConfirmation;
    if (!pending || executionLock.current || toggleLock.current) return;
    const { task, account, deviceId, identity } = pending;
    if (!guardCurrent(task.id, account, deviceId) || selectedRow?.updated_at !== task.updated_at
      || selectedRow?.personal_bot?.control?.generation !== task.personal_bot?.control?.generation) {
      setExecutionConfirmation(null);
      setExecutionError(t('rendererNext.auto.toggleContextChanged', '计划已更新，请刷新后重新确认。'));
      return;
    }
    const attempt: RoutineExecutionReceipt = identity.kind === 'trial'
      ? { runKey: JSON.stringify(['trial', identity.requestId]), state: 'pending' }
      : { runKey: identity.candidate.runKey, generation: identity.candidate.generation, state: 'pending' };
    executionLock.current = true;
    setExecutionBusy(true);
    setExecutionConfirmation(null);
    saveReceipt(task.id, identity.kind, attempt);
    let next: RoutineExecutionReceipt = { ...attempt, state: 'unknown' };
    try {
      const result = identity.kind === 'trial'
        ? await runAutoRoutine(task.id, identity.requestId)
        : await replayAutoRoutine(task.id, identity.candidate);
      if (result.ok) next.state = 'accepted';
      else {
        next.error = result.error;
        if (!['awaiting_reconciliation', 'already_dispatched', 'routine_ledger_unreadable'].includes(result.error)) next.state = 'rejected';
      }
      if (guardCurrent(task.id, account, deviceId)) {
        const run = await readExecution(task.id, attempt, false, () => guardCurrent(task.id, account, deviceId)).catch(() => undefined);
        if (run) next = { ...next, run, ...(run.rootTaskId ? { state: 'accepted' } : {}) };
        if (guardCurrent(task.id, account)) void loadDetail(task.id, true);
      }
    } catch {
      // A lost response can follow a successful write. Keep the original key.
    } finally {
      executionLock.current = false;
      if (account === accountGeneration.current) {
        saveReceipt(task.id, identity.kind, next);
        if (mounted.current) setExecutionBusy(false);
      }
    }
  };
  const queryExecution = async (taskId: string, kind: ExecutionKind) => {
    const attempt = receiptFor(taskId, kind);
    if (!attempt || attempt.state === 'pending' || executionLock.current) return;
    const account = accountGeneration.current;
    executionLock.current = true;
    setExecutionBusy(true);
    setExecutionError('');
    try {
      const run = await readExecution(taskId, attempt, attempt.state === 'unknown', () => guardCurrent(taskId, account));
      if (!guardCurrent(taskId, account)) return;
      const state = run?.rootTaskId ? 'accepted' : run && ['skipped', 'blocked', 'failed', 'cancelled'].includes(run.phase)
        ? 'rejected' : attempt.state;
      saveReceipt(taskId, kind, { ...attempt, state, run });
      void loadDetail(taskId, true);
    } catch (cause) {
      if (guardCurrent(taskId, account)) setExecutionError(errorText(cause));
    } finally {
      executionLock.current = false;
      if (mounted.current && account === accountGeneration.current) setExecutionBusy(false);
    }
  };

  const receipt = selectedRow ? (ledgerUnreadable ? runs[0] : receiptOf(selectedRow, runs)) : undefined;
  return (
    <section className="auto-page" data-auto aria-labelledby="auto-page-title">
      <header className="plugin-header">
        <div>
          <h2 id="auto-page-title">{t('sidebar.auto', '自动任务')}</h2>
          <p className="auto-page-context">
            {assistant && !showAll ? assistant.name : t('rendererNext.auto.allTasks', '全部任务')}
            {listState === 'ready' && ` · ${t('auto.task_count', '{n} 项任务', { n: visibleTasks.length })}`}
          </p>
        </div>
        <div className="plugin-header-actions auto-header-actions">
          {assistant && <button type="button" className="text-button" data-auto-scope disabled={toggleBusy || executionBusy}
            onClick={() => { closeDetail(); setShowAll(!showAll); }}>
            {showAll ? t('rendererNext.auto.onlyAssistant', '返回当前助手') : t('rendererNext.auto.allTasks', '全部任务')}
          </button>}
          {assistant?.enabled && <button type="button" className="primary-button" onClick={() => setTemplate(null)}>
            <Icon name="plus" />{t('auto.add_btn', '新建自动化任务')}
          </button>}
          <button type="button" className="icon-button" aria-label={t('rendererNext.refreshRoutines', '刷新例程')}
            title={t('rendererNext.refreshRoutines', '刷新例程')} data-auto-refresh
            onClick={() => { void loadList(false); void loadDevice(); }} disabled={listState === 'loading'}>
            <Icon name="refresh" />
          </button>
        </div>
      </header>

      {deviceError && <p className="plugin-install-error" role="status" data-auto-device-status="error">{t('rendererNext.auto.deviceFailed', '当前设备信息不可用；归属设备显示为未知。')} {deviceError}</p>}
      {eventError && <p className="plugin-install-error" role="status" data-auto-events-status="error">{eventError}</p>}
      {listState === 'loading' && <div className="state-row" role="status" data-auto-status="loading"><Icon name="loader" />{t('auto.loading', '正在读取自动化任务…')}</div>}
      {listState === 'error' && (
        <div className="state-card plugin-error" role="alert" data-auto-status="error">
          <Icon name="x-circle" /><div><strong>{t('auto.load_failed_title', '自动化任务读取失败')}</strong><p>{listError}</p></div>
          <button type="button" className="text-button" data-auto-retry onClick={() => void loadList(false)}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {listState === 'ready' && !visibleTasks.length && (
        <div className="auto-template-empty" data-auto-status="empty">
          <Icon name="clock" />
          <div>
            <h3>{t('auto.empty_title', '创建你的第一个定时任务')}</h3>
            <p>{assistant?.enabled
              ? t('auto.empty_subtitle', '选择一个模板快速开始，也可以从空白新建')
              : t('rendererNext.auto.chooseAssistant', '从侧栏选择一个已启用的助手来创建任务。')}</p>
          </div>
        </div>
      )}
      {listState === 'ready' && (!assistant?.enabled && visibleTasks.length > 0) && (
        <p className="auto-page-context">{t('rendererNext.auto.chooseAssistant', '从侧栏选择一个已启用的助手来创建任务。')}</p>
      )}
      {template !== undefined && assistant?.enabled && (
        <AutoTaskTemplateDialog assistant={assistant} template={template} t={t} accountGeneration={accountGeneration}
          onClose={() => setTemplate(undefined)} onCreated={task => {
            setTemplate(undefined);
            setTasks(current => current.some(row => row.id === task.id) ? current : [...current, task]);
            void loadList(true);
          }} />
      )}
      {listState === 'ready' && visibleTasks.length > 0 && (
        <div className="auto-layout">
          {!selectedRow && <nav className="auto-list" aria-label={t('rendererNext.auto.list', '自动化任务列表')}>
            {visibleTasks.map(task => {
              const status = task.routineStatus;
              return (
                <button key={task.id} type="button" className={`auto-row${selectedId === task.id ? ' is-selected' : ''}`}
                  data-auto-task-id={task.id} aria-current={selectedId === task.id ? 'true' : undefined}
                  onClick={() => selectTask(task.id)}>
                  <span className="auto-row-main">
                    <strong>{task.title || task.content?.split('\n')[0] || t('rendererNext.auto.untitled', '未命名任务')}</strong>
                    <span>{scheduleText(task, t)}</span>
                  </span>
                  <span className={`auto-row-state${task.enabled ? ' is-enabled' : ''}`}>
                    {task.enabled ? t('auto.enabled_label', '启用') : t('auto.paused', '已暂停')}
                  </span>
                  <span className="auto-row-meta">
                    <span>{deviceLabel(task, device, deviceError, t)}</span>
                    {task.personal_bot && <span>{phaseLabel(status, t)}</span>}
                  </span>
                </button>
              );
            })}
          </nav>}
          {selectedRow && <section className="auto-detail" aria-label={t('rendererNext.auto.detail', '自动化任务详情')}>
            <div className="auto-detail-head">
              <button type="button" className="text-button auto-back" data-auto-back onClick={closeDetail}>
                <Icon name="chevron-left" />{t('contacts.back', '返回')}
              </button>
              <div>
                <h3 ref={detailRef} tabIndex={-1} data-auto-detail-title>{selectedRow.title || selectedRow.content?.split('\n')[0] || t('rendererNext.auto.untitled', '未命名任务')}</h3>
                <p className="plugin-id">{selectedRow.id}</p>
              </div>
              <span className={`auto-row-state${selectedRow.enabled ? ' is-enabled' : ''}`}>{selectedRow.enabled ? t('auto.enabled_label', '启用') : t('auto.paused', '已暂停')}</span>
              <button type="button" className="secondary-button auto-toggle-button" data-auto-toggle={selectedRow.enabled ? 'disable' : 'enable'}
                disabled={toggleBusy || executionBusy} onClick={() => requestToggle(selectedRow, !selectedRow.enabled)}>
                {selectedRow.enabled ? t('auto.disable_btn', '停用') : t('auto.enable_btn', '启用')}
              </button>
            </div>
            <dl className="plugin-facts auto-facts">
              <dt>{t('auto.freq_label', '频率')}</dt><dd data-auto-schedule>{scheduleText(selectedRow, t)}</dd>
              <dt>{t('rendererNext.auto.timezone', '时区')}</dt><dd data-auto-timezone>{selectedRow.personal_bot?.timezone || t('rendererNext.auto.unrecorded', '未记录')}</dd>
              <dt>{t('rendererNext.auto.device', '归属设备')}</dt><dd data-auto-device>{deviceLabel(selectedRow, device, deviceError, t)}</dd>
              <dt>{selectedRow.personal_bot ? t('rendererNext.auto.lastScheduled', '上次受理的计划时间') : t('rendererNext.auto.lastRun', '上次运行')}</dt><dd>{selectedRow.last_run_at ? formatLocal(selectedRow.last_run_at) : t('auto.never_run', '尚未运行')}</dd>
              {selectedRow.last_manual_run_at && <><dt>{t('rendererNext.auto.lastManual', '最近手动运行')}</dt><dd>{formatLocal(selectedRow.last_manual_run_at)}</dd></>}
              {selectedRow.last_skip && <><dt>{t('rendererNext.auto.lastSkip', '上次到点跳过')}</dt><dd>{formatLocal(selectedRow.last_skip.at)} · {t(`personal_bot.routine_reason.${selectedRow.last_skip.reason}`, selectedRow.last_skip.reason)}</dd></>}
              {selectedRow.personal_bot && <><dt>{t('rendererNext.auto.receipt', '最新回执')}</dt><dd data-auto-receipt-status={receipt?.phase || 'none'}>{phaseLabel(receipt, t)}</dd></>}
            </dl>
            {toggleReceipt && <p className="task-continuation-ok" role="status" data-auto-toggle-receipt>{toggleReceipt}</p>}
            {selectedRow.personal_bot && (
              <section data-auto-execution>
                <div className="plugin-header-actions">
                  <button type="button" className="secondary-button" data-auto-run-now
                    disabled={!canRun || executionBusy || toggleBusy || isUnsettled(receiptFor(selectedRow.id, 'trial'))}
                    onClick={() => void prepareExecution('trial')}>{t('auto.run_now', '立即运行')}</button>
                  <button type="button" className="secondary-button" data-auto-prepare-replay
                    disabled={!canRun || executionBusy || toggleBusy || isUnsettled(receiptFor(selectedRow.id, 'replay'))}
                    onClick={() => void prepareExecution('replay')}>{t('rendererNext.auto.prepareReplay', '查找可补跑记录')}</button>
                </div>
                {executionError && <p className="plugin-install-error" role="alert">{executionError}</p>}
                {(['trial', 'replay'] as const).map(kind => {
                  const attempt = receiptFor(selectedRow.id, kind);
                  if (!attempt) return null;
                  const run = runs.find(row => row.runKey === attempt.runKey
                    && (attempt.generation === undefined || row.generation === attempt.generation)) ?? attempt.run;
                  const label = attempt.state === 'accepted'
                    ? t('auto.trial_accepted', '已受理，执行状态请查看原任务')
                    : attempt.state === 'rejected' ? t('rendererNext.auto.executionRejected', '执行未受理')
                      : attempt.state === 'pending' ? t('rendererNext.auto.toggleBusy', '正在提交…')
                        : t('personal_bot.routine_awaiting', '执行结果待核对');
                  return <div key={kind} className="auto-run-row" data-auto-execution-status={attempt.state}>
                    <span role="status">
                      {kind === 'trial' ? t('auto.run_now', '立即运行') : t('rendererNext.auto.replay', '补跑')} · {label}
                      {run && ` · ${phaseLabel(run, t)}`}
                      {attempt.error && ` · ${t(`personal_bot.routine_reason.${attempt.error}`, attempt.error)}`}
                    </span>
                    {attempt.state !== 'pending' && <button type="button" className="text-button" data-auto-execution-query={kind}
                      disabled={executionBusy} onClick={() => void queryExecution(selectedRow.id, kind)}>
                      {t('rendererNext.auto.queryReceipt', '查询原回执')}
                    </button>}
                  </div>;
                })}
              </section>
            )}
            {selectedRow.personal_bot && (
              <section className="auto-receipt" data-auto-receipt>
                <h4>{t('rendererNext.auto.receiptTitle', '计划与回执')}</h4>
                {ledgerUnreadable && <p role="alert" data-auto-ledger-issues>{t('rendererNext.auto.ledgerUnreadable', '部分回执无法读取，状态需要核对。')}</p>}
                {detailState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.auto.receiptLoading', '正在读取例程回执…')}</div>}
                {detailState === 'error' && <div className="plugin-install-error" role="alert" data-auto-detail-status="error"><p>{detailError}</p><button type="button" className="text-button" data-auto-detail-retry onClick={() => void loadDetail(selectedRow.id)}>{t('rendererNext.retry', '重试')}</button></div>}
                {detailState === 'ready' && !runs.length && <p className="section-empty" data-auto-detail-status="empty">{t('rendererNext.auto.noRuns', '原例程记录没有回执。')}</p>}
                {detailState === 'ready' && receipt && (
                  <div className="auto-receipt-latest" data-auto-run-key={receipt.runKey || ''}>
                    <dl className="plugin-facts">
                      <dt>{t('rendererNext.auto.phase', '状态')}</dt><dd>{phaseLabel(receipt, t)}</dd>
                      {receipt.executionStatus && <><dt>{t('rendererNext.auto.execution', '执行状态')}</dt><dd>{executionLabel(receipt.executionStatus, t)}</dd></>}
                      {receipt.plannedAtUtc && <><dt>{t('rendererNext.auto.plannedUtc', '计划 UTC')}</dt><dd><code data-auto-planned-utc>{formatUtc(receipt.plannedAtUtc)}</code></dd></>}
                      {receipt.plannedAtUtc && <><dt>{t('rendererNext.auto.plannedLocal', '计划本地时间')}</dt><dd>{formatLocal(receipt.plannedAtUtc)}</dd></>}
                      {receipt.executionStartedAt && <><dt>{t('rendererNext.auto.startedLocal', '实际启动时间')}</dt><dd data-auto-started-local>{formatLocal(receipt.executionStartedAt)}</dd></>}
                      {receipt.rootTaskId && <><dt>{t('rendererNext.auto.rootTask', '原任务')}</dt><dd><code data-auto-root-task>{receipt.rootTaskId}</code></dd></>}
                      {receipt.schemaVersion === 2 && receipt.conversationId && <><dt>{t('rendererNext.auto.conversation', '原会话')}</dt><dd><code data-auto-conversation>{receipt.conversationId}</code></dd></>}
                      {receipt.runKey && <><dt>{t('rendererNext.auto.runKey', '回执引用')}</dt><dd><code data-auto-run-ref>{receipt.runKey}</code></dd></>}
                      {receipt.reason && <><dt>{t('rendererNext.auto.reason', '原因')}</dt><dd>{t(`personal_bot.routine_reason.${receipt.reason}`, receipt.reason)}</dd></>}
                    </dl>
                    {receipt.phase === 'awaiting_reconciliation' && <p className="plugin-install-error" role="status" data-auto-awaiting>{t('rendererNext.auto.awaiting', '等待核对原执行回执。')}</p>}
                  </div>
                )}
                {runs.length > 1 && (
                  <div className="auto-run-history" data-auto-run-history>
                    <h5>{t('rendererNext.auto.history', '最近回执')}</h5>
                    {runs.slice(1, 8).map((run, index) => (
                      <div className="auto-run-row" key={`${run.runKey || index}:${run.recordedAt || ''}`}>
                        <span>{run.plannedAtUtc ? `${t('rendererNext.auto.plannedLocal', '计划本地时间')} ${formatLocal(run.plannedAtUtc)}` : run.recordedAt || '—'}
                          {run.executionStartedAt && ` · ${t('rendererNext.auto.startedLocal', '实际启动时间')} ${formatLocal(run.executionStartedAt)}`}</span>
                        <span>{phaseLabel(run, t)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </section>}
        </div>
      )}

      {listState === 'ready' && !selectedRow && (
        <AutoTaskRecommendations t={t} disabled={!assistant?.enabled} onSelect={setTemplate}>
          <HubTaskTemplates t={t} accountGeneration={accountGeneration} onCreated={(task) => {
            setTasks(current => current.some(row => row.id === task.id) ? current : [...current, task]);
            // A template without an execution agent saves a Commander task,
            // which is outside the selected assistant's scope. Switch to All
            // tasks so the saved task is visible (and the "first routine"
            // empty state does not contradict the successful save).
            if (assistant && !taskInAssistantScope(task, assistant)) setShowAll(true);
            void loadList(true);
          }} />
        </AutoTaskRecommendations>
      )}

      {executionConfirmation && (
        <ContactsDialog
          title={executionConfirmation.identity.kind === 'trial'
            ? t('auto.run_now', '立即运行') : t('personal_bot.routine_replay_confirm', '补跑这条例程最近一次错过的触发点？')}
          description={executionConfirmation.identity.kind === 'trial' ? t('auto.run_now_hint', '按已保存的配置运行一次，定时计划保持不变') : undefined}
          onClose={() => setExecutionConfirmation(null)}
          initialFocus="[data-auto-execution-cancel]"
          footer={<>
            <Button label={t('common.cancel', '取消')} attrs={{ 'data-auto-execution-cancel': '' }}
              onClick={() => setExecutionConfirmation(null)} />
            <Button role="primary" attrs={{ 'data-auto-execution-confirm': '' }} onClick={() => void submitExecution()}
              label={executionConfirmation.identity.kind === 'trial' ? t('auto.run_now', '立即运行') : t('rendererNext.auto.replay', '补跑')} />
          </>}>
          <p>{executionConfirmation.task.title || executionConfirmation.task.id} · {deviceLabel(executionConfirmation.task, device, deviceError, t)}</p>
          {executionConfirmation.identity.kind === 'replay' && <p data-auto-replay-identity>
            {t('personal_bot.routine_decision', '{at} · 代次 {generation}', {
              at: executionConfirmation.identity.candidate.plannedAtUtc,
              generation: executionConfirmation.identity.candidate.generation,
            })}
          </p>}
        </ContactsDialog>
      )}

      {toggle && (
        <ContactsDialog
          title={toggle.next ? t('rendererNext.auto.confirmEnableTitle', '启用「{name}」？', { name: toggle.task.title || toggle.task.id }) : t('rendererNext.auto.confirmDisableTitle', '暂停「{name}」？', { name: toggle.task.title || toggle.task.id })}
          description={toggle.next
            ? t('rendererNext.auto.confirmEnableDescription', '确认后只改变启用状态；本页不会立即运行任务。')
            : t('rendererNext.auto.confirmDisableDescription', '确认后停止后续调度；历史回执保持不变。')}
          onClose={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); setToggleItems([]); } }}
          initialFocus="[data-auto-toggle-cancel]"
          footer={<>
            <Button label={t('common.cancel', '取消')} attrs={{ 'data-auto-toggle-cancel': '' }} disabled={toggleBusy}
              onClick={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); setToggleItems([]); } }} />
            <Button role="primary" attrs={{ 'data-auto-toggle-confirm': '' }} disabled={toggleBusy || toggle.blocked || toggle.policy?.background === false}
              onClick={() => void confirmToggle()}
              label={toggleBusy ? t('rendererNext.auto.toggleBusy', '正在提交…') : toggle.next ? t('auto.enable_btn', '启用') : t('auto.disable_btn', '停用')} />
          </>}>
          <div data-auto-toggle-dialog={toggle.next ? 'enable' : 'disable'}>
            <p>{t('rendererNext.auto.toggleDevice', '归属设备：{device}', { device: deviceLabel(toggle.task, device, deviceError, t) })}</p>
            {device && toggle.task.device_id && toggle.task.device_id !== device.id && (
              <p className="plugin-install-error" data-auto-toggle-device-warning>
                {t('rendererNext.auto.toggleRemoteDevice', '该任务绑定在其他设备；启用后仍由原设备执行，本机不会因此获得运行权限。')}
              </p>
            )}
            {toggle.policy && <RoutineOptions t={t} disabled={toggleBusy} value={toggle.policy}
              onChange={policy => setToggle({ ...toggle, policy })} />}
            {toggle.policy?.background === false && <p role="status">{t('personal_bot.routine_reason.routine_background_unconfirmed')}</p>}
            {toggleError && <p className="plugin-install-error" role="alert" data-auto-toggle-error>{toggleError}</p>}
            {toggleItems.length > 0 && (
              <div className="auto-toggle-issues" data-auto-toggle-requirements>
                <strong>{t('rendererNext.auto.requirementsBlocked', '依赖尚未就绪，未启用：')}</strong>
                <ul>{toggleItems.slice(0, 8).map((item, index) => {
                  const row = item && typeof item === 'object' ? item as { ref?: { kind?: string; id?: string; name?: string }; state?: string; reason?: string } : {};
                  return <li key={`${row.ref?.id || index}`}>{[row.ref?.kind, row.ref?.name || row.ref?.id, row.state, row.reason].filter(Boolean).join(' · ') || t('rendererNext.auto.requirementUnknown', '未满足的依赖')}</li>;
                })}</ul>
              </div>
            )}
          </div>
        </ContactsDialog>
      )}
    </section>
  );
}
