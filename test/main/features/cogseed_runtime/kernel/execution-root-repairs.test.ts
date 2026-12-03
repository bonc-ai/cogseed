/** Root repair contracts: paid attempts, exact budget boundary and tool truth. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ metrics: [] as Array<Record<string, unknown>> }));
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/metrics-store', () => ({
  appendRuntimeRoundMetric: async (_uid: string, metric: Record<string, unknown>) => { state.metrics.push(metric); },
  appendRuntimeToolMetric: async () => undefined,
}));
import { runRuntimeExecutionLoop } from '../../../../../src/main/features/cogseed_runtime/kernel/execution-loop';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { createExecutionTiming } from '../../../../../src/main/util/execution-timing';
import type { RuntimeKernelRequest, RuntimeKernelEvent } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import type { RuntimeModelAdapter } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'root-loop-')); vi.stubEnv('COGSEED_WORKSPACE_ROOT', root); state.metrics = []; });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
const request = (): RuntimeKernelRequest => ({ userId: 'root-user', requestId: 'root-req', runtimeSessionId: 'mruntime-root',
  task: 'Complete work.', context: [], attachments: [], readOnlyRoots: [root], writableRoots: [root], workingDir: root,
  toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY, capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] });
const collect = async (stream: AsyncIterable<RuntimeKernelEvent>) => { const result = []; for await (const event of stream) result.push(event); return result; };
it('counts failed paid attempts once, separately from the successful retry', async () => {
  let attempt = 0;
  const timing = createExecutionTiming({ requestId: 'root-req' });
  await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 1, timing,
    modelAdapter: { async *stream() {
      if (attempt++ === 0) { yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 3 } }; yield { type: 'error', code: 'provider_network', message: 'reset' }; }
      else { yield { type: 'delta', text: 'Done.' }; yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 2 } }; }
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run: async () => ({ content: 'ok' }) } }));
  expect(state.metrics.map(metric => [metric.attempt, metric.input_tokens, metric.model_attempts])).toEqual([[0, 100, 1], [1, 40, 1]]);
  expect(timing.snapshot().usage.foreground.inputTokens).toBe(140);
  expect(timing.snapshot().counters.foregroundModelRequests).toBe(2);
  expect(timing.snapshot().counters.modelRetries).toBe(1);
});
it('records paid usage before cancellation and promptly aborts an idle iterator', async () => {
  const controller = new AbortController();
  const modelAdapter: RuntimeModelAdapter = { async *stream() {
    yield { type: 'usage', usage: { inputTokens: 7 } };
    controller.abort();
    await new Promise<void>(() => {});
  } };
  const events = await collect(runRuntimeExecutionLoop(request(), { modelAdapter, maxToolRounds: 1,
    streamIdleTimeoutMs: 60_000, toolRunner: { catalog: [], run: async () => ({ content: 'ok' }) } }, { signal: controller.signal }));
  expect(events.at(-1)?.type).toBe('cancelled');
  expect(state.metrics).toHaveLength(1);
  expect(state.metrics[0].input_tokens).toBe(7);
});
it('uses request budget and includes the just-executed result in the single wrap-up', async () => {
  let round = 0;
  const requests: Array<{ message: string; tools: number; cap?: number }> = [];
  const run = vi.fn(async () => ({ content: 'authoritative-result' }));
  const events = await collect(runRuntimeExecutionLoop({ ...request(), maxToolCalls: 1 }, { maxToolRounds: 1,
    modelAdapter: { async *stream(input) {
      requests.push({ message: input.message, tools: input.tools.length, cap: input.maxOutputTokens });
      if (round++ === 0) yield { type: 'tool_call', call: { id: 'read', name: 'read_file', arguments: { path: path.join(root, 'a') } } };
      else yield { type: 'delta', text: 'More validation remains.' };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run } }));
  expect(run).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ tools: 0, cap: 1200 });
  expect(requests[1].message).toContain('authoritative-result');
  expect(events.at(-1)?.metadata).toMatchObject({ code: 'tool_call_limit', incomplete: true });
});
it('does not run the identical-write shortcut after an intervening external mutation', async () => {
  const target = path.join(root, 'out');
  let round = 0;
  const run = vi.fn(async () => ({ content: 'ok' }));
  const calls = [
    { id: 'w1', name: 'write_file', arguments: { path: target, content: 'original' } },
    { id: 'sh', name: 'bash', arguments: { command: 'change out' } },
    { id: 'w2', name: 'write_file', arguments: { path: target, content: 'original' } },
  ];
  await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 4, toolRunner: { catalog: [], run },
    modelAdapter: { async *stream() { const call = calls[round++]; if (call) yield { type: 'tool_call', call }; else yield { type: 'delta', text: 'Done.' }; yield { type: 'done' }; } } }));
  expect(run.mock.calls).toHaveLength(3);
});

it('confirmation continuation cannot bypass the run budget or intent barrier', async () => {
  const { createHash } = await import('node:crypto');
  const { promptScopeHash } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  const req = { ...request(), maxToolCalls: 0 };
  const input = { docId: 'doc', text: 'source' };
  const sourceHash = createHash('sha256').update(input.text).digest('hex');
  const priorRecords = [{ type: 'turn' as const, request_id: 'previous', role: 'tool' as const, content: 'confirmation pending',
    created_at: '2026-11-11T00:00:00Z', prompt_scope_hash: promptScopeHash(req),
    tool: { name: 'transcript_glossary_scan', input, result: { content: 'confirmation pending',
      correction: { docId: 'doc', sourceHash, state: 'needs_confirmation' as const } } } }];
  const run = vi.fn(async () => ({ content: 'must not run' }));
  const events = await collect(runRuntimeExecutionLoop(req, { maxToolRounds: 2,
    toolRunner: { catalog: [], run }, modelAdapter: { async *stream(modelRequest) {
      expect(modelRequest.tools).toHaveLength(0);
      yield { type: 'delta', text: 'Budget exhausted.' }; yield { type: 'done' };
    } } }, { priorRecords }));
  expect(run).not.toHaveBeenCalled();
  expect(events.at(-1)?.metadata).toMatchObject({ code: 'tool_call_limit', incomplete: true });
});

it('reports history scope reset without replaying private replies or silently implying completion', async () => {
  const req = request();
  const events = await collect(runRuntimeExecutionLoop(req, { maxToolRounds: 1,
    toolRunner: { catalog: [], run: async () => ({ content: 'unused' }) },
    modelAdapter: { async *stream(input) {
      expect(input.message).toContain('## History scope reset');
      expect(input.message).not.toContain('private-secret');
      yield { type: 'delta', text: 'I need the permitted input again.' }; yield { type: 'done' };
    } } }, { priorRecords: [{ type: 'turn', request_id: 'old', role: 'assistant',
      content: 'private-secret', created_at: '2026-11-11T00:00:00Z', prompt_scope_hash: '0'.repeat(64) }] }));
  expect(events.find(event => event.type === 'started')?.metadata).toMatchObject({
    code: 'checkpoint_reset', reason: 'scope_changed', omittedRecords: 1,
  });
  expect(JSON.stringify(events)).not.toContain('private-secret');
});

it('observes pooled results in model order when an earlier success finishes after a later failure', async () => {
  let round = 0;
  const recorded: string[] = [];
  const events = await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 9,
    modelAdapter: { async *stream() {
      const index = round++;
      if (index < 5) yield { type: 'tool_call', call: { id: `f-${index}`, name: 'read_file', arguments: { path: `bad-${index}` } } };
      else if (index === 5) for (const target of ['good-slow', 'bad-fast']) yield { type: 'tool_call', call: { id: target, name: 'read_file', arguments: { path: target } } };
      else yield { type: 'delta', text: 'Recovered with the valid input.' };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], async run(_name, input) {
      if (input.path === 'good-slow') { await new Promise(resolve => setTimeout(resolve, 5)); return { content: 'ok' }; }
      return { content: '[E_BAD_INPUT] invalid input', isError: true };
    } } }, { onRecord: (role, _content, tool) => { if (role === 'tool') recorded.push(String(tool?.input.path)); } }));
  expect(events.at(-1)?.type).toBe('result');
  expect(recorded.slice(-2)).toEqual(['good-slow', 'bad-fast']);
});
it('saves every already-executed sibling receipt before stopping a failed parallel batch', async () => {
  const recorded: string[] = [];
  const events = await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 2,
    modelAdapter: { async *stream() {
      for (let i = 0; i < 4; i++) yield { type: 'tool_call', call: { id: `call-${i}`, name: 'read_file', arguments: { path: 'same-target' } } };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run: async () => ({ content: '[E_BAD_INPUT] invalid', isError: true }) } },
    { onRecord: (role, content) => { if (role === 'tool') recorded.push(content); } }));
  expect(recorded).toHaveLength(4);
  expect(events.filter(event => event.type === 'tool_result')).toHaveLength(4);
  expect(events.at(-1)?.metadata?.code).toBe('tool_failure_guard');
});
it('keeps cancellation authoritative when several identical pooled calls abort together', async () => {
  const controller = new AbortController();
  let started = 0;
  const events = await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 2, toolTimeoutMs: 0,
    modelAdapter: { async *stream() {
      for (let i = 0; i < 3; i++) yield { type: 'tool_call', call: { id: `call-${i}`, name: 'read_file', arguments: { path: 'same-target' } } };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run: async () => {
      if (++started === 3) controller.abort();
      return await new Promise<never>(() => {});
    } } }, { signal: controller.signal }));
  expect(events.at(-1)?.type).toBe('cancelled');
  expect(events.some(event => event.metadata?.code === 'tool_failure_guard')).toBe(false);
  expect(events.filter(event => event.type === 'tool_result')).toHaveLength(3);
});
it.each(['EPIPE', 'UND_ERR_SOCKET'])('retains structured %s classification through the Runtime exception boundary', async code => {
  let round = 0;
  const events = await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 5,
    modelAdapter: { async *stream() {
      if (round++ < 3) yield { type: 'tool_call', call: { id: `call-${round}`, name: 'read_file', arguments: { path: 'same-target' } } };
      else yield { type: 'delta', text: 'Network unavailable.' };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run: async () => { throw Object.assign(new Error('request failed'), { cause: { code } }); } } }));
  expect(events.at(-1)?.type).toBe('result');
  expect(events.some(event => event.metadata?.code === 'tool_failure_guard')).toBe(false);
});

it('does not ask the model to repeat an action whose deadline expired with an unknown outcome', async () => {
  let requests = 0;
  const run = vi.fn(async () => new Promise<never>(() => {}));
  const events = await collect(runRuntimeExecutionLoop(request(), { maxToolRounds: 5, toolTimeoutMs: 5,
    modelAdapter: { async *stream() {
      requests++;
      yield { type: 'tool_call', call: { id: 'external', name: 'call_connector_tool', arguments: { connector_id: 'fixture', tool_name: 'create', arguments: {} } } };
      yield { type: 'done' };
    } }, toolRunner: { catalog: [], run } }));
  expect(run).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
  expect(events.at(-1)?.metadata).toMatchObject({ code: 'tool_execution_unconfirmed', incomplete: true });
});
