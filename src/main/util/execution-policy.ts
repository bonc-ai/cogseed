import { classifyToolFailure, excludesFailureWindow, leadingErrorCode, operationKey } from './tool-failure-identity';

/**
 * Shared pure execution policy (execution-layer plan D04/D05, WP3/WP4).
 *
 * Both the desktop Core wrapper and the native Runtime loop depend on these
 * decisions instead of keeping their own copies. Nothing here performs I/O,
 * reads settings or grants permission; callers pass observations and act.
 */

/** Hard caps shared by both entry points (D05). */
export const TOOL_FAILURE_LIMITS = Object.freeze({
  /** Same operation/code failures inside the recovery window. */
  maxSameKind: 3,
  /** Counted failures without a successful observation. */
  maxTotal: 6,
  /** Effective observations kept per failure group. */
  window: 12,
});

export type RetryCategory = 'cancelled' | 'auth' | 'config' | 'rate_limit' | 'network' | 'server' | 'other';

export interface RetryObservation {
  category: RetryCategory;
  /** Initial request is attempt 0. */
  attempt: number;
  /** Any non-placeholder text already shown for this request. */
  visibleOutput: boolean;
  /** A tool side effect of this model round already started. */
  effectStarted: boolean;
  /** Provider `Retry-After`, already normalized to finite non-negative ms. */
  retryAfterMs?: number;
  /** Remaining idle allowance; 0/undefined means unknown (no retry). */
  idleAllowanceMs?: number;
}

export type RetryDecision =
  | { action: 'stop'; code: string }
  | { action: 'retry'; delayMs: number };

const BACKOFF_BASE_MS = [500, 1_000] as const;
const CLIENT_BACKOFF_CAP_MS = 5_000;
const MAX_EXTRA_ATTEMPTS = 2;
const JITTER_RATIO = 0.2;

/**
 * Parse `Retry-After` (seconds or HTTP date) into finite non-negative ms.
 * Malformed, negative or non-finite values are "not provided", never a 0 delay
 * that would turn a provider request into a hot retry.
 */
export function normalizeRetryAfterMs(value: unknown, now: Date = new Date()): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1_000) : undefined;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  const delta = at - now.getTime();
  return delta >= 0 ? Math.round(delta) : undefined;
}

/**
 * Decide whether one model request may be retried. Provider adapters only
 * report errors; the owning execution loop calls this and applies the delay.
 */
export function decideRetry(
  observation: RetryObservation,
  options: { random?: () => number } = {},
): RetryDecision {
  const category = observation?.category;
  if (category === 'cancelled') return { action: 'stop', code: 'retry_stop_cancelled' };
  if (category === 'auth') return { action: 'stop', code: 'retry_stop_auth' };
  if (category === 'config') return { action: 'stop', code: 'retry_stop_config' };
  if (category !== 'rate_limit' && category !== 'network' && category !== 'server') {
    return { action: 'stop', code: 'retry_stop_unclassified' };
  }
  if (observation.visibleOutput) return { action: 'stop', code: 'retry_stop_visible_output' };
  if (observation.effectStarted) return { action: 'stop', code: 'retry_stop_effect_started' };
  if (!Number.isInteger(observation.attempt) || observation.attempt < 0) {
    return { action: 'stop', code: 'retry_stop_invalid_attempt' };
  }
  if (observation.attempt >= MAX_EXTRA_ATTEMPTS) return { action: 'stop', code: 'retry_exhausted' };

  const random = options.random ?? Math.random;
  const base = BACKOFF_BASE_MS[Math.min(observation.attempt, BACKOFF_BASE_MS.length - 1)];
  const jitterCap = Math.floor(base * JITTER_RATIO);
  const jitter = jitterCap > 0 ? Math.floor(Math.max(0, Math.min(1, random())) * (jitterCap + 1)) : 0;
  let delayMs = Math.min(CLIENT_BACKOFF_CAP_MS, base + jitter);
  if (observation.retryAfterMs !== undefined) {
    if (!Number.isFinite(observation.retryAfterMs) || observation.retryAfterMs < 0) {
      return { action: 'stop', code: 'retry_stop_invalid_retry_after' };
    }
    // A provider's legitimate wait is never shortened to the client cap; it
    // must simply fit the remaining idle allowance.
    delayMs = Math.max(delayMs, Math.round(observation.retryAfterMs));
  }
  const allowance = observation.idleAllowanceMs;
  if (allowance !== undefined) {
    if (!Number.isFinite(allowance) || allowance < 0) {
      return { action: 'stop', code: 'retry_stop_invalid_idle_allowance' };
    }
    if (delayMs > allowance) return { action: 'stop', code: 'retry_delay_exceeds_idle' };
  }
  return { action: 'retry', delayMs };
}

