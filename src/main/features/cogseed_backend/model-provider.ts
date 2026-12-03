import {
  runtimePromptMessages,
  type RuntimeModelProvider,
  type RuntimeModelProviderChunk,
  type RuntimeModelProviderInput,
  type RuntimeModelToolCall,
  type RuntimeModelUsage,
} from '../cogseed_runtime/kernel/model-adapter';
import { resolveCogSeedApiKeyProfile, type CogSeedProviderProfile } from './provider-profiles';
import { PromptRequestDiagnosticStore, summarizePromptRequest, type PromptRequestSummary } from '../../util/prompt-request-diagnostic';
import { anthropicSystemWithCache } from '../../util/prompt-prefix';

export type CogSeedFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface CogSeedOpenAICompatibleProviderOptions {
  resolveProfile?: (userId: string, profileId?: string) => Promise<CogSeedProviderProfile>;
  fetchImpl?: CogSeedFetch;
  /** Internal owning state; dispatcher shares it across all wire protocols. */
  diagnosticStore?: PromptRequestDiagnosticStore;
}

/** Start fetch before yielding metadata. Capture rejection immediately, including
 * synchronous test/transport throws, so stopping consumption is always safe. */
function submitRequest(fetchImpl: CogSeedFetch, store: PromptRequestDiagnosticStore, input: RuntimeModelProviderInput,
  profile: CogSeedProviderProfile, url: string, payload: Record<string, unknown>, init: RequestInit,
  wire: { protocol: 'openai-completions' | 'anthropic' | 'gemini' | 'openai-responses'; system: unknown; messages: readonly unknown[]; textChars: readonly number[] }) {
  if (input.signal?.aborted) throw new DOMException('runtime model request aborted', 'AbortError');
  let summary: PromptRequestSummary | undefined;
  try { summary = summarizePromptRequest({ model: profile.model,
    // Gemini embeds model in URL: keep model identity separate from route identity.
    route: { protocol: wire.protocol,
      endpoint: wire.protocol === 'gemini' ? geminiStreamUrl(profile.baseUrl, '<model>') : url },
    system: wire.system, tools: payload.tools, messages: wire.messages, textChars: wire.textChars,
    projection: input.promptProjection }); } catch { /* Diagnostics cannot fail a request. */ }
  const body = JSON.stringify(payload);
  if (input.signal?.aborted) throw new DOMException('runtime model request aborted', 'AbortError');
  let pending: Promise<Response>;
  try { pending = Promise.resolve(fetchImpl(url, { ...init, body })); }
  catch (error) { pending = Promise.reject(error); }
  const result = pending.then(response => ({ response, ok: true as const }), error => ({ error, ok: false as const }));
  let diagnostic;
  try { if (summary) diagnostic = store.submitted(input.userId, input.runtimeSessionId, summary); }
  catch { /* Diagnostics cannot fail a submitted attempt. */ }
  try { if (diagnostic) input.onRequestDiagnostic?.(diagnostic); } catch { /* Best effort receipt. */ }
  return { result, diagnostic };
}
function ownedProvider(provider: RuntimeModelProvider, store: PromptRequestDiagnosticStore): RuntimeModelProvider {
  return Object.assign(provider, { disposeSession: (userId: string, sessionId: string) => store.disposeSession(userId, sessionId),
    dispose: () => store.dispose() });
}

interface PendingToolCall {
  id?: string;
  name?: string;
  argumentsText: string;
}

function endpointFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

function safeProviderMessage(value: string, apiKey: string): string {
  const redacted = String(value || '').replaceAll(apiKey, '[redacted]').replace(/\s+/g, ' ').trim();
  return redacted.slice(0, 500);
}

