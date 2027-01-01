import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Only the P3394 transport is replaced by an in-memory double. Workspace,
// membership, grant, session and outbox reads stay on the production path.
const wire = vi.hoisted(() => ({
  sent: [] as Array<{ peer: string; envelope: any; options: any }>,
  peers: [] as any[],
  gateways: [] as any[],
  handle: null as any,
  hub: null as any,
}));

vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/app-wiring')>();
  return {
    ...actual,
    getP3394BridgeInfo: () => null,
    getP3394BridgeHandle: () => wire.handle,
    getP3394OutboundHub: () => wire.hub,
    listP3394Peers: () => wire.peers,
  };
});

vi.mock('../../../../src/main/features/p3394_bridge/external-gateways', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/external-gateways')>();
  return { ...actual, listExternalGateways: () => wire.gateways,
    startExternalGateway: () => { throw new Error('unexpected gateway start'); } };
});

vi.mock('../../../../src/main/features/local_agents/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/local_agents/registry')>();
  return { ...actual, detectOne: () => { throw new Error('unexpected CLI lookup'); } };
});

let root: string;
const uid = 'workspace-scope-owner';
const itDarwin = it.runIf(process.platform === 'darwin');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-workspace-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.resetModules();
  wire.sent.length = 0;
  wire.peers = [];
  wire.gateways = [];
  wire.handle = null;
  wire.hub = null;
  (await import('../../../../src/main/features/users')).activateUser(uid);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('shares context across conversations only for the same BOT, workspace and peer', async () => {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace } = await import('../../../../src/main/features/spaces');
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  const botA = await createPersonalAssistantForUser(uid, { name: 'Assistant A' });
  const botB = await createPersonalAssistantForUser(uid, { name: 'Assistant B' });
  const first = await createSpace(uid, { name: 'First', extra_agents: [botA.agent_id, botB.agent_id] });
  const second = await createSpace(uid, { name: 'Second', extra_agents: [botA.agent_id] });
  if (!first.ok || !second.ok) throw new Error('workspace fixture failed');
  const firstSpace = first.space.space_id;
  const secondSpace = second.space.space_id;
  const session = async (agentId: string, spaceId?: string, peer = 'peer-A') => {
    const record = await createConversation(uid, { agentId, personalBotAgentId: agentId,
      ...(spaceId ? { spaceId } : { personalBotDefaultScope: true }) });
    const scope = await captureP3394WorkspaceScope(uid, record.conversation_id);
    expect(scope).toBeDefined();
    return { cid: record.conversation_id, id: sessionFor(scope!.key, peer) };
  };
  const a = await session(botA.agent_id, firstSpace);
  const aAgain = await session(botA.agent_id, firstSpace);
  const b = await session(botB.agent_id, firstSpace);
  const otherSpace = await session(botA.agent_id, secondSpace);
  const otherPeer = await session(botA.agent_id, firstSpace, 'peer-B');
  const defaultSpace = await session(botA.agent_id);
  expect(aAgain.cid).not.toBe(a.cid);
  expect(aAgain.id).toBe(a.id);
  expect((await session(botA.agent_id)).id).toBe(defaultSpace.id);
  expect(new Set([a.id, b.id, otherSpace.id, otherPeer.id, defaultSpace.id]).size).toBe(5);
  const legacy = await createConversation(uid, { agentId: botA.agent_id, personalBotAgentId: botA.agent_id });
  expect(await captureP3394WorkspaceScope(uid, legacy.conversation_id)).toBeUndefined();
});

it('rejects a different Codex directory and invalidates the original selection after a switch', async () => {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { agent_id } = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: agent_id, personalBotAgentId: agent_id, personalBotDefaultScope: true,
  });
  const workingDir = await getConversationWorkspacePath(uid, cid);
  await expect(captureP3394WorkspaceScope(uid, cid, { workingDir: path.dirname(workingDir) }))
    .rejects.toThrow('p3394_codex_workspace_mismatch');
  const scope = await captureP3394WorkspaceScope(uid, cid, { workingDir });
  expect(scope?.codexThreadName).toBe('Owner · 默认空间');
  expect(() => scope!.assertCurrent()).not.toThrow();
  expect(() => scope!.assertGateway!()).toThrow('p3394_codex_gateway_changed');
  await setCodingProjectDir(uid, cid, root, { explicit: true });
  expect(() => scope!.assertCurrent()).toThrow();
});

async function seedCodexAgent(id = 'codex') {
  const paths = await import('../../../../src/main/paths');
  const dir = paths.agentDir(uid, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: id, name: 'Codex', description: 'Synthetic external collaborator', workflow: '',
    runtime: { kind: 'p3394-gateway', cli: 'codex' },
    created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
  }));
}