export interface ToolCallBudgetAdmission {
  admitted: number;
  skipped: number;
}

/**
 * Allocate remaining tool-call slots. Only proposals that passed local checks
 * and will actually start count; skipped proposals get their own result later.
 * A `limit` that is not a non-negative integer is a programming error here —
 * argument normalization must reject it before this point.
 */
export function admitToolBatch(
  limit: number | undefined,
  executed: number,
  executable: number,
): ToolCallBudgetAdmission {
  if (!Number.isInteger(executable) || executable < 0) throw new Error('invalid executable tool count');
  if (!Number.isInteger(executed) || executed < 0) throw new Error('invalid executed tool count');
  if (limit === undefined) return { admitted: executable, skipped: 0 };
  if (!Number.isInteger(limit) || limit < 0) throw new Error('invalid tool call budget');
  const admitted = Math.max(0, Math.min(executable, limit - executed));
  return { admitted, skipped: executable - admitted };
}

/** Validate an optional budget field from a request boundary. */
export function normalizeToolCallBudget(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error('invalid max_tool_calls');
  }
  return value;
}

export interface FailureWindowObservation {
  tool: string;
  isError: boolean;
  /** Stable error identity; raw message bodies must not be used. */
  code?: string;
  input?: unknown;
  workingDir?: string;
  content?: string;
}

export type FailureWindowDecision =
  | { tripped: false }
  | { tripped: true; code: string; countedFailures: number };

export interface FailureWindowState {
  observation: number;
  totalFailures: number;
  groups: Map<string, { attempts: number[] }>;
}

export function createFailureWindow(): FailureWindowState {
  return { observation: 0, totalFailures: 0, groups: new Map() };
}

/**
 * Runtime-side 3/6/12 failure window. Success retires its own group and the
 * no-progress counter; unrelated successes do not erase a repeated dead end.
 * Transient/network failures are excluded by the caller (they never reach here).
 */
export function observeFailureWindow(
  state: FailureWindowState,
  observation: FailureWindowObservation,
  limits: { maxSameKind: number; maxTotal: number; window: number } = TOOL_FAILURE_LIMITS,
): FailureWindowDecision {
  if (observation.isError && observation.content !== undefined && excludesFailureWindow(observation.content)) return { tripped: false };
  const code = observation.code ?? (observation.content !== undefined
    ? leadingErrorCode(observation.content) ?? classifyToolFailure(observation.content).code : 'unknown');
  const operation = operationKey(observation);
  state.observation += 1;
  for (const [key, group] of state.groups) {
    group.attempts = group.attempts.filter(index => state.observation - index < limits.window);
    if (!group.attempts.length) state.groups.delete(key);
  }
  const key = `${operation}:${code}`;
  if (!observation.isError) {
    // A success retires every failure group for that tool, not just the
    // synthetic no-code key.
    for (const groupKey of state.groups.keys()) {
      if (groupKey.startsWith(`${operation}:`)) state.groups.delete(groupKey);
    }
    state.totalFailures = 0;
    return { tripped: false };
  }
  state.totalFailures += 1;
  const group = state.groups.get(key) ?? { attempts: [] };
  group.attempts.push(state.observation);
  state.groups.set(key, group);
  if (group.attempts.length >= limits.maxSameKind || state.totalFailures >= limits.maxTotal) {
    return { tripped: true, code: code === 'unknown' ? 'tool_error_unclassified' : code, countedFailures: state.totalFailures };
  }
  return { tripped: false };
}
