import { describe, expect, it } from 'vitest';

import { createRuntimeModelAdapter, type RuntimeModelRequest, type RuntimePromptMessage } from '../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import type { CogSeedProviderProfile } from '../../../../src/main/features/cogseed_backend/provider-profiles';
import {
  createCogSeedAnthropicProvider,
  createCogSeedGeminiProvider,
  createCogSeedOpenAICompatibleProvider,
  createCogSeedOpenAIResponsesProvider,
  createCogSeedRuntimeProvider,
} from '../../../../src/main/features/cogseed_backend/model-provider';

const PROFILE: CogSeedProviderProfile = {
  profileId: 'openai-compatible:cogseed',
  provider: 'openai-compatible',
  model: 'cogseed-test-model',
  apiKey: 'sk-secret-value-must-not-leak',
  baseUrl: 'https://provider.test/v1',
  maxOutputTokens: 2048,
};

describe('Runtime cache usage contract', () => {
  it.each(['https://api.openai.com/v1', 'https://provider.test/v1'])('requests streamed usage only for the official OpenAI endpoint: %s', async (baseUrl) => {
    let body: Record<string, unknown> = {};
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => ({ ...PROFILE, baseUrl }),
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return sseResponse(['data: [DONE]\n\n']);
      },
    });
    await collect(provider(REQUEST));
    if (baseUrl === 'https://api.openai.com/v1') expect(body.stream_options).toEqual({ include_usage: true });
    else expect(body).not.toHaveProperty('stream_options');
  });

  it.each([undefined, 0, 7, -1, 1.5, '7'])('preserves valid Chat cache counts without inventing missing usage: %s', async (cached) => {
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`,
        'data: [DONE]\n\n',
      ]),
    });
    const events = await collect(provider(REQUEST));
    const usage = events.find((event) => event.type === 'usage');
    expect(usage).toMatchObject({ usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } });
    if (cached === 0 || cached === 7) expect(usage).toMatchObject({ usage: { cacheReadTokens: cached } });
    else expect(usage && 'usage' in usage ? usage.usage.cacheReadTokens : undefined).toBeUndefined();
  });

  it.each([
    { cached: undefined, hit: 7, expected: 7 },
    { cached: undefined, hit: 0, expected: 0 },
    { cached: 0, hit: 7, expected: 0 },
    { cached: 4, hit: 7, expected: 4 },
    { cached: null, hit: 7, expected: 7 },
    { cached: -1, hit: 7, expected: 7 },
    { cached: 1.5, hit: 7, expected: 7 },
    { cached: '4', hit: 7, expected: 7 },
    { cached: Number.MAX_SAFE_INTEGER + 1, hit: 7, expected: 7 },
    { cached: undefined, hit: undefined, expected: undefined },
    { cached: -1, hit: null, expected: undefined },
    { cached: undefined, hit: -1, expected: undefined },
    { cached: undefined, hit: 1.5, expected: undefined },
    { cached: undefined, hit: '7', expected: undefined },
    { cached: undefined, hit: Number.MAX_SAFE_INTEGER + 1, expected: undefined },
  ])('reads Chat cache counts with standard precedence: $cached / $hit → $expected', async ({ cached, hit, expected }) => {
    // A compatible relay can return DeepSeek usage without a DeepSeek URL/model.
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({
          id: 'chatcmpl-cache', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 12, completion_tokens: 3, total_tokens: 15,
            prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: 5,
            ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
          },
        })}\n\n`,
        'data: [DONE]\n\n',
      ]),
    });
    const events = await collect(provider(REQUEST));
    expect(events).toEqual([{
      type: 'usage',
      usage: {
        inputTokens: 12, outputTokens: 3, totalTokens: 15,
        ...(expected !== undefined ? { cacheReadTokens: expected } : {}),
      },
    }]);
  });

  it('preserves repeated cumulative DeepSeek usage snapshots without adding counts', async () => {
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => sseResponse([
        'data: {"id":"chatcmpl-cache","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_cache_hit_tokens":7,"prompt_cache_miss_tokens":5}}\n\n',
        'data: {"id":"chatcmpl-cache","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_cache_hit_tokens":7,"prompt_cache_miss_tokens":5}}\n\n',
        'data: [DONE]\n\n',
      ]),
    });
    expect(await collect(provider(REQUEST))).toEqual([
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cacheReadTokens: 7 } },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cacheReadTokens: 7 } },
    ]);
  });

  it('includes Anthropic cache reads and writes in total input without double counting cumulative updates', async () => {
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => ({ ...PROFILE, protocol: 'anthropic' }),
      fetchImpl: async () => sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":20,"cache_creation_input_tokens":5}}}\n\n',
        'data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n',
        'data: {"type":"message_delta","usage":{"output_tokens":7}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    });
    const events = await collect(provider(REQUEST));
    expect(events.filter((event) => event.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 37, outputTokens: 3, totalTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 5 } },
      { type: 'usage', usage: { inputTokens: 37, outputTokens: 7, totalTokens: 44, cacheReadTokens: 20, cacheWriteTokens: 5 } },
    ]);
  });

  it('keeps Gemini total input inclusive of cached content', async () => {
    const provider = createCogSeedGeminiProvider({
      resolveProfile: async () => ({ ...PROFILE, protocol: 'gemini' }),
      fetchImpl: async () => sseResponse([
        'data: {"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":6,"totalTokenCount":26,"cachedContentTokenCount":10}}\n\n',
      ]),
    });
    expect(await collect(provider(REQUEST))).toContainEqual({ type: 'usage', usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26, cacheReadTokens: 10 } });
  });
});

