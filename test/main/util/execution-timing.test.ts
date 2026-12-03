import { describe, expect, it } from 'vitest';
import {
  createExecutionTiming,
  isStatusPlaceholderText,
} from '../../../src/main/util/execution-timing';

function fakeClock() {
  let current = 1_000;
  return {
    clock: { now: () => current },
    advance: (ms: number) => { current += ms; },
    set: (ms: number) => { current = ms; },
  };
}

describe('execution timing', () => {
  it('records phase elapsed times from one monotonic clock', () => {
    const { clock, advance } = fakeClock();
    const timing = createExecutionTiming({ requestId: 'req-1', traceId: 'trace-1', clock });
    timing.mark('received');
    advance(120);
    timing.mark('context_assembled');
    advance(80);
    timing.mark('memory_loaded');
    advance(5);
    timing.mark('first_dispatch');
    const snapshot = timing.snapshot();
    expect(snapshot.phaseElapsedMs).toMatchObject({
      received: 0, context_assembled: 120, memory_loaded: 200, first_dispatch: 205,
    });
    expect(snapshot.durations.totalMs).toBe(205);
    expect(snapshot.traceId).toBe('trace-1');
  });

  it('keeps the first occurrence of a phase and counts repeats', () => {
    const { clock, advance } = fakeClock();
    const timing = createExecutionTiming({ requestId: 'req-1', clock });
    timing.mark('first_useful_output');
    advance(50);
    timing.mark('first_useful_output');
    const snapshot = timing.snapshot();
    expect(snapshot.phaseElapsedMs.first_useful_output).toBe(0);
    expect(snapshot.markCounts.first_useful_output).toBe(2);
  });

  it('keeps wall clock, wait sum and tool span sum distinguishable', () => {
    const { clock, advance } = fakeClock();
    const timing = createExecutionTiming({ requestId: 'req-1', clock });
    timing.mark('received');
    advance(10);
    timing.recordModelRound({ durationMs: 400 });
    // Two overlapping reads: their span sum exceeds their wall-clock share.
    timing.recordToolCall({ durationMs: 300, concurrent: 2 });
    timing.recordToolCall({ durationMs: 300, concurrent: 2 });
    advance(20);
    timing.recordToolGap(20);
    advance(600);
    timing.mark('completed');
    const snapshot = timing.snapshot();
    expect(snapshot.durations.totalMs).toBe(630);
    expect(snapshot.durations.modelWaitMs).toBe(400);
    expect(snapshot.durations.sumToolSpanMs).toBe(600);
    expect(snapshot.durations.toolGapMs).toBe(20);
    expect(snapshot.maxConcurrentTools).toBe(2);
  });

  it('counts model rounds, retries and tool failures separately', () => {
    const timing = createExecutionTiming({ requestId: 'req-1', clock: { now: () => 0 } });
    timing.recordModelRound({ durationMs: 10 });
    timing.recordModelRound({ durationMs: 10, retry: true });
    timing.recordModelRound({ durationMs: 10, background: true });
    timing.recordToolCall({ durationMs: 1 });
    timing.recordToolCall({ durationMs: 1, isError: true });
    timing.recordToolCall({ durationMs: 1, rejected: true });
    timing.recordReuseAdoption();
    const snapshot = timing.snapshot();
    expect(snapshot.counters).toMatchObject({
      foregroundModelRequests: 2,
      backgroundModelRequests: 1,
      modelRetries: 1,
      toolCalls: 3,
      toolErrors: 1,
      toolRejections: 1,
      reuseAdoptions: 1,
    });
  });

  it('leaves unreported usage absent instead of reporting zero', () => {
    const timing = createExecutionTiming({ requestId: 'req-1', clock: { now: () => 0 } });
    timing.recordModelRound({ durationMs: 10 });
    const unset = timing.snapshot();
    expect(unset.usage.foreground.reported).toBe(false);
    expect(unset.usage.foreground.inputTokens).toBeUndefined();
    expect(unset.usage.foreground.cacheReadTokens).toBeUndefined();

    timing.recordModelRound({ durationMs: 10, usage: { inputTokens: 100, cacheReadTokens: 40 } });
    const reported = timing.snapshot();
    expect(reported.usage.foreground.reported).toBe(true);
    expect(reported.usage.foreground.inputTokens).toBe(100);
    expect(reported.usage.foreground.cacheReadTokens).toBe(40);
  });

  it('records background formation separately from the foreground task', () => {
    const { clock, advance } = fakeClock();
    const timing = createExecutionTiming({ requestId: 'req-1', clock });
    timing.mark('completed');
    advance(500);
    timing.recordBackgroundEnqueued();
    timing.recordBackgroundCompleted(1_200);
    const snapshot = timing.snapshot();
    expect(snapshot.counters.backgroundEnqueued).toBe(1);
    expect(snapshot.counters.backgroundCompleted).toBe(1);
    expect(snapshot.phaseElapsedMs.background_enqueued).toBe(500);
    expect(snapshot.counters.foregroundModelRequests).toBe(0);
  });

  it('rejects negative durations and unknown phases', () => {
    const timing = createExecutionTiming({ requestId: 'req-1', clock: { now: () => 0 } });
    expect(() => timing.recordModelRound({ durationMs: -1 })).toThrow();
    expect(() => timing.recordToolCall({ durationMs: Number.NaN })).toThrow();
    expect(() => timing.mark('nope' as never)).toThrow();
  });

  it('keeps the payload free of business text', () => {
    const timing = createExecutionTiming({ requestId: 'req-1', clock: { now: () => 0 } });
    timing.mark('received');
    const serialized = JSON.stringify(timing.snapshot());
    expect(serialized).not.toMatch(/prompt|content|text|user_message/i);
    expect(serialized).toContain('req-1');
  });
});

describe('status placeholder detection', () => {
  it('counts heartbeats as not-yet-useful output', () => {
    for (const text of ['', '   ', '正在处理', '正在处理…', '稍等', '请稍候', 'one moment', '...', '…', '好的，稍等']) {
      expect(isStatusPlaceholderText(text)).toBe(true);
    }
  });

  it('counts a real short answer as useful', () => {
    for (const text of ['已完成库存校验，差异 0 条。', 'Done: 12 rows imported.', '好的，已按 3 条规则过滤。', 'No.']) {
      expect(isStatusPlaceholderText(text)).toBe(false);
    }
  });
});
