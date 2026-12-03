/** WP4: actual tool executions are capped, and unexecuted proposals get a same-ID skipped result. */
import { describe, expect, it, vi } from 'vitest';

import { runRuntimeExecutionLoop } from '../../../../../src/main/features/cogseed_runtime/kernel/execution-loop';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import type { RuntimeModelAdapter } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';

function request(): RuntimeKernelRequest {
  return {
    userId: 'budget-user', requestId: 'req-budget', runtimeSessionId: 'mruntime-budget',
    task: 'Read three files.', context: [], attachments: [], readOnlyRoots: [], writableRoots: [],
    toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY, capabilities: [], executionKind: 'cogseed-native',
    allowedSkillIds: [], skillVersionPins: [],
  };
}

async function collect(stream: AsyncIterable<RuntimeKernelEvent>) {
  const events: RuntimeKernelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function adapter(requests: Array<{ tools: number; maxOutputTokens?: number }> = []): RuntimeModelAdapter {
  let round = 0;
  return {
    async *stream(request) {
      requests.push({ tools: request.tools.length, ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}) });
      if (round++ === 0) {
        for (let index = 0; index < 3; index += 1) {
          yield { type: 'tool_call', call: { id: `call-${index}`, name: 'read_file', arguments: { path: `/tmp/input-${index}` } } };
        }
      } else {
        yield { type: 'delta', text: 'Two calls were skipped by the budget.' };
      }
      yield { type: 'done' };
    },
  };
}

describe('tool-call budget', () => {
  it('executes only the admitted calls and emits skipped receipts for the rest', async () => {
    const run = vi.fn(async () => ({ content: 'ok' }));
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter(),
      toolRunner: { catalog: [], run },
      maxToolRounds: 2,
      maxToolCalls: 1,
    }));
    expect(run).toHaveBeenCalledTimes(1);
    const results = events.filter(event => event.type === 'tool_result');
    expect(results.map(event => event.metadata?.id)).toEqual(['call-0', 'call-1', 'call-2']);
    expect(results.map(event => event.metadata?.isError)).toEqual([false, true, true]);
    expect(results[1].text).toContain('E_TOOL_CALL_BUDGET');
    expect(results[2].text).toContain('E_TOOL_CALL_BUDGET');
    expect(events.some(event => event.type === 'result')).toBe(false);
    expect(events.at(-1)?.metadata).toMatchObject({ code: 'tool_call_limit', incomplete: true, reply: 'Two calls were skipped by the budget.' });
  });

  it('uses one tools-disabled, capped wrap-up round after the budget is exhausted', async () => {
    const requests: Array<{ tools: number; maxOutputTokens?: number }> = [];
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter(requests),
      toolRunner: { catalog: [], run: async () => ({ content: 'ok' }) },
      maxToolRounds: 2,
      maxToolCalls: 1,
    }));
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ tools: 0, maxOutputTokens: 1200 });
    expect(events.at(-1)?.metadata?.reply).toBe('Two calls were skipped by the budget.');
  });

  it('keeps the previous behaviour when no budget is provided', async () => {
    const run = vi.fn(async () => ({ content: 'ok' }));
    await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter(),
      toolRunner: { catalog: [], run },
      maxToolRounds: 2,
    }));
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not charge pre-gated proposals against the budget', async () => {
    const run = vi.fn(async () => ({ content: 'ok' }));
    const events = await collect(runRuntimeExecutionLoop(request(), {
      modelAdapter: adapter(),
      toolRunner: { catalog: [], run },
      maxToolRounds: 2,
      maxToolCalls: 2,
    }));
    expect(run).toHaveBeenCalledTimes(2);
    const results = events.filter(event => event.type === 'tool_result');
    expect(results.filter(event => event.metadata?.isError === true)).toHaveLength(1);
  });
});