const REQUEST: RuntimeModelRequest = {
  userId: 'cogseed-provider-user',
  requestId: 'req-provider',
  runtimeSessionId: 'mruntime-provider',
  message: 'Read the explicit file and summarize it.',
  systemPrompt: 'Use only explicit Runtime context.',
  readOnlyRoots: [],
  tools: [{
    name: 'read_file',
    description: 'Read a visible file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  }],
};

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collectAll<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

// Existing response/usage contracts exclude the new internal metadata event.
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  return (await collectAll(iterable)).filter(item => (item as any).type !== 'request_diagnostic');
}

const CANONICAL_MESSAGES: readonly RuntimePromptMessage[] = [
  { role: 'user', content: 'TASK_BLOCK' },
  { role: 'user', content: 'TOOL_OBSERVATION_BLOCK' },
  { role: 'assistant', content: 'FINAL_BLOCK' },
  { role: 'user', content: 'FOLLOW_UP_BLOCK' },
];

const PROMPT_PROTOCOLS = [
  { protocol: 'openai-completions', factory: createCogSeedOpenAICompatibleProvider, endpoint: '/chat/completions' },
  { protocol: 'anthropic', factory: createCogSeedAnthropicProvider, endpoint: '/v1/messages' },
  { protocol: 'gemini', factory: createCogSeedGeminiProvider, endpoint: '/v1beta/models/cogseed-test-model:streamGenerateContent?alt=sse' },
  { protocol: 'openai-responses', factory: createCogSeedOpenAIResponsesProvider, endpoint: '/responses' },
] as const;

function assertPromptBody(
  body: Record<string, unknown>,
  protocol: typeof PROMPT_PROTOCOLS[number]['protocol'],
  messages: readonly RuntimePromptMessage[],
): void {
  if (protocol === 'openai-completions') {
    expect(body.messages).toEqual([{ role: 'system', content: REQUEST.systemPrompt }, ...messages]);
  } else if (protocol === 'anthropic') {
    expect(body.messages).toEqual(messages);
    expect(body.system).toEqual([{ type: 'text', text: REQUEST.systemPrompt, cache_control: { type: 'ephemeral' } }]);
  } else if (protocol === 'gemini') {
    expect(body.contents).toEqual(messages.map(({ role, content }) => ({
      role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }],
    })));
    expect(body.systemInstruction).toEqual({ role: 'system', parts: [{ text: REQUEST.systemPrompt }] });
  } else {
    expect(body.input).toEqual(messages);
    expect(body.instructions).toBe(REQUEST.systemPrompt);
    expect(body.store).toBe(false);
  }
  expect(JSON.stringify(body)).not.toContain('LEGACY_MESSAGE_SENTINEL');
  expect(body).not.toHaveProperty('previous_response_id');
  expect(body).not.toHaveProperty('prompt_cache_key');
  expect(body).not.toHaveProperty('prompt_cache_retention');
  if (protocol !== 'anthropic') expect(JSON.stringify(body)).not.toContain('cache_control');
}

