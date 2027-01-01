import { useCallback, useEffect, useRef, useState } from 'react';
import type { PersonalBotThreadStatusResult } from '../../../shared/personal-bot-thread-contract';
import { streamChannel } from '../api/bridge';
import { processActivity, thinkingLine, type ActivityT } from './runActivity';

export type RunPhase = 'awaiting_reconciliation' | 'review' | 'accepted' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type Operation = 'reading' | 'writing' | 'working' | 'searching' | 'collaborating' | 'organizing';
type ActiveTool = { id?: string; legacyName?: string; name: string; operation: Operation };
export type TurnActivity = {
  tools?: ActiveTool[];
  finishedTools?: string[];
  id: string;
  actorId: string;
  text: string;
  phase: 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
  operation?: Operation;
  /** Latest one-line live activity (thinking excerpt or tool action). */
  activity?: string;
  thinking?: string;
};
export type RunActivity = {
  cid: string;
  runId: string;
  sourceMessageId?: string;
  phase: RunPhase;
  turns: TurnActivity[];
};

export function runningTurns(runs: ReadonlyMap<string, RunActivity>, cid?: string) {
  return [...runs.values()].filter(run => run.cid === cid && run.phase === 'running')
    .flatMap(run => run.turns.filter(turn => turn.phase === 'running').map(turn => ({ ...turn, runId: run.runId })));
}

const MAX_RUNS = 24;
const MAX_TURNS = 16;
const MAX_TEXT = 128_000;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function executionKey(cid: string, id: string) {
  return JSON.stringify([cid, id]);
}

function clearTools(turn: TurnActivity): TurnActivity {
  return { ...turn, operation: undefined, tools: undefined, finishedTools: undefined };
}

function aggregateRunPhase(turns: readonly TurnActivity[], terminal?: TurnActivity['phase']): RunPhase {
  if (turns.some(turn => turn.phase === 'running')) return 'running';
  if (turns.some(turn => turn.phase === 'waiting')) return 'waiting';
  if (terminal === 'failed') return 'failed';
  if (terminal === 'stopped') return 'stopped';
  if (terminal === 'completed') return 'completed';
  return 'accepted';
}

function updateTurn(run: RunActivity, frame: Record<string, unknown>, msg: Record<string, unknown>, t: ActivityT): RunActivity {
  const turnId = text(frame.turn_id) || text(msg.turn_id);
  const actorId = text(frame.actor) || text(msg.from);
  if (!turnId || !actorId || actorId === 'user' || actorId === 'system') return run;
  const original = run.turns.find(turn => turn.id === turnId);
  if (original && (original.actorId !== actorId || original.phase !== 'running')) return run;
  const turn: TurnActivity = original ?? { id: turnId, actorId, phase: 'running', text: '' };
  let next: TurnActivity;
  if (frame.type === 'process') {
    const data = object(frame.data);
    const activity = processActivity(data, t);
    if (activity?.kind === 'thinking') {
      const thinking = ((turn.thinking ?? '') + activity.chunk).slice(-4000);
      next = { ...turn, thinking, activity: thinkingLine(thinking) ?? t('rendererNext.activity.thinking', '正在思考…') };
    } else if (activity?.kind === 'status') {
      next = { ...turn, activity: activity.label };
    } else if (activity?.kind === 'tool') {
      if (activity.phase === 'start') {
        const tools = turn.tools ?? [];
        // Never confuse a synthesized id with a real transport id. Anonymous
        // calls can overlap, including multiple calls with the same name.
        if (activity.id && (turn.finishedTools?.includes(activity.id) || tools.some(tool => tool.id === activity.id))) return run;
        const identity = activity.id ? { id: activity.id } : { legacyName: activity.toolName };
        const active = { ...identity, name: activity.label, operation: activity.operation };
        next = { ...turn, thinking: '', tools: [...tools, active], operation: activity.operation, activity: activity.label };
      } else {
        if (activity.id && turn.finishedTools?.includes(activity.id)) return run;
        const tools = turn.tools ?? [];
        let index = activity.id ? tools.findIndex(tool => tool.id === activity.id) : -1;
        // Some runtimes only supply an ID on end. Fall back to exactly one
        // compatible anonymous start, never to an unrelated identified call.
        if (index < 0) {
          for (let i = tools.length - 1; i >= 0; i--) {
            if (tools[i].id || (activity.toolName && tools[i].legacyName !== activity.toolName)) continue;
            index = i;
            break;
          }
        }
        const remaining = tools.filter((_, i) => i !== index);
        const latest = remaining.at(-1);
        const finishedTools = activity.id
          ? [...new Set([...(turn.finishedTools ?? []), activity.id])].slice(-32)
          : turn.finishedTools;
        next = { ...turn, thinking: '', tools: remaining.length ? remaining : undefined,
          finishedTools: finishedTools?.length ? finishedTools : undefined,
          operation: latest?.operation, activity: latest?.name };
      }
    } else if (data.type === 'delta' && data._thinking !== true && text(data.text)) {
      next = { ...turn, operation: undefined, activity: undefined, thinking: '', text: (turn.text + text(data.text)).slice(0, MAX_TEXT) };
    } else if (!original) {
      next = turn;
    } else return run;
  } else if (frame.type === 'turn_silent') {
    next = { ...clearTools(turn), text: '', phase: frame.error ? 'failed' : 'completed', activity: undefined, thinking: '' };
  } else if (frame.type === 'message' && (frame.turn_end === true || msg.turn_end === true)) {
    const phase = msg.terminal_status === 'cancelled' ? 'stopped' : msg.terminal_status === 'waiting_input' || msg.form ? 'waiting'
      : msg.terminal_status === 'failed' || msg.failure_kind ? 'failed' : 'completed';
    // Keep the final visible draft until the timeline has this turn. An
    // acknowledgement can arrive before the matching history page.
    next = { ...clearTools(turn), phase, activity: undefined, thinking: '', text: phase === 'completed' ? turn.text : '' };
  } else if (frame.type === 'message' && typeof frame.seg === 'number' && original) {
    next = { ...turn, text: '', activity: undefined, thinking: '' };
  } else return run;
  const turns = original ? run.turns.map(item => item === original ? next : item) : [...run.turns, next].slice(-MAX_TURNS);
  const runPhase = frame.type === 'process'
    ? 'running'
    : (frame.type === 'message' || frame.type === 'turn_silent')
      ? aggregateRunPhase(turns, next.phase)
      : run.phase;
  return { ...run, phase: runPhase, turns };
}

