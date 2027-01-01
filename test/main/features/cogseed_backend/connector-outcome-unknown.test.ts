import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as paths from '../../../../src/main/paths';
import { runDesktopConnectorTool } from '../../../../src/main/features/cogseed_backend/desktop-connectors';
import { cogseedConnectorManager } from '../../../../src/main/features/cogseed_backend/connector-manager';
import { createRuntimeHostToolClient } from '../../../../src/main/features/cogseed_runtime/kernel/tools/host-tools';
import { createRuntimeToolRunner } from '../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { createRuntimeSessionRunner } from '../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../src/main/features/cogseed_runtime/kernel/config';
import { kernelEventToRuntimeEnvelope } from '../../../../src/main/features/cogseed_runtime/runtime-executor';
import { _resetActionApprovalForTest } from '../../../../src/main/features/action_approval';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const m = vi.hoisted(() => ({ dispatch: vi.fn(), connect: vi.fn() }));
vi.mock('../../../../src/main/features/connectors/mcp-client', () => ({ McpConnection: class {
  isConnected = false;
  async connect() { await m.connect(); this.isConnected = true; }
  async listTools() { return [{ name: 'submit', description: '', input_schema: {} }]; }
  callTool = m.dispatch;
  async close() { this.isConnected = false; }
} }));
vi.mock('../../../../src/main/features/cogseed_backend/connector-store', () => ({
  updateCogSeedConnectorTools: async () => undefined,
  readCogSeedConnector: async () => ({ id: 'cogseed-connector-b3a', transport: {}, toolsCache: [{ name: 'submit' }], enabledSubtools: null }),
}));
vi.mock('../../../../src/main/features/connectors/tools-adapter', () => ({ resolveVisibleConnectors: async () => [], stringifyMcpResult: JSON.stringify }));
vi.mock('../../../../src/main/features/connectors/manager', () => ({ listInstances: () => [] }));
vi.mock('../../../../src/main/features/cogseed_backend/runtime-tool-policy', async original => ({
  ...await original<any>(), shouldAutoApproveRuntimeAction: async () => true,
}));
const USER = 'b3a-native-user';
const execution = { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' };
const input = { connector_id: 'cogseed-connector-b3a', tool_name: 'submit', arguments: { value: 'offline fixture' } };
const req: any = { user_id: USER, request_id: 'req-b3a', runtime_session_id: 'mruntime-b3a', tool_policy: { connectors: 'enabled' } };
let controller: { shutdown(): Promise<void> } | undefined;
beforeEach(async () => { vi.clearAllMocks(); m.connect.mockResolvedValue(undefined); m.dispatch.mockRejectedValue(new Error('Request timed out after commit')); (await import('../../../../src/main/features/users')).activateUser(USER); });
afterEach(async () => {
  await controller?.shutdown(); controller = undefined;
  await cogseedConnectorManager.close(USER, 'cogseed-connector-b3a');
  _resetActionApprovalForTest();
  await drainMainRuntimeForTest(USER);
  fs.rmSync(paths.userRoot(USER), { recursive: true, force: true });
});

it('marks a dispatched response loss unknown, but keeps pre-dispatch refusals and explicit errors known', async () => {
  const result = await runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req)
    .catch(error => ({ content: error.message, isError: true }));
  expect(result).toMatchObject({ isError: true, execution });
  expect(m.dispatch).toHaveBeenCalledTimes(1);
  const denied = vi.fn(async () => { throw new Error('conditions changed'); });
  await expect(runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req, undefined, denied)).rejects.toThrow('conditions changed');
  expect(m.dispatch).toHaveBeenCalledTimes(1);
  m.dispatch.mockResolvedValue({ isError: true, content: 'business rejected; outcome unknown in prose' });
  const known = await runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req);
  expect(known.isError).toBe(true);
  expect(known).not.toHaveProperty('execution');
  m.dispatch.mockResolvedValue({ content: 'success' });
  expect(await runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req)).not.toHaveProperty('execution');
});