describe.each(PROMPT_PROTOCOLS)('canonical Runtime prompt: $protocol', ({ protocol, factory, endpoint }) => {
  describe.each([
    { entry: 'direct', createProvider: factory },
    { entry: 'dispatcher', createProvider: createCogSeedRuntimeProvider },
  ])('$entry', ({ createProvider }) => {
    it.each([undefined, 1200])('maps authoritative messages and preserves wire options with output cap %s', async (maxOutputTokens) => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const provider = createProvider({
        resolveProfile: async (userId, profileId) => {
          expect(userId).toBe(REQUEST.userId);
          expect(profileId).toBe('selected-profile');
          return { ...PROFILE, protocol, cacheMode: 'explicit' };
        },
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), init });
          return sseResponse(['data: {"type":"response.completed"}\n\n']);
        },
      });
      await collect(provider({
        ...REQUEST, modelProfile: 'selected-profile', maxOutputTokens,
        message: 'LEGACY_MESSAGE_SENTINEL', messages: CANONICAL_MESSAGES,
      }));
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`${PROFILE.baseUrl}${endpoint}`);
      const body = JSON.parse(String(calls[0].init?.body));
      assertPromptBody(body, protocol, CANONICAL_MESSAGES);
      expect(calls[0].init?.headers).toMatchObject({
        'x-opencode-session': `cogseed-${PROFILE.model}`,
        ...(protocol === 'anthropic' ? { 'x-api-key': PROFILE.apiKey, 'anthropic-version': '2023-06-01' }
          : protocol === 'gemini' ? { 'x-goog-api-key': PROFILE.apiKey }
            : { Authorization: `Bearer ${PROFILE.apiKey}` }),
      });
      const { name, description, parameters } = REQUEST.tools[0];
      const cap = maxOutputTokens ?? PROFILE.maxOutputTokens;
      if (protocol === 'gemini') {
        expect(body.generationConfig).toEqual({ maxOutputTokens: cap });
        expect(body.tools).toEqual([{ functionDeclarations: [{ name, description, parametersJsonSchema: parameters }] }]);
      } else {
        expect(body.model).toBe(PROFILE.model);
        expect(body.stream).toBe(true);
        if (protocol === 'anthropic') {
          expect(body.max_tokens).toBe(cap);
          expect(body.tools).toEqual([{ name, description, input_schema: parameters }]);
        } else if (protocol === 'openai-responses') {
          expect(body.max_output_tokens).toBe(cap);
          expect(body.tools).toEqual([{ type: 'function', name, description, parameters }]);
        } else {
          expect(body.max_tokens).toBe(cap);
          expect(body.tools).toEqual([{ type: 'function', function: { name, description, parameters } }]);
        }
      }
    });

    it('captures caller-owned blocks before awaiting profile resolution', async () => {
      const messages = CANONICAL_MESSAGES.map((message) => ({ ...message }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let body: Record<string, unknown> = {};
      const provider = createProvider({
        resolveProfile: async () => {
          entered();
          await gate;
          return { ...PROFILE, protocol, cacheMode: 'explicit' };
        },
        fetchImpl: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return sseResponse(['data: {"type":"response.completed"}\n\n']);
        },
      });
      const request = { ...REQUEST, message: 'LEGACY_MESSAGE_SENTINEL', messages };
      const pending = collect(provider(request));
      await started;
      messages[0].content = 'MUTATED';
      messages[2].role = 'user';
      messages.push({ role: 'user', content: 'INJECTED' });
      request.messages = [{ role: 'user', content: 'REPLACED' }];
      release();
      await pending;
      assertPromptBody(body, protocol, CANONICAL_MESSAGES);
    });

    it('rejects malformed canonical input before profile or network access', async () => {
      let resolutions = 0;
      let fetches = 0;
      const provider = createProvider({
        resolveProfile: async () => { resolutions += 1; return { ...PROFILE, protocol }; },
        fetchImpl: async () => { fetches += 1; return sseResponse(['data: {"type":"response.completed"}\n\n']); },
      });
      const invalidInputs = [
        null, [], {}, 'text', { length: 1, 0: { role: 'user', content: 'text' } },
        [null], [undefined], ['text'], new Array(1),
        [{ role: 'system', content: 'text' }], [{ role: 'tool', content: 'text' }],
        [{ content: 'text' }], [{ role: 'user' }],
        [{ role: 'assistant', content: null }], [{ role: 'user', content: 42 }],
        [{ role: 'user', content: [{ type: 'text', text: 'text' }] }],
        [{ role: 'user', content: 'valid prefix' }, { role: 'system', content: 'invalid suffix' }],
      ];
      for (const messages of invalidInputs) {
        await expect(collect(provider({
          ...REQUEST, messages: messages as unknown as RuntimePromptMessage[],
        }))).rejects.toThrow('E_RUNTIME_PROMPT_INVALID');
      }
      expect(resolutions).toBe(0);
      expect(fetches).toBe(0);
    });
  });
});

