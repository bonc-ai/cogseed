/** Real root/run/strict claim, signed imported grants and connection; controlled hub, no wire/model. */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const state = vi.hoisted(() => ({ scope: { accountId: 'cs_owner', sessionId: 'hub', generation: 1 },
  sends: [] as any[], mode: 'completed', hook: undefined as undefined | (() => Promise<void>) }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/hub_account/transport', () => ({
  currentHubIdentity: () => state.scope,
  isHubIdentityCurrent: (_uid: string, scope: unknown) => scope === state.scope,
}));
vi.mock('../../../../src/main/util/local-secret-store', () => ({
  encryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value).toString('base64'),
  decryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value, 'base64').toString(),
}));
vi.mock('../../../../src/main/features/contacts/store', () => ({ getCachedContact: async (_uid: string, id: string) => id === 'cs_peer' ? { userId: id, name: 'Peer' } : null }));
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', () => ({ getP3394OutboundHub: () => ({
  sendAndWait: async (peer: string, envelope: any, _stream: unknown, options: any) => {
    await options.serviceDelivery.authorize();
    if (state.mode === 'pre_send') throw Object.assign(new Error('private permission denial'), { deliveryPhase: 'pre_send' });
    if (state.hook) await state.hook();
    await options.serviceDelivery.authorize();
    state.sends.push({ peer, envelope, options });
    const outbox = await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
    outbox.outboxRecordSubmitted(envelope, peer, undefined, undefined, undefined, options.serviceDelivery.serviceBinding);
    outbox.outboxMarkUncertain(envelope.message_id);
    options.onDispatched?.();
    if (state.mode === 'unknown') throw Object.assign(new Error('private transport token'), { deliveryPhase: 'uncertain' });
    const reply = { ...envelope, message_id: 'real-reply', idempotency_key: 'real-reply', reply_to: envelope.message_id,
      kind: 'message', performative: state.mode === 'failed' ? 'error' : 'response',
      sender: envelope.recipients[0], recipients: [envelope.sender], payload: { parts: [{ type: 'text', text: 'peer evidence' }] },
      extensions: { service_result: { status: state.mode, grant_id: envelope.extensions.service_grant_id, scope_digest: envelope.extensions.service_scope_digest } } };
    if (state.mode === 'background') return { text: 'accepted', envelope: reply, kind: 'background', background: { job_id: 'not-terminal' } };
    if (state.mode === 'completed' || state.mode === 'failed') outbox.outboxMarkCompleted(envelope.message_id);
    return { text: 'peer evidence', envelope: reply };
  },
}) }));

