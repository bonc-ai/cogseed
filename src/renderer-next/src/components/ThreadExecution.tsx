import { BrowserTaskActions } from './BrowserTaskActions';
import { AssistantReply } from './AssistantReply';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { groupChatAbortContract } from '../../../shared/personal-bot-actions-contract';
import { invokeContract } from '../api/bridge';
import type { AgentSummary } from '../api/agents';
import type { ThreadTask } from '../api/directory';
import type { useI18n } from '../i18n';
import { Avatar, externalIdentity } from './Avatar';
import { BotDetailAction } from './BotDetailArtifacts';
import { formatExecutionElapsed } from './runActivity';
import type { Operation, RunActivity, RunPhase } from './useThreadExecution';
import { _stripSurvivingStructuralBlocks as stripStructuralBlocksForDisplay } from './structuralBlocks';
import { StatusPill } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];

export type ExecutionTask = ThreadTask & { childForms?: ThreadTask[] };

function needsInput(task?: ExecutionTask) {
  return task?.status === 'waiting_user' || Boolean(task?.blockedBy || task?.waitingFor
    || task?.childForms?.some(child => child.status === 'waiting_user' && child.waitingFor));
}

export function taskIsExecuting(task: ThreadTask) {
  return task.status === 'queued' || task.status === 'running' || task.status === 'background';
}

export function executionPhase(task?: ExecutionTask, live?: RunActivity): RunPhase | undefined {
  if (task?.status === 'awaiting_reconciliation') return 'awaiting_reconciliation';
  if (task?.status === 'cancelled') return 'stopped';
  if (task?.status === 'failed') return 'failed';
  if (task?.status === 'completed') return task.reviewStatus === 'waiting_confirmation' ? 'review' : 'completed';
  if (needsInput(task)) return 'waiting';
  if (task?.status === 'recoverable') return 'interrupted';
  if (live?.phase === 'stopped' || live?.phase === 'failed' || live?.phase === 'completed' || live?.phase === 'waiting') return live.phase;
  if (task?.status === 'running' || task?.status === 'background') return 'running';
  if (task?.status === 'created' || task?.status === 'queued') return live?.phase === 'running' ? 'running' : 'accepted';
  return live?.phase;
}

const toolLabels: Record<Operation, string> = {
  searching: '正在检索资料', collaborating: '正在协调助手', organizing: '正在整理信息',
  reading: '正在读取资料', writing: '正在写入产物', working: '正在处理步骤',
};

function phaseLabel(phase: Exclude<RunPhase, 'completed'>, external: boolean, t: T) {
  switch (phase) {
    case 'awaiting_reconciliation': return t('personal_bot.delegation.awaiting_reconciliation');
    case 'accepted': return t('rendererNext.execution.queuedActor');
    case 'running': return t('rendererNext.execution.preparing');
    case 'waiting': return t('rendererNext.execution.waiting', '等待你处理');
    case 'failed': return t('personal_bot.status.failed', '失败');
    case 'stopped': return external ? t('rendererNext.execution.localStopped', '本地已停止') : t('rendererNext.execution.stopped', '已停止');
    case 'review': return t('rendererNext.execution.review', '待复核');
    case 'interrupted': return t('rendererNext.execution.interrupted', '等待状态更新');
  }
}

