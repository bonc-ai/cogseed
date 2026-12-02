import { describe, expect, it } from 'vitest';

import {
  admitToolBatch,
  createFailureWindow, observeFailureWindow,
  decideRetry,
  normalizeRetryAfterMs,
  normalizeToolCallBudget,
  TOOL_FAILURE_LIMITS,
} from '../../../src/main/util/execution-policy';

describe('retry policy', () => {
  const base = { category: 'network' as const, attempt: 0, visibleOutput: false, effectStarted: false };

  it('stops immediately for cancelled/auth/config/other', () => {
    for (const category of ['cancelled', 'auth', 'config', 'other'] as const) {
      expect(decideRetry({ ...base, category })).toMatchObject({ action: 'stop' });
    }
  });

  it('never replays after visible output or a started side effect', () => {
    expect(decideRetry({ ...base, visibleOutput: true })).toEqual({ action: 'stop', code: 'retry_stop_visible_output' });
    expect(decideRetry({ ...base, effectStarted: true })).toEqual({ action: 'stop', code: 'retry_stop_effect_started' });
  });

  it('allows at most two extra attempts with bounded backoff', () => {
    const first = decideRetry(base, { random: () => 0.5 });
    expect(first.action).toBe('retry');
    if (first.action === 'retry') expect(first.delayMs).toBeGreaterThanOrEqual(500);
    const second = decideRetry({ ...base, attempt: 1 }, { random: () => 0 });
    expect(second.action).toBe('retry');
    if (second.action === 'retry') expect(second.delayMs).toBeGreaterThanOrEqual(1_000);
    expect(decideRetry({ ...base, attempt: 2 })).toEqual({ action: 'stop', code: 'retry_exhausted' });
  });

  it('respects a provider wait without truncating it to the client cap', () => {
    const decision = decideRetry({ ...base, retryAfterMs: 30_000, idleAllowanceMs: 60_000 });
    expect(decision).toEqual({ action: 'retry', delayMs: 30_000 });
  });

  it('stops when the provider wait exceeds the remaining idle allowance', () => {
    expect(decideRetry({ ...base, retryAfterMs: 30_000, idleAllowanceMs: 10_000 }))
      .toEqual({ action: 'stop', code: 'retry_delay_exceeds_idle' });
  });

  it('rejects invalid retry metadata defensively', () => {
    expect(decideRetry({ ...base, retryAfterMs: -1 })).toEqual({ action: 'stop', code: 'retry_stop_invalid_retry_after' });
    expect(decideRetry({ ...base, idleAllowanceMs: Number.NaN }))
      .toEqual({ action: 'stop', code: 'retry_stop_invalid_idle_allowance' });
    expect(decideRetry({ ...base, attempt: -1 })).toEqual({ action: 'stop', code: 'retry_stop_invalid_attempt' });
  });
});

describe('Retry-After normalization', () => {
  it('parses seconds and HTTP dates into non-negative ms', () => {
    expect(normalizeRetryAfterMs('2')).toBe(2_000);
    expect(normalizeRetryAfterMs(1500)).toBe(1500);
    expect(normalizeRetryAfterMs(new Date(Date.now() + 5_000).toUTCString())).toBeGreaterThan(3_000);
  });

  it('treats malformed, negative and past values as absent', () => {
    for (const value of ['abc', '-3', '', Number.NaN, Number.POSITIVE_INFINITY, new Date(Date.now() - 5_000).toUTCString()]) {
      expect(normalizeRetryAfterMs(value)).toBeUndefined();
    }
  });
});