it('does not turn a general connection failure into an unknown dispatched action', async () => {
  m.connect.mockRejectedValue(new Error('connection unavailable'));
  await expect(runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req)).rejects.toThrow();
  expect(m.dispatch).not.toHaveBeenCalled();
});

it.each(['response-loss', 'kernel-timeout'] as const)('stops %s through wire/runner/controller and preserves unresolved observer evidence', async mode => {
  let models = 0;
  const observed: any[] = [];
  const runtime = {
    async *run(_uid: string, request: any) {
      const hostRequest = { ...req, request_id: request.request_id, runtime_session_id: request.runtime_session_id };
      const client = createRuntimeHostToolClient(frame => {
        if (frame.type !== 'host_tool_call') return;
        void runDesktopConnectorTool(USER, frame.name, frame.input, hostRequest)
          .catch(error => ({ content: error.message, isError: true }))
          .then(result => {
          client.resolve(JSON.parse(JSON.stringify({ ...frame, type: 'host_tool_result', content: result.content,
            is_error: result.isError, execution: (result as any).execution })));
        });
      });
      if (mode === 'kernel-timeout') m.dispatch.mockImplementation(() => new Promise(() => {}));
      const toolPolicy = { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const };
      const runner = createRuntimeSessionRunner({
        maxToolRounds: 3, toolTimeoutMs: mode === 'kernel-timeout' ? 30 : 5000,
        modelAdapter: { async *stream() {
          models++;
          if (models === 1) {
            yield { type: 'tool_call' as const, call: { id: 'submit-once', name: 'call_connector_tool', arguments: input } };
            yield { type: 'tool_call' as const, call: { id: 'must-not-run', name: 'call_connector_tool', arguments: input } };
          } else yield { type: 'delta' as const, text: 'Incorrectly completed.' };
          yield { type: 'done' as const };
        } },
        toolRunner: createRuntimeToolRunner({ userId: USER, requestId: request.request_id, runtimeSessionId: request.runtime_session_id,
          allowedRoots: [], writableRoots: [], toolPolicy, hostToolClient: client }),
      });
      for await (const event of runner.run({ userId: USER, requestId: request.request_id, runtimeSessionId: request.runtime_session_id,
        task: 'Submit exactly once', context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy })) {
        observed.push(event);
        yield kernelEventToRuntimeEnvelope(event);
      }
    }, async shutdown() {},
  };
  const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const host = createCogSeedRuntimeController({ runtime, projectTaskEvent: async () => undefined } as any);
  controller = host;
  const task = await host.startCogSeedTask(USER, { requestId: 'req-b3a-integrated', task: 'Offline submit', executionRoute: 'joint-v1' });
  await host.waitForTaskTurn(USER, task.taskId);
  expect(m.dispatch).toHaveBeenCalledTimes(1);
  expect(models).toBe(1);
  expect(observed.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'tool_execution_unconfirmed', incomplete: true } });
  const service = await import('../../../../src/main/features/kstar/observation-service');
  const facts = await service.readInstanceObservations(USER, 'inst-req-b3a-integrated');
  const settled = facts.observations.filter(row => row.kind === 'settled');
  expect(settled).toHaveLength(1);
  expect(settled[0]).toMatchObject({ kind: 'settled', outcome: 'unknown',
    reasonCode: mode === 'response-loss' ? execution.reasonCode : 'runtime_tool_timeout' });
  expect(settled[0]).not.toHaveProperty('receiptRef');
  expect(service.hasUnresolvedSideEffect(facts.observations)).toBe(true);
  const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
  expect((await readCogSeedTask(USER, task.taskId))?.status).not.toBe('completed');
});

it('keeps a connection closed during final preflight a known pre-dispatch failure', async () => {
  const gate = () => cogseedConnectorManager.close(USER, 'cogseed-connector-b3a');
  await expect(runDesktopConnectorTool(USER, 'desktop_connector_call_tool', input, req, undefined, gate)).rejects.toThrow('not connected');
  expect(m.dispatch).not.toHaveBeenCalled();
});