async function createScopedPersonalConversation() {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace } = await import('../../../../src/main/features/spaces');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Scoped space', extra_agents: [owner.agent_id, 'codex'] });
  if (!created.ok) throw new Error('space fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, spaceId: created.space.space_id,
  });
  return { owner, spaceId: created.space.space_id, cid };
}

it('keeps a grant-less legacy membership stable on repeated add and rotates after a real remove and add', async () => {
  await seedCodexAgent();
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createSpace, addSpaceResource, removeSpaceResource, getSpace } =
    await import('../../../../src/main/features/spaces');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Legacy grants', extra_agents: [owner.agent_id, 'codex'] });
  if (!created.ok) throw new Error('space fixture failed');
  const spaceId = created.space.space_id;
  // createSpace stores no generation for its initial members. That historical
  // state must stay stable (not be silently rewritten) while the member is valid.
  expect((await getSpace(uid, spaceId))?.agent_grant_ids).toBeUndefined();
  expect((await addSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  expect((await getSpace(uid, spaceId))?.agent_grant_ids).toBeUndefined();
  expect((await removeSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  expect((await addSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  const grant = (await getSpace(uid, spaceId))?.agent_grant_ids?.['codex'];
  expect(grant).toBeTruthy();
  expect((await addSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  expect((await getSpace(uid, spaceId))?.agent_grant_ids?.['codex']).toBe(grant);
});

it('gives a single update that removes and re-adds the same member a new grant generation', async () => {
  await seedCodexAgent();
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createSpace, addSpaceResource, removeSpaceResource, updateSpace, getSpace } =
    await import('../../../../src/main/features/spaces');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'One update', extra_agents: [owner.agent_id, 'codex'] });
  if (!created.ok) throw new Error('space fixture failed');
  const spaceId = created.space.space_id;
  await removeSpaceResource(uid, spaceId, 'agent', 'codex');
  await addSpaceResource(uid, spaceId, 'agent', 'codex');
  const grant = (await getSpace(uid, spaceId))?.agent_grant_ids?.['codex'];
  expect(grant).toBeTruthy();
  const updated = await updateSpace(uid, spaceId, { agentChanges: { remove: ['codex'], add: ['codex'] } });
  expect(updated.ok).toBe(true);
  expect((await getSpace(uid, spaceId))?.agent_grant_ids?.['codex']).not.toBe(grant);
});

it('does not carry a default-space Codex thread across a directory change', async () => {
  await seedCodexAgent();
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, personalBotDefaultScope: true,
  });
  const firstDir = await getConversationWorkspacePath(uid, cid);
  const first = await captureP3394WorkspaceScope(uid, cid, { workingDir: firstDir, agentId: 'codex' });
  expect(first).toBeDefined();
  const nextDir = fs.mkdtempSync(path.join(root, 'moved-default-'));
  await setCodingProjectDir(uid, cid, nextDir, { explicit: true });
  const movedDir = await getConversationWorkspacePath(uid, cid);
  const second = await captureP3394WorkspaceScope(uid, cid, { workingDir: movedDir, agentId: 'codex' });
  expect(second).toBeDefined();
  expect(second!.key).not.toBe(first!.key);
});

itDarwin('does not reuse a Codex thread after the same workspace path is re-created', async () => {
  await seedCodexAgent();
  const { cid } = await createScopedPersonalConversation();
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const dir = fs.mkdtempSync(path.join(root, 'rebuilt-space-'));
  await setCodingProjectDir(uid, cid, dir, { explicit: true });
  const workingDir = await getConversationWorkspacePath(uid, cid);
  const before = await captureP3394WorkspaceScope(uid, cid, { workingDir, agentId: 'codex' });
  expect(before).toBeDefined();
  // Rename instead of delete so the path is reused with a provably new inode.
  const aside = workingDir + '-previous';
  fs.renameSync(workingDir, aside);
  fs.mkdirSync(workingDir);
  try {
    const after = await captureP3394WorkspaceScope(uid, cid, { workingDir, agentId: 'codex' });
    expect(after).toBeDefined();
    expect(after!.key).not.toBe(before!.key);
  } finally {
    fs.rmSync(aside, { recursive: true, force: true });
  }
});

itDarwin.each([false, true])('checks a failed host envelope against its current grant (regranted=%s)', async regrant => {
  await seedCodexAgent();
  const { createSpace, removeSpaceResource, addSpaceResource } =
    await import('../../../../src/main/features/spaces');
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { buildP3394OutboundEnvelope } =
    await import('../../../../src/main/features/cogseed_backend/p3394-host-adapter');
  const { outboxRecordSubmitted, outboxMarkFailed, outboxFindHostExecution } =
    await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
  const { runP3394GatewayTurn } = await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn');
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');

  const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Host outbox space', extra_agents: [owner.agent_id, 'codex'] });
  if (!created.ok) throw new Error('space fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, spaceId: created.space.space_id,
  });
  const workingDir = fs.mkdtempSync(path.join(root, 'host-outbox-'));
  await setCodingProjectDir(uid, cid, workingDir, { explicit: true });
  const scope = await captureP3394WorkspaceScope(uid, cid, { workingDir, agentId: 'codex' });
  expect(scope).toBeDefined();

  const binding = { uid, cid, actorId: 'codex', turnId: 'turn-old', executionId: 'exec-old' };
  const oldEnvelope = buildP3394OutboundEnvelope('codex', 'old task', 'old-host-call', {
    scopeKey: scope!.key, codexWorkspace: true, codexThreadName: scope!.codexThreadName, workingDir,
  });
  outboxRecordSubmitted(oldEnvelope, 'codex', binding);
  outboxMarkFailed(oldEnvelope.message_id, 'fixture pre-send failure');

  wire.gateways = [{
    cli: 'codex', agent_id: 'codex', alias: 'Codex', bin: '/synthetic/codex', port: 9461, pid: 4242,
    running: true, workspace_root: workingDir, started_at: '2026-12-22T00:00:00.000Z',
  }];
  wire.peers = [{ agent_id: 'codex', endpoints: ['http://127.0.0.1:9461'], gateway_pid: 4242 }];
  wire.handle = { ownerUserId: uid, assertCurrentAccount: () => {}, bindSessionCid: async () => {} };
  wire.hub = {
    findHostExecution: outboxFindHostExecution,
    tryReservePeerWorkspaceChange: () => null,
    waitForSessionFree: async () => true,
    sendAndWait: vi.fn(async (peer: string, envelope: any, _stream: any, options: any) => {
      outboxRecordSubmitted(envelope, peer, options?.hostBinding);
      const afterSend = await options?.authorizeBeforeSend?.();
      if (typeof afterSend === 'function') afterSend();
      wire.sent.push({ peer, envelope, options });
      return { text: 'synthetic reply' };
    }),
  };

  if (regrant) {
    expect((await removeSpaceResource(uid, created.space.space_id, 'agent', 'codex')).ok).toBe(true);
    expect((await addSpaceResource(uid, created.space.space_id, 'agent', 'codex')).ok).toBe(true);
    const next = await captureP3394WorkspaceScope(uid, cid, { workingDir, agentId: 'codex' });
    expect(next).toBeDefined();
    expect(next!.key).not.toBe(scope!.key);
  }
  const result = await runP3394GatewayTurn({
    uid, cid, agent: { agent_id: 'codex' }, cli: 'codex', prompt: 'old task', workingDir,
    turnId: binding.turnId, executionId: binding.executionId,
  });
  if (regrant) {
    expect(wire.sent).toHaveLength(0);
    expect(result).toMatchObject({ text: '', deliveryPhase: 'pre_send', failureCode: 'p3394_workspace_scope_changed' });
    expect((await import('../../../../src/main/features/p3394_bridge/session-store')).listSessions(
      (await captureP3394WorkspaceScope(uid, cid, { workingDir, agentId: 'codex' }))!.key)).toEqual([]);
  } else {
    expect(result).toMatchObject({ text: 'synthetic reply' });
    expect(wire.sent.map(s => s.envelope)).toEqual([oldEnvelope]);
  }
});

it('uses a distinct token for a legacy main-assistant grant and rotates on re-invitation', async () => {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace, removeSpaceResource, addSpaceResource, getSpace } =
    await import('../../../../src/main/features/spaces');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');

  const owner = await createPersonalAssistantForUser(uid, { name: 'Legacy owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Legacy assistant space', extra_agents: [owner.agent_id] });
  if (!created.ok) throw new Error('space fixture failed');
  const spaceId = created.space.space_id;
  expect((await getSpace(uid, spaceId))?.agent_grant_ids).toBeUndefined();
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, spaceId,
  });

  const scope = await captureP3394WorkspaceScope(uid, cid);
  if (!scope) throw new Error('scope fixture failed');
  // The pre-generation identity was ['bot-workspace', uid, assistantId,
  // spaceId]. Its missing grant was null, so every historical re-invitation
  // reused that key. The unproven token must not match it.
  const oldKey = JSON.stringify(['bot-workspace', uid, owner.agent_id, spaceId]);
  expect(scope.key).not.toBe(oldKey);
  expect(sessionFor(scope.key, 'hermes')).not.toBe(sessionFor(oldKey, 'hermes'));

  // The legacy main assistant stays admitted with a fresh, stable context.
  expect((await captureP3394WorkspaceScope(uid, cid))?.key).toBe(scope.key);

  // Revocation closes the scope; a later re-invitation has a new generation.
  expect((await removeSpaceResource(uid, spaceId, 'agent', owner.agent_id)).ok).toBe(true);
  await expect(captureP3394WorkspaceScope(uid, cid)).rejects.toThrow();
  expect((await addSpaceResource(uid, spaceId, 'agent', owner.agent_id)).ok).toBe(true);
  expect((await getSpace(uid, spaceId))?.agent_grant_ids?.[owner.agent_id]).toBeTruthy();
  const reinvited = await captureP3394WorkspaceScope(uid, cid);
  expect(reinvited?.key).not.toBe(scope.key);
  expect(sessionFor(reinvited!.key, 'hermes')).not.toBe(sessionFor(scope.key, 'hermes'));
});

