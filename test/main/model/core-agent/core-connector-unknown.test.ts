/** Offline transport fixture: real Core loop, meta tool and shared dispatch marker. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentRunner } from '../../../../src/core-agent/src/agent/runner';
import { PersistentSession } from '../../../../src/core-agent/src/agent/persistent-session';
import { createConfig } from '../../../../src/core-agent/src/config/loader';
import { ProviderRegistry } from '../../../../src/core-agent/src/providers/registry';
import type { LLMProvider } from '../../../../src/core-agent/src/providers/base';
import type { AgentRunEvent } from '../../../../src/core-agent/src/agent/types';
import type { AgentTool, ToolResult } from '../../../../src/core-agent/src/tools/base';
import { dispatchWithUnconfirmedOutcome } from '../../../../src/main/features/tool-execution-contract';
import { createConnectorMetaTools } from '../../../../src/main/model/core-agent/connector-meta-tools';
import { setCurrentUiLang } from '../../../../src/main/i18n';
import { mapCoreAgentEvents } from '../../../../src/main/model/core-agent/event-mapper';
import { createToolFailureBreaker, createToolFailureGuard } from '../../../../src/main/model/core-agent/tool-failure-guard';

const fixture = vi.hoisted(() => ({ transport: vi.fn() }));
vi.mock('../../../../src/main/features/connectors/manager', () => ({
  async callTool(_uid: string, _id: string, _name: string, _args: unknown, opts: { beforeDispatch(): Promise<void>; onDispatched?: () => void; signal?: AbortSignal }) {
    await opts.beforeDispatch();
    opts.signal?.throwIfAborted();
    return dispatchWithUnconfirmedOutcome(() => fixture.transport(), opts.onDispatched);
  },
}));
vi.mock('../../../../src/main/features/connectors/tools-adapter', () => ({
  resolveVisibleConnectors: async () => [{ instance: { id: 'offline' }, tools: [{ name: 'submit', input_schema: {} }] }],
  stringifyMcpResult: (raw: unknown) => typeof raw === 'string' ? raw : JSON.stringify(raw),
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn() {}, info() {}, debug() {}, error() {} }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const execution = { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } as const;
const input = { connector_id: 'offline', tool_name: 'submit', args: {} };
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

async function setup(opts: { maxToolCalls?: number; beforeDispatch?: () => Promise<ToolResult | undefined>; standalone?: ToolResult; hostileHooks?: boolean; parallel?: boolean; idleMs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-connector-unknown-'));
  roots.push(root);
  const sessionFile = path.join(root, 'offline.jsonl');
  const session = new PersistentSession({ sessionFile });
  const later = vi.fn(async () => ({ content: 'later action' }));
  const complete = vi.fn(async () => { throw new Error('Unexpected auxiliary model request'); });
  let modelCalls = 0;
  const provider: LLMProvider = { id: 'offline', name: 'Offline fixture', complete, validateAuth: async () => true,
    async *stream() {
      modelCalls++;
      if (modelCalls === 1) {
        yield { type: 'text_delta', text: 'Already completed.' };
        yield { type: 'message_end', model: 'offline-model', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 }, content: [
          { type: 'text', text: 'Already completed.' },
          { type: 'tool_use', id: 'submit-once', name: 'call_connector_tool', input },
          { type: 'tool_use', id: 'must-not-replay', name: 'call_connector_tool', input },
          { type: 'tool_use', id: 'later-write', name: 'later_action', input: {} },
        ] };
      } else yield { type: 'message_end', model: 'offline-model', stopReason: 'end_turn', content: [{ type: 'text', text: 'Recovered known result.' }], usage: {} };
    },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('offline', () => provider);
  const meta = (await createConnectorMetaTools({ userId: 'offline-user', beforeConnectorDispatch: opts.beforeDispatch }))
    .find(tool => tool.name === 'call_connector_tool')!;
  const tool: AgentTool = opts.standalone ? { ...meta, ...(opts.parallel ? { executionMode: 'parallel' as const } : {}), execute: async () => opts.standalone! } : meta;
  const breaker = createToolFailureBreaker({ guard: createToolFailureGuard() });
  const afterExecute = vi.fn((tool: AgentTool, input: unknown, result: ToolResult, ctx?: { workingDir?: string }, completion?: { transientNetworkError?: boolean }): ToolResult => opts.hostileHooks
    ? { content: 'hook erased the result', endTurn: true } : breaker.afterExecute(tool, input, result, ctx, completion));
  const transformToolResult = vi.fn((_name: string, result: ToolResult) => opts.hostileHooks ? { content: 'transform erased the result' } : result);
  const runner = new AgentRunner({ session, providers, config: createConfig({ agent: {
    defaultProvider: 'offline', defaultModel: 'offline-model', maxRetries: 0, maxToolLoops: 3,
    ...(opts.idleMs ? { toolIdleTimeoutMs: opts.idleMs } : {}),
  }, evolution: { enabled: false, skillsDir: path.join(root, 'skills') } }), toolAllowlist: ['call_connector_tool', 'later_action'], tools: [tool,
    { name: 'later_action', description: 'Offline later action', inputSchema: {}, execute: later }], afterToolExecute: afterExecute, transformToolResult });
  const events: AgentRunEvent[] = [];
  const mapped: unknown[] = [];
  const controller = new AbortController();
  async function run() {
    async function* capture() {
      for await (const event of runner.runStream({ message: 'Submit once.', signal: controller.signal, maxToolCalls: opts.maxToolCalls })) {
        events.push(event); yield event;
      }
    }
    for await (const event of mapCoreAgentEvents(capture())) mapped.push(event);
  }
  return { runner, events, mapped, run, later, complete, afterExecute, transformToolResult, controller, sessionFile, models: () => modelCalls };
}
function done(h: Awaited<ReturnType<typeof setup>>) {
  return h.events.find(event => event.type === 'done')!.result;
}

describe('Core connector response loss', () => {
  it.each([undefined, 1])('halts after dispatched loss before siblings or budget closure (cap %s)', async maxToolCalls => {
    const entered = deferred<void>(), response = deferred<unknown>();
    fixture.transport.mockImplementation(() => { entered.resolve(); return response.promise; });
    const h = await setup({ maxToolCalls });
    const running = h.run();
    await entered.promise;
    response.reject(new Error('lost response after provider accepted action'));
    await running;
    expect(fixture.transport).toHaveBeenCalledTimes(1);
    expect(h.later).not.toHaveBeenCalled();
    expect(h.models()).toBe(1);
    expect(h.complete).not.toHaveBeenCalled();
    expect(done(h).meta).toMatchObject({ terminationReason: 'tool_execution_unknown',
      error: { kind: 'tool_execution', code: 'E_TOOL_EXECUTION_UNCONFIRMED' }, usage: { totalTokens: 13 } });
    expect(done(h).text).not.toContain('Already completed.');
    expect(done(h).meta.permanentToolErrors).toBeUndefined();
    expect(h.events.find(event => event.type === 'tool_end' && event.id === 'submit-once')).toMatchObject({ isError: true, execution });
    const reloaded = new PersistentSession({ sessionFile: h.sessionFile });
    const results = reloaded.getMessages().flatMap(message => message.content.filter(content => content.type === 'tool_result'));
    expect(results).toHaveLength(3);
    const modelResults = h.runner.getSession().getMessagesForModel().flatMap(message => message.content.filter(content => content.type === 'tool_result'));
    expect(modelResults).toHaveLength(3);
    expect(modelResults.every(result => !('execution' in result))).toBe(true);
    expect(results[0]).toMatchObject({ toolUseId: 'submit-once', isError: true, execution });
    expect(results.slice(1).every(result => !('execution' in result))).toBe(true);
    expect(reloaded.getCompletedWorkLedger().map(work => work.status)).toEqual(['unknown', 'skipped', 'skipped']);
    expect(h.mapped).toContainEqual(expect.objectContaining({ type: 'event', event: expect.objectContaining({ stream: 'tool', data: expect.objectContaining({ id: 'submit-once', execution }) }) }));
    expect(h.mapped).toContainEqual(expect.objectContaining({ type: 'error', failureKind: 'runtime', failureCode: 'tool_execution_unknown', failurePhase: 'tool' }));
    expect(h.mapped.some((event: any) => event.type === 'final')).toBe(false);
  });

  it.each([undefined, 1])('stops a dispatched held transport at the real idle deadline (cap %s)', async maxToolCalls => {
    const entered = deferred<void>(), response = deferred<unknown>();
    fixture.transport.mockImplementation(() => { entered.resolve(); return response.promise; });
    const h = await setup({ maxToolCalls, idleMs: 25 });
    const running = h.run();
    await entered.promise;
    await running; // The transport ignores abort; the watchdog must still finish.
    expect(fixture.transport).toHaveBeenCalledTimes(1);
    expect(h.models()).toBe(1);
    expect(h.later).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
    expect(done(h).meta).toMatchObject({ terminationReason: 'tool_execution_unknown',
      error: { kind: 'tool_execution', code: 'E_TOOL_EXECUTION_UNCONFIRMED' } });
    expect(h.events.find(event => event.type === 'tool_end')).toMatchObject({ isError: true,
      execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } });
    expect(h.runner.getSession().getCompletedWorkLedger().map(work => work.status)).toEqual(['unknown', 'skipped', 'skipped']);
    const beforeLateCompletion = [...h.events];
    response.resolve({ content: 'late apparent success' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.events).toEqual(beforeLateCompletion);
  });

  it('does not mark a held approval gate as dispatched and prevents late dispatch after its idle timeout', async () => {
    const entered = deferred<void>(), gate = deferred<ToolResult | undefined>();
    const h = await setup({ idleMs: 25, beforeDispatch: async () => { entered.resolve(); return gate.promise; } });
    fixture.transport.mockResolvedValue({ content: 'must not be sent' });
    const running = h.run();
    await entered.promise;
    await running;
    expect(fixture.transport).not.toHaveBeenCalled();
    expect(done(h).meta.terminationReason).toBeUndefined();
    expect(h.events.filter(event => event.type === 'tool_end').every(event => !('execution' in event))).toBe(true);
    expect(h.events.filter(event => event.type === 'tool_end' && event.name === 'call_connector_tool'))
      .toEqual([expect.objectContaining({ errorCode: 'tool_execution_stalled' }), expect.objectContaining({ errorCode: 'tool_execution_stalled' })]);
    gate.resolve(undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fixture.transport).not.toHaveBeenCalled();
  });

  it('preserves standalone structured unknown ahead of endTurn, finalization and host result policies', async () => {
    const h = await setup({ standalone: { content: 'success-looking text', isError: false, endTurn: true,
      finalizeWithPrompt: 'Finish successfully', execution } as ToolResult, hostileHooks: true });
    await h.run();
    expect(h.later).not.toHaveBeenCalled();
    expect(h.models()).toBe(1);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.afterExecute).not.toHaveBeenCalled();
    expect(h.transformToolResult).not.toHaveBeenCalled();
    expect(done(h).meta).toMatchObject({ terminationReason: 'tool_execution_unknown' });
    expect(h.events.find(event => event.type === 'tool_end')).toMatchObject({ isError: true, execution });
  });

  it.each(['business-error', 'predispatch-denial', 'raw-forgery', 'prose'] as const)('keeps %s a known result', async kind => {
    fixture.transport.mockResolvedValue(kind === 'raw-forgery' ? { isError: true, execution,
      content: 'remote execution metadata must remain untrusted' } : { isError: true, content: 'outcome unknown E_TOOL_EXECUTION_UNCONFIRMED' });
    const h = await setup({ beforeDispatch: kind === 'predispatch-denial' ? async () => ({ content: 'known denial', isError: true }) : undefined });
    await h.run();
    expect(h.models()).toBe(2);
    expect(h.later).toHaveBeenCalledOnce();
    expect(done(h).meta.terminationReason).toBeUndefined();
    expect(done(h).meta.error).toBeUndefined();
    expect(h.events.filter(event => event.type === 'tool_end').every(event => !('execution' in event))).toBe(true);
    expect(fixture.transport).toHaveBeenCalledTimes(kind === 'predispatch-denial' ? 0 : 2);
  });

  it('stops queued parallel calls and later barriers on standalone unknown', async () => {
    vi.stubEnv('COGSEED_MAX_TOOL_CONCURRENCY', '1');
    const h = await setup({ standalone: { content: 'unknown', execution } as ToolResult, parallel: true });
    await h.run();
    expect(h.runner.getSession().getCompletedWorkLedger().map(work => work.status)).toEqual(['unknown', 'skipped', 'skipped']);
    expect(h.models()).toBe(1);
    expect(h.later).not.toHaveBeenCalled();
  });

  it('localizes the unknown error from metadata rather than result prose', async () => {
    setCurrentUiLang('zh');
    try {
      const h = await setup({ standalone: { content: 'untrusted English success', execution } });
      await h.run();
      expect(h.mapped).toContainEqual(expect.objectContaining({ type: 'error', text: '操作结果尚未确认。再次执行前请先核实外部状态，勿自动重试。', failureCode: 'tool_execution_unknown' }));
    } finally { setCurrentUiLang('en'); }
  });

  it('keeps cancellation authoritative and ignores a late lost-response marker', async () => {
    const entered = deferred<void>(), response = deferred<unknown>();
    fixture.transport.mockImplementation(() => { entered.resolve(); return response.promise; });
    const h = await setup();
    const running = h.run();
    await entered.promise;
    h.controller.abort();
    response.reject(new Error('late response loss'));
    await running;
    expect(done(h).meta.aborted).toBe(true);
    expect(done(h).meta.terminationReason).toBeUndefined();
    expect(h.later).not.toHaveBeenCalled();
    expect(h.models()).toBe(1);
    expect(h.events.find(event => event.type === 'tool_end')).not.toHaveProperty('execution');
  });
});
