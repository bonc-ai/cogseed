import { describe, expect, it } from 'vitest';

import {
  createRuntimeModelAdapter,
  normalizeRuntimeModelError,
  type RuntimeModelEvent,
  type RuntimeModelProvider,
  type RuntimeModelRequest,
  type RuntimePromptMessage,
} from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';

const baseRequest: RuntimeModelRequest = {
  userId: 'u1',
  requestId: 'req-model',
  runtimeSessionId: 'mruntime-model',
  message: 'Summarize the explicit input.',
  systemPrompt: 'Use only explicit Runtime context.',
  readOnlyRoots: [],
  tools: [],
};

async function collect(iterable: AsyncIterable<RuntimeModelEvent>): Promise<RuntimeModelEvent[]> {
  const events: RuntimeModelEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('native Runtime model adapter', () => {
  it('copies and freezes canonical messages before invoking an asynchronous provider', async () => {
    const messages: RuntimePromptMessage[] = [
      { role: 'user', content: 'TASK_BLOCK' },
      { role: 'assistant', content: 'FINAL_BLOCK' },
      { role: 'user', content: '' },
    ];
    const expected = messages.map((message) => ({ ...message }));
    let captured: RuntimeModelRequest | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const provider: RuntimeModelProvider = (request) => {
      captured = request;
      return (async function* () {
        await gate;
        yield { type: 'delta' as const, text: JSON.stringify(request.messages) };
      })();
    };
    const pending = collect(createRuntimeModelAdapter({ provider }).stream({
      ...baseRequest, message: 'LEGACY_MESSAGE_SENTINEL', messages,
    }));
    messages[0].content = 'MUTATED';
    messages.push({ role: 'assistant', content: 'INJECTED' });
    release();

    expect(await pending).toEqual([
      { type: 'delta', text: JSON.stringify(expected) },
      { type: 'done' },
    ]);
    expect(captured?.message).toBe('LEGACY_MESSAGE_SENTINEL');
    expect(captured?.messages).toEqual(expected);
    expect(captured?.messages).not.toBe(messages);
    expect(captured?.messages?.[0]).not.toBe(messages[0]);
    expect(Object.isFrozen(captured?.messages)).toBe(true);
    expect(captured?.messages?.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(messages)).toBe(false);
    expect(Object.isFrozen(messages[0])).toBe(false);
  });

  it('creates a fresh frozen legacy user block for each provider invocation', async () => {
    const seen: RuntimeModelRequest[] = [];
    const provider: RuntimeModelProvider = async function* (request) { seen.push(request); };
    const adapter = createRuntimeModelAdapter({ provider });
    await collect(adapter.stream(baseRequest));
    await collect(adapter.stream(baseRequest));
    for (const request of seen) {
      expect(request.message).toBe(baseRequest.message);
      expect(request.messages).toEqual([{ role: 'user', content: baseRequest.message }]);
      expect(Object.isFrozen(request.messages)).toBe(true);
      expect(Object.isFrozen(request.messages?.[0])).toBe(true);
    }
    expect(seen[0].messages).not.toBe(seen[1].messages);
    expect(seen[0].messages?.[0]).not.toBe(seen[1].messages?.[0]);
  });

  it.each([
    null, [], {}, 'text', { length: 1, 0: { role: 'user', content: 'text' } },
    [null], [undefined], ['text'], new Array(1),
    [{ role: 'system', content: 'text' }], [{ role: 'tool', content: 'text' }],
    [{ content: 'text' }], [{ role: 'user' }],
    [{ role: 'user', content: null }], [{ role: 'assistant', content: 42 }],
    [{ role: 'user', content: [{ type: 'text', text: 'text' }] }],
    [{ role: 'user', content: 'valid prefix' }, { role: 'system', content: 'invalid suffix' }],
  ].map((messages) => ({ messages })))('rejects malformed canonical input without calling the provider: $messages', async ({ messages }) => {
    let calls = 0;
    const provider: RuntimeModelProvider = async function* () { calls += 1; };
    const events = await collect(createRuntimeModelAdapter({ provider }).stream({
      ...baseRequest, messages: messages as unknown as RuntimePromptMessage[],
    }));
    expect(events).toEqual([
      { type: 'error', code: 'provider_error', message: 'E_RUNTIME_PROMPT_INVALID' },
      { type: 'done' },
    ]);
    expect(calls).toBe(0);
  });

  it('validates legacy text only when canonical messages are absent', async () => {
    const provider: RuntimeModelProvider = async function* () { yield { type: 'delta', text: 'accepted' }; };
    const adapter = createRuntimeModelAdapter({ provider });
    const malformedLegacy = { ...baseRequest, message: null as unknown as string };
    expect(await collect(adapter.stream(malformedLegacy))).toEqual([
      { type: 'error', code: 'provider_error', message: 'E_RUNTIME_PROMPT_INVALID' },
      { type: 'done' },
    ]);
    expect(await collect(adapter.stream({
      ...malformedLegacy, messages: [{ role: 'user', content: 'canonical' }],
    }))).toEqual([{ type: 'delta', text: 'accepted' }, { type: 'done' }]);
  });

  it('streams fake provider deltas, tool calls, usage, and a terminal done event', async () => {
    const seen: RuntimeModelRequest[] = [];
    const provider: RuntimeModelProvider = async function* (request) {
      seen.push(request);
      yield { type: 'delta', text: 'Hel' };
      yield { type: 'tool_call', call: { id: 'call-1', name: 'stat_file', arguments: { path: '/tmp/a.txt' } } };
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
      yield { type: 'delta', text: 'lo' };
    };

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(baseRequest));

    expect(seen[0]).toEqual(expect.objectContaining({
      userId: 'u1',
      requestId: 'req-model',
      runtimeSessionId: 'mruntime-model',
      message: 'Summarize the explicit input.',
      systemPrompt: 'Use only explicit Runtime context.',
    }));
    expect(events).toEqual([
      { type: 'delta', text: 'Hel' },
      { type: 'tool_call', call: { id: 'call-1', name: 'stat_file', arguments: { path: '/tmp/a.txt' } } },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
      { type: 'delta', text: 'lo' },
      { type: 'done' },
    ]);
  });

  it('aborts a stream without yielding later provider deltas', async () => {
    const controller = new AbortController();
    const provider: RuntimeModelProvider = async function* () {
      yield { type: 'delta', text: 'first' };
      await delay(50);
      yield { type: 'delta', text: 'leaked-after-abort' };
    };
    const iterator = createRuntimeModelAdapter({ provider }).stream(baseRequest, { signal: controller.signal });

    await expect(iterator.next()).resolves.toEqual({ value: { type: 'delta', text: 'first' }, done: false });
    controller.abort();

    const remaining: RuntimeModelEvent[] = [];
    for await (const event of iterator) remaining.push(event);

    expect(remaining).toEqual([
      { type: 'error', code: 'cancelled', message: 'runtime model request aborted' },
      { type: 'done' },
    ]);
    expect(remaining).not.toContainEqual({ type: 'delta', text: 'leaked-after-abort' });
  });

  it('maps provider 5xx, auth, and rate-limit failures to stable error codes', async () => {
    expect(normalizeRuntimeModelError(Object.assign(new Error('provider unavailable'), { status: 503 }))).toEqual({
      code: 'provider_server_error',
      message: 'provider unavailable',
    });
    expect(normalizeRuntimeModelError(Object.assign(new Error('invalid API key'), { statusCode: 401 }))).toEqual({
      code: 'provider_auth',
      message: 'invalid API key',
    });
    expect(normalizeRuntimeModelError(Object.assign(new Error('rate limit exceeded'), { status: 429 }))).toEqual({
      code: 'provider_rate_limit',
      message: 'rate limit exceeded',
    });
  });

  it('converts thrown provider errors into error plus done events', async () => {
    const provider: RuntimeModelProvider = async function* () {
      yield { type: 'delta', text: 'partial' };
      throw Object.assign(new Error('upstream busy'), { status: 502 });
    };

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(baseRequest));

    expect(events).toEqual([
      { type: 'delta', text: 'partial' },
      { type: 'error', code: 'provider_server_error', message: 'upstream busy' },
      { type: 'done' },
    ]);
  });
});