describe('CogSeed OpenAI-compatible Model Provider', () => {
  it('posts a scoped streaming request and aggregates fragmented tool calls', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"Checking. "}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\\"path\\\":\\\""}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"notes.txt\\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });

    const events = await collect(provider(REQUEST));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://provider.test/v1/chat/completions');
    expect(calls[0].init?.headers).toMatchObject({ Authorization: `Bearer ${PROFILE.apiKey}` });
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      stream: true,
      model: PROFILE.model,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: REQUEST.systemPrompt },
        { role: 'user', content: REQUEST.message },
      ],
      tools: [{
        type: 'function',
        function: { name: 'read_file', description: 'Read a visible file.' },
      }],
    });
    expect(events).toEqual([
      { type: 'delta', text: 'Checking. ' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: 'tool_call', call: { id: 'call_1', name: 'read_file', arguments: { path: 'notes.txt' } } },
    ]);
  });

  it('parses an SSE event split across arbitrary byte chunks', async () => {
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => sseResponse([
        'data: {\"choices\":[{',
        '\"delta\":{\"content\":\"split frame\"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    });

    await expect(collect(provider(REQUEST))).resolves.toEqual([
      { type: 'delta', text: 'split frame' },
    ]);
  });

  it('maps a provider response failure without exposing the API key', async () => {
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => new Response(`bad key ${PROFILE.apiKey}`, { status: 401 }),
    });

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(REQUEST));

    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'provider_auth' }),
      { type: 'done' },
    ]);
    expect(JSON.stringify(events)).not.toContain(PROFILE.apiKey);
  });

  it('rejects malformed tool arguments as a stable provider error', async () => {
    const provider = createCogSeedOpenAICompatibleProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async () => sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_bad","type":"function","function":{"name":"read_file","arguments":"not-json"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    });

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(REQUEST));

    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'provider_error', message: expect.stringMatching(/tool arguments/i) }),
      { type: 'done' },
    ]);
  });
});

// ── Anthropic / Gemini providers ─────────────────────────────────────────

function anthropicProfile(overrides: Partial<CogSeedProviderProfile> = {}): CogSeedProviderProfile {
  return {
    profileId: 'anthropic:default',
    provider: 'anthropic',
    protocol: 'anthropic',
    model: 'claude-opus-4-8',
    apiKey: 'sk-ant-api03-secret-value',
    baseUrl: 'https://api.anthropic.com',
    maxOutputTokens: 8192,
    ...overrides,
  };
}

function geminiProfile(overrides: Partial<CogSeedProviderProfile> = {}): CogSeedProviderProfile {
  return {
    profileId: 'google:default',
    provider: 'google',
    protocol: 'gemini',
    model: 'gemini-3.5-flash',
    apiKey: 'google-secret-key',
    baseUrl: 'https://generativelanguage.googleapis.com',
    maxOutputTokens: 8192,
    ...overrides,
  };
}