describe('tool-call budget', () => {
  it('admits up to the remaining slots and reports skipped proposals', () => {
    expect(admitToolBatch(undefined, 5, 3)).toEqual({ admitted: 3, skipped: 0 });
    expect(admitToolBatch(5, 3, 4)).toEqual({ admitted: 2, skipped: 2 });
    expect(admitToolBatch(5, 5, 2)).toEqual({ admitted: 0, skipped: 2 });
    expect(admitToolBatch(0, 0, 1)).toEqual({ admitted: 0, skipped: 1 });
  });

  it('rejects invalid budgets instead of widening them', () => {
    expect(() => admitToolBatch(-1, 0, 1)).toThrow(/invalid tool call budget/);
    expect(() => admitToolBatch(1.5, 0, 1)).toThrow(/invalid tool call budget/);
    expect(() => admitToolBatch(1, -1, 1)).toThrow(/invalid executed/);
    expect(() => admitToolBatch(1, 0, -1)).toThrow(/invalid executable/);
  });

  it('normalizes optional request fields and rejects illegal values', () => {
    expect(normalizeToolCallBudget(undefined)).toBeUndefined();
    expect(normalizeToolCallBudget(null)).toBeUndefined();
    expect(normalizeToolCallBudget(0)).toBe(0);
    expect(normalizeToolCallBudget(12)).toBe(12);
    for (const value of [-1, 1.5, '3', Number.NaN, 10_001]) {
      expect(() => normalizeToolCallBudget(value)).toThrow(/invalid max_tool_calls/);
    }
  });

  it('keeps the public failure limits', () => {
    expect(TOOL_FAILURE_LIMITS).toEqual({ maxSameKind: 3, maxTotal: 6, window: 12 });
  });
});

describe('failure window', () => {
  it('trips after three identical failures inside the window', async () => {
    const { createFailureWindow, observeFailureWindow } = await import('../../../src/main/util/execution-policy');
    const state = createFailureWindow();
    expect(observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' }).tripped).toBe(false);
    expect(observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' }).tripped).toBe(false);
    expect(observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' })).toMatchObject({ tripped: true });
  });

  it('trips after six counted failures without progress', async () => {
    const { createFailureWindow, observeFailureWindow } = await import('../../../src/main/util/execution-policy');
    const state = createFailureWindow();
    for (let index = 0; index < 5; index += 1) {
      expect(observeFailureWindow(state, { tool: `tool_${index}`, isError: true, code: `E_${index}` }).tripped).toBe(false);
    }
    expect(observeFailureWindow(state, { tool: 'tool_5', isError: true, code: 'E_5' })).toMatchObject({ tripped: true });
  });

  it('retires a group on its own success and resets the no-progress counter', async () => {
    const { createFailureWindow, observeFailureWindow } = await import('../../../src/main/util/execution-policy');
    const state = createFailureWindow();
    observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' });
    observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' });
    observeFailureWindow(state, { tool: 'read_file', isError: false });
    observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' });
    expect(observeFailureWindow(state, { tool: 'read_file', isError: true, code: 'E_BAD_INPUT' }).tripped).toBe(false);
  });
});

// Both production entry points must make identical window decisions.
describe('Core/Runtime failure-window parity', () => {
  it.each([
    ['[E_BAD_INPUT] invalid input', true],
    ['fetch failed: ECONNRESET', false],
    ['[E_RESULT_TRUNCATED] retrieve another page', false],
    ['[E_RUNTIME_PERMISSION_DENIED] forbidden', true],
  ])('agrees for %s', async (content, shouldTrip) => {
    const { createToolFailureGuard } = await import('../../../src/main/model/core-agent/tool-failure-guard');
    const core = createToolFailureGuard();
    const runtime = createFailureWindow();
    let coreTrip = false;
    let runtimeTrip = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const observation = { tool: 'read_file', input: { path: '/fixture/bad' }, content, isError: true };
      coreTrip = core.observe(observation).action === 'endTurn';
      runtimeTrip = observeFailureWindow(runtime, observation).tripped;
      if (attempt < 2) {
        const other = { tool: 'read_file', input: { path: `/fixture/other-${attempt}` }, content: 'ok', isError: false };
        core.observe(other); observeFailureWindow(runtime, other);
      }
    }
    expect(coreTrip).toBe(shouldTrip);
    expect(runtimeTrip).toBe(shouldTrip);
  });
});
