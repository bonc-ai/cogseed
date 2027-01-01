import type { RunRecord } from './run_store';
import type { TaskTerminalStatus } from './execution-event-projection';
import type { CogSeedTaskEventType } from '../cogseed_backend/types';
import { EVENT_STATUS } from '../cogseed_backend/task-status';

/** Extracted terminal classification (WP9). No queue, no projection side effects. */
export type TurnTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'waiting_user';

export function actorTurnOutcome(input: {
  aborted: boolean;
  waiting: boolean;
  errText: string | null;
  actorRunStatus: import('../agent_runtime_stats').AgentRunStatus;
  failureKind?: unknown;
}): TaskTerminalStatus {
  return resolveTurnOutcome({
    terminalStatus: input.aborted ? 'cancelled' : input.waiting ? 'waiting_input' : undefined,
    failureKind: input.errText || input.failureKind || input.actorRunStatus === 'error' || input.actorRunStatus === 'failure',
  });
}

export function taskStatusFromTurn(status: TaskTerminalStatus): TurnTerminalStatus {
  return status === 'waiting_input' ? 'waiting_user' : status;
}

/** Cancellation is a process event. It must not synthesize a reply. */
export function replyStatusForEvent(type: CogSeedTaskEventType): Exclude<TaskTerminalStatus, 'cancelled'> | undefined {
  const status = EVENT_STATUS.get(type);
  if (status === 'waiting_user') return 'waiting_input';
  if (status === 'completed' || status === 'failed') return status;
  return undefined;
}

export function durableRunOutcome(run: Pick<RunRecord, 'status' | 'actors'>): TaskTerminalStatus {
  if (run.status === 'stopped') return 'cancelled';
  if (run.status === 'completed') return 'completed';
  return run.actors.some(actor => actor.terminal === 'blocked' && actor.reason === 'waiting_user')
    ? 'waiting_input' : 'failed';
}

export interface ActorTerminalProjection {
  terminal: 'done' | 'failed' | 'blocked' | 'stopped';
  reason?: string;
}

interface ActorOutcome {
  terminalStatus?: TaskTerminalStatus;
  failureKind?: unknown;
  failureCode?: string;
}

/** An explicit user wait owns the turn even if its prompt carries a diagnostic.
 * A failure cannot be promoted to success by a stale completed hint. */
export function resolveTurnOutcome(input: ActorOutcome): TaskTerminalStatus {
  if (input.terminalStatus === 'cancelled' || input.terminalStatus === 'waiting_input') return input.terminalStatus;
  if (input.failureKind || input.terminalStatus === 'failed') return 'failed';
  return 'completed';
}

export function projectActorRunTerminal(input: ActorOutcome): ActorTerminalProjection {
  switch (resolveTurnOutcome(input)) {
    case 'cancelled': return { terminal: 'stopped', reason: 'user_stopped' };
    case 'failed': return { terminal: 'failed', reason: input.failureCode || 'runtime_failed' };
    case 'waiting_input': return { terminal: 'blocked', reason: 'waiting_user' };
    case 'completed': return { terminal: 'done' };
  }
}