describe('CogSeed Anthropic Model Provider', () => {
  it('posts a Messages request and streams text + usage from SSE events', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => anthropicProfile(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    const events = await collect(provider(REQUEST));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].init?.headers).toMatchObject({
      'x-api-key': anthropicProfile().apiKey,
      'anthropic-version': '2023-06-01',
    });
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      model: 'claude-opus-4-8',
      stream: true,
      max_tokens: 8192,
      system: REQUEST.systemPrompt,
      messages: [{ role: 'user', content: REQUEST.message }],
      tools: [{
        name: 'read_file',
        description: 'Read a visible file.',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
      }],
    });
    expect(events).toEqual([
      { type: 'delta', text: 'Hello ' },
      { type: 'delta', text: 'world' },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } },
    ]);
  });

  it('authenticates Claude Pro/Max OAuth tokens with Bearer + Claude Code headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => anthropicProfile({ apiKey: 'sk-ant-oat-oauth-token' }),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    await collect(provider(REQUEST));

    expect(calls[0].init?.headers).toMatchObject({
      Authorization: 'Bearer sk-ant-oat-oauth-token',
      'anthropic-beta': expect.stringContaining('claude-code-20250219'),
      'x-app': 'cli',
    });
    expect(calls[0].init?.headers).not.toHaveProperty('x-api-key');
  });

  it('aggregates tool-use input_json_delta fragments into a tool call', async () => {
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => anthropicProfile(),
      fetchImpl: async () => sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\\"path\\\":\\\"notes"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":".txt\\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    });

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(REQUEST));

    expect(events).toEqual([
      { type: 'tool_call', call: { id: 'toolu_1', name: 'read_file', arguments: { path: 'notes.txt' } } },
      { type: 'done' },
    ]);
  });

  it('fails with a provider auth error when the endpoint rejects the key, without leaking it', async () => {
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => anthropicProfile(),
      fetchImpl: async () => new Response('invalid key sk-ant-api03-secret-value', { status: 401 }),
    });

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(REQUEST));

    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'provider_auth' }),
      { type: 'done' },
    ]);
    expect(JSON.stringify(events)).not.toContain('sk-ant-api03-secret-value');
  });

  it('rejects a stream that never reaches message_stop', async () => {
    const provider = createCogSeedAnthropicProvider({
      resolveProfile: async () => anthropicProfile(),
      fetchImpl: async () => sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      ]),
    });

    await expect(collect(createRuntimeModelAdapter({ provider }).stream(REQUEST))).resolves.toEqual([
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/message_stop/i) }),
      { type: 'done' },
    ]);
  });
});

describe('CogSeed Gemini Model Provider', () => {
  it('posts a generateContent request and streams text, tool calls and usage', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedGeminiProvider({
      resolveProfile: async () => geminiProfile(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini says "}]}}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":0,"totalTokenCount":20}}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"notes.txt"}}}]}}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":6,"totalTokenCount":26}}\n\n',
          'data: {"candidates":[{"finishReason":"STOP"}]}\n\n',
        ]);
      },
    });

    const events = await collect(provider(REQUEST));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse');
    expect(calls[0].init?.headers).toMatchObject({ 'x-goog-api-key': geminiProfile().apiKey });
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: REQUEST.message }] }],
      systemInstruction: { role: 'system', parts: [{ text: REQUEST.systemPrompt }] },
      tools: [{
        functionDeclarations: [{
          name: 'read_file',
          description: 'Read a visible file.',
          parametersJsonSchema: { type: 'object' },
        }],
      }],
      generationConfig: { maxOutputTokens: 8192 },
    });
    expect(events).toEqual([
      { type: 'delta', text: 'Gemini says ' },
      { type: 'usage', usage: { inputTokens: 20, outputTokens: 0, totalTokens: 20 } },
      { type: 'delta', text: 'hi' },
      { type: 'tool_call', call: { id: expect.stringMatching(/^read_file_/), name: 'read_file', arguments: { path: 'notes.txt' } } },
      { type: 'usage', usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 } },
    ]);
  });

  it('does not duplicate the v1beta path segment for versioned custom base URLs', async () => {
    const calls: string[] = [];
    const provider = createCogSeedGeminiProvider({
      resolveProfile: async () => geminiProfile({ baseUrl: 'https://gemini-relay.example/v1beta' }),
      fetchImpl: async (url) => {
        calls.push(String(url));
        return sseResponse(['data: {}\n\n']);
      },
    });

    await collect(provider(REQUEST));

    expect(calls[0]).toBe('https://gemini-relay.example/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse');
  });
});

