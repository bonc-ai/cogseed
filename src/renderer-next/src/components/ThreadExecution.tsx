import { assistantProse } from './assistantProse';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { groupChatAbortContract } from '../../../shared/personal-bot-actions-contract';
import { invokeContract } from '../api/bridge';
import type { AgentSummary } from '../api/agents';
import type { ThreadTask } from '../api/directory';
import type { useI18n } from '../i18n';
import { Avatar, externalIdentity } from './Avatar';
import { BotDetailAction } from './BotDetailArtifacts';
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
  catalogLoaded, t, accountGeneration, onReadTask, onRefresh, readOnly }: {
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
}) {
  const [stop, setStop] = useState<'idle' | 'sending' | 'requested' | 'failed'>('idle');
  const mounted = useRef(false);
  const stopping = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const turns = live?.turns ?? [];
  const collaboratorStatus = new Map(task?.collaborators?.map(person => [person.agentId, person.status]));
  const actorIds = Array.from(new Set([...participantIds, ...collaboratorStatus.keys(), ...turns.map(turn => turn.actorId)]));
  const external = actorIds.some(id => externalIds.includes(id) || actors.get(id)?.runtime?.kind === 'p3394-gateway');
  const active = phase === 'running' || phase === 'accepted';
  const canStop = active && !readOnly;
  const terminal = phase === 'awaiting_reconciliation' || phase === 'review' || phase === 'failed' || phase === 'stopped';
  const liveBody = phase === 'running' || phase === 'interrupted';
  const pending = turns.filter(turn => !settledTurns?.has(turn.id));
  const runningTurn = pending.filter(turn => turn.phase === 'running').at(-1);
  const replies = liveBody ? pending.filter(turn => turn.phase === 'running' || (turn.phase === 'completed' && !hasReply))
    .map(turn => ({ turn, text: stripStructuralBlocksForDisplay(turn.text) })).filter(reply => reply.text) : [];
  // Only an end-of-turn event or the persisted answer signals wrap-up.
  // A pause in the token stream is not a completion signal.
  const settling = !runningTurn && (hasReply || turns.some(turn => turn.phase === 'completed'));
  const placeholder = active && !hasReply && !replies.length;
  const actorId = runningTurn?.actorId || participantIds[0];
  const pendingActor = actors.get(actorId) ?? actors.get(participantIds[0]);
  const stoppingNow = stop === 'sending' || stop === 'requested';
  const stopFailed = canStop && stop === 'failed';
  const errorRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (stopFailed) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [stopFailed]);

  function statusLabel() {
    if (stopFailed) return t('rendererNext.execution.stopFailed', '停止请求失败，可以重试。');
    if (canStop && stoppingNow) return t('rendererNext.execution.stopping', '已请求停止，等待确认…');
    if (phase === 'running') {
      const operation = runningTurn?.operation;
      if (operation) return t(`rendererNext.execution.${operation}`, toolLabels[operation]);
      if (settling) return t('rendererNext.execution.finishing');
      if (replies.length) return t('rendererNext.execution.replying');
    }
    return phaseLabel(phase, external, t);
  }

  async function stopRun() {
    if (!canStop || stopping.current) return;
    stopping.current = true;
    const account = accountGeneration.current;
    setStop('sending');
    try {
      const result = await invokeContract(groupChatAbortContract, { cid, run_id: runId, reason: 'user_stopped' });
      if (!result.ok) throw new Error('stop rejected');
      if (mounted.current && account === accountGeneration.current) {
        setStop('requested');
        onRefresh();
      }
    } catch {
      if (mounted.current && account === accountGeneration.current) setStop('failed');
      stopping.current = false;
    }
  }

  return (
    <section className="thread-execution"
      data-thread-execution={runId} data-execution-phase={phase} aria-label={t('rendererNext.execution.title', '执行进度')}>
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
          <p className="message-body" data-thread-live-reply>{assistantProse(text)}</p>
        </div>;
      })}
      <div className="thread-execution-footer" data-execution-actor={placeholder ? actorId : undefined}>
        {placeholder && pendingActor && <Avatar identity={pendingActor} size={30} catalogLoaded={catalogLoaded} />}
        {terminal
          ? <StatusPill label={phaseLabel(phase, external, t)} tone={phase === 'failed' ? 'critical' : 'neutral'} />
          : <span ref={errorRef} role={stopFailed ? 'alert' : 'status'}
              className={placeholder ? 'thread-execution-status message-body' : 'thread-execution-status'}>
            {placeholder && pendingActor && <strong className={pendingActor.agent_id === participantIds[0] ? 'sr-only' : undefined}>{pendingActor.name} · </strong>}
            {statusLabel()}
          </span>}
        {canStop && <BotDetailAction label={t('personal_bot.action_stop', '停止')} disabled={stoppingNow}
          loading={stop === 'sending'} attrs={{ 'data-thread-execution-stop': '' }} onClick={() => void stopRun()} />}
        {(terminal && phase !== 'stopped' || phase === 'waiting' || phase === 'interrupted') && task &&
          <BotDetailAction label={t('rendererNext.taskDetails', '查看详情')} onClick={() => onReadTask(task.id)} />}
      </div>
    </section>
  );
}