let root: string, priorRoot: string | undefined, priorVariant: string | undefined;
let f: Awaited<ReturnType<typeof fixture>>;
const uid = 'root-service-user';
beforeEach(async () => {
  priorRoot = process.env.COGSEED_WORKSPACE_ROOT; priorVariant = process.env.COGSEED_VARIANT_BASE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'root-service-'));
  process.env.COGSEED_WORKSPACE_ROOT = root; process.env.COGSEED_VARIANT_BASE_DIR = root;
  state.sends = []; state.mode = 'completed'; state.hook = undefined;
  state.scope = { accountId: 'cs_owner', sessionId: 'hub', generation: 1 }; vi.resetModules();
  f = await fixture();
});
afterEach(() => {
  if (priorRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = priorRoot;
  if (priorVariant === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = priorVariant;
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const paths = await import('../../../../src/main/paths');
  const file = paths.agentDefinitionFile(uid, 'owner');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ agent_id: 'owner', name: 'Owner', workflow: 'Review service evidence', skill_list: [] }));
  const cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: 'owner' })).conversation_id;
  await (await import('../../../../src/main/features/group_chat/state')).addMember(uid, cid, { kind: 'agent', id: 'owner' });
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const run = (await runs.createRun({ uid, cid, submittedText: 'Summarize via existing service', memberAgentIds: ['owner'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  const turnId = 'actual-host-turn', sourceMessageId = 'actual-source';
  await runs.recordRunDispatch(uid, cid, run.run_id, 'owner', turnId);
  const bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
  const nativeRoot = (await bridge.startRun({ userId: uid, conversationId: cid, runId: run.run_id, sourceMessageId }))!;
  const task = (await bridge.startTurn({ userId: uid, conversationId: cid, runId: run.run_id, turnId, sourceMessageId, parentTaskId: nativeRoot.taskId, actorId: 'owner', actorKind: 'agent' }))!;
  expect(task).toBeTruthy();
  const host = { uid, cid, actorId: 'owner', runId: run.run_id, turnId, sourceMessageId, observedTaskId: task.taskId, rootTaskId: nativeRoot.taskId };
  const session = await import('../../../../src/main/model/core-agent/session-store');
  const invocation = { sessionId: `gmember-${cid}-owner`, turnId: 7, toolUseId: 'actual-provider-call', toolName: 'p3394_service_send' };
  const sdkFile = session.resolveSessionPath(uid, invocation.sessionId);
  fs.mkdirSync(path.dirname(sdkFile), { recursive: true });
  fs.writeFileSync(sdkFile, JSON.stringify({ role: 'assistant', turnId: invocation.turnId, content: [{ type: 'tool_use', id: invocation.toolUseId, name: invocation.toolName, input: {} }] }) + '\n');
  const auth = await import('../../../../src/main/features/contacts/service-authorizations');
  const identity = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const pair = crypto.generateKeyPairSync('ed25519');
  const pin = await auth.confirmServicePeer(uid, { peerAccountId: 'cs_peer', peerBotId: 'remote-bot', applicationId: 'cogseed', endpoint: 'https://peer.example',
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), confirmation: 'owner-confirmed' });
  const key = await auth.provisionServiceBot(uid, 'owner');
  const refs = [];
  for (const letter of ['a', 'b']) {
    const grant = { id: 'grant-' + letter, issuerAccountId: pin.accountId, targetBotId: pin.botId, callerAccountId: 'cs_owner', callerBotId: 'owner',
      callerKeyFingerprint: identity.serviceKeyFingerprint(key.publicKey), capability: auth.SERVICE_EXECUTION_CAPABILITY,
      expiresAt: new Date(Date.now() + 120_000).toISOString(), scopeDigest: letter.repeat(64) };
    await auth.importServiceGrantReceipt(uid, pin.id, { grant, signature: identity.signServiceValue('p3394-service-grant-v1', grant, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) });
    refs.push({ pinId: pin.id, grantId: grant.id, scopeDigest: grant.scopeDigest });
  }
  const remotes = await import('../../../../src/main/features/p3394_bridge/remote-nodes');
  const added = remotes.addRemoteNode({ endpoint: pin.endpoint, token: 'host-private-token', expected_identity: 'cogseed' });
  if (!added.ok) throw new Error('fixture route');
  const api = await import('../../../../src/main/features/p3394_bridge/service-root-outbound').catch(() => null);
  return { api, host, task, nativeRoot, auth, identity, refs, pin, invocation, sdkFile, runs, remotes, remoteId: added.node.id };
}
function tools(host = f.host) { expect(f.api, 'root service helper must exist').not.toBeNull(); return f.api!.buildPersonalBotServiceTools(host); }
function send(input: Record<string, unknown> = {}, host = f.host, invocation: any = f.invocation) {
  return tools(host).find(t => t.name === 'p3394_service_send')!.execute({ ...f.refs[0], message: 'Summarize the approved scope', goal: 'summary', ...input }, { state: {}, invocation });
}
function body(result: any) { return JSON.parse(result.content); }

it('discovers only exact existing imported refs without exposing route tokens, receiver paths or grants for another BOT', async () => {
  const discovery = tools().find(t => t.name === 'p3394_services')!;
  fs.writeFileSync(f.sdkFile, JSON.stringify({ role: 'assistant', turnId: 7, content: [{ type: 'tool_use', id: f.invocation.toolUseId, name: discovery.name, input: {} }] }) + '\n');
  const toolResultInlineLedger = { initialTokens: 16000, remainingTokens: 16000 };
  const result = await discovery.execute({}, { state: { toolResultInlineLedger }, invocation: { ...f.invocation, toolName: discovery.name } });
  expect(toolResultInlineLedger.remainingTokens).toBe(16000); // The runner charges once after the tool returns.
  expect(result.isError).not.toBe(true); expect(body(result).services.map((r: any) => ({ pinId: r.pinId, grantId: r.grantId, scopeDigest: r.scopeDigest }))).toEqual(f.refs);
  for (const service of body(result).services) {
    expect(service).toMatchObject({ botId: 'remote-bot', accountId: 'cs_peer', applicationId: 'cogseed' });
    expect(service).not.toHaveProperty('endpoint');
  }
  expect(result.content).not.toContain('host-private-token'); expect(result.content).not.toContain('workspaceRoot'); expect(state.sends).toHaveLength(0);
});
it('sends from the real root/native/SDK invocation, retains original grant and returns evidence for root review', async () => {
  const acknowledge = vi.fn();
  const toolResultInlineLedger = { initialTokens: 16000, remainingTokens: 16000 };
  const result = await tools().find(t => t.name === 'p3394_service_send')!.execute({ ...f.refs[0], message: 'Summarize the approved scope', goal: 'summary' },
    { state: { toolResultInlineLedger }, invocation: f.invocation, onDispatched: acknowledge });
  expect(toolResultInlineLedger.remainingTokens).toBe(16000); // The runner charges once after the tool returns.
  expect(result.isError).not.toBe(true); expect(acknowledge).toHaveBeenCalledTimes(1);
  expect(body(result)).toMatchObject({ status: 'evidence', remoteStatus: 'completed', rootMustReview: true, text: 'peer evidence' });
  const call = state.sends[0], binding = call.options.serviceDelivery.serviceBinding;
  expect(binding).toMatchObject({ version: 1, uid, cid: f.host.cid, nativeTaskId: f.task.taskId, rootTaskId: f.nativeRoot.taskId,
    requestId: f.task.requestId, sourceMessageId: f.host.sourceMessageId, turnId: f.host.turnId, direction: 'request', grantId: 'grant-a' });
  expect(JSON.parse(binding.callId)).toEqual([f.invocation.sessionId, 7, f.invocation.toolUseId]); expect(binding).not.toHaveProperty('executionId');
  expect(call.envelope.sender.agent_id).toBe(f.identity.publicServiceAgentId({ accountId: 'cs_owner', botId: 'owner', applicationId: 'cogseed' }));
  expect(call.envelope.extensions).toMatchObject({ service_grant_id: 'grant-a', service_scope_digest: 'a'.repeat(64) });
  expect(call.envelope.session_id).not.toContain(uid); expect(call.envelope.session_id).not.toContain(f.host.cid);
  expect(result.content).not.toContain('host-private-token');
});
it.each(['actorId', 'cid', 'turnId', 'sourceMessageId', 'observedTaskId', 'rootTaskId'])('rejects a wrong host %s without sending', async field => {
  expect((await send({}, { ...f.host, [field]: 'wrong' })).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it('requires the real strict claim, not an orphan scan of a matching native task', async () => {
  const paths = await import('../../../../src/main/features/cogseed_backend/paths'); fs.unlinkSync(paths.cogseedRequestClaimFile(uid, f.task.requestId));
  expect((await send()).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it.each(['missing', 'session', 'turn', 'toolName'])('rejects unavailable or forged actual SDK invocation: %s', async kind => {
  const invocation = kind === 'missing' ? null : { ...f.invocation, [kind === 'session' ? 'sessionId' : kind === 'turn' ? 'turnId' : 'toolName']: kind === 'turn' ? 8 : 'forged' };
  expect((await send({}, f.host, invocation)).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it('rejects model identity, unknown grant, wrong scope, and missing selection rather than falling back to any grant', async () => {
  for (const input of [{ actorId: 'remote-bot' }, { grantId: 'missing' }, { scopeDigest: 'c'.repeat(64) }, { grantId: undefined }]) expect((await send(input)).isError).toBe(true);
  expect(state.sends).toHaveLength(0);
});
it('revokes captured root proof across a send await and does not refresh an old same-uid generation', async () => {
  state.hook = async () => { await f.runs.stopRun(uid, f.host.cid, f.host.runId); };
  expect((await send()).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it('rechecks exact route and imported grant after admission awaits', async () => {
  state.hook = async () => { f.remotes.updateRemoteNode(f.remoteId, { token: 'changed' }); };
  expect((await send()).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it('rejects an imported receipt revoked during authorization rather than using the earlier matching scope', async () => {
  state.hook = async () => {
    const dataFile = f.auth.serviceAuthorizationFile(uid);
    const data = JSON.parse(fs.readFileSync(dataFile, 'utf8')); data.outbound[0].revoked = true;
    fs.writeFileSync(dataFile, JSON.stringify(data));
  };
  expect((await send()).isError).toBe(true); expect(state.sends).toHaveLength(0);
});
it('keeps a captured tool revoked after same-uid switch away and back', async () => {
  const tool = tools().find(t => t.name === 'p3394_service_send')!;
  const users = await import('../../../../src/main/features/users'); users.activateUser('other-owner'); users.activateUser(uid);
  // activateUser's CommonJS best-effort cache hook is unavailable in the Vite
  // module loader. Invoke that same owning generation hook on the ESM instance.
  (await import('../../../../src/main/model/core-agent/session-store'))._evictAll();
  expect((await tool.execute({ ...f.refs[0], message: 'original' }, { state: {}, invocation: f.invocation })).isError).toBe(true);
  expect(state.sends).toHaveLength(0);
});
it('does not refresh the original Hub generation of an already exposed root tool', async () => {
  const tool = tools().find(t => t.name === 'p3394_service_send')!;
  state.scope = { ...state.scope, sessionId: 'replacement-hub-session', generation: 3 };
  expect((await tool.execute({ ...f.refs[0], message: 'original' }, { state: {}, invocation: f.invocation })).isError).toBe(true);
  expect(state.sends).toHaveLength(0);
});
it('accepts the exact observed source on a later root turn without confusing it with the original run source', async () => {
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  await store.updateCogSeedTask(uid, f.nativeRoot.taskId, task => ({ ...task, groupChatSourceMessageId: 'original-run-source' }));
  expect((await send()).isError).not.toBe(true);
  expect(state.sends[0].options.serviceDelivery.serviceBinding.sourceMessageId).toBe(f.host.sourceMessageId);
});
it('uses separate opaque sessions for two exact scopes and preserves both real SDK calls', async () => {
  await send();
  const next = { ...f.invocation, toolUseId: 'actual-provider-call-two' };
  fs.appendFileSync(f.sdkFile, JSON.stringify({ role: 'assistant', turnId: next.turnId, content: [{ type: 'tool_use', id: next.toolUseId, name: next.toolName, input: {} }] }) + '\n');
  expect((await send(f.refs[1], f.host, next)).isError).not.toBe(true);
  expect(state.sends).toHaveLength(2);
  expect(state.sends[0].envelope.session_id).not.toBe(state.sends[1].envelope.session_id);
  expect(state.sends[1].options.serviceDelivery.serviceBinding.scopeDigest).toBe('b'.repeat(64));
});
it('serializes simultaneous same-call sends around the real retained outbox snapshot', async () => {
  const answers = await Promise.all([send(), send()]); expect(state.sends).toHaveLength(1);
  expect(answers.filter(a => !a.isError)).toHaveLength(1); expect(answers.filter(a => body(a).status === 'unknown')).toHaveLength(1);
});
it('reuses an opaque service session for the same assistant, workspace, peer and grant across distinct calls', async () => {
  expect((await send()).isError).not.toBe(true);
  const wire = state.sends[0].envelope;
  expect(wire.session_id).toMatch(/^ses-[A-Za-z0-9]{12}$/);
  expect(wire.extensions).not.toHaveProperty('goal');
  const next = { ...f.invocation, toolUseId: 'second-workspace-call' };
  fs.appendFileSync(f.sdkFile, JSON.stringify({
    role: 'assistant', turnId: next.turnId,
    content: [{ type: 'tool_use', id: next.toolUseId, name: next.toolName, input: {} }],
  }) + '\n');
  expect((await send({ message: 'Check the previous summary' }, f.host, next)).isError).not.toBe(true);
  expect(state.sends).toHaveLength(2);
  expect(state.sends[1].envelope.message_id).not.toBe(wire.message_id);
  expect(state.sends[1].envelope.session_id).toBe(wire.session_id);
  const store = await import('../../../../src/main/features/p3394_bridge/session-store');
  const workspace = JSON.stringify(['bot-workspace', uid, f.host.actorId, null]);
  const { grantId, scopeDigest } = f.refs[0];
  const sessions = (scope: string) => store.listSessions(JSON.stringify([
    'service', uid, scope, wire.sender.agent_id, grantId, scopeDigest,
  ]));
  expect(sessions(workspace)).toMatchObject([{ session_id: wire.session_id, peer: state.sends[0].peer, goal: '' }]);
  expect(sessions(f.host.cid)).toEqual([]);
});
it('does not consult or repair a changed session store for a retained uncertain original call', async () => {
  state.mode = 'unknown'; await send();
  const paths = await import('../../../../src/main/features/p3394_bridge/runtime-paths'); const file = paths.p3394StateFile('p3394-sessions.json');
  fs.writeFileSync(file, '{broken original session map'); const before = fs.readFileSync(file, 'utf8');
  expect(body(await send()).status).toBe('unknown'); expect(fs.readFileSync(file, 'utf8')).toBe(before); expect(state.sends).toHaveLength(1);
});
it('reports pre-send denial without dispatch acknowledgement or unknown wire claim', async () => {
  state.mode = 'pre_send'; const acknowledge = vi.fn();
  const tool = tools().find(t => t.name === 'p3394_service_send')!;
  const answer = await tool.execute({ ...f.refs[0], message: 'original' }, { state: {}, invocation: f.invocation, onDispatched: acknowledge });
  expect(body(answer).status).toBe('unavailable'); expect(acknowledge).not.toHaveBeenCalled(); expect(state.sends).toHaveLength(0);
});
it('retains an unknown call through helper reconstruction, rejects changed original work and never resends', async () => {
  state.mode = 'unknown'; expect(body(await send()).status).toBe('unknown');
  expect((await send()).isError).toBe(true); expect((await send({ ...f.refs[1] })).isError).toBe(true);
  expect((await send({ message: 'different work' })).isError).toBe(true); expect(state.sends).toHaveLength(1);
});
it('parks completed outbox without retained terminal proof instead of resending or inventing success', async () => {
  await send(); const result = await send(); expect(result.isError).toBe(true); expect(body(result).status).toBe('unknown'); expect(state.sends).toHaveLength(1);
});
it.each(['completed', 'failed'])('restores the same root call from a retained %s terminal only with live exact proof', async status => {
  state.mode = 'unknown'; expect(body(await send()).status).toBe('unknown');
  const original = state.sends[0];
  const outbox = await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
  // A completed transport marker alone is never native terminal evidence.
  outbox.outboxMarkCompleted(original.envelope.message_id);
  expect(body(await send()).status).toBe('unknown');
  const terminal = { ...original.envelope, message_id: 'retained-real-result', idempotency_key: 'retained-real-result',
    reply_to: original.envelope.message_id, kind: 'message', performative: status === 'failed' ? 'error' : 'response',
    sender: { agent_id: original.peer }, recipients: [original.envelope.sender],
    extensions: { service_result: { status, grant_id: f.refs[0].grantId, scope_digest: f.refs[0].scopeDigest } },
    payload: { parts: [{ type: 'text', text: 'retained original evidence' }] } };
  outbox.outboxRecordServiceTerminal(original.options.serviceDelivery.serviceBinding, original.envelope, original.peer, terminal);
  outbox.compactOutboxFile(outbox.outboxFilePath());
  const acknowledge = vi.fn();
  const restored = await tools().find(t => t.name === 'p3394_service_send')!.execute({ ...f.refs[0], message: 'Summarize the approved scope', goal: 'summary' },
    { state: {}, invocation: f.invocation, onDispatched: acknowledge });
  expect(body(restored)).toMatchObject({ status: status === 'completed' ? 'evidence' : 'remote_failed', remoteStatus: status,
    rootMustReview: true, text: 'retained original evidence', messageId: 'retained-real-result' });
  expect(restored.isError).toBe(status === 'failed'); expect(acknowledge).not.toHaveBeenCalled(); expect(state.sends).toHaveLength(1);
  // Revoke across the pin-read await AFTER the initial exact-grant read.
  // Recovery needs current authority at return, not the earlier snapshot.
  const getPin = f.auth.getServicePeerPin;
  const spy = vi.spyOn(f.auth, 'getServicePeerPin').mockImplementationOnce(async (owner, id) => {
    const pin = await getPin(owner, id);
    const file = f.auth.serviceAuthorizationFile(uid), data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.outbound[0].revoked = true; fs.writeFileSync(file, JSON.stringify(data));
    return pin;
  });
  const revoked = await send(); expect(revoked.isError).toBe(true); expect(body(revoked).status).toBe('unavailable');
  expect(revoked.content).not.toContain('retained original evidence');
  spy.mockRestore();
  expect(state.sends).toHaveLength(1);
});
it.each(['failed', 'waiting_input', 'background'])('never reports remote %s as business success', async mode => {
  state.mode = mode; const result = await send(); expect(result.isError).toBe(true); expect(body(result).status).not.toBe('evidence');
});
it.each(['shape', 'foreign-scope'])('quarantines an invalid retained %s terminal as unknown without resending or repairing bytes', async kind => {
  state.mode = 'unknown'; await send(); const original = state.sends[0];
  const outbox = await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
  const terminal = { ...original.envelope, message_id: 'retained-result', idempotency_key: 'retained-result',
    reply_to: original.envelope.message_id, kind: 'message', performative: 'response', sender: { agent_id: original.peer }, recipients: [original.envelope.sender],
    extensions: { service_result: { status: 'completed', grant_id: f.refs[0].grantId, scope_digest: f.refs[0].scopeDigest } },
    payload: { parts: [{ type: 'text', text: 'untrusted retained text' }] } };
  outbox.outboxRecordServiceTerminal(original.options.serviceDelivery.serviceBinding, original.envelope, original.peer, terminal);
  const file = outbox.outboxFilePath();
  const bytes = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const row = JSON.parse(line);
    if (row.serviceTerminal) {
      if (kind === 'shape') row.serviceTerminal.version = 2;
      else row.serviceTerminal.envelope.extensions.service_result.scope_digest = 'c'.repeat(64);
    }
    return JSON.stringify(row);
  }).join('\n') + '\n';
  fs.writeFileSync(file, bytes);
  const answer = await send(); expect(answer.isError).toBe(true); expect(body(answer).status).toBe('unknown');
  expect(answer.content).not.toContain('untrusted retained text'); expect(state.sends).toHaveLength(1);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
});

// Exercise both service tools through the real SDK and durable completion callbacks.
// Only the provider and the remote transport are scripted.
it.each(['completed', 'failed', 'unknown'])('continues after discovery and one service request (%s)', async mode => {
  state.mode = mode;
  vi.stubGlobal('fetch', () => { throw new Error('unexpected network request'); });
  try {
    vi.spyOn(await import('../../../../src/main/features/auth'), 'pickChatEntryGroupForUser').mockResolvedValue([
      { entryId: 'fixture', profileId: 'fixture', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-not-a-key' },
    ]);
    const { cid, runId, sourceMessageId, actorId, rootTaskId, observedTaskId, turnId } = f.host;
    const { sessionId } = f.invocation;
    // Replace the direct-call fixture with a fresh transcript written by the runner.
    fs.writeFileSync(f.sdkFile, '');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const file = conversationLayout(uid, cid).messageFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const message = 'Summarize via existing service';
    fs.appendFileSync(file, JSON.stringify({
      ts: new Date().toISOString(), id: sourceMessageId, from: 'user', to: [actorId], text: message, run_id: runId,
    }) + '\n');
    const { createRunCompletionPolicyCallbacks } = await import('../../../../src/main/features/group_chat/execution-receipts');
    const completionPolicy = createRunCompletionPolicyCallbacks(uid, {
      cid, runId, sourceMessageId, actorId, rootTaskId, observedTaskId, uiTurnId: turnId, sessionId,
    });
    const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
    const built = await buildRunner({
      userId: uid, sessionId, skillList: [], toolAllowlist: ['p3394_services', 'p3394_service_send'],
      completionPolicy, extraTools: tools(),
    });
    const steps = [
      { type: 'tool_use', id: 'discover', name: 'p3394_services', input: {} },
      { type: 'tool_use', id: 'request', name: 'p3394_service_send', input: { ...f.refs[0], message } },
      { type: 'text', text: 'finished' },
    ];
    let calls = 0;
    vi.spyOn(built.runner.getProviders(), 'get').mockImplementation(() => ({
      id: built.providerId, name: 'scripted', validateAuth: async () => true,
      complete: async () => { throw new Error('stream only'); },
      async *stream() {
        const step = steps[calls++];
        yield { type: 'message_end', model: built.modelId, usage: {},
          stopReason: step.type === 'text' ? 'end_turn' : 'tool_use', content: [step] };
      },
    } as any));
    const { createPostPolicyObserver } = await import('../../../../src/main/model/core-agent/client');
    const observer = createPostPolicyObserver(sessionId, async () => {}, built.completionPolicy);
    for await (const event of observer.events(built.runner.runStream({ message }))) {
      expect(event.type).not.toBe('error');
    }
    expect(calls).toBe(3);
    expect(state.sends).toHaveLength(1);
    const run = await f.runs.readRun(uid, cid, runId);
    const statuses = run!.execution_ledger!.parentResults.map(r => JSON.parse(r.result.content).status);
    expect(statuses).toEqual(['available', mode === 'completed' ? 'evidence' : mode === 'failed' ? 'remote_failed' : 'unknown']);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