describe('CogSeed multi-protocol Runtime Provider', () => {
  it('dispatches to the anthropic adapter for anthropic profiles', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedRuntimeProvider({
      resolveProfile: async () => anthropicProfile(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse(['event: message_stop\ndata: {"type":"message_stop"}\n\n']);
      },
    });

    await collect(provider(REQUEST));

    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].init?.headers).toMatchObject({ 'x-api-key': anthropicProfile().apiKey });
  });

  it('dispatches to the gemini adapter for gemini profiles', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedRuntimeProvider({
      resolveProfile: async () => geminiProfile(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse(['data: {}\n\n']);
      },
    });

    await collect(provider(REQUEST));

    expect(calls[0].url).toContain(':streamGenerateContent?alt=sse');
    expect(calls[0].init?.headers).toMatchObject({ 'x-goog-api-key': geminiProfile().apiKey });
  });

  it('dispatches to the openai-completions adapter for openai-compatible profiles', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedRuntimeProvider({
      resolveProfile: async () => PROFILE,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse(['data: [DONE]\n\n']);
      },
    });

    await collect(provider(REQUEST));

    expect(calls[0].url).toBe('https://provider.test/v1/chat/completions');
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-value-must-not-leak' });
  });

describe('CogSeed OpenAI Responses Model Provider', () => {
  function responsesProfile(overrides: Partial<CogSeedProviderProfile> = {}): CogSeedProviderProfile {
    return {
      profileId: 'openai:default',
      provider: 'openai',
      protocol: 'openai-responses',
      model: 'gpt-5.6-sol',
      apiKey: 'sk-secret-responses-key',
      baseUrl: 'https://api.openai.com/v1',
      maxOutputTokens: 8192,
      ...overrides,
    };
  }

  it('posts a Responses request and streams text + usage from SSE events', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createCogSeedOpenAIResponsesProvider({
      resolveProfile: async () => responsesProfile(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return sseResponse([
          'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
          'data: {"type":"response.output_item.added","item":{"type":"message","id":"msg_1","role":"assistant"}}\n\n',
          'data: {"type":"response.content_part.added","part":{"type":"output_text","text":""}}\n\n',
          'data: {"type":"response.output_text.delta","delta":"Checking. "}\n\n',
          'data: {"type":"response.output_text.delta","delta":"Done."}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":30,"output_tokens":8,"total_tokens":38,"input_tokens_details":{"cached_tokens":10}}}}\n\n',
        ]);
      },
    });

    const events = await collect(provider(REQUEST));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer sk-secret-responses-key' });
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      model: 'gpt-5.6-sol',
      stream: true,
      store: false,
      instructions: REQUEST.systemPrompt,
      max_output_tokens: 8192,
      input: [{ role: 'user', content: REQUEST.message }],
      tools: [{
        type: 'function',
        name: 'read_file',
        description: 'Read a visible file.',
      }],
    });
    expect(events).toEqual([
      { type: 'delta', text: 'Checking. ' },
      { type: 'delta', text: 'Done.' },
      { type: 'usage', usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38, cacheReadTokens: 10 } },
    ]);
  });

  it('aggregates function_call arguments across delta / done / output_item.done events', async () => {
    const provider = createCogSeedOpenAIResponsesProvider({
      resolveProfile: async () => responsesProfile(),
      fetchImpl: async () => sseResponse([
        'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_7","name":"read_file","arguments":""}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","delta":"{\\\"path\\\":\\\"not"}\n\n',
        'data: {"type":"response.function_call_arguments.delta","delta":"es.txt\\\"}"}\n\n',
        'data: {"type":"response.function_call_arguments.done","arguments":"{\\\"path\\\":\\\"notes.txt\\\"}"}\n\n',
        'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_7","name":"read_file","arguments":"{\\\"path\\\":\\\"notes.txt\\\"}"}}\n\n',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n\n',
      ]),
    });

    const events = await collect(createRuntimeModelAdapter({ provider }).stream(REQUEST));

    expect(events).toEqual([
      { type: 'tool_call', call: { id: 'call_7', name: 'read_file', arguments: { path: 'notes.txt' } } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
      { type: 'done' },
    ]);
  });

  it('rejects a stream that never completes and redacts the key on 401', async () => {
    const truncated = createCogSeedOpenAIResponsesProvider({
      resolveProfile: async () => responsesProfile(),
      fetchImpl: async () => sseResponse(['data: {"type":"response.created","response":{"id":"resp_1"}}\n\n']),
    });
    await expect(collect(createRuntimeModelAdapter({ provider: truncated }).stream(REQUEST))).resolves.toEqual([
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/response.completed/i) }),
      { type: 'done' },
    ]);

    const rejected = createCogSeedOpenAIResponsesProvider({
      resolveProfile: async () => responsesProfile(),
      fetchImpl: async () => new Response('bad key sk-secret-responses-key', { status: 401 }),
    });
    const events = await collect(createRuntimeModelAdapter({ provider: rejected }).stream(REQUEST));
    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'provider_auth' }),
      { type: 'done' },
    ]);
    expect(JSON.stringify(events)).not.toContain('sk-secret-responses-key');
  });
});
});

