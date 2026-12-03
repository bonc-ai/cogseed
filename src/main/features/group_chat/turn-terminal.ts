/** Extracted terminal classification (WP9). No queue, no projection side effects. */
export type TurnTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'waiting_user';

export interface TurnTerminalInput {
  status?: string | null;
  errorCode?: string | null;
  cancelled?: boolean;
  waitingForUser?: boolean;
}

export interface TurnTerminalDecision {
  terminal: TurnTerminalStatus;
  code?: string;
  /** A completed result without a registered result body is not success. */
  missingResult?: boolean;
}

export function classifyTurnTerminal(input: TurnTerminalInput): TurnTerminalDecision {
  if (input.cancelled) return { terminal: 'cancelled', ...(input.errorCode ? { code: input.errorCode } : {}) };
  if (input.waitingForUser) return { terminal: 'waiting_user' };
  const status = String(input.status ?? '').trim();
  if (status === 'cancelled') return { terminal: 'cancelled' };
  if (status === 'waiting_user') return { terminal: 'waiting_user' };
  if (status === 'completed') return { terminal: 'completed', ...(input.errorCode ? { code: input.errorCode } : {}) };
  if (status === 'failed' || status === 'recoverable') {
    return { terminal: 'failed', ...(input.errorCode ? { code: input.errorCode } : {}), missingResult: !input.errorCode };
  }
  // Unknown/absent status is never silently "completed".
  return { terminal: 'failed', code: input.errorCode ?? 'unknown_terminal_status', missingResult: !input.errorCode };
}

/** Actor-run terminal projection extracted from bus (WP9). Behavior preserved:
 *  any failure kind wins, then waiting_input, otherwise done. */
export interface ActorTerminalProjection {
  terminal: 'done' | 'failed' | 'blocked';
  reason?: string;
}

export function projectActorRunTerminal(input: {
  terminalStatus?: 'completed' | 'failed' | 'waiting_input';
  failureKind?: unknown;
  failureCode?: string;
}): ActorTerminalProjection {
  const failed = input.terminalStatus === 'failed' || Boolean(input.failureKind);
  if (failed) return { terminal: 'failed', reason: input.failureCode || 'runtime_failed' };
  if (input.terminalStatus === 'waiting_input') return { terminal: 'blocked', reason: 'waiting_user' };
  return { terminal: 'done' };
}