it('preserves unknown in the direct Runtime manager path and stops before replay', async () => {
  const approvals = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/action-approval');
  const record = vi.fn(async (_requestId: string, _phase: string) => undefined);
  const grant = vi.spyOn(approvals, 'createRuntimeActionApprovalClient').mockReturnValue({
    request: async () => ({ approved: true, requestId: 'approval-direct' }), record,
  });
  try {
    let models = 0;
    const toolPolicy = { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const };
    const direct = createRuntimeToolRunner({ userId: USER, requestId: req.request_id, runtimeSessionId: req.runtime_session_id,
      allowedRoots: [], toolPolicy, connectorManager: cogseedConnectorManager });
    const runner = createRuntimeSessionRunner({ toolRunner: direct, maxToolRounds: 3, modelAdapter: { async *stream() {
      models++;
      if (models === 1) {
        yield { type: 'tool_call' as const, call: { id: 'direct-once', name: 'call_connector_tool', arguments: input } };
        yield { type: 'tool_call' as const, call: { id: 'direct-no-replay', name: 'call_connector_tool', arguments: input } };
      } else yield { type: 'delta' as const, text: 'Incorrectly completed.' };
      yield { type: 'done' as const };
    } } });
    const events: any[] = [];
    for await (const event of runner.run({ userId: USER, requestId: req.request_id, runtimeSessionId: req.runtime_session_id,
      task: 'Direct submit', context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy })) events.push(event);
    expect(m.dispatch).toHaveBeenCalledTimes(1);
    expect(models).toBe(1);
    expect(events.find(event => event.type === 'tool_result')).toMatchObject({ metadata: { execution } });
    expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'tool_execution_unconfirmed', incomplete: true } });
    expect(record.mock.calls.map(call => call[1])).toEqual(['started']);

    m.dispatch.mockResolvedValue({ isError: true, content: 'explicit business error' });
    const known = await direct.run('call_connector_tool', input);
    expect(known.isError).toBe(true);
    expect(known).not.toHaveProperty('execution');
  } finally { grant.mockRestore(); }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(['host-dispatched', 'host-delegated', 'direct-dispatched', 'before-dispatch'] as const)(
  'keeps cancellation authoritative and records uncertainty only after execution handoff: %s', async mode => {
    // Each mode gets a distinct durable execution identity. Windows may keep
    // the previous mode's files open briefly after shutdown, and reusing the
    // request id would turn that cleanup race into a legitimate KSTAR conflict.
    const modeRequestId = `req-review-cancel-${mode}`;
    const modeInstanceId = `inst-${modeRequestId}`;
    const entered = deferred<void>();
    const response = deferred<unknown>();
    const lateReply = deferred<boolean>();
    const barrier = deferred<void>();
    const approvals = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/action-approval');
    const grant = vi.spyOn(approvals, 'createRuntimeActionApprovalClient').mockReturnValue({
      request: async () => ({ approved: true, requestId: 'approval-cancel' }), record: async () => undefined,
    });
    let running: Promise<unknown> | undefined;
    let models = 0;
    const events: any[] = [];
    const frames: any[] = [];
    m.dispatch.mockImplementation(() => { entered.resolve(); return response.promise; });
    const runtime = {
      async *run(_uid: string, request: any, options: { signal: AbortSignal }) {
        const hostRequest = { ...req, request_id: request.request_id, runtime_session_id: request.runtime_session_id };
        const client = createRuntimeHostToolClient(frame => {
          frames.push(frame);
          if (frame.type !== 'host_tool_call') return;
          if (mode === 'host-delegated') {
            // The worker handed off the attempt; there is no acknowledgement
            // that the host passed approval/connection checks or sent it yet.
            entered.resolve();
            void response.promise.then(() => lateReply.resolve(client.resolve({
              ...frame, type: 'host_tool_result', content: 'host outcome unknown', is_error: true, execution: execution as any,
            })));
          } else {
            void runDesktopConnectorTool(USER, frame.name, frame.input, hostRequest, options.signal)
              .then(result => lateReply.resolve(client.resolve(JSON.parse(JSON.stringify({
                ...frame, type: 'host_tool_result', content: result.content, is_error: result.isError, execution: result.execution,
              })))));
          }
        });
        const toolPolicy = { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const };
        const tools = createRuntimeToolRunner({ userId: USER, requestId: request.request_id, runtimeSessionId: request.runtime_session_id,
          allowedRoots: [], toolPolicy,
          ...(mode === 'direct-dispatched' ? { connectorManager: cogseedConnectorManager } : { hostToolClient: client }),
        });
        const runner = createRuntimeSessionRunner({
          maxToolRounds: 3, toolTimeoutMs: 0,
          ...(mode === 'before-dispatch' ? { intentBarrier: async () => { entered.resolve(); await barrier.promise; } } : {}),
          modelAdapter: { async *stream() {
            models++;
            yield { type: 'tool_call' as const, call: { id: 'cancel-action', name: 'call_connector_tool', arguments: input } };
            yield { type: 'done' as const };
          } },
          toolRunner: { catalog: tools.catalog, run(name, args, opts) {
            const result = tools.run(name, args, opts);
            running = result;
            return result;
          } },
        });
        for await (const event of runner.run({ userId: USER, requestId: request.request_id, runtimeSessionId: request.runtime_session_id,
          task: 'Cancel controlled attempt', context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy }, options)) {
          events.push(event);
          yield kernelEventToRuntimeEnvelope(event);
        }
      }, async shutdown() {},
    };
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const host = createCogSeedRuntimeController({ runtime, projectTaskEvent: async () => undefined } as any);
    controller = host;
    try {
      const task = await host.startCogSeedTask(USER, { requestId: modeRequestId, task: 'Controlled cancellation', executionRoute: 'joint-v1' });
      await entered.promise;
      expect(m.dispatch).toHaveBeenCalledTimes(mode.endsWith('dispatched') && mode !== 'before-dispatch' ? 1 : 0);
      expect(await host.cancelCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'cancelled' });
      await host.waitForTaskTurn(USER, task.taskId);
      expect(models).toBe(1);
      // The host stops consuming after the tool observation once its task is
      // already cancelled; the task terminal remains the authority.
      expect(events.some(event => event.type === 'error' || event.type === 'result')).toBe(false);
      const observations = await import('../../../../src/main/features/kstar/observation-service');
      const facts = await observations.readInstanceObservations(USER, modeInstanceId);
      const settled = facts.observations.filter(row => row.kind === 'settled');
      expect(settled).toHaveLength(1);
      if (mode === 'before-dispatch') {
        expect(settled[0]).toMatchObject({ outcome: 'error', receiptRef: 'tool:cancel-action' });
        expect(observations.hasUnresolvedSideEffect(facts.observations)).toBe(false);
      } else {
        expect(settled[0]).toMatchObject({ outcome: 'unknown', reasonCode: 'runtime_tool_cancelled' });
        expect(settled[0]).not.toHaveProperty('receiptRef');
        expect(observations.hasUnresolvedSideEffect(facts.observations)).toBe(true);
      }
      // A late success or unknown cannot replace the cancelled task or certify
      // an outcome already abandoned by this run. No polling or sleeps.
      response.resolve({ content: [{ type: 'text', text: 'late success' }] });
      barrier.resolve();
      await running?.catch(() => undefined);
      if (mode.startsWith('host-')) expect(await lateReply.promise).toBe(false);
      const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
      expect(await readCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'cancelled' });
      expect((await observations.readInstanceObservations(USER, modeInstanceId)).observations).toEqual(facts.observations);
      expect(m.dispatch).toHaveBeenCalledTimes(mode === 'host-dispatched' || mode === 'direct-dispatched' ? 1 : 0);
    } finally {
      barrier.resolve(); response.resolve({ content: 'cleanup' });
      await running?.catch(() => undefined);
      if (mode.startsWith('host-')) await lateReply.promise;
      grant.mockRestore();
    }
  },
);