function providerHttpError(status: number, body: string, apiKey: string): Error {
  const detail = safeProviderMessage(body, apiKey);
  const error = Object.assign(
    new Error(detail ? `CogSeed model provider request failed (${status}): ${detail}` : `CogSeed model provider request failed (${status})`),
    { status },
  );
  return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function usageChunk(value: unknown): RuntimeModelProviderChunk | null {
  const record = asRecord(value);
  if (!record) return null;
  const inputTokens = readNumberValue(record, 'prompt_tokens');
  const outputTokens = readNumberValue(record, 'completion_tokens');
  const totalTokens = readNumberValue(record, 'total_tokens');
  const cacheReadTokens = readNumberValue(asRecord(record.prompt_tokens_details), 'cached_tokens')
    ?? readNumberValue(record, 'prompt_cache_hit_tokens');
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cacheReadTokens === undefined) return null;
  return { type: 'usage', usage: { inputTokens, outputTokens, totalTokens, ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}) } };
}

function mergeToolCalls(delta: Record<string, unknown>, pending: Map<number, PendingToolCall>): void {
  for (const rawCall of asArray(delta.tool_calls)) {
    const call = asRecord(rawCall);
    const index = typeof call?.index === 'number' && Number.isInteger(call.index) && call.index >= 0
      ? call.index
      : 0;
    const target = pending.get(index) ?? { argumentsText: '' };
    const id = readString(call, 'id');
    if (id) target.id = id;
    const fn = asRecord(call?.function);
    const name = readString(fn, 'name');
    if (name) target.name = name;
    const argumentsFragment = readString(fn, 'arguments');
    if (argumentsFragment) target.argumentsText += argumentsFragment;
    pending.set(index, target);
  }
}

function finalizeToolCalls(pending: Map<unknown, PendingToolCall>): RuntimeModelProviderChunk[] {
  const calls: RuntimeModelProviderChunk[] = [];
  // Map preserves insertion order: index-keyed (completions/anthropic) and
  // call-id-keyed (responses) accumulators both arrive in stream order.
  for (const [, value] of pending.entries()) {
    if (!value.id || !value.name) throw new Error('CogSeed model provider returned incomplete tool call');
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.argumentsText || '{}') as unknown;
    } catch {
      throw new Error('CogSeed model provider returned invalid tool arguments');
    }
    const argumentsRecord = asRecord(parsed);
    if (!argumentsRecord) throw new Error('CogSeed model provider returned invalid tool arguments');
    const call: RuntimeModelToolCall = { id: value.id, name: value.name, arguments: argumentsRecord };
    calls.push({ type: 'tool_call', call });
  }
  pending.clear();
  return calls;
}

async function* sseDataFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      while (true) {
        const separator = buffer.match(/\r?\n\r?\n/);
        if (!separator || separator.index === undefined) break;
        const block = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data) yield data;
      }
    }
    buffer += decoder.decode();
    const data = buffer
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) yield data;
  } finally {
    reader.releaseLock();
  }
}