export function ThreadExecution({ cid, runId, phase, task, live, hasReply, participantIds, externalIds, settledTurns, actors,
  catalogLoaded, t, accountGeneration, onReadTask, onRefresh, readOnly, onRetry }: {
  readOnly: boolean;
  cid: string;
  runId: string;
  phase: Exclude<RunPhase, 'completed'>;
  hasReply: boolean;
  task?: ExecutionTask;
  live?: RunActivity;
  participantIds: string[];
  externalIds: string[];
  settledTurns?: ReadonlySet<string>;
  actors: ReadonlyMap<string, AgentSummary>;
  catalogLoaded: boolean;
  t: T;
  accountGeneration: { current: number };
  onReadTask: (id: string) => void;
  onRefresh: () => void;
  onRetry?: () => void | Promise<void>;
}) {
  const [stop, setStop] = useState<'idle' | 'sending' | 'requested' | 'unconfirmed' | 'failed'>('idle');
  // Some runs (notably a waiting one-off invitation) have no CogSeed task
  // record. The host durable stop succeeds, but no task refresh can flip the
  // phase prop, so keep the acknowledged stop locally instead of showing
  // “stop unconfirmed” and leaving a dead Stop button behind.
  const [locallyStopped, setLocallyStopped] = useState(false);
  const [retryState, setRetryState] = useState<'idle' | 'sending' | 'failed'>('idle');
  const [retryError, setRetryError] = useState('');
  const mounted = useRef(false);
  const stopping = useRef<symbol | null>(null);
  const retrying = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (phase !== 'failed') {
      setRetryState('idle');
      setRetryError('');
    }
  }, [phase]);
  useEffect(() => { setLocallyStopped(false); }, [runId]);

  const turns = live?.turns ?? [];
  const collaboratorStatus = new Map(task?.collaborators?.map(person => [person.agentId, person.status]));
  const actorIds = Array.from(new Set([...participantIds, ...collaboratorStatus.keys(), ...turns.map(turn => turn.actorId)]));
  const external = actorIds.some(id => externalIds.includes(id) || actors.get(id)?.runtime?.kind === 'p3394-gateway');
  const effectivePhase = locallyStopped ? 'stopped' : phase;
  const active = effectivePhase === 'running' || effectivePhase === 'accepted';
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    // Prefer the host-owned start timestamp so a reconnect does not make a
    // long-running task look new. Accepted runs without a persisted task start
    // from the first visible execution frame.
    const started = task?.executionStartedAt ? Date.parse(task.executionStartedAt) : NaN;
    const start = Number.isFinite(started) ? started : Date.now();
    let timer: number | undefined;
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        update();
        timer = window.setInterval(update, 1_000);
      } else if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    update();
    if (document.visibilityState === 'visible') timer = window.setInterval(update, 1_000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, cid, runId, task?.executionStartedAt]);
  const canStop = active && !readOnly;
  const canRetry = effectivePhase === 'failed' && !readOnly && Boolean(onRetry);
  const terminal = effectivePhase === 'awaiting_reconciliation' || effectivePhase === 'review'
    || effectivePhase === 'failed' || effectivePhase === 'stopped';
  const liveBody = effectivePhase === 'running' || effectivePhase === 'interrupted';
  const pending = turns.filter(turn => !settledTurns?.has(turn.id));
  const runningTurn = pending.filter(turn => turn.phase === 'running').at(-1);
  const replies = liveBody ? pending.filter(turn => turn.phase === 'running' || (turn.phase === 'completed' && !hasReply))
    .map(turn => ({ turn, text: stripStructuralBlocksForDisplay(turn.text) })).filter(reply => reply.text) : [];
  // Earlier replies and already persisted turns say nothing about the
  // current handoff. Every outstanding turn must have finished.
  const settling = pending.length > 0 && pending.every(turn => turn.phase === 'completed');
  const placeholder = active && !hasReply && !replies.length;
  const actorId = runningTurn?.actorId || participantIds[0];
  const pendingActor = actors.get(actorId) ?? actors.get(participantIds[0]);
  const stoppingNow = stop === 'sending' || stop === 'requested';
  const stopFailed = canStop && (stop === 'failed' || stop === 'unconfirmed');
  const refresh = useRef(onRefresh);
  useEffect(() => { refresh.current = onRefresh; }, [onRefresh]);
  useEffect(() => {
    if (!canStop) {
      stopping.current = null;
      setStop('idle');
      return;
    }
    if (!stoppingNow) return;
    // A missing IPC reply and an accepted abort without a terminal receipt
    // share one deadline. Expire this attempt before allowing a manual retry.
    const attempt = stopping.current;
    const account = accountGeneration.current;
    const timer = window.setTimeout(() => {
      if (account !== accountGeneration.current || stopping.current !== attempt) return;
      stopping.current = null;
      setStop('unconfirmed');
      refresh.current();
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [accountGeneration, canStop, cid, runId, stoppingNow]);
  const showElapsed = active && elapsed > 0 && !stopFailed;
  const errorRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (stopFailed) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [stopFailed]);

  function statusLabel() {
    if (canStop && stop === 'unconfirmed') return t('rendererNext.execution.stopUnconfirmed');
    if (stopFailed) return t('rendererNext.execution.stopFailed', '停止请求失败，可以重试。');
    if (canStop && stoppingNow) return t('rendererNext.execution.stopping', '已请求停止，等待确认…');
    if (effectivePhase === 'running') {
      if (placeholder && runningTurn?.activity) return runningTurn.activity;
      const operation = runningTurn?.operation;
      if (operation) return t(`rendererNext.execution.${operation}`, toolLabels[operation]);
      if (settling) return t('rendererNext.execution.finishing');
      if (replies.length) return t('rendererNext.execution.replying');
    }
    return phaseLabel(effectivePhase, external, t);
  }

  async function stopRun() {
    if (!canStop || stopping.current) return;
    const attempt = Symbol();
    stopping.current = attempt;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && account === accountGeneration.current && stopping.current === attempt;
    setStop('sending');
    try {
      const result = await invokeContract(groupChatAbortContract, { cid, run_id: runId, reason: 'user_stopped' });
      if (!result.ok) throw new Error('stop rejected');
      if (isCurrent()) {
        setStop('requested');
        setLocallyStopped(true);
        onRefresh();
      }
    } catch {
      if (!isCurrent()) return;
      stopping.current = null;
      setStop('failed');
    }
  }

  async function retryRun() {
    if (!canRetry || !onRetry || retrying.current) return;
    retrying.current = true;
    const account = accountGeneration.current;
    setRetryState('sending');
    setRetryError('');
    try {
      await onRetry();
      if (mounted.current && account === accountGeneration.current) {
        setRetryState('idle');
        setRetryError('');
      }
    } catch (err) {
      if (mounted.current && account === accountGeneration.current) {
        const message = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';
        setRetryError(message || t('rendererNext.execution.retryFailed', '重试请求失败，可以再试一次。'));
        setRetryState('failed');
      }
    } finally {
      retrying.current = false;
    }
  }

  return (
    <section className="thread-execution"
      data-thread-execution={runId} data-execution-phase={effectivePhase}
      aria-label={t('rendererNext.execution.title')}>
      {replies.map(({ turn, text }) => {
        const actor = actors.get(turn.actorId);
        return <div className="thread-execution-actor" data-execution-actor={turn.actorId} key={turn.id}>
          {actor && <Avatar identity={actor} size={30} catalogLoaded={catalogLoaded} />}
          <strong className={actor && actor.agent_id === participantIds[0] ? 'sr-only' : 'message-role'}>
            {actor?.name || t('rendererNext.roleAssistant', '助手')}
            {actor && actor.agent_id !== participantIds[0] && <span className="collaboration-kind" data-external={externalIdentity(actor)}>
              {t(externalIdentity(actor) ? 'rendererNext.collab.external' : 'rendererNext.collab.internal')}
            </span>}
          </strong>
          <AssistantReply live text={text} t={t} />
        </div>;
      })}
      <div className="thread-execution-footer" data-execution-actor={placeholder ? actorId : undefined}>
        {placeholder && pendingActor && <Avatar identity={pendingActor} size={30} catalogLoaded={catalogLoaded} />}
        {terminal
          ? <StatusPill label={phaseLabel(effectivePhase, external, t)} tone={effectivePhase === 'failed' ? 'critical' : 'neutral'} />
          : task?.browser && !readOnly && !stoppingNow && !stopFailed ? null
          : <span ref={errorRef} role={stopFailed ? 'alert' : 'status'}
              className={placeholder ? 'thread-execution-status thread-activity-line' : 'thread-execution-status'}>
            {placeholder && pendingActor && <strong className={pendingActor.agent_id === participantIds[0] ? 'sr-only' : undefined}>{pendingActor.name} · </strong>}
            {placeholder
              ? <span className="thread-activity-text hob-activity-shimmer">{statusLabel()}</span>
              : statusLabel()}
            {showElapsed && <span className="thread-execution-elapsed">
              {t('rendererNext.execution.runningFor', ' · Running for {time}', { time: formatExecutionElapsed(elapsed) })}
            </span>}
          </span>}
        {task?.browser && !readOnly && !stoppingNow && !stopFailed && <BrowserTaskActions key={task.id + task.browser.version}
          browser={task.browser} taskId={task.id} t={t} refresh={onRefresh} />}
        {canStop && <BotDetailAction label={t('personal_bot.action_stop', '停止')} disabled={stoppingNow}
          loading={stop === 'sending'} attrs={{ 'data-thread-execution-stop': '' }} onClick={() => void stopRun()} />}
        {canRetry && <BotDetailAction label={t('rendererNext.retry', '重试')}
          disabled={retryState === 'sending'} loading={retryState === 'sending'}
          attrs={{ 'data-thread-execution-retry': '' }} onClick={() => void retryRun()} />}
        {canRetry && retryState === 'failed' && <span role="alert" className="thread-execution-status">
          {retryError || t('rendererNext.execution.retryFailed', '重试请求失败，可以再试一次。')}
        </span>}
        {(terminal && effectivePhase !== 'stopped' || effectivePhase === 'waiting' || effectivePhase === 'interrupted') && task &&
          <BotDetailAction label={t('rendererNext.taskDetails', '查看详情')} onClick={() => onReadTask(task.id)} />}
      </div>
    </section>
  );
}
