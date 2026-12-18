import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import { P3394HttpChannel } from '../../../../src/main/features/p3394_bridge/http-channel';
import { buildP3394ChannelDescriptor, type P3394ChannelListener } from '../../../../src/main/features/p3394_bridge/channel-adapter';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p3394-app-roundtrip-'));
vi.stubEnv('COGSEED_WORKSPACE_ROOT', path.join(root, 'data'));
vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
vi.stubEnv('COGSEED_RUNTIME_VARIANT', 'cogseed');
vi.resetModules();

function agentManifest(id: string) {
  const result = buildP3394BridgeManifest({ agent_id: id, name: id, description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
  if (!result.ok) throw new Error(result.error.message);
  return result.manifest;
}

function transportChannel(onSubscribe: (listener: P3394ChannelListener) => void) {
  return () => {
    return {
      endpoint: 'p3394+fixture://roundtrip', port: 0, token: 'fixture-roundtrip',
      channel: {
        descriptor: buildP3394ChannelDescriptor({
          id: 'fixture-roundtrip', schemes: ['p3394+fixture'], roles: ['dialer'], bindings: ['umf-json'],
          capabilities: { streaming: 'none', artifacts: 'none', durable_tasks: true, cancellation: true, multi_party_sessions: true, identity_proofs: ['bearer-token'] },
        }),
        subscribe(next: P3394ChannelListener) { onSubscribe(next); return () => {}; },
        async close() {},
      },
      connect: async () => {},
    };
  };
}

async function freePort(): Promise<number> {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function reply(taskId: string, sessionId: string, requestId: string, sender = 'peer-a', id = 'reply-1', idem = 'idem-reply-1'): P3394Envelope {
  return {
    spec_version: 'p3394/1.0', message_id: id, session_id: sessionId, task_id: taskId,
    kind: 'message', performative: 'inform', role: 'responder',
    sender: { agent_id: sender }, recipients: [{ agent_id: 'cogseed' }],
    reply_to: requestId, payload: { parts: [{ type: 'text', text: 'delegation completed' }] },
    idempotency_key: idem,
  };
}

it('runs the original authenticated delegation roundtrip, rejects a wrong peer, and survives bridge restart', async () => {
  let close: (() => Promise<void>) | undefined;
  let closeSecond: (() => Promise<void>) | undefined;
  const peerChannels: P3394HttpChannel[] = [];
  try {
    const users = await import('../../../../src/main/features/users');
    users.activateUser('p3394-roundtrip-fixture');
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const delegation = await import('../../../../src/main/features/personal_bot_delegation');
    const outbox = await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
    let receive: P3394ChannelListener | undefined;
    const started = await wiring.startP3394AppBridge(transportChannel(listener => { receive = listener; }), false);
    close = started?.handle.close;
    expect(started).not.toBeNull();
    if (!started) throw new Error('app bridge did not start');
    const peerPort = await freePort();
    const peerToken = 'fixture-peer-token';
    const peerChannel = new P3394HttpChannel('roundtrip-peer', { listen: { host: '127.0.0.1', port: peerPort }, authToken: peerToken });
    peerChannel.setLocalManifest(agentManifest('peer-a'));
    const peerReceived: P3394Envelope[] = [];
    peerChannel.subscribe(envelope => { peerReceived.push(envelope); });
    await peerChannel.listen();
    peerChannels.push(peerChannel);
    const peerEndpoint = `http://127.0.0.1:${peerPort}`;
    started.handle.registry.register({ identity: { agent_id: 'peer-a', display_name: 'Peer A' }, manifest: agentManifest('peer-a'), endpoints: [peerEndpoint], dial_token: peerToken, locality: 'in_process' });
    const uid = 'p3394-roundtrip-fixture';
    const { agentDir } = await import('../../../../src/main/paths');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { createCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const agentId = 'roundtrip-owner', conversationId = 'gconv-roundtrip-fixture';
    const dir = agentDir(uid, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: agentId, name: 'Roundtrip owner', workflow: 'fixture', created_at: 't', updated_at: 't',
    }));
    await createConversation(uid, { conversationId, personalBotAgentId: agentId });
    const layout = conversationLayout(uid, conversationId);
    const projections = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(row => row.delegation_task_id);

    // The fixture starts an unpublished bridge. Route the production sender to
    // its actual hub so both the scope proof and the wire binding come from Main.
    vi.spyOn(wiring, 'getP3394OutboundHub').mockReturnValue(started.hub);
    async function send(requestId: string) {
      const message = 'Prepare the fixture report';
      const { task } = await createCogSeedTask(uid, { requestId, task: message, conversationId, agentId });
      const parentTaskId = task.taskId;
      const sent = await delegation.sendDelegation(uid, { parentTaskId, peerId: 'peer-a', message });
      if (!sent.ok) throw new Error(sent.error);
      const binding = sent.delegation;
      expect(binding).toMatchObject({ parentTaskId, ownerAgentId: agentId, conversationId, sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(peerReceived.filter(envelope => envelope.message_id === binding.protocolMessageId)).toHaveLength(1);
      expect(outbox.outboxListRecords().find(record => record.message_id === binding.protocolMessageId)).toMatchObject({
        status: 'completed', delegationBinding: { uid, cid: conversationId, actorId: agentId, parentTaskId }, peer: 'peer-a',
      });
      // A transport receipt alone cannot deliver a business result.
      expect((await delegation.readDelegationByParent(uid, parentTaskId))?.state).toBe('pending');
      return binding;
    }

    const first = await send('req-roundtrip-fixture');
    const wrong = reply(first.protocolTaskId, first.protocolSessionId!, first.protocolMessageId!, 'peer-b', 'reply-wrong', 'idem-wrong');
    expect(await receive!(wrong, { kind: 'local-bearer' })).toMatchObject({ ok: false, error: { message: 'p3394_delegation_peer_mismatch' } });
    expect(started.handle.registry.list().some(peer => peer.identity.agent_id === 'peer-b')).toBe(false);
    expect((await delegation.readDelegationByParent(uid, first.parentTaskId))?.state).toBe('pending');

    const answer = reply(first.protocolTaskId, first.protocolSessionId!, first.protocolMessageId!);
    expect(await receive!(answer, { kind: 'local-bearer' })).toMatchObject({ ok: true });
    const applied = await delegation.readDelegationByParent(uid, first.parentTaskId);
    expect(applied).toMatchObject({ state: 'delivered', peerId: 'peer-a', protocolTaskId: first.protocolTaskId, appliedEventIds: [answer.message_id] });

    // A duplicate protocol event is admitted idempotently but advances no state twice.
    expect(await receive!(answer, { kind: 'local-bearer' })).toMatchObject({ ok: true });
    expect((await delegation.readDelegationByParent(uid, first.parentTaskId))?.appliedEventIds).toEqual([answer.message_id]);
    expect(projections(layout.messageFile)).toEqual([expect.objectContaining({ delegation_task_id: first.parentTaskId, text: 'delegation completed' })]);

    const waiting = await send('req-restart-fixture');
    await close?.();
    close = undefined;
    receive = undefined;

    const reopened = await wiring.startP3394AppBridge(transportChannel(listener => { receive = listener; }), false);
    closeSecond = reopened?.handle.close;
    expect(reopened?.handle.registry.list().some(peer => peer.identity.agent_id === 'peer-a')).toBe(true);
    expect((await delegation.readDelegationByParent(uid, waiting.parentTaskId))?.state).toBe('pending');
    const restartedReply = reply(waiting.protocolTaskId, waiting.protocolSessionId!, waiting.protocolMessageId!, 'peer-a', 'reply-restart', 'idem-restart');
    expect(await receive!(restartedReply, { kind: 'local-bearer' })).toMatchObject({ ok: true });
    expect((await delegation.readDelegationByParent(uid, waiting.parentTaskId))?.state).toBe('delivered');
    const messages = projections(layout.messageFile);
    expect(messages.map(row => row.delegation_task_id)).toEqual([first.parentTaskId, waiting.parentTaskId]);
    expect(projections(layout.visibilityFile(agentId))).toEqual(messages);
  } finally {
    await close?.();
    await closeSecond?.();
    for (const channel of peerChannels) await channel.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
