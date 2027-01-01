/**
 * W07 external-group scope.
 *
 * Real production path: account/agent definition → group/space membership →
 * conversation workspace → P3394 session store → gateway-turn admission.
 * The peer registry and launch consent are synthetic. The loopback case uses
 * the production hub and HTTP channel against an isolated fake Codex peer.
 * Other cases use a recording hub with the production authorization barrier.
 * No provider, CLI binary or user conversation is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import type { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';

const wire = vi.hoisted(() => {
  const state = {
    sent: [] as Array<{ peer: string; envelope: any; options: any }>,
    bindings: [] as Array<{ sessionId: string; cid: string }>,
    peers: [] as any[],
    gateways: [] as any[],
    loopback: undefined as P3394OutboundHub | undefined,
    reply: 'synthetic P3394 reply',
  };
  const hub = {
    sendAndWait: vi.fn(async (peer: string, envelope: any, _onStream: any, options: any) => {
      // The real hub calls the host's authorization barrier before wire send.
      const afterSend = await options?.authorizeBeforeSend?.();
      if (typeof afterSend === 'function') afterSend();
      state.sent.push({ peer, envelope, options });
      return { text: state.reply };
    }),
    findHostExecution: vi.fn(() => undefined),
    waitForSessionFree: vi.fn(async () => true),
    tryReservePeerWorkspaceChange: vi.fn(() => null),
  };
  const handle = {
    ownerUserId: '',
    assertCurrentAccount: () => {},
    bindSessionCid: async (sessionId: string, cid: string) => {
      state.bindings.push({ sessionId, cid });
    },
  };
  return { state, hub, handle };
});

vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/app-wiring')>();
  return {
    ...actual,
    getP3394BridgeInfo: () => null,
    getP3394BridgeHandle: () => wire.handle,
    getP3394OutboundHub: () => wire.state.loopback ?? wire.hub,
    listP3394Peers: () => wire.state.peers,
  };
});

vi.mock('../../../../src/main/features/local_agents/launch_confirm', () => ({
  requestLaunchConfirm: async () => true,
}));

vi.mock('../../../../src/main/features/p3394_bridge/external-gateways', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/p3394_bridge/external-gateways')>();
  return {
    ...actual,
    listExternalGateways: () => wire.state.gateways,
    startExternalGateway: () => { throw new Error('unexpected gateway launch'); },
  };
});

vi.mock('../../../../src/main/features/local_agents/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/local_agents/registry')>();
  return { ...actual, detectOne: () => { throw new Error('unexpected CLI detection'); } };
});

let root = '';
let uid = '';
let codexId = '';
const codexGateway = {
  cli: 'codex', agent_id: 'codex', alias: 'Codex', bin: '/synthetic/codex',
  port: 9400, pid: 4242, started_at: '2026-12-22T00:00:00.000Z', running: true,
};

async function seedAgent(id: string, name: string, cli = 'codex') {
  const paths = await import('../../../../src/main/paths');
  const dir = paths.agentDir(uid, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: id, name, description: 'Synthetic external collaborator', workflow: '',
    runtime: { kind: 'p3394-gateway', cli }, created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
  }));
}

async function makeGroup(title: string, requestId: string, parentCid?: string) {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  return createGroup(uid, {
    title, requestId,
    memberAgentIds: parentCid ? [] : [codexId],
    ...(parentCid ? { parentCid } : {}),
  });
}

async function runGatewayTurn(cid: string, prompt: string, extra: Record<string, unknown> = {}) {
  const { runP3394GatewayTurn } = await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn');
  const result = await runP3394GatewayTurn({
    uid, cid, agent: { agent_id: codexId, name: 'Codex' }, cli: 'codex', prompt, ...extra,
  });
  expect(result.error, result.error).toBeUndefined();
  expect(result.text).toBe(wire.state.reply);
  return wire.state.sent[wire.state.sent.length - 1]!;
}

async function selectGroupDirectory(cid: string) {
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const workingDir = await getConversationWorkspacePath(uid, cid);
  fs.mkdirSync(workingDir, { recursive: true });
  wire.state.gateways = [{ ...wire.state.gateways[0], workspace_root: workingDir }];
  return workingDir;
}

async function startLoopback() {
  const { P3394OutboundHub } = await import('../../../../src/main/features/p3394_bridge/outbound-hub');
  const { captureSessionAccountGuard } = await import('../../../../src/main/model/core-agent/session-store');
  const manifest = {
    identity: { agent_id: 'codex', display_name: 'Codex' },
    capability_profile: {
      agent_id: 'codex', runtime_kind: 'cogseed-native', capabilities: ['handle_message'],
      supported_performatives: ['request', 'response', 'cancel'],
    },
  };
  const frames: P3394Envelope[] = [];
  const token = randomUUID();
  const server = http.createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === 'GET') {
      response.end(JSON.stringify({ ok: true, manifest }));
      return;
    }
    let body = '';
    request.on('data', data => { body += data; });
    request.on('end', () => {
      frames.push(JSON.parse(body).envelope);
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as import('node:net').AddressInfo).port;
  const endpoints = [`http://127.0.0.1:${port}`];
  wire.state.gateways = [{ ...codexGateway, port }];
  wire.state.peers = [{ agent_id: 'codex', endpoints, gateway_pid: codexGateway.pid }];
  const hub = new P3394OutboundHub({
    listPeers: () => [{
      identity: manifest.identity, manifest, endpoints, aliases: [], dial_token: token,
      expected_identity: 'codex', updated_at: new Date().toISOString(),
    } as never],
    userId: () => uid, captureAccountGuard: captureSessionAccountGuard, replyTimeoutMs: 10_000,
  });
  wire.state.loopback = hub;
  return {
    hub,
    frames,
    async close() {
      wire.state.loopback = undefined;
      await hub.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function peerReply(request: P3394Envelope, marker: string): P3394Envelope {
  return {
    spec_version: request.spec_version, session_id: request.session_id, task_id: request.task_id,
    message_id: randomUUID(), idempotency_key: randomUUID(), reply_to: request.message_id,
    kind: 'message', performative: 'response', sender: { agent_id: 'codex' }, recipients: [request.sender],
    payload: { parts: [{ type: 'text', text: marker }] },
  };
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-w07-external-scope-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.stubEnv('COGSEED_RUNTIME_VARIANT', 'cogseed');
  vi.stubEnv('COGSEED_P3394_CONVERSATION', '1');
  vi.resetModules();
  wire.state.sent.length = 0;
  wire.state.bindings.length = 0;
  wire.state.peers = [{ agent_id: 'codex', endpoints: ['http://127.0.0.1:9400'], gateway_pid: 4242 }];
  wire.state.gateways = [];
  wire.hub.sendAndWait.mockClear();
  uid = 'w07-owner';
  codexId = 'w07-codex';
  (await import('../../../../src/main/features/users')).activateUser(uid);
  wire.handle.ownerUserId = uid;
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('W07 external scope resolution', () => {
  it.skipIf(process.platform !== 'darwin')('keeps topic files and replies isolated on the HTTP channel and rejects a stale result after revocation', async () => {
    await import('../../../../src/main/features/group_chat');
    const { sha256Hex } = await import('../../../../src/main/features/p3394_bridge/peer-output-parts');
    const { isPublishedOutputSnapshot } = await import('../../../../src/main/features/cogseed_backend/published-output-snapshots');
    const { removeSpaceResource } = await import('../../../../src/main/features/spaces');
    await seedAgent(codexId, 'Codex');
    const { hub, frames, close } = await startLoopback();
    try {
      const a = await makeGroup('A', 'a');
      const b = await makeGroup('B', 'b');
      const one = await makeGroup('Topic one', 'one', a.conversation_id);
      const two = await makeGroup('Topic two', 'two', a.conversation_id);
      const { runP3394GatewayTurn } = await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn');
      const ordered = [a, b, a, one, two];
      const files: string[] = [];
      const send = (cid: string, workingDir: string, marker: string) =>
        runP3394GatewayTurn({ uid, cid, agent: { agent_id: codexId }, cli: 'codex', prompt: marker, workingDir,
          turnId: `turn-${randomUUID()}`, executionId: `cogseed-exec-${randomUUID()}` });
      for (const [index, row] of ordered.entries()) {
        const cid = row.conversation_id;
        const workingDir = await selectGroupDirectory(cid);
        const marker = `private-marker-${index}`;
        const pending = send(cid, workingDir, marker);
        let ended: string | undefined;
        void pending.then(result => { ended = result.error ?? 'completed'; });
        await vi.waitUntil(() => ended || frames.length > index, { timeout: 5000 });
        expect(ended).toBeUndefined();
        const frame = frames[index];
        expect(frame.payload.parts).toEqual([{ type: 'text', text: marker }]);
        expect(frame.extensions?.working_dir).toBe(workingDir);
        if (index === 2) {
          expect(frame.session_id).toBe(frames[0].session_id);
          expect(frame.message_id).not.toBe(frames[0].message_id);
          hub.tryResolveReply(peerReply(frames[0], 'late-old-result'));
          expect(hub.isSessionBusy(frame.session_id)).toBe(true);
        }
        const response = peerReply(frame, marker);
        response.payload.parts.push({
          type: 'artifact', name: 'result.md', digest: sha256Hex(marker),
          uri: `data:text/markdown;base64,${Buffer.from(marker).toString('base64')}`,
        });
        expect(hub.tryResolveReply(response)).toBe(true);
        const result = await pending;
        expect(result.text, result.error).toBe(marker);
        expect(result.produced).toHaveLength(1);
        const file = result.produced![0];
        files.push(file);
        expect(fs.readFileSync(file, 'utf8')).toBe(marker);
        for (const other of [a, b, one, two]) {
          expect(isPublishedOutputSnapshot(uid, other.conversation_id, file)).toBe(other.conversation_id === cid);
        }
      }
      expect(new Set(frames.map(frame => frame.session_id)).size).toBe(4);
      expect(new Set(files).size).toBe(5);
      const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
      const initial = await selectGroupDirectory(one.conversation_id);
      const changing = send(one.conversation_id, initial, 'pending before change');
      await vi.waitFor(() => expect(frames).toHaveLength(6), { timeout: 5000 });
      const replacement = fs.mkdtempSync(path.join(root, 'replacement-'));
      await setCodingProjectDir(uid, one.conversation_id, replacement, { explicit: true });
      hub.tryResolveReply(peerReply(frames[5], 'superseded'));
      expect(await changing).toMatchObject({ text: '', failureCode: 'p3394_execution_uncertain' });
      expect(await send(one.conversation_id, initial, 'old directory')).toMatchObject({
        text: '', deliveryPhase: 'pre_send', failureCode: 'p3394_workspace_scope_changed',
      });
      const fresh = send(one.conversation_id, await selectGroupDirectory(one.conversation_id), 'new directory');
      await vi.waitFor(() => expect(frames).toHaveLength(7), { timeout: 5000 });
      expect(frames[6].extensions?.working_dir).toBe(replacement);
      expect(frames[6].session_id).not.toBe(frames[5].session_id);
      hub.tryResolveReply(peerReply(frames[6], 'fresh'));
      expect(await fresh).toMatchObject({ text: 'fresh' });
      const workingDir = await selectGroupDirectory(two.conversation_id);
      const pending = send(two.conversation_id, workingDir, 'pending');
      await vi.waitFor(() => expect(frames).toHaveLength(8), { timeout: 5000 });
      await removeSpaceResource(uid, a.space_id!, 'agent', codexId);
      hub.tryResolveReply(peerReply(frames[7], 'revoked reply'));
      expect(await pending).toMatchObject({ text: '', failureCode: 'p3394_execution_uncertain' });
      expect(await send(two.conversation_id, workingDir, 'after revocation')).toMatchObject({
        text: '', deliveryPhase: 'pre_send', failureCode: 'p3394_workspace_scope_changed',
      });
      expect(frames).toHaveLength(8);
    } finally {
      await close();
    }
  }, 30_000);

  it.skipIf(process.platform !== 'darwin')('rejects steering a live gateway turn and sends an attachment in a separate topic run', async () => {
    const api = await import('../../../../src/main/features/group_chat');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
    const { uploadAttachment, resolveAttachmentAbsPath } = await import('../../../../src/main/features/chat_attachments');
    await seedAgent(codexId, 'Codex');
    const { hub, frames, close } = await startLoopback();
    const active: string[] = [];
    try {
      const parent = await makeGroup('Project', 'active');
      const topic = await makeGroup('Separate topic', 'follow-up', parent.conversation_id);
      const cid = parent.conversation_id;
      active.push(cid, topic.conversation_id);
      await selectGroupDirectory(cid);
      const first = await api.send({ userId: uid, cid, text: '原始需求', mention_agent_ids: [codexId] });
      expect(first.ok, first.error).toBe(true);
      await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5000 });
      const runId = first.msg!.run_id!;
      const turnId = (await readRun(uid, cid, runId))!.actors.find(actor => actor.agent_id === codexId)!.dispatched.at(-1)!;
      const steer = { cid, runId, turnId, requestId: randomUUID(), content: '仅补充本月' };
      expect(await bus.steerGroupTurn(uid, steer)).toEqual({ consumed: false });
      await expect(bus.steerGroupTurn(uid, { ...steer, attachments: ['material.txt'] })).rejects.toThrow();
      expect(await bus.steerGroupTurn(uid, { ...steer, cid: topic.conversation_id })).toEqual({ consumed: false });
      const file = 'material.txt';
      expect((await uploadAttachment(uid, topic.conversation_id, file, Buffer.from('topic sample'))).ok).toBe(true);
      expect(resolveAttachmentAbsPath(uid, cid, file).ok).toBe(false);
      expect(resolveAttachmentAbsPath(uid, topic.conversation_id, file).ok).toBe(true);
      expect(frames).toHaveLength(1);
      hub.tryResolveReply(peerReply(frames[0], '原任务已处理'));
      await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 5000 });
      await selectGroupDirectory(topic.conversation_id);
      const second = await api.send({ userId: uid, cid: topic.conversation_id, text: '独立主题',
        attachments: [file], mention_agent_ids: [codexId] });
      expect(second.ok, second.error).toBe(true);
      expect(second.msg?.run_id).not.toBe(runId);
      await vi.waitFor(() => expect(frames).toHaveLength(2), { timeout: 5000 });
      expect(frames[1].session_id).not.toBe(frames[0].session_id);
      expect(JSON.stringify(frames)).not.toContain(steer.content);
      hub.tryResolveReply(peerReply(frames[1], '新主题已处理'));
      await vi.waitFor(() => expect(bus.isQuiescent(uid, topic.conversation_id)).toBe(true), { timeout: 5000 });
      const original = await api.readMessages(uid, cid);
      const next = await api.readMessages(uid, topic.conversation_id);
      expect(original.filter(row => row.from === 'user')).toHaveLength(1);
      expect(original.some(row => row.attachments?.includes(file))).toBe(false);
      expect(original.some(row => row.from === codexId && row.text.includes('原任务已处理'))).toBe(true);
      expect(next.find(row => row.from === 'user')?.attachments).toEqual([file]);
      expect(next.some(row => row.from === codexId && row.text.includes('新主题已处理'))).toBe(true);
    } finally {
      await close();
      for (const cid of active) await api.dropConv(uid, cid);
      await drainMainRuntimeForTest(uid);
    }
  }, 30_000);

  // A space-scoped external collaborator is admitted only for the managed
  // Codex gateway on macOS (see supportsPersonalBotScopedCollaboration). The
  // session/workspace assertions themselves are platform-neutral.
  it.skipIf(process.platform !== 'darwin')('uses separate durable P3394 sessions and workspaces for groups, keeping reuse inside the original group', async () => {
    await seedAgent(codexId, 'Codex');
    // Group membership admission needs a currently admitted managed Codex
    // gateway; no process is launched by this fixture.
    wire.state.gateways = [codexGateway];

    const groupA = await makeGroup('Group A', 'w07-group-a');
    const groupB = await makeGroup('Group B', 'w07-group-b');
    const topicA1 = await makeGroup('Topic A1', 'w07-topic-a1', groupA.conversation_id);
    const topicA2 = await makeGroup('Topic A2', 'w07-topic-a2', groupA.conversation_id);

    const { readConversationSourceSync } = await import('../../../../src/main/features/chats');
    expect(readConversationSourceSync(uid, groupA.conversation_id)?.space_id).toBeTruthy();
    expect(readConversationSourceSync(uid, groupB.conversation_id)?.space_id)
      .not.toBe(readConversationSourceSync(uid, groupA.conversation_id)?.space_id);
    // A topic shares its parent's space but remains its own conversation.
    expect(readConversationSourceSync(uid, topicA1.conversation_id)?.space_id)
      .toBe(readConversationSourceSync(uid, groupA.conversation_id)?.space_id);
    expect(readConversationSourceSync(uid, topicA1.conversation_id)?.group_parent_id)
      .toBe(groupA.conversation_id);

    const send = async (cid: string, prompt: string) =>
      runGatewayTurn(cid, prompt, { workingDir: await selectGroupDirectory(cid) });
    const a1 = await send(groupA.conversation_id, 'A first marker');
    const b = await send(groupB.conversation_id, 'B marker');
    const a2 = await send(groupA.conversation_id, 'A second marker');
    const t1 = await send(topicA1.conversation_id, 'Topic one marker');
    const t2 = await send(topicA2.conversation_id, 'Topic two marker');
    const envelopes = [a1, b, a2, t1, t2].map(item => item.envelope);

    // Same group/peer gets back its original thread; other groups/topics must
    // not share it, even when a topic belongs to the same space as its group.
    expect(envelopes[0].session_id).toBe(envelopes[2].session_id);
    expect(new Set([a1, b, t1, t2].map(item => item.envelope.session_id)).size).toBe(4);
    expect(new Set(envelopes.map(envelope => envelope.message_id)).size).toBe(5);
    // Per-attempt host evidence takes precedence over a mutable session map.
    expect(wire.state.sent.map(item => item.options.replyConversation)).toEqual(
      [groupA, groupB, groupA, topicA1, topicA2].map(row => ({ uid, cid: row.conversation_id })),
    );

    // The real filesystem scope also remains per conversation.
    const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
    const workspaces = await Promise.all([
      getConversationWorkspacePath(uid, groupA.conversation_id),
      getConversationWorkspacePath(uid, groupB.conversation_id),
      getConversationWorkspacePath(uid, topicA1.conversation_id),
      getConversationWorkspacePath(uid, topicA2.conversation_id),
    ]);
    expect(new Set(workspaces.map(dir => path.resolve(dir))).size).toBe(4);

    expect(envelopes.map(row => row.extensions.working_dir)).toEqual([
      workspaces[0], workspaces[1], workspaces[0], workspaces[2], workspaces[3],
    ]);
    // A separate Node process must see the same scoped ids without allocating
    // fresh sessions or trusting a legacy cid-only entry.
    const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
    const keys = await Promise.all([groupA, groupB, topicA1, topicA2].map(async (row, index) => {
      const scope = await captureP3394WorkspaceScope(uid, row.conversation_id, {
        agentId: codexId, workingDir: workspaces[index],
      });
      return scope!.key;
    }));
    const readback = execFileSync(process.execPath, ['--require', 'tsx/cjs', '-e', `
      const { listSessions } = require('./src/main/features/p3394_bridge/session-store.ts');
      const sessions = JSON.parse(process.argv[1]).map(key => listSessions(key).map(row => row.session_id));
      process.stdout.write(JSON.stringify(sessions));
    `, JSON.stringify(keys)], { encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, COGSEED_VARIANT_BASE_DIR: root, COGSEED_RUNTIME_VARIANT: 'cogseed' } });
    expect(JSON.parse(readback)).toEqual([a1, b, t1, t2].map(item => [item.envelope.session_id]));
  }, 20_000);

  it.skipIf(process.platform !== 'darwin')('isolates identical group and topic request ids across accounts, including old unowned sessions', async () => {
    const { activateUser } = await import('../../../../src/main/features/users');
    const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
    const byAccount = async (account: string) => {
      uid = account;
      activateUser(uid);
      wire.handle.ownerUserId = uid;
      wire.state.gateways = [codexGateway];
      await seedAgent(codexId, 'Codex');
      const group = await makeGroup('同名群', 'same-group-id');
      const topic = await makeGroup('同名话题', 'same-topic-id', group.conversation_id);
      const results = [];
      for (const { conversation_id: cid } of [group, topic]) {
        const legacy = sessionFor(cid, 'codex');
        const workingDir = await selectGroupDirectory(cid);
        const { envelope } = await runGatewayTurn(cid, 'account marker', { workingDir });
        expect(envelope.session_id).not.toBe(legacy);
        expect(envelope.session_id).not.toContain(uid);
        expect(sessionFor(cid, 'codex')).toBe(legacy);
        results.push({ cid, session: envelope.session_id, workingDir });
      }
      return results;
    };
    const first = await byAccount('w07-first');
    const second = await byAccount('w07-second');
    expect(second.map(row => row.cid)).toEqual(first.map(row => row.cid));
    expect(new Set([...first, ...second].map(row => row.session)).size).toBe(4);
    expect(new Set([...first, ...second].map(row => row.workingDir)).size).toBe(4);
    expect(await byAccount('w07-first')).toEqual(first);
  }, 20_000);

  it.skipIf(process.platform !== 'darwin')('starts fresh after removing and granting the same space member again', async () => {
    const { addSpaceResource, removeSpaceResource } = await import('../../../../src/main/features/spaces');
    await seedAgent(codexId, 'Codex');
    wire.state.gateways = [codexGateway];
    const group = await makeGroup('Regrant', 'regrant');
    const cid = group.conversation_id;
    const workingDir = await selectGroupDirectory(cid);
    const first = await runGatewayTurn(cid, 'before removal', { workingDir });
    expect((await removeSpaceResource(uid, group.space_id!, 'agent', codexId)).ok).toBe(true);
    expect((await addSpaceResource(uid, group.space_id!, 'agent', codexId)).ok).toBe(true);
    const next = await runGatewayTurn(cid, 'after regrant', { workingDir });
    expect(next.envelope.session_id).not.toBe(first.envelope.session_id);
    expect((await addSpaceResource(uid, group.space_id!, 'agent', codexId)).ok).toBe(true);
    const repeated = await runGatewayTurn(cid, 'same grant', { workingDir });
    expect(repeated.envelope.session_id).toBe(next.envelope.session_id);
    fs.writeFileSync(path.join(workingDir, 'marker.txt'), 'v2');
    const edited = await runGatewayTurn(cid, 'directory contents changed', { workingDir });
    expect(edited.envelope.session_id).toBe(next.envelope.session_id);
    fs.renameSync(workingDir, workingDir + '-previous');
    fs.mkdirSync(workingDir);
    const rebuilt = await runGatewayTurn(cid, 'directory replaced', { workingDir });
    expect(rebuilt.envelope.session_id).not.toBe(next.envelope.session_id);
  });

  it('does not reuse another account evidence when the same assistant and space names are used', async () => {
    const accounts = [
      { id: 'w07-account-a', name: '同名助手' },
      { id: 'w07-account-b', name: '同名助手' },
    ];
    const built: Array<{ account: string; key: string; cid: string; workspace: string; scope: any }> = [];
    const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
    const { createSpace } = await import('../../../../src/main/features/spaces');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
    const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');

    for (const account of accounts) {
      const users = await import('../../../../src/main/features/users');
      users.activateUser(account.id);
      const assistant = await createPersonalAssistantForUser(account.id, { name: account.name });
      if (!assistant) throw new Error('assistant fixture failed');
      const space = await createSpace(account.id, { name: '同名空间', extra_agents: [assistant.agent_id] });
      if (!space.ok) throw new Error('space fixture failed');
      const conversation = await createConversation(account.id, {
        agentId: assistant.agent_id,
        personalBotAgentId: assistant.agent_id,
        spaceId: space.space.space_id,
      });
      const scope = await captureP3394WorkspaceScope(account.id, conversation.conversation_id);
      if (!scope) throw new Error('personal scope fixture failed');
      scope.assertCurrent();
      built.push({
        account: account.id,
        key: scope.key,
        cid: conversation.conversation_id,
        workspace: await getConversationWorkspacePath(account.id, conversation.conversation_id),
        scope,
      });
    }

    // The same display names never substitute for the account/agent/space ids.
    expect(built[0].key).not.toBe(built[1].key);
    expect(built[0].workspace).not.toBe(built[1].workspace);
    const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
    expect(sessionFor(built[0].key, 'codex')).not.toBe(sessionFor(built[1].key, 'codex'));
    // Switching account invalidates the earlier authority rather than letting
    // it be replayed under the active account.
    expect(() => built[0].scope.assertCurrent()).toThrow();
  }, 20_000);

  it.skipIf(process.platform !== 'darwin')('stops before the wire on personal-space revocation and separates regranted Codex sessions', async () => {
    await import('../../../../src/main/features/group_chat');
    await seedAgent(codexId, 'Codex');
    const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
    const { createSpace, removeSpaceResource, addSpaceResource } = await import('../../../../src/main/features/spaces');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
    if (!owner) throw new Error('owner fixture failed');
    const space = await createSpace(uid, { name: 'Personal space', extra_agents: [owner.agent_id, codexId] });
    if (!space.ok) throw new Error('space fixture failed');
    const conversation = await createConversation(uid, {
      agentId: owner.agent_id,
      personalBotAgentId: owner.agent_id,
      spaceId: space.space.space_id,
    });
    const cid = conversation.conversation_id;
    wire.state.gateways = [codexGateway];
    const workingDir = await selectGroupDirectory(cid);

    const first = await runGatewayTurn(cid, 'before the collaborator is removed', { workingDir });
    expect(wire.state.sent).toHaveLength(1);

    await removeSpaceResource(uid, space.space.space_id, 'agent', codexId);
    const { runP3394GatewayTurn } = await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn');
    const revoked = await runP3394GatewayTurn({
      uid, cid, agent: { agent_id: codexId, name: 'Codex' }, cli: 'codex', prompt: 'after revocation', workingDir,
    });
    expect(revoked).toMatchObject({
      text: '', failureCode: 'p3394_workspace_scope_changed', deliveryPhase: 'pre_send',
    });
    // A revoked collaborator has no wire call at all; the earlier send remains
    // the only one in the recorded transport log.
    expect(wire.state.sent).toHaveLength(1);
    const add = () => addSpaceResource(uid, space.space.space_id, 'agent', codexId);
    expect((await add()).ok).toBe(true);
    const next = await runGatewayTurn(cid, 'after regrant', { workingDir });
    expect(next.envelope.session_id).not.toBe(first.envelope.session_id);
    expect((await add()).ok).toBe(true);
    const repeated = await runGatewayTurn(cid, 'same grant', { workingDir });
    expect(repeated.envelope.session_id).toBe(next.envelope.session_id);
    const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
    const changedDir = fs.mkdtempSync(path.join(root, 'new-personal-workspace-'));
    await setCodingProjectDir(uid, cid, changedDir, { explicit: true });
    wire.state.gateways = [{ ...codexGateway, workspace_root: changedDir }];
    const moved = await runGatewayTurn(cid, 'different authorized directory', { workingDir: changedDir });
    expect(moved.envelope.session_id).not.toBe(repeated.envelope.session_id);
  }, 20_000);
});

describe('W07 external wake-path isolation', () => {
  it('keeps the personal Codex wake working directory on the conversation workspace', async () => {
    const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
    const { resolveCogSeedLocalCliWorkingDir } = await import(
      '../../../../src/main/features/cogseed_backend/local-cli-execution-adapter'
    );

    await seedAgent(codexId, 'Codex');
    const owner = await createPersonalAssistantForUser(uid, { name: 'Owner' });
    if (!owner) throw new Error('owner fixture failed');
    const conversation = await createConversation(uid, {
      agentId: owner.agent_id,
      personalBotAgentId: owner.agent_id,
      personalBotDefaultScope: true,
    });
    const cid = conversation.conversation_id;
    const workspace = await getConversationWorkspacePath(uid, cid);

    // The same Codex collaborator in the interactive path sees this workspace
    // (`resolveGatewayWorkingDir` special-cases personal Codex). The wake path
    // must not silently fall back to the wider account workspace root.
    expect.soft(await resolveCogSeedLocalCliWorkingDir({
      userId: uid, conversationId: cid, agentId: codexId,
    })).toBe(workspace);

    // Changing the conversation's authorized directory must also be what the
    // next approved wake uses; the agent-level default cannot override it.
    const { setCodingProjectDir } = await import('../../../../src/main/features/group_chat/state');
    const explicit = fs.mkdtempSync(path.join(root, 'explicit-workspace-'));
    await setCodingProjectDir(uid, cid, explicit, { explicit: true });
    expect.soft(await resolveCogSeedLocalCliWorkingDir({
      userId: uid, conversationId: cid, agentId: codexId,
    })).toBe(explicit);
  }, 20_000);

  it('delivers an approved wake-path Codex turn instead of refusing its host execution identity', async () => {
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { createCogSeedLocalCliExecutionAdapter } = await import(
      '../../../../src/main/features/cogseed_backend/local-cli-execution-adapter'
    );
    await seedAgent(codexId, 'Codex');
    await createConversation(uid, { conversationId: 'w07-wake-conversation' });

    const adapter = createCogSeedLocalCliExecutionAdapter();
    const events: any[] = [];
    const signal = new AbortController().signal;
    for await (const event of adapter.run({
      userId: uid,
      conversationId: 'w07-wake-conversation',
      agentId: codexId,
      agentName: 'Codex',
      requestId: 'w07-wake-request',
      taskId: 'w07-wake-task',
      executionId: 'cogseed-exec-w07-wake',
      sessionId: 'gconv-w07-wake-conversation',
      runtimeSessionId: 'w07-wake-runtime-session',
      task: 'Synthetic approved wake task',
      context: [],
      localCli: { cli: 'codex', agentName: 'Codex', viaP3394Gateway: true },
    }, { signal })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({ type: 'result', status: 'completed', text: wire.state.reply });
    expect(wire.state.sent).toHaveLength(1);
    expect(wire.hub.sendAndWait).toHaveBeenCalledTimes(1);
    expect(wire.state.sent[0].options.hostBinding).toMatchObject({
      uid, cid: 'w07-wake-conversation', actorId: codexId, turnId: 'w07-wake-task', executionId: 'cogseed-exec-w07-wake',
    });
  }, 20_000);
});