describe('Runtime provider cache capability', () => {
  it('adds an Anthropic cache breakpoint only for an explicit profile capability', async () => {
    for (const cacheMode of ['explicit', undefined] as const) {
      let body: Record<string, unknown> = {};
      const provider = createCogSeedAnthropicProvider({
        resolveProfile: async () => ({ ...PROFILE, protocol: 'anthropic', ...(cacheMode ? { cacheMode } : {}) }),
        fetchImpl: async (_url, init) => { body = JSON.parse(String(init?.body)); return sseResponse([]); },
      });
      await collect(provider(REQUEST));
      if (cacheMode === 'explicit') {
        expect(body.system).toEqual([{ type: 'text', text: REQUEST.systemPrompt, cache_control: { type: 'ephemeral' } }]);
      } else {
        expect(body.system).toBe(REQUEST.systemPrompt);
      }
    }
  });

  it.each([
    ['openai-completions', createCogSeedOpenAICompatibleProvider],
    ['openai-responses', createCogSeedOpenAIResponsesProvider],
    ['gemini', createCogSeedGeminiProvider],
  ] as const)('never sends cache_control on %s', async (protocol, factory) => {
    let raw = '';
    const provider = factory({
      resolveProfile: async () => ({ ...PROFILE, protocol }),
      fetchImpl: async (_url, init) => {
        raw = String(init?.body ?? '');
        return sseResponse(protocol === 'openai-responses' ? ['data: {"type":"response.completed"}\n\n'] : []);
      },
    });
    await collect(provider(REQUEST));
    expect(raw, raw.slice(0, 800)).not.toContain('cache_control');
  });
});