const isTerminal = (phase: RunPhase) => phase === 'completed' || phase === 'failed' || phase === 'stopped';

function storeRun(previous: Map<string, RunActivity>, run: RunActivity) {
  const key = executionKey(run.cid, run.runId);
  const result = new Map(previous);
  result.delete(key);
  result.set(key, run);
  if (result.size > MAX_RUNS) result.delete(result.keys().next().value!);
  return result;
}

export function projectFrame(previous: Map<string, RunActivity>, cid: string, value: unknown, t: ActivityT) {
  const outer = object(value);
  const wrapped = object(outer.event);
  const frame = outer.type === 'event' ? (wrapped.stream === 'group' ? object(wrapped.data) : {}) : outer;
  if (frame.cid !== cid) return previous;
  const msg = frame.type === 'message' || frame.type === 'run_summary_updated' ? object(frame.msg) : {};
  const summary = object(msg.run_summary);
  const runId = text(frame.run_id) || text(msg.run_id);
  if (!runId) return previous;
  const key = executionKey(cid, runId);
  const existing = previous.get(key);
  const run: RunActivity = existing ?? { cid, runId, phase: 'accepted', turns: [] };
  if (isTerminal(run.phase) && frame.type !== 'accepted') {
    const turnId = text(frame.turn_id) || text(msg.turn_id);
    const knownTurn = turnId ? run.turns.find(turn => turn.id === turnId) : undefined;
    const canAdvance = frame.type === 'process' && Boolean(turnId) && (!knownTurn || knownTurn.phase === 'running')
      || frame.type === 'message' && (frame.turn_end === true || msg.turn_end === true)
      || frame.type === 'turn_silent' && Boolean(turnId) && (!knownTurn || knownTurn.phase === 'running');
    if (!canAdvance) return previous;
  }
  let updated: RunActivity;
  if (frame.type === 'accepted') {
    const sourceMessageId = text(frame.message_id);
    if (!sourceMessageId || (run.sourceMessageId && sourceMessageId !== run.sourceMessageId)) return previous;
    updated = { ...run, sourceMessageId };
  } else if (summary.run_id === runId) {
    const phase = summary.status === 'completed' ? 'completed' : summary.status === 'failed' ? 'failed' :
      summary.status === 'stopped' ? 'stopped' : summary.status === 'blocked' ? 'waiting' : undefined;
    if (!phase) return previous;
    updated = { ...run, phase, turns: run.turns.map(turn => ({ ...clearTools(turn), text: '' })) };
  } else {
    updated = updateTurn(run, frame, msg, t);
    if (updated === run) return previous;
  }
  return storeRun(previous, updated);
}

