import { describe, expect, it, vi } from 'vitest';
import { runRuntimeExecutionLoop } from '../../../../../src/main/features/cogseed_runtime/kernel/execution-loop';
import type { RuntimeModelAdapter, RuntimeModelEvent } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import { DEFAULT_RUNTIME_TOOL_POLICY, DEFAULT_RUNTIME_KERNEL_CONFIG } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import type { RuntimeToolResult } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/file-tools';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import { createExecutionTiming } from '../../../../../src/main/util/execution-timing';

function request(overrides: Partial<RuntimeKernelRequest> = {}): RuntimeKernelRequest {
  return {
    userId: 'kernel-prediction-user',
    requestId: 'req-prediction-1',
    runtimeSessionId: 'mruntime-prediction-1',
    task: '核对库存差异',
    context: [],
    attachments: [],
    readOnlyRoots: [],
    writableRoots: [],
    toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY,
    capabilities: [],
    executionKind: 'cogseed-native',
    allowedSkillIds: [],
    skillVersionPins: [],
    ...overrides,
  };
}

function adapter(scripts: RuntimeModelEvent[][]): RuntimeModelAdapter {
  let index = 0;
  return {
    async *stream() {
      const script = scripts[Math.min(index, scripts.length - 1)];
      index += 1;
      for (const event of script) yield event;
      yield { type: 'done' };
    },
  };
}

function toolRunner(run = vi.fn(async (): Promise<RuntimeToolResult> => ({ content: 'input exists' }))) {
  return { catalog: [], run };
}

async function collect(iterable: AsyncIterable<RuntimeKernelEvent>): Promise<RuntimeKernelEvent[]> {
  const events: RuntimeKernelEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('execution timing in the loop', () => {
  it('records the phase marks and the model/tool spans for one run', async () => {
    const timing = createExecutionTiming({
      requestId: 'req-timing-1',
      clock: { now: () => 0 },
    });
    await collect(runRuntimeExecutionLoop(request({ requestId: 'req-timing-1' }), {
      modelAdapter: adapter([[
        { type: 'delta', text: '正在处理…' },
        { type: 'tool_call', call: { id: 'call-1', name: 'read_file', arguments: { path: '/tmp/a.csv' } } },
      ], [{ type: 'delta', text: '真实结论：差异 0 条。' }]]),
      toolRunner: toolRunner(),
      maxToolRounds: 3,
      timing,
    }));
    const snapshot = timing.snapshot();
    for (const phase of ['received', 'context_assembled', 'memory_loaded', 'prompt_assembled', 'first_dispatch', 'first_useful_output', 'first_action', 'completed']) {
      expect(snapshot.phaseElapsedMs[phase as keyof typeof snapshot.phaseElapsedMs]).toBeTypeOf('number');
    }
    expect(snapshot.counters.foregroundModelRequests).toBe(2);
    expect(snapshot.counters.toolCalls).toBe(1);
    expect(snapshot.durations.sumToolSpanMs).toBeGreaterThanOrEqual(0);
  });

  it('does not count a status placeholder as the first useful output', async () => {
    const timing = createExecutionTiming({ requestId: 'req-timing-2', clock: { now: () => 0 } });
    await collect(runRuntimeExecutionLoop(request({ requestId: 'req-timing-2' }), {
      modelAdapter: adapter([[
        { type: 'delta', text: '正在处理…' },
        { type: 'tool_call', call: { id: 'call-1', name: 'read_file', arguments: { path: '/tmp/a.csv' } } },
      ], [{ type: 'delta', text: '查完了：差异 0 条。' }]]),
      toolRunner: toolRunner(),
      maxToolRounds: 3,
      timing,
    }));
    const snapshot = timing.snapshot();
    // The placeholder marked a dispatch but not a useful output.
    expect(snapshot.phaseElapsedMs.first_dispatch).toBeTypeOf('number');
    expect(snapshot.phaseElapsedMs.first_useful_output).toBeTypeOf('number');
    expect(snapshot.markCounts.first_useful_output).toBe(1);
  });
});

describe('foreground-only completion', () => {
  it('has no unowned learn-side callback after the result', async () => {
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter([[{ type: 'delta', text: '任务完成。' }]]),
      toolRunner: toolRunner(),
      maxToolRounds: 1,
      ...{ memoryExtractor: () => { throw new Error('Removed callback must never run'); } },
    }));
    const result = events.find(event => event.type === 'result');
    expect(result?.text).toBe('任务完成。');
    expect(events.some(event => event.type === 'error')).toBe(false);
  });
});

// The default tool policy is a frozen object; keep this assertion so a future
// policy change that silently widened the loop has to update this file.
describe('kernel defaults', () => {
  it('keeps the default tool policy read-only', () => {
    expect(DEFAULT_RUNTIME_TOOL_POLICY.fileWrite).toBe('none');
    expect(DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds).toBeGreaterThan(0);
  });
});


describe('intent safety independent of historical prediction', () => {
  it('fails closed for a required missing barrier with no prediction dependency', async () => {
    const run = vi.fn(async (): Promise<RuntimeToolResult> => ({ content: 'must not run' }));
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter([[{ type: 'tool_call', call: { id: 'write', name: 'write_file', arguments: {} } }],
        [{ type: 'delta', text: 'Refused.' }]]),
      toolRunner: toolRunner(run), maxToolRounds: 2, requireIntentBarrier: true,
    }));
    expect(run).not.toHaveBeenCalled();
    expect(events.find(event => event.type === 'tool_result')).toMatchObject({
      text: expect.stringContaining('E_KSTAR_INTENT_BARRIER'), metadata: { isError: true },
    });
    expect(events.some(event => event.type === 'forecast')).toBe(false);
  });

  it('preserves cancellation while the independent intent barrier is pending', async () => {
    const controller = new AbortController();
    const run = vi.fn(async (): Promise<RuntimeToolResult> => ({ content: 'must not run' }));
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter([[{ type: 'tool_call', call: { id: 'write', name: 'write_file', arguments: {} } }]]),
      toolRunner: toolRunner(run), maxToolRounds: 1, requireIntentBarrier: true,
      intentBarrier: async () => { controller.abort(); },
    }, { signal: controller.signal }));
    expect(run).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('retains the outer deadline for an independent intent barrier that ignores abort', async () => {
    const run = vi.fn(async (): Promise<RuntimeToolResult> => ({ content: 'must not run' }));
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter([[{ type: 'tool_call', call: { id: 'write', name: 'write_file', arguments: {} } }],
        [{ type: 'delta', text: 'Refused.' }]]),
      toolRunner: toolRunner(run), maxToolRounds: 2, requireIntentBarrier: true, toolTimeoutMs: 20,
      intentBarrier: () => new Promise<void>(() => {}),
    }));
    expect(run).not.toHaveBeenCalled();
    expect(events.find(event => event.type === 'tool_result')).toMatchObject({
      text: expect.stringContaining('E_KSTAR_INTENT_BARRIER'), metadata: { isError: true },
    });
  });

});
