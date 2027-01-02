import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const uid = 'service-policy-user';
let root: string, previous: string | undefined;
const fixture = vi.hoisted(() => ({ revoked: false, workspace: '', calls: [] as any[], logs: [] as any[], duringLaunch: false, waiting: false, failed: false, rootCalls: [] as any[], serviceHosts: [] as any[], pause: false, release: undefined as undefined | (() => void), pending: [] as Promise<unknown>[] }));
const grantRef = { pinId: 'pin-native', grantId: 'grant-native', scopeDigest: 'a'.repeat(64) };
const ceiling = { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' };
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn(...args: any[]) { fixture.logs.push(args); }, error(...args: any[]) { fixture.logs.push(args); } }) }));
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
      if (fixture.pause) await new Promise<void>(resolve => { fixture.release = resolve; });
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
  fixture.rootCalls = []; fixture.serviceHosts = [];
  fixture.pause = false; fixture.release = undefined; fixture.pending = [];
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

async function stayRunning(admission: any) {
  await import('../../../../src/main/features/group_chat/bus');
  fixture.pause = true;
  const pending = send(admission); fixture.pending.push(pending); void pending.catch(() => {});
  await vi.waitFor(() => expect(fixture.release).toBeTypeOf('function'), { timeout: 3000 });
  return { pending };
}

it('actual bus/controller launches the exact BOT in an isolated guest Runtime with only confirmed read scope and correlated native receipt', async () => {
  const { feature, admission } = await prepare();
  await send(admission);
  expect(fixture.calls, JSON.stringify(fixture.logs)).toHaveLength(1);
  const { input, opts } = fixture.calls[0];
  expect(input).toMatchObject({ request_id: admission.requestId, agent_id: 'native-owner', service_execution: true,
    working_dir: fixture.workspace, tool_policy: ceiling, allowed_skill_ids: [], attachments: [] });
  expect(opts.allowedRoots).toEqual([fixture.workspace]);
  expect(input.capabilities).toBeUndefined();
  expect(input.context.map((item: any) => item.content).join('\n')).toContain('native-owner');
  expect(input.context.map((item: any) => item.content).join('\n')).not.toContain('private-skill');
  const receipt = await feature.readServiceExecutionReceipt(uid, admission.reference, () => {});
  expect(receipt).toMatchObject({ state: 'completed', proof: { sourceMessageId: admission.sourceMessageId,
    dispatchTurnId: admission.dispatchTurnId, targetBotId: admission.targetBotId, scopeDigest: grantRef.scopeDigest } });
  if (receipt.state !== 'completed') throw new Error('missing proof');
  await feature.authorizeServiceExecutionReceipt(uid, admission.reference, receipt.proof, () => {});
  await expect(feature.authorizeServiceExecutionReceipt(uid, admission.reference, { ...receipt.proof, messageId: 'unrelated' }, () => {})).rejects.toThrow();
  const second = await prepare('-second');
  expect(second.admission.conversationId).not.toBe(admission.conversationId);
  fixture.revoked = true;
  await expect(feature.authorizeServiceExecutionReceipt(uid, admission.reference, receipt.proof, () => {})).rejects.toThrow();
});

it('denies copied host admission and changed scope after queue without calling an ordinary executor', async () => {
  const { admission } = await prepare();
  await expect(send({ ...admission })).rejects.toThrow('host_admission');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  fixture.revoked = true;
  await expect(send(admission)).rejects.toThrow(/service/);
  expect(fixture.calls).toHaveLength(0);
  expect(bus.isQuiescent(uid, admission.conversationId)).toBe(true);
});

it('revocation during the Runtime await cannot publish or authorize a completed service response', async () => {
  const { feature, admission } = await prepare(); fixture.duringLaunch = true;
  await send(admission);
  expect(fixture.calls).toHaveLength(1);
  await expect(feature.readServiceExecutionReceipt(uid, admission.reference, () => {})).rejects.toThrow(/service/);
  const messages = await (await import('../../../../src/main/features/chats')).getMessages(uid, admission.conversationId, 1000);
  expect(messages.filter(row => row.from === admission.targetBotId && row.terminal_status === 'completed')).toEqual([]);
});

it('waiting is not completion and generic resume cannot change the original service task or restore ordinary authority', async () => {
  fixture.waiting = true;
  const { feature, admission } = await prepare(); await send(admission);
  expect(await feature.readServiceExecutionReceipt(uid, admission.reference, () => {})).toEqual({ state: 'waiting' });
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = (await store.readCogSeedTaskByRequestIdStrict(uid, admission.requestId))!;
  const controller = (await import('../../../../src/main/features/cogseed_backend/runtime-controller')).cogseedRuntimeController;
  await expect(controller.resumeCogSeedTask(uid, task.taskId, { requestId: 'req-unverified-resume', continuation: 'read private files', workingDir: root })).rejects.toThrow(/service/);
  expect(await store.readCogSeedTask(uid, task.taskId)).toEqual(task);
  expect(fixture.calls).toHaveLength(1);
});

