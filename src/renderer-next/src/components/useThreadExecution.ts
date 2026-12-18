import { useCallback, useEffect, useRef, useState } from 'react';
import type { PersonalBotThreadStatusResult } from '../../../shared/personal-bot-thread-contract';
import { streamChannel } from '../api/bridge';

export type RunPhase = 'awaiting_reconciliation' | 'review' | 'accepted' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type Operation = 'reading' | 'writing' | 'working';
export type TurnActivity = {
  id: string;
  actorId: string;
  text: string;
  phase: 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
  operation?: Operation;
};
export type RunActivity = {
  cid: string;
  runId: string;
  sourceMessageId?: string;
  phase: RunPhase;
  turns: TurnActivity[];
};

const MAX_RUNS = 24;
const MAX_TURNS = 16;
const MAX_TEXT = 128_000;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function executionKey(cid: string, id: string) {
  return JSON.stringify([cid, id]);
}

function projectOperation(data: Record<string, unknown>): { phase: string; operation: Operation } | undefined {
  const event = object(data.event);
  const tool = object(event.data);
  if (data.type !== 'event' || event.stream !== 'tool' || (tool.phase !== 'start' && tool.phase !== 'end')) return;
  const name = text(tool.name);
  const operation = /^(read_file|stat_file|glob|grep|search|list_)/.test(name) ? 'reading'
    : /^(write_file|edit_file|apply_patch|publish_outputs)/.test(name) ? 'writing' : 'working';
  return { phase: tool.phase, operation };
}

function updateTurn(run: RunActivity, frame: Record<string, unknown>, msg: Record<string, unknown>): RunActivity {
  const turnId = text(frame.turn_id) || text(msg.turn_id);
  const actorId = text(frame.actor) || text(msg.from);
  if (!turnId || !actorId || actorId === 'user' || actorId === 'system') return run;
  const original = run.turns.find(turn => turn.id === turnId);
  if (original && (original.actorId !== actorId || original.phase !== 'running')) return run;
  const turn: TurnActivity = original ?? { id: turnId, actorId, phase: 'running', text: '' };
  let next: TurnActivity;
  if (frame.type === 'process') {
    const data = object(frame.data);
    if (data.type === 'delta' && data._thinking !== true && text(data.text)) {
      next = { ...turn, operation: undefined, text: (turn.text + text(data.text)).slice(0, MAX_TEXT) };
    } else {
      const tool = projectOperation(data);
      if (tool?.phase === 'start') {
        next = { ...turn, operation: tool.operation };
      } else if (tool?.phase === 'end') {
        next = { ...turn, operation: undefined };
      } else if (!original) {
        next = turn;
      } else return run;
    }
  } else if (frame.type === 'turn_silent') {
    next = { ...turn, text: '', phase: frame.error ? 'failed' : 'completed' };
  } else if (frame.type === 'message' && (frame.turn_end === true || msg.turn_end === true)) {
    const phase = msg.terminal_status === 'cancelled' ? 'stopped' : msg.terminal_status === 'waiting_input' || msg.form ? 'waiting'
      : msg.terminal_status === 'failed' || msg.failure_kind ? 'failed' : 'completed';
    // Keep the final visible draft until the timeline has this turn. An
    // acknowledgement can arrive before the matching history page.
    next = { ...turn, phase, operation: undefined, text: phase === 'completed' ? turn.text : '' };
  } else if (frame.type === 'message' && typeof frame.seg === 'number' && original) {
    next = { ...turn, text: '' };
  } else return run;
  const turns = original ? run.turns.map(item => item === original ? next : item) : [...run.turns, next].slice(-MAX_TURNS);
  return { ...run, phase: frame.type === 'process' ? 'running' : run.phase, turns };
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

function projectFrame(previous: Map<string, RunActivity>, cid: string, value: unknown) {
  const outer = object(value);
  const wrapped = object(outer.event);
  const frame = outer.type === 'event' ? (wrapped.stream === 'group' ? object(wrapped.data) : {}) : outer;
  if (frame.cid !== cid) return previous;
  const msg = frame.type === 'message' ? object(frame.msg) : {};
  const summary = object(msg.run_summary);
  const runId = text(frame.run_id) || text(msg.run_id);
  if (!runId) return previous;
  const key = executionKey(cid, runId);
  const existing = previous.get(key);
  const run: RunActivity = existing ?? { cid, runId, phase: 'accepted', turns: [] };
  if (isTerminal(run.phase) && frame.type !== 'accepted') return previous;
  let updated: RunActivity;
  if (frame.type === 'accepted') {
    const sourceMessageId = text(frame.message_id);
    if (!sourceMessageId || (run.sourceMessageId && sourceMessageId !== run.sourceMessageId)) return previous;
    updated = { ...run, sourceMessageId };
  } else if (summary.run_id === runId) {
    const phase = summary.status === 'completed' ? 'completed' : summary.status === 'failed' ? 'failed' :
      summary.status === 'stopped' ? 'stopped' : summary.status === 'blocked' ? 'waiting' : undefined;
    if (!phase) return previous;
    updated = { ...run, phase, turns: run.turns.map(turn => ({ ...turn, text: '' })) };
  } else {
    updated = updateTurn(run, frame, msg);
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
export function useThreadExecution(activeCidsJson: string, accountGeneration: { current: number }, onSettled: () => void) {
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
        setRuns(previous => projectFrame(previous, cid, value));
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
            turns: isTerminal(phase) || phase === 'waiting' ? run.turns.map(turn => ({ ...turn, text: '' })) : run.turns });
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
  }, [accountGeneration]);

  useEffect(() => {
    const account = accountGeneration.current;
    let live = true;
    const handles = (JSON.parse(activeCidsJson) as string[]).map(cid => {
      try {
        const handle = streamChannel<Record<string, unknown>>('groupChat.events', { cid }, value => {
          if (!live || account !== accountGeneration.current || primary.current.has(cid)) return;
          setRuns(previous => projectFrame(previous, cid, value));
          if (value.type === 'message' || value.type === 'turn_silent' || value.type === 'aborted') notify.current();
        });
        void handle.promise.catch(() => { if (live && account === accountGeneration.current) notify.current(); });
        return handle;
      } catch { return undefined; }
    });
    return () => { live = false; handles.forEach(handle => handle?.cancel()); };
  }, [accountGeneration, activeCidsJson]);

  return { runs, begin };
}
