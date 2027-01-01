/**
 * Q6 external remaining coverage: p3394_send is a model-facing entry, not a
 * shortcut around the gateway workspace scope. The transport and gateway
 * registry are in-memory doubles; conversation, grant, directory and session
 * state use the production stores.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const wire = vi.hoisted(() => ({
  sent: [] as Array<{ peer: string; envelope: any; options: any }>,
  peers: [] as any[],
  gateways: [] as any[],
  handle: null as any,
  hub: null as any,
  beforeReply: null as null | (() => void | Promise<void>),
  beforeAuthorize: null as null | (() => void | Promise<void>),
  hostRecord: null as any,
  binding: null as any,
  lockKey: '',
  channelRoute: false,
  channelDeliveries: 0,
}));

vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/app-wiring')>();
  return {
    ...actual,
    getP3394BridgeInfo: () => null,
    getP3394BridgeHandle: () => wire.handle,
    getP3394OutboundHub: () => wire.hub,
    listP3394Peers: () => wire.peers,
    resolveP3394Peer: (peer: string) => peer === 'codex' || peer === 'flip-peer'
      ? { ok: true, agent_id: peer, display_name: 'Peer' }
      : { ok: false, error: 'p3394_peer_not_registered' },
  };
});

vi.mock('../../../../src/main/features/p3394_bridge/external-gateways', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/external-gateways')>();
  return {
    ...actual,
    listExternalGateways: () => wire.gateways,
    startExternalGateway: () => { throw new Error('unexpected gateway start'); },
  };
});

vi.mock('../../../../src/main/features/local_agents/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/local_agents/registry')>();
  return { ...actual, detectOne: () => { throw new Error('unexpected CLI lookup'); } };
});

vi.mock('../../../../src/main/features/cogseed_backend/p3394-host-trusted-binding', () => ({
  captureRuntimeP3394Binding: async (userId: string) => {
    const binding = wire.binding;
    if (!binding || binding.uid !== userId) throw new Error('p3394_host_scope_invalid');
    return {
      binding,
      authorize: async () => () => {},
      authorizeCancellation: async () => () => {},
      scopeKey: JSON.stringify(['runtime', userId, binding.cid]),
      sourceKey: 'q6-fixture-source',
      lockKey: wire.lockKey,
    };
  },
}));

vi.mock('../../../../src/main/features/messaging/channel-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/messaging/channel-bridge')>();
  return {
    ...actual,
    deliverConfirmedChannelBridge: async () => {
      wire.channelDeliveries += 1;
      return {
        ok: true,
        receipt: { payload: { parts: [{ type: 'text', text: 'unexpected channel delivery' }] } },
      };
    },
  };
});

let root: string;
const uid = 'q6-tool-scope-owner';
const itDarwin = it.runIf(process.platform === 'darwin');
const itNotDarwin = it.runIf(process.platform !== 'darwin');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-q6-tool-scope-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.resetModules();
  wire.sent.length = 0;
  wire.peers = [];
  wire.gateways = [];
  wire.handle = null;
  wire.hub = null;
  wire.beforeReply = null;
  wire.beforeAuthorize = null;
  wire.hostRecord = null;
  wire.binding = null;
  wire.lockKey = '';
  wire.channelRoute = false;
  wire.channelDeliveries = 0;
  (await import('../../../../src/main/features/users')).activateUser(uid);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedCodexAgent(runtime: { kind: string; cli: string } = { kind: 'p3394-gateway', cli: 'codex' }) {
  const paths = await import('../../../../src/main/paths');
  const dir = paths.agentDir(uid, 'codex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: 'codex', name: 'Codex', description: 'Synthetic external collaborator', workflow: '',
    runtime,
    created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
  }));
}

async function scopedConversation(
  workingDir: string,
  extraAgents: string[] = ['codex'],
  runtime: { kind: string; cli: string } = { kind: 'p3394-gateway', cli: 'codex' },
) {
  await seedCodexAgent(runtime);
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace } = await import('../../../../src/main/features/spaces');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Scoped codex', extra_agents: [owner.agent_id, ...extraAgents] });
  if (!created.ok) throw new Error('space fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, spaceId: created.space.space_id,
  });
  await setCodingProjectDir(uid, cid, workingDir, { explicit: true });
  return { cid, spaceId: created.space.space_id };
}

function installGateway(workingDir: string) {
  wire.gateways = [{
    cli: 'codex', agent_id: 'codex', alias: 'Codex', bin: '/synthetic/codex', port: 9461, pid: 4242,
    running: true, workspace_root: workingDir, started_at: '2026-12-22T00:00:00.000Z',
  }];
  wire.peers = [{ agent_id: 'codex', disabled: false, endpoints: ['http://127.0.0.1:9461'], gateway_pid: 4242 }];
  wire.handle = {
    ownerUserId: uid, assertCurrentAccount: () => {}, bindSessionCid: async () => {},
    registry: { list: () => wire.channelRoute
      ? [{ node_kind: 'channel_bridge', identity: { agent_id: 'flip-peer' } }] : [] },
  };
  wire.hub = {
    findHostExecution: () => wire.hostRecord,
    sendAndWait: vi.fn(async (peer: string, envelope: any, _stream: any, options: any) => {
      if (wire.beforeAuthorize) await wire.beforeAuthorize();
      const authorize = await options?.authorizeBeforeSend?.();
      authorize?.();
      if (wire.beforeReply) await wire.beforeReply();
      wire.sent.push({ peer, envelope, options });
      if (options?.hostBinding) {
        const reply = {
          ...envelope,
          message_id: `msg-reply-${envelope.message_id.slice(-10)}`,
          idempotency_key: `reply:${envelope.idempotency_key}`,
          kind: 'message',
          performative: 'response',
          role: 'responder',
          sender: { agent_id: peer },
          recipients: [{ agent_id: envelope.sender.agent_id }],
          reply_to: envelope.message_id,
          payload: { parts: [{ type: 'text', text: 'synthetic reply' }] },
        };
        wire.hostRecord = {
          status: 'completed', peer, hostBinding: options.hostBinding, envelope,
          foreground: { version: 1, envelope: reply, text: 'synthetic reply' },
        };
        return { text: 'synthetic reply', envelope: reply };
      }
      return { text: 'synthetic reply' };
    }),
  };
}

async function sendToCodex(cid: string, message: string, workingDir: string) {
  const { createP3394Tools } = await import('../../../../src/main/model/core-agent/p3394-tools');
  const tool = createP3394Tools({ userId: uid, cid, turnId: 'q6-turn' })
    .find(candidate => candidate.name === 'p3394_send');
  if (!tool) throw new Error('p3394_send fixture unavailable');
  return tool.execute({ peer: 'codex', message }, { state: {}, workingDir });
}

itDarwin('p3394_send to Codex uses directory and grant generations and rejects a late reply after revocation', async () => {
  const firstDir = path.join(root, 'first-project');
  const secondDir = path.join(root, 'second-project');
  fs.mkdirSync(firstDir);
  fs.mkdirSync(secondDir);
  const scoped = await scopedConversation(firstDir);
  installGateway(firstDir);
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { removeSpaceResource, addSpaceResource, getSpace } = await import('../../../../src/main/features/spaces');
  const { createP3394Tools } = await import('../../../../src/main/model/core-agent/p3394-tools');
  const send = async (message: string, workingDir = firstDir) => {
    const tool = createP3394Tools({ userId: uid, cid: scoped.cid, turnId: 'q6-turn' })
      .find(candidate => candidate.name === 'p3394_send')!;
    return tool.execute({ peer: 'codex', message }, { state: {}, workingDir });
  };
  const sessions = () => wire.sent.map(row => row.envelope.session_id);

  expect((await send('first message')).isError).not.toBe(true);
  expect(wire.sent).toHaveLength(1);
  expect(wire.sent[0].envelope.extensions).toMatchObject({
    codex_workspace: true, working_dir: firstDir,
  });
  expect(sessions()[0]).toBeTruthy();
  expect((await send('same scope')).isError).not.toBe(true);
  expect(sessions()).toEqual([sessions()[0], sessions()[0]]);

  // A new grant generation must not reuse the previous directory's thread.
  expect((await removeSpaceResource(uid, scoped.spaceId, 'agent', 'codex')).ok).toBe(true);
  expect((await addSpaceResource(uid, scoped.spaceId, 'agent', 'codex')).ok).toBe(true);
  expect((await getSpace(uid, scoped.spaceId))?.agent_grant_ids?.codex).toBeTruthy();
  expect((await send('after grant change')).isError).not.toBe(true);
  expect(sessions()[2]).not.toBe(sessions()[1]);

  // Changing the selected directory with the same grant also changes the
  // managed thread; the ordinary gateway scope already uses the same rule.
  await setCodingProjectDir(uid, scoped.cid, secondDir, { explicit: true });
  const movedDir = await getConversationWorkspacePath(uid, scoped.cid);
  installGateway(movedDir);
  expect((await send('after directory move', movedDir)).isError).not.toBe(true);
  expect(sessions()[3]).not.toBe(sessions()[2]);

  // A mismatched directory is refused before the wire, with zero new sends.
  const beforeMismatch = wire.sent.length;
  expect((await send('wrong directory', firstDir)).isError).toBe(true);
  expect(wire.sent).toHaveLength(beforeMismatch);

  // Revocation while a reply is in flight makes that reply non-successful.
  // Retrying afterwards must also fail closed without another send.
  wire.beforeReply = async () => {
    expect((await removeSpaceResource(uid, scoped.spaceId, 'agent', 'codex')).ok).toBe(true);
  };
  const late = await send('revoke during wait', movedDir);
  expect(late.isError).toBe(true);
  expect(late.content).not.toContain('synthetic reply');
  expect(wire.sent).toHaveLength(beforeMismatch + 1);
  wire.beforeReply = null;
  expect((await send('after revocation', movedDir)).isError).toBe(true);
  expect(wire.sent).toHaveLength(beforeMismatch + 1);
});

itDarwin('p3394_send refuses a managed Codex call when no matching gateway is running', async () => {
  const dir = path.join(root, 'managed-project');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  wire.gateways = [];
  const result = await sendToCodex(scoped.cid, 'must not send', dir);
  expect(result.isError).toBe(true);
  expect(wire.sent).toEqual([]);
});

itNotDarwin('p3394_send refuses a scoped Codex target outside the supported macOS combination', async () => {
  const dir = path.join(root, 'unsupported-platform-project');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  const result = await sendToCodex(scoped.cid, 'must not send', dir);
  expect(result.isError).toBe(true);
  expect(wire.sent).toEqual([]);
});

it('blocks a channel route switch before entering channel delivery', async () => {
  const dir = path.join(root, 'route-switch-channel');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  const channelEntry = { node_kind: 'channel_bridge', identity: { agent_id: 'flip-peer' } };
  let registryReads = 0;
  wire.handle.registry.list = () => {
    registryReads += 1;
    return registryReads === 1 ? [channelEntry] : [];
  };
  const { createP3394Tools } = await import('../../../../src/main/model/core-agent/p3394-tools');
  const tool = createP3394Tools({ userId: uid, cid: scoped.cid, turnId: 'q6-turn' })
    .find(candidate => candidate.name === 'p3394_send')!;
  const result = await tool.execute({ peer: 'flip-peer', message: 'must not leave' }, { state: {}, workingDir: dir });
  expect(result.isError).toBe(true);
  expect(result.content).toContain('E_P3394_BINDING_UNAVAILABLE');
  expect(result.content).toContain('Peer changed before sending.');
  expect(result.content).not.toContain('p3394_channel_bridge_changed');
  expect(wire.channelDeliveries).toBe(0);
  expect(wire.sent).toEqual([]);
});

it('blocks a hub route switch in the pre-send authorization callback', async () => {
  const dir = path.join(root, 'route-switch-hub');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  wire.beforeAuthorize = () => {
    wire.channelRoute = true;
  };
  const { createP3394Tools } = await import('../../../../src/main/model/core-agent/p3394-tools');
  const tool = createP3394Tools({ userId: uid, cid: scoped.cid, turnId: 'q6-turn' })
    .find(candidate => candidate.name === 'p3394_send')!;
  const result = await tool.execute({ peer: 'flip-peer', message: 'must not leave' }, { state: {}, workingDir: dir });
  expect(result.isError).toBe(true);
  expect(result.content).toContain('E_P3394_BINDING_UNAVAILABLE');
  expect(result.content).toContain('Peer changed before sending.');
  expect(result.content).not.toContain('p3394_channel_bridge_changed');
  expect(wire.channelDeliveries).toBe(0);
  expect(wire.sent).toEqual([]);
});

itDarwin('runtime host Codex scope is not authorized by a bare peer id without space membership', async () => {
  const dir = path.join(root, 'host-no-membership');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir, []);
  installGateway(dir);
  wire.binding = {
    uid, cid: scoped.cid, actorId: 'commander',
    turnId: 'q6-host-turn', executionId: 'q6-host-execution',
  };
  wire.lockKey = path.join(root, 'host-no-membership.lock');
  const { runP3394HostTool } = await import('../../../../src/main/features/cogseed_backend/p3394-host-adapter');
  const result = await runP3394HostTool({ peer: 'codex', message: 'must not send' }, {
    userId: uid, sourceKey: 'q6-fixture-source', requestId: 'q6-request',
    runtimeSessionId: 'q6-runtime-session', callId: 'q6-call', workingDir: dir, allowedRoots: [dir],
  });
  expect(result.isError).toBe(true);
  expect(wire.sent).toEqual([]);
});

itDarwin('runtime host Codex scope is not authorized by the peer name when the local runtime is not Codex', async () => {
  const dir = path.join(root, 'host-wrong-runtime');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir, ['codex'], { kind: 'p3394-gateway', cli: 'claude' });
  installGateway(dir);
  wire.binding = {
    uid, cid: scoped.cid, actorId: 'commander',
    turnId: 'q6-host-turn', executionId: 'q6-host-execution',
  };
  wire.lockKey = path.join(root, 'host-wrong-runtime.lock');
  const { runP3394HostTool } = await import('../../../../src/main/features/cogseed_backend/p3394-host-adapter');
  const result = await runP3394HostTool({ peer: 'codex', message: 'must not send' }, {
    userId: uid, sourceKey: 'q6-fixture-source', requestId: 'q6-request',
    runtimeSessionId: 'q6-runtime-session', callId: 'q6-call', workingDir: dir, allowedRoots: [dir],
  });
  expect(result.isError).toBe(true);
  expect(wire.sent).toEqual([]);
});

itDarwin('runtime host p3394_send to Codex uses the scoped directory and grant generation', async () => {
  const dir = path.join(root, 'runtime-host-project');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  wire.binding = {
    uid, cid: scoped.cid, actorId: 'commander',
    turnId: 'q6-host-turn', executionId: 'q6-host-execution',
  };
  wire.lockKey = path.join(root, 'host-call.lock');
  const { runP3394HostTool } = await import('../../../../src/main/features/cogseed_backend/p3394-host-adapter');
  const result = await runP3394HostTool({ peer: 'codex', message: 'runtime scoped message' }, {
    userId: uid, sourceKey: 'q6-fixture-source', requestId: 'q6-request',
    runtimeSessionId: 'q6-runtime-session', callId: 'q6-call', workingDir: dir, allowedRoots: [dir],
  });
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({ status: 'ok', peer: 'codex', reply: 'synthetic reply' });
  expect(wire.sent).toHaveLength(1);
  const envelope = wire.sent[0].envelope;
  expect(envelope.extensions).toMatchObject({ codex_workspace: true, working_dir: dir });
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  const scope = await captureP3394WorkspaceScope(uid, scoped.cid, { workingDir: dir, agentId: 'codex' });
  expect(scope).toBeDefined();
  expect(sessionFor(scope!.key, 'codex')).toBe(envelope.session_id);
});

it('p3394_send rotates a legacy main-assistant scope after re-invitation and refuses a late reply', async () => {
  const dir = path.join(root, 'legacy-main-assistant');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  const { readConversationSourceSync } = await import('../../../../src/main/features/chats');
  const ownerId = readConversationSourceSync(uid, scoped.cid)?.personal_bot_agent_id;
  if (!ownerId) throw new Error('assistant fixture failed');
  const { removeSpaceResource, addSpaceResource } = await import('../../../../src/main/features/spaces');
  const { createP3394Tools } = await import('../../../../src/main/model/core-agent/p3394-tools');
  const send = async (message: string) => {
    const tool = createP3394Tools({ userId: uid, cid: scoped.cid, turnId: 'q6-legacy' })
      .find(candidate => candidate.name === 'p3394_send');
    if (!tool) throw new Error('p3394_send fixture unavailable');
    return tool.execute({ peer: 'flip-peer', message }, { state: {}, workingDir: dir });
  };

  expect((await send('legacy main assistant')).isError).not.toBe(true);
  expect(wire.sent).toHaveLength(1);
  const oldSession = wire.sent[0].envelope.session_id;
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const before = await captureP3394WorkspaceScope(uid, scoped.cid);
  expect(before).toBeDefined();
  const oldKey = JSON.stringify(['bot-workspace', uid, ownerId, scoped.spaceId]);
  expect(before!.key).not.toBe(oldKey);
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  expect(oldSession).toBe(sessionFor(before!.key, 'flip-peer'));
  expect(oldSession).not.toBe(sessionFor(oldKey, 'flip-peer'));

  expect((await removeSpaceResource(uid, scoped.spaceId, 'agent', ownerId)).ok).toBe(true);
  expect((await addSpaceResource(uid, scoped.spaceId, 'agent', ownerId)).ok).toBe(true);
  expect((await send('re-invited main assistant')).isError).not.toBe(true);
  expect(wire.sent).toHaveLength(2);
  expect(wire.sent[1].envelope.session_id).not.toBe(oldSession);

  wire.beforeReply = async () => {
    expect((await removeSpaceResource(uid, scoped.spaceId, 'agent', ownerId)).ok).toBe(true);
  };
  const late = await send('revoke while waiting');
  expect(late.isError).toBe(true);
  expect(late.content).not.toContain('synthetic reply');
  wire.beforeReply = null;
  const sentBeforeRevoked = wire.sent.length;
  const revoked = await send('after revocation');
  expect(revoked.isError).toBe(true);
  expect(wire.sent).toHaveLength(sentBeforeRevoked);
});

it('runtime host uses the legacy main-assistant scope token and rotates after re-invitation', async () => {
  const dir = path.join(root, 'runtime-legacy-main');
  fs.mkdirSync(dir);
  const scoped = await scopedConversation(dir);
  installGateway(dir);
  wire.binding = {
    uid, cid: scoped.cid, actorId: 'commander',
    turnId: 'q6-host-turn', executionId: 'q6-host-execution',
  };
  wire.lockKey = path.join(root, 'host-legacy-main.lock');
  const { runP3394HostTool } = await import('../../../../src/main/features/cogseed_backend/p3394-host-adapter');
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { readConversationSourceSync } = await import('../../../../src/main/features/chats');
  const { removeSpaceResource, addSpaceResource } = await import('../../../../src/main/features/spaces');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  const ownerId = readConversationSourceSync(uid, scoped.cid)?.personal_bot_agent_id;
  if (!ownerId) throw new Error('assistant fixture failed');
  const context = {
    userId: uid, sourceKey: 'q6-fixture-source', requestId: 'q6-request',
    runtimeSessionId: 'q6-runtime-session', callId: 'q6-call', workingDir: dir, allowedRoots: [dir],
  };

  const first = await runP3394HostTool({ peer: 'flip-peer', message: 'runtime legacy main' }, context);
  expect(first.isError).not.toBe(true);
  expect(wire.sent).toHaveLength(1);
  const oldSession = wire.sent[0].envelope.session_id;
  const before = await captureP3394WorkspaceScope(uid, scoped.cid);
  expect(before).toBeDefined();
  expect(oldSession).toBe(sessionFor(before!.key, 'flip-peer'));
  expect(before!.key).not.toBe(JSON.stringify(['bot-workspace', uid, ownerId, scoped.spaceId]));

  expect((await removeSpaceResource(uid, scoped.spaceId, 'agent', ownerId)).ok).toBe(true);
  expect((await addSpaceResource(uid, scoped.spaceId, 'agent', ownerId)).ok).toBe(true);
  // A new Runtime execution (new turn/execution binding) after the re-invite.
  wire.binding = { ...wire.binding, turnId: 'q6-host-turn-2', executionId: 'q6-host-execution-2' };
  wire.hostRecord = null;
  const second = await runP3394HostTool({ peer: 'flip-peer', message: 'runtime after re-invite' }, context);
  expect(second.isError).not.toBe(true);
  expect(wire.sent).toHaveLength(2);
  expect(wire.sent[1].envelope.session_id).not.toBe(oldSession);
  const after = await captureP3394WorkspaceScope(uid, scoped.cid);
  expect(after).toBeDefined();
  expect(wire.sent[1].envelope.session_id).toBe(sessionFor(after!.key, 'flip-peer'));
});
