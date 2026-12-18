import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const uid = 'service-kernel-review-user';
let root: string, previous: string | undefined;
const fixture = vi.hoisted(() => ({ revoked: false, workspace: '', calls: [] as any[], logs: [] as any[], duringLaunch: false, waiting: false, failed: false, rootCalls: [] as any[], serviceHosts: [] as any[], release: undefined as undefined | (() => void), pending: [] as Promise<unknown>[] }));
const grantRef = { pinId: 'pin-native', grantId: 'grant-native', scopeDigest: 'a'.repeat(64) };
const ceiling = { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' };
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info(...args: any[]) { fixture.logs.push(args); }, warn(...args: any[]) { fixture.logs.push(args); }, error(...args: any[]) { fixture.logs.push(args); } }) }));
vi.mock('../../../../src/main/features/p3394_bridge/service-root-outbound', () => ({
  buildPersonalBotServiceTools(host: any) {
    fixture.serviceHosts.push(host);
    return ['p3394_services', 'p3394_service_send'].map(name => ({ name, description: 'Synthetic service seam',
      inputSchema: { type: 'object', properties: {} }, async execute() { throw new Error('No real service call in policy fixtures'); } }));
  },
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(input: any) { fixture.rootCalls.push(input); yield { type: 'final', text: 'Synthetic root answer <agent-result status="success" />' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/features/p3394_bridge/service-execution-grants', () => ({
  SERVICE_EXECUTION_CAPABILITY: 'workspace.summary.read.v1',
  SERVICE_EXECUTION_TOOL_POLICY: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' },
  async captureServiceExecutionGrant(_uid: string, ref: any, guard: () => void) {
    guard();
    if (fixture.revoked || ref.pinId !== 'pin-native' || ref.grantId !== 'grant-native' || ref.scopeDigest !== 'a'.repeat(64)) return null;
    const workspace = fixture.workspace;
    const stat = fs.statSync(workspace);
    const assertCurrent = () => {
      guard();
      if (fixture.revoked || fixture.workspace !== workspace || fs.statSync(workspace).ino !== stat.ino) throw new Error('service_grant_changed');
    };
    return { assertCurrent, grant: {
      pin: { id: 'pin-native', accountId: 'remote-owner', botId: 'remote-bot', applicationId: 'remote-app', ownerAccountId: 'local-owner' },
      receipt: { grant: { id: ref.grantId, issuerAccountId: 'local-owner', targetBotId: 'native-owner', callerAccountId: 'remote-owner', callerBotId: 'remote-bot', capability: 'workspace.summary.read.v1', scopeDigest: ref.scopeDigest }, signature: 'synthetic' },
      execution: { version: 1, targetBotId: 'native-owner', workspaceRoot: workspace, capability: 'workspace.summary.read.v1', toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' }, scopeDigest: ref.scopeDigest },
    } };
  },
}));
vi.mock('../../../../src/main/features/cogseed_runtime', () => ({
  cogseedAgentRuntime: {
    async *run(userId: string, input: any, opts: any) {
      fixture.calls.push({ userId, input, opts });
      await new Promise<void>(resolve => { fixture.release = resolve; });
      if (fixture.duringLaunch) fixture.revoked = true;
      const store = await import('../../../../src/main/features/cogseed_runtime/store');
      const runId = 'run_service_native';
      const terminal: any = { type: fixture.failed ? 'error' : 'result', request_id: input.request_id, runtime_session_id: input.runtime_session_id,
        status: fixture.failed ? 'failed' : 'completed', ...(fixture.failed ? { error: 'Synthetic actual native failure' } : { text: fixture.waiting ? 'Need more input <agent-result status="waiting_input" />' : 'Verified synthetic summary' }),
        metadata: { runtime_run_id: runId, ...(fixture.failed ? { code: 'synthetic_native_failure' } : {}) } };
      await store.writeRuntimeRunMeta(userId, runId, { run_id: runId, request_id: input.request_id, runtime_session_id: input.runtime_session_id, status: fixture.failed ? 'failed' : 'completed', created_at: new Date().toISOString() });
      await store.appendRuntimeRunEvent(userId, runId, terminal);
      yield terminal;
    },
    async shutdown() {},
  },
}));
beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-native-policy-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  fixture.revoked = false; fixture.calls = []; fixture.logs = []; fixture.duringLaunch = false; fixture.waiting = false; fixture.failed = false;
  fixture.rootCalls = []; fixture.serviceHosts = []; fixture.release = undefined;
  fixture.pending = [];
  fixture.workspace = path.join(root, 'explicit-workspace'); fs.mkdirSync(fixture.workspace);
  fixture.workspace = fs.realpathSync(fixture.workspace); // same canonical-root contract as the real owner reader
  fs.writeFileSync(path.join(fixture.workspace, 'input.txt'), 'Granted summary source');
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud/agents/native-owner'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: 'native-owner', name: 'Same name', workflow: 'Summarize authorized material', skill_list: ['private-skill'] }));
});

async function prepare(suffix = '') {
  const feature = await import('../../../../src/main/features/a2a/service-execution-context');
  const { publicServiceAgentId } = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const admission = await feature.prepareServiceExecutionContext(uid, grantRef, {
    peerPublicAgentId: publicServiceAgentId({ accountId: 'remote-owner', botId: 'remote-bot', applicationId: 'remote-app' }),
    localPublicAgentId: publicServiceAgentId({ accountId: 'local-owner', botId: 'native-owner', applicationId: 'local-app' }),
    protocolSessionId: 'original-session' + suffix, protocolTaskId: 'original-task' + suffix,
    protocolMessageId: 'original-message' + suffix, idempotencyKey: 'original-key' + suffix, semanticDigest: 'b'.repeat(64),
    sourceMessageId: 'native-source' + suffix, dispatchTurnId: 'native-turn' + suffix,
  }, () => {});
  return { feature, admission };
}
async function send(admission: any) {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.addMember(uid, admission.conversationId, { kind: 'agent', id: admission.targetBotId });
  const msg = await bus.enqueue({ uid, cid: admission.conversationId, fromActorId: admission.sourceActorId,
    text: 'Summarize only the confirmed workspace', forceTo: [admission.targetBotId], messageId: admission.sourceMessageId,
    dispatchTurnId: admission.dispatchTurnId, externalInbound: true, skipKstarRouting: true, serviceExecutionAdmission: admission });
  await vi.waitFor(() => expect(bus.isQuiescent(uid, admission.conversationId)).toBe(true));
  return msg;
}


afterEach(async () => { fixture.release?.(); await Promise.allSettled(fixture.pending); await drainMainRuntimeForTest(uid); process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function running() {
  const prepared = await prepare();
  await import('../../../../src/main/features/group_chat/bus');
  const pending = send(prepared.admission);
  fixture.pending.push(pending); void pending.catch(error => { fixture.logs.push({ pending: String(error?.stack || error) }); });
  await vi.waitFor(() => expect(fixture.release, JSON.stringify(fixture.logs.slice(-12))).toBeTypeOf('function'), { timeout: 3000 });
  const task = (await (await import('../../../../src/main/features/cogseed_backend/task-store'))
    .readCogSeedTaskByRequestIdStrict(uid, prepared.admission.requestId))!;
  const { runtimeKernelRequestFromProtocol } = await import('../../../../src/main/features/cogseed_runtime/runtime-executor');
  const raw = fixture.calls[0].input;
  const request = runtimeKernelRequestFromProtocol({ ...raw, user_id: uid, context: raw.context || [], attachments: [],
    read_only_roots: [fixture.workspace], writable_roots: [], service_execution: true } as any);
  const router = (await import('../../../../src/main/features/cogseed_backend/host-tool-router')).createCogSeedHostToolRouter();
  const client = { async call(call: any) {
    return router.handle({ name: call.name, input: call.input, request_id: call.requestId, runtime_session_id: call.runtimeSessionId } as any,
      { request: { ...raw, user_id: uid, request_id: request.requestId, runtime_session_id: request.runtimeSessionId } } as any);
  } };
  const { createRuntimeToolRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/runner');
  const toolRunner = createRuntimeToolRunner({ userId: uid, requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
    agentId: request.agentId, serviceExecution: true, allowedRoots: [fixture.workspace], writableRoots: [],
    workspaceRoot: fixture.workspace, toolPolicy: ceiling as any, hostToolClient: client });
  return { ...prepared, task, request, toolRunner, client, pending };
}

async function awayAndBack() {
  const users = await import('../../../../src/main/features/users');
  const sessions = await import('../../../../src/main/model/core-agent/session-store');
  // activateUser uses CommonJS require to invalidate caches; Vitest's ESM
  // transform has a separate module instance. Exercise that same real owning
  // invalidation hook in this harness as well, without mocking the guard.
  users.activateUser('other-account'); sessions._evictAll();
  users.activateUser(uid); sessions._evictAll();
}

it.each(['default', 'custom'])('actual service kernel excludes %s private memory and completion extraction', async mode => {
  const f = await running();
  const memory = await import('../../../../src/main/features/cogseed_runtime/kernel/memory/store');
  await memory.writeRuntimeMemory(uid, 'PRIVATE_GLOBAL_MEMORY_SENTINEL');
  await memory.writeRuntimeMemory(uid, 'PRIVATE_BOT_MEMORY_SENTINEL', { agentId: f.request.agentId });
  const provider = vi.fn(async () => 'PRIVATE_CUSTOM_MEMORY_SENTINEL'), extractor = vi.fn();
  const seen: any[] = [];
  const { createRuntimeSessionRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/session-runner');
  const runner = createRuntimeSessionRunner({ toolRunner: f.toolRunner,
    ...(mode === 'custom' ? { memoryProvider: provider } : {}), memoryExtractor: extractor,
    modelAdapter: { async *stream(input: any) { seen.push(input); yield { type: 'delta' as const, text: 'Scoped answer' }; yield { type: 'done' as const }; } },
  });
  const events: any[] = []; for await (const event of runner.run(f.request)) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Scoped answer' });
  expect(seen).toHaveLength(1);
  expect(JSON.stringify(seen)).not.toContain('PRIVATE_');
  await Promise.resolve(); expect(extractor).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  fixture.release!(); await f.pending;
});

it('actual kernel reads once then summarizes the authorized current receipt while refusing old/private raw records', async () => {
  const f = await running();
  const sessions = await import('../../../../src/main/features/cogseed_runtime/kernel/session-store');
  const { promptScopeHash } = await import('../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  await sessions.createNativeRuntimeSession(uid, f.request.runtimeSessionId, new Date().toISOString());
  await sessions.appendNativeSessionRecord(uid, f.request.runtimeSessionId, { type: 'turn', request_id: 'req-old-private', role: 'user',
    content: 'PRIVATE_OLD_USER', created_at: new Date().toISOString(), prompt_scope_hash: promptScopeHash(f.request) });
  await sessions.appendNativeSessionRecord(uid, f.request.runtimeSessionId, { type: 'turn', request_id: 'req-old-private', role: 'tool',
    content: 'PRIVATE_OLD_RECEIPT', created_at: new Date().toISOString(), prompt_scope_hash: promptScopeHash(f.request),
    tool: { name: 'read_file', input: { path: path.join(fixture.workspace, 'input.txt') }, result: { content: 'PRIVATE_OLD_RECEIPT' } } });
  const seen: any[] = [];
  const { createRuntimeSessionRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/session-runner');
  const runner = createRuntimeSessionRunner({ toolRunner: f.toolRunner, modelAdapter: { async *stream(input: any) {
    seen.push(input);
    if (seen.length === 1) yield { type: 'tool_call' as const, call: { id: 'current-read', name: 'read_file', arguments: { path: path.join(fixture.workspace, 'input.txt') } } };
    else yield { type: 'delta' as const, text: 'Summary from the current read' };
    yield { type: 'done' as const };
  } } });
  const events: any[] = []; for await (const event of runner.run(f.request)) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Summary from the current read' });
  expect(seen).toHaveLength(2);
  expect(JSON.stringify(seen[1])).toContain('Granted summary source');
  expect(JSON.stringify(seen)).not.toContain('PRIVATE_OLD_RECEIPT');
  expect(JSON.stringify(seen)).not.toContain('PRIVATE_OLD_USER');
  fixture.release!(); await f.pending;
});

it('an account away/back during a read await denies the result and the next model dispatch under the original lease', async () => {
  const f = await running();
  const { createRuntimeToolRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/runner');
  let reads = 0;
  const toolRunner = createRuntimeToolRunner({ userId: uid, requestId: f.request.requestId, runtimeSessionId: f.request.runtimeSessionId,
    agentId: f.request.agentId, serviceExecution: true, allowedRoots: [fixture.workspace], writableRoots: [], workspaceRoot: fixture.workspace,
    toolPolicy: ceiling as any, hostToolClient: { async call(call: any) {
      if (call.name === 'ontology_operation_preflight' && ++reads === 2) {
        await awayAndBack();
      }
      return f.client.call(call);
    } } });
  const seen: any[] = [];
  const { createRuntimeSessionRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/session-runner');
  const runner = createRuntimeSessionRunner({ toolRunner, modelAdapter: { async *stream(input: any) {
    seen.push(input); yield { type: 'tool_call' as const, call: { id: 'read-away-back', name: 'read_file', arguments: { path: path.join(fixture.workspace, 'input.txt') } } }; yield { type: 'done' as const };
  } } });
  const events: any[] = []; for await (const event of runner.run(f.request)) events.push(event);
  expect(reads).toBe(2); expect(seen).toHaveLength(1);
  expect(events.filter(e => e.type === 'tool_result').every(e => !String(e.text).includes('Granted summary source'))).toBe(true);
  expect(events.at(-1).type).toBe('error');
  await expect(f.feature.captureServiceExecutionRequest(uid, f.request.requestId, f.request.runtimeSessionId)).rejects.toThrow();
  expect(() => f.feature.bindServiceExecutionRunLease(uid, f.task, () => {})).toThrow(/lease/);
  fixture.release!(); await f.pending;
});

it('the first empty response cannot retry a model dispatch after an account away/back with no tool sources', async () => {
  const f = await running(); let calls = 0;
  const { createRuntimeSessionRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/session-runner');
  const runner = createRuntimeSessionRunner({ toolRunner: f.toolRunner, modelAdapter: { async *stream() {
    calls++; await awayAndBack(); yield { type: 'done' as const };
  } } });
  const events: any[] = []; for await (const event of runner.run(f.request)) events.push(event);
  expect(calls).toBe(1); expect(events.at(-1).type).toBe('error');
  const router = (await import('../../../../src/main/features/cogseed_backend/host-tool-router')).createCogSeedHostToolRouter();
  const missing = await router.handle({ name: 'ontology_operation_preflight', request_id: 'req-missing-service',
    runtime_session_id: f.request.runtimeSessionId, input: { tool_name: 'read_file', arguments: { path: path.join(fixture.workspace, 'input.txt') } } } as any,
    { request: { user_id: uid, request_id: 'req-missing-service', runtime_session_id: f.request.runtimeSessionId, service_execution: true } } as any);
  expect(missing).toMatchObject({ isError: true }); expect(missing.content).toContain('E_SERVICE_EXECUTION_SCOPE_UNAVAILABLE');
  fixture.release!(); await f.pending;
});

it('deferred consumeRuntime retains the original account generation and cannot relaunch after away/back', async () => {
  const { admission } = await prepare();
  await import('../../../../src/main/features/group_chat/bus');
  const callbacks: Array<() => void> = [];
  const original = globalThis.setImmediate;
  const spy = vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
    callbacks.push(callback); return { unref() {} };
  }) as any);
  const pending = send(admission);
  fixture.pending.push(pending); void pending.catch(() => {});
  await vi.waitFor(() => expect(callbacks.length).toBeGreaterThan(0));
  spy.mockRestore();
  await awayAndBack();
  for (const callback of callbacks) original(callback);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  await vi.waitFor(() => expect(bus.isQuiescent(uid, admission.conversationId) || !!fixture.release).toBe(true));
  fixture.release?.(); await pending;
  expect(fixture.calls).toHaveLength(0);
});