export type SubmissionActivity = {
  event: (value: Record<string, unknown>) => void;
  recover: (value: NonNullable<PersonalBotThreadStatusResult>) => void;
  end: (disconnected?: boolean) => void;
};

/** One observer consumes each conversation stream. The dashboard and timeline
 * supply durable state if the send stream settles or the account is reopened. */
export function useThreadExecution(activeCidsJson: string, accountGeneration: { current: number }, onSettled: () => void, t: ActivityT) {
  const [runs, setRuns] = useState(() => new Map<string, RunActivity>());
  const primary = useRef(new Map<string, Set<symbol>>());
  const notify = useRef(onSettled);
  useEffect(() => { notify.current = onSettled; }, [onSettled]);

  const begin = useCallback((cid: string): SubmissionActivity => {
    const account = accountGeneration.current;
    const token = Symbol();
    const senders = primary.current.get(cid) ?? new Set<symbol>();
    senders.add(token);
    primary.current.set(cid, senders);
    let accepted: { runId: string; sourceMessageId: string } | undefined;
    let ended = false;
    return {
      event(value) {
        if (ended || account !== accountGeneration.current) return;
        if (value.type === 'accepted' && value.cid === cid) {
          const runId = text(value.run_id);
          const sourceMessageId = text(value.message_id);
          if (!runId || !sourceMessageId) return;
          accepted = { runId, sourceMessageId };
        } else if (senders.values().next().value !== token) {
          return;
        }
        setRuns(previous => projectFrame(previous, cid, value, t));
      },
      recover(status) {
        if (account !== accountGeneration.current || status.cid !== cid || status.claim?.state !== 'accepted') return;
        const { runId, messageId: sourceMessageId } = status.claim;
        if (!runId || !sourceMessageId || (accepted && (accepted.runId !== runId || accepted.sourceMessageId !== sourceMessageId))) return;
        setRuns(previous => {
          const key = executionKey(cid, runId);
          const run = previous.get(key) ?? { cid, runId, phase: 'accepted', turns: [] } satisfies RunActivity;
          if (run.sourceMessageId && run.sourceMessageId !== sourceMessageId) return previous;
          const phase = status.runStatus && !isTerminal(run.phase) ? status.runStatus : run.phase;
          return storeRun(previous, { ...run, sourceMessageId, phase,
            turns: isTerminal(phase) || phase === 'waiting' ? run.turns.map(turn => ({ ...turn, text: '', activity: undefined, thinking: '' })) : run.turns });
        });
      },
      end(disconnected) {
        if (ended) return;
        ended = true;
        senders.delete(token);
        if (!senders.size && primary.current.get(cid) === senders) primary.current.delete(cid);
        if (account !== accountGeneration.current) return;
        const identity = accepted;
        if (disconnected && identity) setRuns(previous => {
          const run = previous.get(executionKey(cid, identity.runId));
          if (!run || run.sourceMessageId !== identity.sourceMessageId
            || (run.phase !== 'running' && run.phase !== 'accepted')) return previous;
          return storeRun(previous, { ...run, phase: 'interrupted' });
        });
        notify.current();
      },
    };
  }, [accountGeneration, t]);

  useEffect(() => {
    const account = accountGeneration.current;
    let live = true;
    const handles = (JSON.parse(activeCidsJson) as string[]).map(cid => {
      try {
        const handle = streamChannel<Record<string, unknown>>('groupChat.events', { cid }, value => {
          if (!live || account !== accountGeneration.current || primary.current.has(cid)) return;
          setRuns(previous => projectFrame(previous, cid, value, t));
          if (value.type === 'message' || value.type === 'turn_silent' || value.type === 'aborted') notify.current();
        });
        void handle.promise.catch(() => { if (live && account === accountGeneration.current) notify.current(); });
        return handle;
      } catch { return undefined; }
    });
    return () => { live = false; handles.forEach(handle => handle?.cancel()); };
  }, [accountGeneration, activeCidsJson, t]);

  return { runs, begin };
}