it('keys a legacy Codex collaborator by an unproven generation instead of null', async () => {
  await seedCodexAgent();
  const { cid, spaceId } = await createScopedPersonalConversation();
  const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  const dir = fs.mkdtempSync(path.join(root, 'legacy-codex-'));
  await setCodingProjectDir(uid, cid, dir, { explicit: true });
  const workingDir = await getConversationWorkspacePath(uid, cid);
  const codex = { workingDir, agentId: 'codex' };

  const first = await captureP3394WorkspaceScope(uid, cid, codex);
  if (!first) throw new Error('scope fixture failed');
  const parts = JSON.parse(first.key) as unknown[];
  expect(parts).toHaveLength(8);
  expect(parts.slice(-2)).not.toEqual([null, null]);
  expect(first.key).not.toBe(JSON.stringify([...parts.slice(0, -2), null, null]));
  expect(first.key).toContain('legacy-grant-generation');
  expect((await captureP3394WorkspaceScope(uid, cid, codex))?.key).toBe(first.key);

  const { removeSpaceResource, addSpaceResource } = await import('../../../../src/main/features/spaces');
  expect((await removeSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  await expect(captureP3394WorkspaceScope(uid, cid, codex)).rejects.toThrow();
  expect((await addSpaceResource(uid, spaceId, 'agent', 'codex')).ok).toBe(true);
  const after = await captureP3394WorkspaceScope(uid, cid, codex);
  expect(after?.key).not.toBe(first.key);
  expect(sessionFor(after!.key, 'codex')).not.toBe(sessionFor(first.key, 'codex'));
  const afterParts = JSON.parse(after!.key) as unknown[];
  expect(afterParts[afterParts.length - 1]).not.toEqual(['legacy-grant-generation', 'unproven']);
});

it('keeps a legacy restricted-space scope bound to the owning account', async () => {
  const users = await import('../../../../src/main/features/users');
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace } = await import('../../../../src/main/features/spaces');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');

  const owner = await createPersonalAssistantForUser(uid, { name: 'Account owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const created = await createSpace(uid, { name: 'Account legacy space', extra_agents: [owner.agent_id] });
  if (!created.ok) throw new Error('space fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, spaceId: created.space.space_id,
  });
  const first = await captureP3394WorkspaceScope(uid, cid);
  if (!first) throw new Error('scope fixture failed');

  const otherUid = uid + '-other';
  await users.activateUser(otherUid);
  try {
    // A conversation id is not account authority.
    expect(await captureP3394WorkspaceScope(otherUid, cid)).toBeUndefined();
    const otherOwner = await createPersonalAssistantForUser(otherUid, { name: 'Other account owner' });
    if (!otherOwner) throw new Error('assistant fixture failed');
    const other = await createSpace(otherUid, { name: 'Other legacy space', extra_agents: [otherOwner.agent_id] });
    if (!other.ok) throw new Error('space fixture failed');
    const { conversation_id: otherCid } = await createConversation(otherUid, {
      agentId: otherOwner.agent_id, personalBotAgentId: otherOwner.agent_id, spaceId: other.space.space_id,
    });
    const otherScope = await captureP3394WorkspaceScope(otherUid, otherCid);
    expect(otherScope).toBeDefined();
    expect(otherScope!.key).not.toBe(first.key);
    expect(JSON.parse(otherScope!.key)).toContain(otherUid);
    expect(JSON.parse(otherScope!.key)).not.toContain(uid);
  } finally {
    await users.activateUser(uid);
  }
});

it('leaves the default-space scope identity free of membership grants', async () => {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { captureP3394WorkspaceScope } =
    await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const owner = await createPersonalAssistantForUser(uid, { name: 'Default owner' });
  if (!owner) throw new Error('assistant fixture failed');
  const { conversation_id: cid } = await createConversation(uid, {
    agentId: owner.agent_id, personalBotAgentId: owner.agent_id, personalBotDefaultScope: true,
  });
  const scope = await captureP3394WorkspaceScope(uid, cid);
  expect(scope?.key).toBe(JSON.stringify(['bot-workspace', uid, owner.agent_id, null]));
});