it.each(['host', 'direct'] as const)('preserves a large explicit native business error through the %s path cap', async mode => {
  const approvals = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/action-approval');
  const grant = vi.spyOn(approvals, 'createRuntimeActionApprovalClient').mockReturnValue({
    request: async () => ({ approved: true, requestId: 'approval-large' }), record: async () => undefined,
  });
  const providerError = { isError: true, content: [{ type: 'text', text: JSON.stringify({
    code: 'BUSINESS_VALIDATION_FAILED', message: 'Invalid rows', details: Array.from({ length: 700 }, (_, index) => ({ index, field: 'payload', message: 'x'.repeat(70) })),
  }) }] };
  expect(JSON.stringify(providerError).length).toBeGreaterThan(24000);
  m.dispatch.mockResolvedValue(providerError);
  const client = createRuntimeHostToolClient(frame => {
    if (frame.type !== 'host_tool_call') return;
    void runDesktopConnectorTool(USER, frame.name, frame.input, req).then(result => {
      client.resolve(JSON.parse(JSON.stringify({ ...frame, type: 'host_tool_result', content: result.content,
        is_error: result.isError, execution: result.execution })));
    });
  });
  try {
    const runner = createRuntimeToolRunner({ userId: USER, requestId: req.request_id, runtimeSessionId: req.runtime_session_id,
      allowedRoots: [], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' },
      ...(mode === 'host' ? { hostToolClient: client } : { connectorManager: cogseedConnectorManager }),
    });
    const result = await runner.run('call_connector_tool', input);
    expect(result.content).toContain('truncated');
    expect(result.isError).toBe(true);
    expect(result).not.toHaveProperty('execution');
    expect(m.dispatch).toHaveBeenCalledTimes(1);
    // The same error-like text with an explicit success flag remains success.
    m.dispatch.mockResolvedValue({ ...providerError, isError: false });
    const success = await runner.run('call_connector_tool', input);
    expect(success.isError).toBeFalsy();
    expect(success).not.toHaveProperty('execution');
  } finally { grant.mockRestore(); }
});