describe('actual submitted request diagnostics', () => {
  const diagnostic = (events: any[]) => events.find(e => e.type === 'request_diagnostic')?.diagnostic;
  it.each(PROMPT_PROTOCOLS)('observes the same serialized $protocol body, including role and tool order', async ({ protocol, factory }) => {
    const bodies: any[] = [];
    const provider = factory({ resolveProfile: async () => ({ ...PROFILE, protocol, cacheMode: 'explicit' }), fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return sseResponse(protocol === 'openai-responses' ? ['data: {"type":"response.completed"}\n\n'] : ['data: [DONE]\n\n'].filter(() => protocol === 'openai-completions'));
    } });
    const messages = [{ role: 'user' as const, content: 'PRIVATE_PROMPT_SENTINEL' }, { role: 'assistant' as const, content: 'same' }];
    const first = diagnostic(await collectAll(provider({ ...REQUEST, messages })));
    expect(first?.reasons).toEqual(['initial']);
    const second = diagnostic(await collectAll(provider({ ...REQUEST, messages: [messages[0], { role: 'user', content: 'same' }] })));
    expect(second?.reasons).toContain('history_mismatch');
    expect(second?.firstMismatchIndex).toBe(1);
    expect(second?.matchedChars).toBe('PRIVATE_PROMPT_SENTINEL'.length);
    assertPromptBody(bodies[0], protocol, messages);
    const empty = diagnostic(await collectAll(provider({ ...REQUEST, messages: [messages[0], { role: 'user', content: 'same' }], tools: [] })));
    expect(empty?.reasons).toEqual(['tool_schema_changed']);
    expect(bodies[2]).not.toHaveProperty('tools');
    const reordered = { ...REQUEST.tools[0], parameters: { additionalProperties: false, required: ['path'], properties: { path: { type: 'string' } }, type: 'object' } };
    expect(diagnostic(await collectAll(provider({ ...REQUEST, messages, tools: [reordered] })))?.reasons).toContain('tool_schema_changed');
    expect(JSON.stringify(second)).not.toContain('PRIVATE_PROMPT_SENTINEL');
  });

  it.each(PROMPT_PROTOCOLS)('B4 SPEC route uses only the actual $protocol endpoint', async ({ protocol, factory }) => {
    let baseUrl = 'https://example.invalid/v1';
    const calls: Array<{ url: string; body: string }> = [];
    const provider = factory({ resolveProfile: async () => ({ ...PROFILE, protocol, baseUrl }), fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return sseResponse(protocol === 'openai-responses' ? ['data: {"type":"response.completed"}\n\n'] : []);
    } });
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toEqual(['initial']);
    baseUrl += '/';
    const next = diagnostic(await collectAll(provider(REQUEST)));
    expect(calls[1]).toEqual(calls[0]);
    expect(next?.reasons).toEqual(['append']);
    baseUrl = 'https://example.invalid/actually-different';
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toContain('route_changed');
  });

  it('shares the owning baseline across routes and uses the actual second resolved profile', async () => {
    let profile: any = PROFILE;
    let resolutions = 0;
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => { resolutions++; return resolutions % 2 ? { ...profile, model: 'dispatcher-only' } : profile; },
      fetchImpl: async () => sseResponse(profile.protocol === 'openai-responses' ? ['data: {"type":"response.completed"}\n\n'] : ['data: [DONE]\n\n']) });
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toEqual(['initial']);
    profile = { ...PROFILE, protocol: 'openai-responses', model: 'wire-new-model' };
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toEqual(expect.arrayContaining(['model_changed', 'route_changed']));
    provider.disposeSession?.(REQUEST.userId, REQUEST.runtimeSessionId);
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toEqual(['initial']);
  });

  it('isolates concurrent users and sessions while retaining cross-turn append', async () => {
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => PROFILE, fetchImpl: async () => sseResponse(['data: [DONE]\n\n']) });
    const initial = await Promise.all(['a', 'b'].map(userId => collectAll(provider({ ...REQUEST, userId }))));
    expect(initial.map(diagnostic).map(d => d?.reasons)).toEqual([['initial'], ['initial']]);
    expect(diagnostic(await collectAll(provider({ ...REQUEST, userId: 'a', messages: [{ role: 'user', content: REQUEST.message }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }] })))?.reasons).toEqual(['append']);
    expect(diagnostic(await collectAll(provider({ ...REQUEST, userId: 'a', runtimeSessionId: 'other' })))?.reasons).toEqual(['initial']);
  });

  it.each(['reject', 'http', 'sync'] as const)('records failed submitted %s attempts, handles early return, and skips pre-fetch cancellation', async failure => {
    let calls = 0;
    const provider = createCogSeedOpenAICompatibleProvider({ resolveProfile: async () => PROFILE, fetchImpl: () => {
      calls++;
      if (calls > 1) return Promise.resolve(sseResponse(['data: [DONE]\n\n']));
      if (failure === 'sync') throw new Error('network unavailable');
      return failure === 'reject' ? Promise.reject(new Error('network unavailable')) : Promise.resolve(new Response('', { status: 503 }));
    } });
    const iterator = provider(REQUEST)[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(calls).toBe(1); // emission cannot suspend before submission
    expect(diagnostic([first.value])?.reasons).toEqual(['initial']);
    if (failure === 'reject') await iterator.return?.(); // rejected promise must already have a handler
    else await expect(iterator.next()).rejects.toThrow();
    expect(diagnostic(await collectAll(provider(REQUEST)))?.reasons).toEqual(['append']);
    const controller = new AbortController(); controller.abort();
    await expect(collectAll(provider({ ...REQUEST, runtimeSessionId: 'cancelled', signal: controller.signal }))).rejects.toThrow();
    expect(calls).toBe(2);
    expect(diagnostic(await collectAll(provider({ ...REQUEST, runtimeSessionId: 'cancelled' })))?.reasons).toEqual(['initial']);
  });
});