it('the same original call cannot switch grant/scope/source and a corrupted durable reference cannot regain ordinary authority', async () => {
  const { feature, admission } = await prepare();
  const scope = (await feature.resolveServiceExecutionContext(uid, admission.conversationId))!;
  await expect(feature.prepareServiceExecutionContext(uid, { ...grantRef, scopeDigest: 'c'.repeat(64) }, scope.record.call, () => {})).rejects.toThrow();
  await expect(feature.prepareServiceExecutionContext(uid, grantRef, { ...scope.record.call, sourceMessageId: 'other-source' }, () => {})).rejects.toThrow('conflict');
  const local = (await import('../../../../src/main/paths')).userLocalRoot(uid);
  fs.writeFileSync(path.join(local, 'p3394/service-execution-contexts', admission.conversationId + '.json'), '{}');
  await expect(feature.resolveServiceExecutionContext(uid, admission.conversationId)).rejects.toThrow(/service/);
  expect(fixture.calls).toHaveLength(0);
});

it('only an actual failed native terminal can issue a source-bound failure proof, never a successful proof', async () => {
  fixture.failed = true;
  const { feature, admission } = await prepare(); await send(admission);
  const receipt: any = await feature.readServiceExecutionReceipt(uid, admission.reference, () => {});
  expect(receipt).toMatchObject({ state: 'failed', proof: { reference: admission.reference, requestId: admission.requestId,
    sourceMessageId: admission.sourceMessageId, dispatchTurnId: admission.dispatchTurnId, targetBotId: admission.targetBotId,
    errorCode: 'synthetic_native_failure', terminalEventId: expect.any(String) } });
  await feature.authorizeServiceExecutionReceipt(uid, admission.reference, { ...receipt.proof, state: 'failed' }, () => {});
  await expect(feature.authorizeServiceExecutionReceipt(uid, admission.reference, receipt.proof, () => {})).rejects.toThrow();
  const paths = await import('../../../../src/main/paths');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = (await tasks.readCogSeedTaskByRequestIdStrict(uid, admission.requestId))!;
  fs.writeFileSync(paths.cogseedRuntimeRunEventsFile(uid, task.runtimeRunId!), '');
  expect(await feature.readServiceExecutionReceipt(uid, admission.reference, () => {})).toEqual({ state: 'unknown' });
});

it('actual Runtime facade keeps the service root isolated and revalidates native proof before worker launch', async () => {
  const { admission } = await prepare(); const { pending } = await stayRunning(admission);
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = (await store.readCogSeedTaskByRequestIdStrict(uid, admission.requestId))!;
  const actual = await vi.importActual<typeof import('../../../../src/main/features/cogseed_runtime')>('../../../../src/main/features/cogseed_runtime');
  const requests: any[] = [];
  const runtime = actual.createCogSeedAgentRuntime({ allowedRootsForUser: () => [root],
    worker: { async *run(request: any) {
      requests.push(request);
      yield { type: 'result', request_id: request.request_id, runtime_session_id: request.runtime_session_id,
        status: 'completed', text: 'Actual facade synthetic worker' };
    }, async shutdown() {} } as any,
  });
  const input = fixture.calls[0].input;
  for await (const _event of runtime.run(uid, input, { allowedRoots: [fixture.workspace] })) { /* persisted by actual facade */ }
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ agent_id: admission.targetBotId, read_only_roots: [fixture.workspace],
    writable_roots: [], allowed_skill_ids: [], tool_policy: ceiling });
  fixture.revoked = true;
  const launch = async () => { for await (const _event of runtime.run(uid, input, { allowedRoots: [fixture.workspace] })) { /* no worker launch */ } };
  await expect(launch()).rejects.toThrow(/service/);
  expect(requests).toHaveLength(1);
  fixture.release!(); await pending;
});