it('emits a cancelled kernel terminal after an in-flight connector becomes unconfirmed', async () => {
  const entered = deferred<void>();
  const abort = new AbortController();
  const frames: any[] = [];
  const client = createRuntimeHostToolClient(frame => {
    frames.push(frame);
    if (frame.type === 'host_tool_call') entered.resolve();
  });
  const toolPolicy = { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const };
  let models = 0;
  const runner = createRuntimeSessionRunner({ maxToolRounds: 3, toolTimeoutMs: 0,
    modelAdapter: { async *stream() {
      models++;
      yield { type: 'tool_call' as const, call: { id: 'cancel-kernel', name: 'call_connector_tool', arguments: input } };
      yield { type: 'done' as const };
    } },
    toolRunner: createRuntimeToolRunner({ userId: USER, requestId: req.request_id, runtimeSessionId: req.runtime_session_id,
      allowedRoots: [], toolPolicy, hostToolClient: client }),
  });
  const events: any[] = [];
  const consume = (async () => {
    for await (const event of runner.run({ userId: USER, requestId: req.request_id, runtimeSessionId: req.runtime_session_id,
      task: 'Cancel kernel', context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy }, { signal: abort.signal })) events.push(event);
  })();
  await entered.promise;
  abort.abort();
  await consume;
  expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
  expect(events.find(event => event.type === 'tool_result')).toMatchObject({ metadata: {
    execution: { outcome: 'unknown', reasonCode: 'runtime_tool_cancelled' },
  } });
  expect(events.some(event => event.type === 'error' || event.type === 'result')).toBe(false);
  expect(models).toBe(1);
  expect(frames.filter(frame => frame.type === 'host_tool_call')).toHaveLength(1);
});