export function createCogSeedOpenAICompatibleProvider(
  options: CogSeedOpenAICompatibleProviderOptions = {},
): RuntimeModelProvider {
  const resolveProfile = options.resolveProfile ?? resolveCogSeedApiKeyProfile;
  const fetchImpl = options.fetchImpl ?? fetch;
  const diagnosticStore = options.diagnosticStore ?? new PromptRequestDiagnosticStore();

  return ownedProvider(async function* streamCogSeedOpenAICompatibleProvider(input) {
    const messages = runtimePromptMessages(input);
    const profile = await resolveProfile(input.userId, input.modelProfile);
    const payload = {
      model: profile.model,
      stream: true,
      ...(new URL(profile.baseUrl).origin === 'https://api.openai.com' ? { stream_options: { include_usage: true } } : {}),
      messages: [
        ...(input.systemPrompt ? [{ role: 'system', content: input.systemPrompt }] : []),
        ...messages,
      ],
      ...(input.maxOutputTokens ?? profile.maxOutputTokens
        ? { max_tokens: input.maxOutputTokens ?? profile.maxOutputTokens } : {}),
      ...(input.tools.length ? {
        tools: input.tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        })),
      } : {}),
    };
    const submitted = submitRequest(fetchImpl, diagnosticStore, input, profile, endpointFor(profile.baseUrl), payload, {
      method: 'POST',
      headers: {
        // OpenCode-fronting endpoints (direct or through a relay) answer
        // 400 {"type":"MissingSessionID"} without this routing header. The runtime
        // talks to providers over its own fetch path, so pi-provider's header never
        // covered it (2026-10-13: worker's first attempt 400'd while every pi-provider
        // request returned 200). Unknown headers are ignored by other endpoints.
        'x-opencode-session': `cogseed-${(profile as any).id || profile.model || 'runtime'}`,
        Accept: 'text/event-stream',
        Authorization: `Bearer ${profile.apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: input.signal ?? undefined,
    }, { protocol: 'openai-completions', system: payload.messages.filter(m => m.role === 'system'), messages: payload.messages.filter(m => m.role !== 'system'), textChars: messages.map(m => m.content.length) });
    if (submitted.diagnostic) yield { type: 'request_diagnostic', diagnostic: submitted.diagnostic };
    const outcome = await submitted.result;
    if (outcome.ok === false) throw outcome.error;
    const response = outcome.response;
    if (!response.ok) {
      throw providerHttpError(response.status, await response.text().catch(() => ''), profile.apiKey);
    }
    if (!response.body) throw new Error('CogSeed model provider returned an empty stream');

    const pendingToolCalls = new Map<number, PendingToolCall>();
    for await (const frame of sseDataFrames(response.body)) {
      if (frame === '[DONE]') break;
      let payloadRecord: Record<string, unknown> | null;
      try {
        payloadRecord = asRecord(JSON.parse(frame));
      } catch {
        throw new Error('CogSeed model provider returned malformed SSE JSON');
      }
      if (!payloadRecord) throw new Error('CogSeed model provider returned malformed SSE JSON');

      const usage = usageChunk(payloadRecord.usage);
      if (usage) yield usage;
      for (const rawChoice of asArray(payloadRecord.choices)) {
        const choice = asRecord(rawChoice);
        const delta = asRecord(choice?.delta);
        const content = readString(delta, 'content');
        if (content) yield { type: 'delta', text: content };
        if (delta) mergeToolCalls(delta, pendingToolCalls);
        if (readString(choice, 'finish_reason') === 'tool_calls') {
          for (const call of finalizeToolCalls(pendingToolCalls)) yield call;
        }
      }
    }
    for (const call of finalizeToolCalls(pendingToolCalls)) yield call;
  }, diagnosticStore);
}

// ── Anthropic Messages provider ───────────────────────────────────────────

function endpointForAnthropic(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/messages`;
}

function readNumberValue(record: Record<string, unknown> | null, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export interface CogSeedAnthropicProviderOptions {
  resolveProfile?: (userId: string, profileId?: string) => Promise<CogSeedProviderProfile>;
  fetchImpl?: CogSeedFetch;
  /** Internal owning state; dispatcher shares it across all wire protocols. */
  diagnosticStore?: PromptRequestDiagnosticStore;
}

/**
 * Anthropic Messages API provider (SSE). Supports both API-key auth
 * (x-api-key) and Claude Pro/Max OAuth access tokens (sk-ant-oat* → Bearer
 * plus the Claude Code beta headers pi-ai sends).
 */
export function createCogSeedAnthropicProvider(
  options: CogSeedAnthropicProviderOptions = {},
): RuntimeModelProvider {
  const resolveProfile = options.resolveProfile ?? resolveCogSeedApiKeyProfile;
  const fetchImpl = options.fetchImpl ?? fetch;
  const diagnosticStore = options.diagnosticStore ?? new PromptRequestDiagnosticStore();

  return ownedProvider(async function* streamCogSeedAnthropicProvider(input) {
    const messages = runtimePromptMessages(input);
    const profile = await resolveProfile(input.userId, input.modelProfile);
    if (profile.protocol !== 'anthropic') {
      throw new Error('CogSeed Anthropic provider requires an anthropic-protocol profile');
    }
    const isOAuth = String(profile.apiKey || '').startsWith('sk-ant-oat');
    const payload: { system?: unknown; messages: typeof messages } & Record<string, unknown> = {
      model: profile.model,
      stream: true,
      max_tokens: input.maxOutputTokens ?? profile.maxOutputTokens ?? 8192,
      ...anthropicSystemWithCache(input.systemPrompt, profile.cacheMode),
      messages,
      ...(input.tools.length ? {
        tools: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
      } : {}),
    };
    const headers: Record<string, string> = {
      // OpenCode-fronting endpoints (direct or through a relay) answer
      // 400 {"type":"MissingSessionID"} without this routing header. The runtime
      // talks to providers over its own fetch path, so pi-provider's header never
      // covered it (2026-10-13: worker's first attempt 400'd while every pi-provider
      // request returned 200). Unknown headers are ignored by other endpoints.
      'x-opencode-session': `cogseed-${(profile as any).id || profile.model || 'runtime'}`,
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (isOAuth) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
      headers['anthropic-beta'] = 'claude-code-20250219,oauth-2025-04-20';
      headers['user-agent'] = 'claude-cli/2.0.0';
      headers['x-app'] = 'cli';
    } else {
      headers['x-api-key'] = profile.apiKey;
    }
    const submitted = submitRequest(fetchImpl, diagnosticStore, input, profile, endpointForAnthropic(profile.baseUrl), payload, {
      method: 'POST',
      headers,
      signal: input.signal ?? undefined,
    }, { protocol: 'anthropic', system: payload.system, messages: payload.messages, textChars: messages.map(m => m.content.length) });
    if (submitted.diagnostic) yield { type: 'request_diagnostic', diagnostic: submitted.diagnostic };
    const outcome = await submitted.result;
    if (outcome.ok === false) throw outcome.error;
    const response = outcome.response;
    if (!response.ok) {
      throw providerHttpError(response.status, await response.text().catch(() => ''), profile.apiKey);
    }
    if (!response.body) throw new Error('CogSeed model provider returned an empty stream');

    const pendingToolCalls = new Map<number, PendingToolCall>();
    let currentToolIndex: number | null = null;
    let sawMessageStart = false;
    let sawMessageStop = false;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;

    for await (const frame of sseDataFrames(response.body)) {
      let event: Record<string, unknown> | null;
      try {
        event = asRecord(JSON.parse(frame));
      } catch {
        throw new Error('CogSeed model provider returned malformed SSE JSON');
      }
      if (!event) throw new Error('CogSeed model provider returned malformed SSE JSON');
      const type = readString(event, 'type');
      if (type === 'error') {
        const detail = asRecord(event?.error);
        const message = readString(detail, 'message') || readString(detail, 'type') || 'unknown';
        throw new Error(`CogSeed Anthropic provider error: ${message}`);
      }
      if (type === 'message_start') {
        sawMessageStart = true;
        const usage = asRecord(asRecord(event?.message)?.usage);
        inputTokens = readNumberValue(usage, 'input_tokens') ?? inputTokens;
        cacheReadTokens = readNumberValue(usage, 'cache_read_input_tokens') ?? cacheReadTokens;
        cacheWriteTokens = readNumberValue(usage, 'cache_creation_input_tokens') ?? cacheWriteTokens;
      } else if (type === 'content_block_start') {
        const block = asRecord(event?.content_block);
        if (readString(block, 'type') === 'tool_use') {
          const index = readNumberValue(event, 'index') ?? pendingToolCalls.size;
          currentToolIndex = index;
          const pending = pendingToolCalls.get(index) ?? { argumentsText: '' };
          const id = readString(block, 'id');
          const name = readString(block, 'name');
          if (id) pending.id = id;
          if (name) pending.name = name;
          pendingToolCalls.set(index, pending);
        }
      } else if (type === 'content_block_delta') {
        const delta = asRecord(event?.delta);
        const deltaType = readString(delta, 'type');
        if (deltaType === 'text_delta') {
          const text = readString(delta, 'text');
          if (text) yield { type: 'delta', text };
        } else if (deltaType === 'input_json_delta') {
          const fragment = readString(delta, 'partial_json');
          const index = currentToolIndex ?? pendingToolCalls.size;
          const pending = pendingToolCalls.get(index) ?? { argumentsText: '' };
          if (fragment) pending.argumentsText += fragment;
          pendingToolCalls.set(index, pending);
        }
      } else if (type === 'message_delta') {
        const usage = asRecord(event?.usage);
        inputTokens = readNumberValue(usage, 'input_tokens') ?? inputTokens;
        cacheReadTokens = readNumberValue(usage, 'cache_read_input_tokens') ?? cacheReadTokens;
        cacheWriteTokens = readNumberValue(usage, 'cache_creation_input_tokens') ?? cacheWriteTokens;
        outputTokens = readNumberValue(usage, 'output_tokens') ?? outputTokens;
        const totalInputTokens = inputTokens === undefined ? undefined : inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
        if (inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: totalInputTokens,
              outputTokens,
              totalTokens: totalInputTokens !== undefined && outputTokens !== undefined ? totalInputTokens + outputTokens : undefined,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            },
          };
        }
      } else if (type === 'message_stop') {
        sawMessageStop = true;
        break;
      }
    }
    for (const call of finalizeToolCalls(pendingToolCalls)) yield call;
    if (sawMessageStart && !sawMessageStop) {
      throw new Error('CogSeed Anthropic stream ended before message_stop');
    }
  }, diagnosticStore);
}

// ── Google Gemini provider ───────────────────────────────────────────────

function geminiStreamUrl(baseUrl: string, model: string): string {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  const versioned = /\/v1beta(?:\/|$)/.test(clean) ? clean : `${clean}/v1beta`;
  return `${versioned}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
}

export interface CogSeedGeminiProviderOptions {
  resolveProfile?: (userId: string, profileId?: string) => Promise<CogSeedProviderProfile>;
  fetchImpl?: CogSeedFetch;
  /** Internal owning state; dispatcher shares it across all wire protocols. */
  diagnosticStore?: PromptRequestDiagnosticStore;
}

/**
 * Google Gemini generateContent provider (SSE). API-key auth via
 * x-goog-api-key; tool calls arrive as functionCall parts whose args are
 * already a JSON object (no partial accumulation needed).
 */
export function createCogSeedGeminiProvider(
  options: CogSeedGeminiProviderOptions = {},
): RuntimeModelProvider {
  const resolveProfile = options.resolveProfile ?? resolveCogSeedApiKeyProfile;
  const fetchImpl = options.fetchImpl ?? fetch;
  const diagnosticStore = options.diagnosticStore ?? new PromptRequestDiagnosticStore();

  return ownedProvider(async function* streamCogSeedGeminiProvider(input) {
    const messages = runtimePromptMessages(input);
    const profile = await resolveProfile(input.userId, input.modelProfile);
    if (profile.protocol !== 'gemini') {
      throw new Error('CogSeed Gemini provider requires a gemini-protocol profile');
    }
    const payload = {
      contents: messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: [{ text: content }],
      })),
      ...(input.systemPrompt
        ? { systemInstruction: { role: 'system', parts: [{ text: input.systemPrompt }] } }
        : {}),
      ...(input.tools.length ? {
        tools: [{
          functionDeclarations: input.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parametersJsonSchema: tool.parameters,
          })),
        }],
      } : {}),
      ...(input.maxOutputTokens ?? profile.maxOutputTokens
        ? { generationConfig: { maxOutputTokens: input.maxOutputTokens ?? profile.maxOutputTokens } } : {}),
    };
    const submitted = submitRequest(fetchImpl, diagnosticStore, input, profile, geminiStreamUrl(profile.baseUrl, profile.model), payload, {
      method: 'POST',
      headers: {
        // OpenCode-fronting endpoints (direct or through a relay) answer
        // 400 {"type":"MissingSessionID"} without this routing header. The runtime
        // talks to providers over its own fetch path, so pi-provider's header never
        // covered it (2026-10-13: worker's first attempt 400'd while every pi-provider
        // request returned 200). Unknown headers are ignored by other endpoints.
        'x-opencode-session': `cogseed-${(profile as any).id || profile.model || 'runtime'}`,
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        'x-goog-api-key': profile.apiKey,
      },
      signal: input.signal ?? undefined,
    }, { protocol: 'gemini', system: payload.systemInstruction, messages: payload.contents, textChars: payload.contents.map(m => m.parts.reduce((n, p) => n + p.text.length, 0)) });
    if (submitted.diagnostic) yield { type: 'request_diagnostic', diagnostic: submitted.diagnostic };
    const outcome = await submitted.result;
    if (outcome.ok === false) throw outcome.error;
    const response = outcome.response;
    if (!response.ok) {
      throw providerHttpError(response.status, await response.text().catch(() => ''), profile.apiKey);
    }
    if (!response.body) throw new Error('CogSeed model provider returned an empty stream');

    for await (const frame of sseDataFrames(response.body)) {
      let chunk: Record<string, unknown> | null;
      try {
        chunk = asRecord(JSON.parse(frame));
      } catch {
        throw new Error('CogSeed model provider returned malformed SSE JSON');
      }
      if (!chunk) throw new Error('CogSeed model provider returned malformed SSE JSON');

      const candidate = asRecord(asArray(chunk.candidates)[0]);
      const content = asRecord(candidate?.content);
      for (const rawPart of asArray(content?.parts)) {
        const part = asRecord(rawPart);
        const text = readString(part, 'text');
        if (text) yield { type: 'delta', text };
        const fn = asRecord(part?.functionCall);
        if (fn) {
          const name = readString(fn, 'name');
          if (!name) throw new Error('CogSeed model provider returned incomplete tool call');
          const call: RuntimeModelToolCall = {
            id: readString(fn, 'id') ?? `${name}_${Date.now()}`,
            name,
            arguments: asRecord(fn?.args) ?? {},
          };
          yield { type: 'tool_call', call };
        }
      }
      const usage = asRecord(chunk?.usageMetadata);
      if (usage) {
        const inputTokens = readNumberValue(usage, 'promptTokenCount');
        const outputTokens = readNumberValue(usage, 'candidatesTokenCount');
        const totalTokens = readNumberValue(usage, 'totalTokenCount');
        const cacheReadTokens = readNumberValue(usage, 'cachedContentTokenCount');
        if (inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined || cacheReadTokens !== undefined) {
          yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens, ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}) } };
        }
      }
    }
  }, diagnosticStore);
}


// ── OpenAI Responses provider ─────────────────────────────────────────────

function endpointForResponses(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/responses`;
}

export interface CogSeedOpenAIResponsesProviderOptions {
  resolveProfile?: (userId: string, profileId?: string) => Promise<CogSeedProviderProfile>;
  fetchImpl?: CogSeedFetch;
  /** Internal owning state; dispatcher shares it across all wire protocols. */
  diagnosticStore?: PromptRequestDiagnosticStore;
}

/**
 * OpenAI Responses API provider (SSE). Bearer auth; system prompt goes in
 * `instructions`, tools as function declarations with JSON-schema
 * `parameters`. Tool calls arrive as function_call items whose arguments
 * stream through response.function_call_arguments.delta and are finalized by
 * response.output_item.done; usage lands on response.completed.
 */
export function createCogSeedOpenAIResponsesProvider(
  options: CogSeedOpenAIResponsesProviderOptions = {},
): RuntimeModelProvider {
  const resolveProfile = options.resolveProfile ?? resolveCogSeedApiKeyProfile;
  const fetchImpl = options.fetchImpl ?? fetch;
  const diagnosticStore = options.diagnosticStore ?? new PromptRequestDiagnosticStore();

  return ownedProvider(async function* streamCogSeedOpenAIResponsesProvider(input) {
    const messages = runtimePromptMessages(input);
    const profile = await resolveProfile(input.userId, input.modelProfile);
    if (profile.protocol !== 'openai-responses') {
      throw new Error('CogSeed OpenAI Responses provider requires an openai-responses-protocol profile');
    }
    const payload = {
      model: profile.model,
      stream: true,
      store: false,
      input: messages,
      ...(input.systemPrompt ? { instructions: input.systemPrompt } : {}),
      ...(input.maxOutputTokens ?? profile.maxOutputTokens
        ? { max_output_tokens: input.maxOutputTokens ?? profile.maxOutputTokens } : {}),
      ...(input.tools.length ? {
        tools: input.tools.map((tool) => ({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      } : {}),
    };
    const submitted = submitRequest(fetchImpl, diagnosticStore, input, profile, endpointForResponses(profile.baseUrl), payload, {
      method: 'POST',
      headers: {
        // OpenCode-fronting endpoints (direct or through a relay) answer
        // 400 {"type":"MissingSessionID"} without this routing header. The runtime
        // talks to providers over its own fetch path, so pi-provider's header never
        // covered it (2026-10-13: worker's first attempt 400'd while every pi-provider
        // request returned 200). Unknown headers are ignored by other endpoints.
        'x-opencode-session': `cogseed-${(profile as any).id || profile.model || 'runtime'}`,
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${profile.apiKey}`,
      },
      signal: input.signal ?? undefined,
    }, { protocol: 'openai-responses', system: payload.instructions, messages: payload.input, textChars: payload.input.map(m => m.content.length) });
    if (submitted.diagnostic) yield { type: 'request_diagnostic', diagnostic: submitted.diagnostic };
    const outcome = await submitted.result;
    if (outcome.ok === false) throw outcome.error;
    const response = outcome.response;
    if (!response.ok) {
      throw providerHttpError(response.status, await response.text().catch(() => ''), profile.apiKey);
    }
    if (!response.body) throw new Error('CogSeed model provider returned an empty stream');

    const pendingToolCalls = new Map<string, PendingToolCall>();
    let currentItemType: string | null = null;
    let currentCallId: string | null = null;
    let sawCompleted = false;
    let usage: RuntimeModelUsage | undefined;

    for await (const frame of sseDataFrames(response.body)) {
      let event: Record<string, unknown> | null;
      try {
        event = asRecord(JSON.parse(frame));
      } catch {
        throw new Error('CogSeed model provider returned malformed SSE JSON');
      }
      if (!event) throw new Error('CogSeed model provider returned malformed SSE JSON');
      const type = readString(event, 'type');
      if (type === 'error') {
        const detail = asRecord(event?.error);
        throw new Error(`CogSeed OpenAI Responses provider error: ${readString(detail, 'message') || readString(detail, 'code') || 'unknown'}`);
      }
      if (type === 'response.output_item.added') {
        const item = asRecord(event?.item);
        currentItemType = readString(item, 'type');
        if (currentItemType === 'function_call') {
          const callId = readString(item, 'call_id') ?? readString(item, 'id') ?? `call_${pendingToolCalls.size}`;
          currentCallId = callId;
          const pending = pendingToolCalls.get(callId) ?? { argumentsText: '' };
          const name = readString(item, 'name');
          if (name) pending.name = name;
          pendingToolCalls.set(callId, pending);
        } else {
          currentCallId = null;
        }
      } else if (type === 'response.output_text.delta') {
        const text = readString(event, 'delta');
        if (text && currentItemType === 'message') yield { type: 'delta', text };
      } else if (type === 'response.function_call_arguments.delta') {
        const fragment = readString(event, 'delta');
        if (currentCallId && fragment) {
          const pending = pendingToolCalls.get(currentCallId) ?? { argumentsText: '' };
          pending.argumentsText += fragment;
          pendingToolCalls.set(currentCallId, pending);
        }
      } else if (type === 'response.function_call_arguments.done') {
        const argumentsText = readString(event, 'arguments');
        if (currentCallId && argumentsText) {
          const pending = pendingToolCalls.get(currentCallId) ?? { argumentsText: '' };
          pending.argumentsText = argumentsText;
          pendingToolCalls.set(currentCallId, pending);
        }
      } else if (type === 'response.output_item.done') {
        const item = asRecord(event?.item);
        if (readString(item, 'type') === 'function_call') {
          const callId = readString(item, 'call_id') ?? readString(item, 'id');
          if (callId) {
            const pending = pendingToolCalls.get(callId) ?? { argumentsText: '' };
            const name = readString(item, 'name');
            const argumentsText = readString(item, 'arguments');
            if (name) pending.name = name;
            if (argumentsText) pending.argumentsText = argumentsText;
            pending.id = callId;
            pendingToolCalls.set(callId, pending);
          }
        }
      } else if (type === 'response.completed') {
        sawCompleted = true;
        const response = asRecord(event?.response);
        const usageRecord = asRecord(response?.usage);
        if (usageRecord) {
          const cacheReadTokens = readNumberValue(asRecord(usageRecord?.input_tokens_details), 'cached_tokens');
          const inputTokens = readNumberValue(usageRecord, 'input_tokens');
          const outputTokens = readNumberValue(usageRecord, 'output_tokens');
          const totalTokens = readNumberValue(usageRecord, 'total_tokens');
          if (inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined || cacheReadTokens !== undefined) {
            // Deferred until after tool calls are finalized so usage lands
            // after the tool_call chunks, matching the other providers.
            usage = {
              inputTokens,
              outputTokens,
              totalTokens,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            };
          }
        }
        break;
      } else if (type === 'response.failed') {
        const detail = asRecord(event?.response);
        throw new Error(`CogSeed OpenAI Responses provider failed: ${readString(detail, 'status') || 'unknown'}`);
      }
    }
    for (const call of finalizeToolCalls(pendingToolCalls)) yield call;
    if (usage) yield { type: 'usage', usage };
    if (!sawCompleted) throw new Error('CogSeed OpenAI Responses stream ended before response.completed');
  }, diagnosticStore);
}

// ── Multi-protocol dispatcher ────────────────────────────────────────────

export interface CogSeedRuntimeProviderOptions {
  resolveProfile?: (userId: string, profileId?: string) => Promise<CogSeedProviderProfile>;
  fetchImpl?: CogSeedFetch;
  /** Internal owning state; dispatcher shares it across all wire protocols. */
  diagnosticStore?: PromptRequestDiagnosticStore;
}

/**
 * Default CogSeed runtime provider: resolve the profile once, then dispatch
 * to the wire-protocol implementation that matches it. Sub-providers share
 * the same resolveProfile/fetchImpl so injected test doubles apply uniformly.
 */
export function createCogSeedRuntimeProvider(
  options: CogSeedRuntimeProviderOptions = {},
): RuntimeModelProvider {
  const resolveProfile = options.resolveProfile ?? resolveCogSeedApiKeyProfile;
  const diagnosticStore = options.diagnosticStore ?? new PromptRequestDiagnosticStore();
  const shared = { resolveProfile, fetchImpl: options.fetchImpl, diagnosticStore };
  const openai = createCogSeedOpenAICompatibleProvider(shared);
  const openaiResponses = createCogSeedOpenAIResponsesProvider(shared);
  const anthropic = createCogSeedAnthropicProvider(shared);
  const gemini = createCogSeedGeminiProvider(shared);
  return ownedProvider(async function* streamCogSeedRuntimeProvider(input) {
    const request = { ...input, messages: runtimePromptMessages(input) };
    const profile = await resolveProfile(input.userId, input.modelProfile);
    if (profile.protocol === 'openai-responses') yield* openaiResponses(request);
    else if (profile.protocol === 'anthropic') yield* anthropic(request);
    else if (profile.protocol === 'gemini') yield* gemini(request);
    else yield* openai(request);
  }, diagnosticStore);
}