it('actual local root bus mounts the service helper with real native task/source proof and distinct local/remote scope instructions', async () => {
  const agent = 'rootowner';
  const dir = path.join(root, uid, 'cloud/agents', agent); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: agent, name: 'Same name', workflow: 'Root seam workflow', skill_list: [] }));
  const cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: agent })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { title: 'Root service seam', title_manually_set: true });
  const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid, text: '你好', submit_request_id: 'root-service-seam' });
  const bus = await import('../../../../src/main/features/group_chat/bus');
  // The first real bus turn loads modules lazily alongside other CI workers.
  // Wait for settlement before asserting the host bindings and task ownership.
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 5_000 });
  expect(sent.ok).toBe(true); expect(fixture.rootCalls).toHaveLength(1);
  expect(fixture.serviceHosts, JSON.stringify(fixture.logs)).toHaveLength(1);
  const host = fixture.serviceHosts[0], input = fixture.rootCalls[0];
  expect(host).toMatchObject({ uid, cid, actorId: agent, runId: sent.msg!.run_id,
    sourceMessageId: sent.msg!.id, turnId: input.turnId });
  const task = await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestIdStrict(uid, 'req-groupchat-turn-' + input.turnId);
  expect(task).toMatchObject({ taskId: host.observedTaskId, parentTaskId: host.rootTaskId, agentId: host.actorId,
    groupChatSourceMessageId: host.sourceMessageId, groupChatTurnId: host.turnId });
  expect(input.extraTools.map((tool: any) => tool.name)).toEqual(expect.arrayContaining(['dispatch_to', 'kstar_forecast', 'p3394_services', 'p3394_service_send']));
  expect(input.systemPrompt).toContain('Choose local collaborators only from the host-authorized candidate roster');
  expect(input.systemPrompt).toContain('current host-verified explicit owner-signed service grant');
  expect(input.systemPrompt).toContain('a remote peer is not a local roster member');
});

it('worker exposes only file reads and rechecks live host scope before and after each read', async () => {
  const { feature, admission } = await prepare(); const { pending } = await stayRunning(admission);
  const { createRuntimeToolRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/runner');
  const { createCogSeedHostToolRouter } = await import('../../../../src/main/features/cogseed_backend/host-tool-router');
  const input = fixture.calls[0].input;
  const router = createCogSeedHostToolRouter();
  let revokeAfterRead = false, hostCalls = 0;
  // The actual controller retains the original live execution lease.
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = (await store.readCogSeedTaskByRequestIdStrict(uid, admission.requestId))!;
  const authority = await feature.captureServiceExecutionRequest(uid, admission.requestId, task.runtimeSessionId);
  expect(authority).toBeTruthy();
  const inputFile = path.join(fixture.workspace, 'input.txt');
  feature.authorizeServiceExecutionRead(authority!, 'read_file', { path: inputFile });
  const runner = createRuntimeToolRunner({ userId: uid, requestId: admission.requestId, runtimeSessionId: task.runtimeSessionId,
    serviceExecution: true, agentId: admission.targetBotId, allowedRoots: [fixture.workspace], writableRoots: [],
    workspaceRoot: fixture.workspace, toolPolicy: ceiling as any,
    hostToolClient: { async call(call: any) {
      if (revokeAfterRead && ++hostCalls === 2) fixture.revoked = true;
      return router.handle({ name: call.name, input: call.input, request_id: call.requestId,
      runtime_session_id: call.runtimeSessionId } as any, { request: { user_id: uid, request_id: admission.requestId,
        runtime_session_id: task.runtimeSessionId, working_dir: fixture.workspace } } as any); } },
  });
  expect(runner.catalog.map(t => t.name).sort()).toEqual(['grep_files', 'read_file', 'search_files', 'stat_file']);
  expect((await runner.run('read_file', { path: inputFile })).content).toContain('Granted summary source');
  expect((await runner.run('read_file', { path: path.join(root, 'private.txt') })).isError).toBe(true);
  for (const tool of ['bash', 'write_file', 'run_skill', 'search_mate_kb', 'cogseed_delegate', 'search_ability_assets'])
    expect((await runner.run(tool, {})).isError).toBe(true);
  revokeAfterRead = true; hostCalls = 0;
  const revokedRead = await runner.run('read_file', { path: inputFile });
  expect(hostCalls).toBe(2); expect(revokedRead.isError).toBe(true);
  expect(revokedRead.content).not.toContain('Granted summary source');
  expect((await runner.run('read_file', { path: inputFile })).isError).toBe(true);
  await expect(feature.resolveServiceExecutionContext(uid, admission.conversationId)).rejects.toThrow();
  fixture.release!(); await pending;
});
afterEach(async () => {
  fixture.release?.(); await Promise.allSettled(fixture.pending);
  await drainMainRuntimeForTest(uid);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

it('never falls back to ordinary authority when a service guest has no durable execution reference', async () => {
  const cid = 'a2a-svc-' + '1'.repeat(40);
  const chats = await import('../../../../src/main/features/chats');
  await chats.createConversation(uid, { conversationId: cid, kind: 'service_guest' });
  await chats.updateConversation(uid, cid, { permission_mode: 'danger_full_access' });
  const policy = await import('../../../../src/main/features/cogseed_backend/runtime-tool-policy');
  await expect(policy.resolveRuntimeToolPolicyForRun(uid, cid, root)).rejects.toThrow(/service/);
});
