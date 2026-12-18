import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { P3394ConversationAssociationStore } from '../../../../src/main/features/p3394_bridge/conversation-association-store';
import { P3394ConversationRuntimeAdapter, stableCid, type P3394ConversationRuntimeDeps } from '../../../../src/main/features/p3394_bridge/conversation-runtime';

let scratch: string;
let store: P3394ConversationAssociationStore;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'bot09-runtime-'));
  store = new P3394ConversationAssociationStore({ fileFor: uid => path.join(scratch, uid, 'relations.json') });
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });
function makeAdapter(deps: P3394ConversationRuntimeDeps) {
  return new P3394ConversationRuntimeAdapter({ associationStore: store, ensureConversation: async () => {},
    ensurePeerActor: async () => {}, ...deps });
}

class FakeBus {
  calls: Array<{ uid: string; cid: string; fromActorId: string; text: string; messageId?: string; dispatchTurnId?: string }> = [];
  onEnqueue?: (params: FakeBus["calls"][number]) => void | Promise<void>;
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  async enqueue(params: { uid: string; cid: string; fromActorId: string; text: string }): Promise<void> {
    this.calls.push(params);
    await this.onEnqueue?.(params);
    return undefined;
  }
  subscribe(uid: string, cid: string, listener: (ev: unknown) => void): () => void {
    const key = uid + ':' + cid;
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(listener);
    return () => set.delete(listener);
  }
  emit(uid: string, cid: string, ev: unknown): void {
    const set = this.listeners.get(uid + ':' + cid);
    if (set) for (const listener of [...set]) listener(ev);
  }
}

const UID = 'conv-user';

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    message_id: 'msg-conv-1',
    session_id: 'ses-conv-1',
    task_id: 'tsk-conv-1',
    kind: 'task',
    performative: 'request',
    sender: { agent_id: 'hermes' },
    recipients: [{ agent_id: 'cogseed' }],
    payload: { parts: [{ type: 'text', text: 'hello cogseed' }] },
    idempotency_key: 'idem-conv-1',
    ...overrides,
  } as never;
}

function replyEvent(call: FakeBus["calls"][number], overrides: Record<string, unknown> = {}) {
  const { cid, messageId: source_msg_id, dispatchTurnId: turn_id } = call;
  return {
    type: 'message',
    cid,
    turn_end: true,
    turn_id, source_msg_id,
    msg: { id: 'm-reply', ts: new Date().toISOString(), from: 'commander', to: ['user'], text: 'hello, i am cogseed' },
    ...overrides,
  };
}

async function collect(adapter: P3394ConversationRuntimeAdapter, taskId: string): Promise<{ kinds: string[]; texts: string[] }> {
  const kinds: string[] = [];
  const texts: string[] = [];
  for await (const event of adapter.stream(taskId)) {
    kinds.push(event.kind);
    if (event.kind === 'delta' && event.data && typeof event.data.text === 'string') texts.push(event.data.text);
    if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled') break;
  }
  return { kinds, texts };
}

describe('P3394ConversationRuntimeAdapter (path B: daily conversation flow)', () => {
  it('injects the external message under the peer\'s own agent identity (never the user)', async () => {
    const bus = new FakeBus();
    const peerActors: Array<{ uid: string; cid: string; actor: Record<string, unknown> }> = [];
    const adapter = makeAdapter({
      userId: () => UID,
      bus,
      conversationForSession: () => 'ses-conv-1',
      displayNameFor: (id) => (id === 'hermes' ? 'Hermes' : undefined),
      teamAgentIdForPeer: (id) => (id === 'hermes' ? 'team-hermes-1' : undefined),
      ensurePeerActor: async (uid, cid, actor) => { peerActors.push({ uid, cid, actor }); },
    });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    const { task_id } = await adapter.deliver(envelope() as never);
    expect(task_id).toBe('tsk-conv-1');
    expect(bus.calls).toHaveLength(1);
    expect(bus.calls[0]).toMatchObject({
      uid: UID,
      fromActorId: 'team-hermes-1',
      forceTo: ['commander'],
      externalInbound: true,
    });
    // Security boundary: external messages must not carry the wake-gate bypass.
    expect(bus.calls[0].skipWakeGate).toBeUndefined();
    expect(bus.calls[0].text).toBe('hello cogseed');
    expect(peerActors).toEqual([
      { uid: UID, cid: 'ses-conv-1', actor: { kind: 'agent', id: 'team-hermes-1', name: 'Hermes' } },
    ]);
  });

  it('registers the conversation in the chats index and the peer as its own actor', async () => {
    const bus = new FakeBus();
    const ensured: Array<{ uid: string; cid: string; title: string }> = [];
    const peerActors: Array<{ cid: string; actor: Record<string, unknown> }> = [];
    const adapter = makeAdapter({
      userId: () => UID,
      bus,
      conversationForSession: () => 'ses-conv-1',
      ensureConversation: async (uid, cid, title) => { ensured.push({ uid, cid, title }); },
      ensurePeerActor: async (_uid, cid, actor) => { peerActors.push({ cid, actor }); },
    });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);
    expect(ensured).toEqual([{ uid: UID, cid: 'ses-conv-1', title: '[P3394] hermes' }]);
    expect(peerActors).toEqual([{ cid: 'ses-conv-1', actor: { kind: 'agent', id: 'p3394_hermes', name: 'hermes' } }]);
  });

  it('names a user-built peer by its self-declared alias', async () => {
    const bus = new FakeBus();
    const peerActors: Array<Record<string, unknown>> = [];
    const adapter = makeAdapter({
      userId: () => UID,
      bus,
      conversationForSession: () => 'ses-conv-1',
      ensurePeerActor: async (_uid, _cid, actor) => { peerActors.push(actor); },
    });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope({
      sender: { agent_id: 'my-custom-agent', alias: '我的助手' },
    }) as never);
    expect(bus.calls[0]).toMatchObject({ fromActorId: 'p3394_my-custom-agent' });
    expect(peerActors).toEqual([{ kind: 'agent', id: 'p3394_my-custom-agent', name: '我的助手' }]);
  });

  it('captures a reply inside enqueue with host message and dispatch identities', async () => {
    const bus = new FakeBus();
    bus.onEnqueue = call => bus.emit(UID, call.cid, replyEvent(call));
    const adapter = makeAdapter({ userId: () => UID, bus,
      ensureConversation: async () => {}, ensurePeerActor: async () => {}, replyTimeoutMs: 30 });
    await adapter.deliver(envelope());
    expect(bus.calls[0]).toMatchObject({ messageId: expect.any(String), dispatchTurnId: expect.any(String) });
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
  });

  it('ignores side-effect messages (turn_end false) and only takes the official reply', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, conversationForSession: () => 'ses-conv-1' });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);

    const eventsPromise = collect(adapter, 'tsk-conv-1');
    bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[0], { turn_end: false, msg: { id: 'm-plan', ts: new Date().toISOString(), from: 'commander', to: ['user'], text: 'plan announcement, not a reply' } }));
    setTimeout(() => {
      bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[0], { msg: { id: 'm-real', ts: new Date().toISOString(), from: 'commander', to: ['user'], text: 'the real reply' } }));
    }, 10);
    const { texts } = await eventsPromise;
    expect(texts).toEqual(['the real reply']);
  });

  it('ignores its own injected peer message (no turn_end) and only takes the next real reply', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({
      userId: () => UID,
      bus,
      conversationForSession: () => 'ses-conv-1',
      ensurePeerActor: async () => {},
    });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);

    const eventsPromise = collect(adapter, 'tsk-conv-1');
    bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[0], { turn_end: false, msg: { id: 'm-self', ts: new Date().toISOString(), from: 'p3394_hermes', to: ['commander'], text: 'hello cogseed' } }));
    setTimeout(() => {
      bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[0], { msg: { id: 'm-real', ts: new Date().toISOString(), from: 'commander', to: ['user'], text: 'the real reply' } }));
    }, 10);
    const { texts } = await eventsPromise;
    expect(texts).toEqual(['the real reply']);
  });

  it('matches reverse-order replies by exact identities (no FIFO)', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, conversationForSession: () => 'ses-conv-1' });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope({ task_id: 'tsk-1', message_id: 'msg-1' }) as never);
    await adapter.deliver(envelope({ task_id: 'tsk-2', message_id: 'msg-2' }) as never);

    const first = collect(adapter, 'tsk-1');
    const second = collect(adapter, 'tsk-2');
    bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[1], { msg: { from: 'commander', text: 'reply two' } }));
    bus.emit(UID, 'ses-conv-1', replyEvent(bus.calls[0], { msg: { from: 'commander', text: 'reply one' } }));
    const [a, b] = await Promise.all([first, second]);
    expect(a.texts).toEqual(['reply one']);
    expect(b.texts).toEqual(['reply two']);
  });

  it('rejects a child turn_end with matching request ids as a root reply', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus,
      ensureConversation: async () => {}, ensurePeerActor: async () => {}, replyTimeoutMs: 30 });
    await adapter.deliver(envelope());
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0], { msg: { from: 'child', text: 'child result' } }));
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0], { msg: { from: 'commander', text: 'root result' } }));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['root result']);
  });

  it('parks the stream as unknown when no reply arrives in time', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, replyTimeoutMs: 60 });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);
    const { kinds } = await collect(adapter, 'tsk-conv-1');
    expect(kinds).toContain('input_required');
  });

  it('cancel durably settles the pending waiter as stopped', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, conversationForSession: () => 'ses-conv-1' });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);
    const eventsPromise = collect(adapter, 'tsk-conv-1');
    await adapter.cancel('tsk-conv-1');
    const { kinds } = await eventsPromise;
    expect(kinds).toContain('cancelled');
  });

  it('closeSession settles pending waiters and releases the subscription', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, conversationForSession: () => 'ses-conv-1' });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    await adapter.deliver(envelope() as never);
    const eventsPromise = collect(adapter, 'tsk-conv-1');
    await adapter.closeSession('ses-conv-1');
    const { kinds } = await eventsPromise;
    expect(kinds).toContain('cancelled');
  });

  it('maps the same P3394 session to the same conversation across adapter restarts (deterministic cid)', async () => {
    const adapterA = makeAdapter({ userId: () => UID, bus: new FakeBus(), ensurePeerActor: async () => {} });
    await adapterA.openSession({ session_id: 'ses-restart-1', agent_id: 'cogseed' });
    const snapshotA = await adapterA.snapshot('ses-restart-1');
    // A fresh adapter (restart simulation) must derive the SAME conversation id.
    const adapterB = makeAdapter({ userId: () => UID, bus: new FakeBus(), ensurePeerActor: async () => {} });
    await adapterB.openSession({ session_id: 'ses-restart-1', agent_id: 'cogseed' });
    const snapshotB = await adapterB.snapshot('ses-restart-1');
    expect(snapshotA.native_session_id).toBe(snapshotB.native_session_id);
    expect(snapshotA.native_session_id).toMatch(/^p3394-[a-z0-9]+-[a-z0-9]+$/);
  });

  it('snapshot reports the conversation id and close releases the mapping', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, conversationForSession: () => 'p3394-fixed-cid' });
    await adapter.openSession({ session_id: 'ses-conv-1', agent_id: 'cogseed' });
    const snapshot = await adapter.snapshot('ses-conv-1');
    expect(snapshot.native_session_id).toBe('p3394-fixed-cid');
    await adapter.closeSession('ses-conv-1');
    await expect(adapter.snapshot('ses-conv-1')).rejects.toThrow('p3394_session_not_found');
  });

  it('R-01 channel-thread binding: stableCid 确定且 session 一一对应 conversation', () => {
    expect(stableCid('ses-thread-1')).toBe(stableCid('ses-thread-1'));
    expect(stableCid('ses-thread-1')).not.toBe(stableCid('ses-thread-2'));
    expect(stableCid('ses-thread-1')).toMatch(/^p3394-[a-z0-9]+-[a-z0-9]+$/);
  });

  it('R-01 channel-thread binding: deliver 路径的 session→conversation 绑定跨实例稳定且互不串扰', async () => {
    const bus = new FakeBus();
    const adapterA = makeAdapter({ userId: () => UID, bus });
    await adapterA.deliver(envelope({ session_id: 'ses-thread-a', task_id: 'tsk-a1', message_id: 'msg-a1', idempotency_key: 'idem-a1' }) as never);
    const cidA = bus.calls[0].cid;
    // 同一 session 的第二条消息 → 同一 conversation（thread 绑定）。
    await adapterA.deliver(envelope({ session_id: 'ses-thread-a', task_id: 'tsk-a2', message_id: 'msg-a2', idempotency_key: 'idem-a2' }) as never);
    expect(bus.calls[1].cid).toBe(cidA);

    // 不同 session → 不同 conversation，不串扰。
    const busB = new FakeBus();
    const adapterB = makeAdapter({ userId: () => UID, bus: busB });
    await adapterB.deliver(envelope({ session_id: 'ses-thread-b', task_id: 'tsk-b1', message_id: 'msg-b1', idempotency_key: 'idem-b1' }) as never);
    expect(busB.calls[0].cid).not.toBe(cidA);

    // 跨实例重启：新 adapter（新 bus）同一 session → 同一 cid（stableCid 确定性）。
    const busRestart = new FakeBus();
    const adapterRestart = makeAdapter({ userId: () => UID, bus: busRestart });
    await adapterRestart.deliver(envelope({ session_id: 'ses-thread-a', task_id: 'tsk-a3', message_id: 'msg-a3', idempotency_key: 'idem-a3' }) as never);
    expect(busRestart.calls[0].cid).toBe(cidA);
  });

  it('keeps outbound bindings separate and refuses to execute replies as inbound requests', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.bindSession('ses-out-pi', 'gconv-main-1');
    expect(adapter.conversationIdForSession('ses-out-pi')).toBe('gconv-main-1');
    await expect(adapter.deliver(envelope({ session_id: 'ses-out-pi' }))).rejects.toThrow('p3394_outbound_session');
    await expect(adapter.deliver(envelope({ session_id: 'old-out', performative: 'inform', reply_to: 'old-request' }))).rejects.toThrow('p3394_not_inbound_request');
    expect(bus.calls).toHaveLength(0);
    const restarted = makeAdapter({ userId: () => UID, bus });
    await restarted.resume('ses-out-pi');
    expect(restarted.conversationIdForSession('ses-out-pi')).toBe('gconv-main-1');
  });
  it('persists identities before enqueue, deduplicates concurrent delivery, and rejects changed bytes', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    bus.onEnqueue = async call => {
      expect((await store.read(UID)).requests[0]).toMatchObject({ state: 'prepared', messageId: call.messageId, dispatchTurnId: call.dispatchTurnId });
      expect(call.messageId).toMatch(/^[a-f0-9]{12}$/);
      expect(call.dispatchTurnId).toMatch(/^[a-f0-9]{12}$/);
    };
    await Promise.all([adapter.deliver(envelope()), adapter.deliver(envelope())]);
    expect(bus.calls).toHaveLength(1);
    const disk = await store.read(UID);
    expect(disk.requests[0]).toMatchObject({ userId: UID, cid: bus.calls[0].cid, peerId: 'hermes',
      protocolSessionId: 'ses-conv-1', protocolTaskId: 'tsk-conv-1', protocolMessageId: 'msg-conv-1',
      messageId: bus.calls[0].messageId, dispatchTurnId: bus.calls[0].dispatchTurnId, expectedActorId: 'commander' });
    await expect(adapter.deliver(envelope({ payload: { parts: [{ type: 'text', text: 'changed' }] } }))).rejects.toThrow('p3394_request_identity_conflict');
  });

  it('never claims missing, mismatched or conflicting identity fields; msg.turn_id is valid evidence', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    const call = bus.calls[0];
    bus.emit(UID, call.cid, replyEvent(call, { turn_id: undefined, source_msg_id: undefined }));
    bus.emit(UID, call.cid, replyEvent(call, { source_msg_id: 'unrelated' }));
    bus.emit(UID, call.cid, replyEvent(call, { cid: 'another-conversation' }));
    bus.emit(UID, call.cid, replyEvent(call, { msg: { from: 'commander', text: 'conflict', turn_id: 'other' } }));
    bus.emit(UID, call.cid, replyEvent(call, { turn_id: undefined,
      msg: { from: 'commander', text: 'valid', turn_id: call.dispatchTurnId } }));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['valid']);
  });

  it('isolates identical protocol identities across users and concurrent sessions', async () => {
    let uid = 'owner-a';
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => uid, bus });
    await adapter.deliver(envelope());
    uid = 'owner-b';
    await adapter.deliver(envelope());
    await adapter.deliver(envelope({ session_id: 'session-two', task_id: 'task-two', message_id: 'message-two' }));
    const [a, b, c] = bus.calls;
    expect(a.dispatchTurnId).not.toBe(b.dispatchTurnId);
    bus.emit('owner-b', b.cid, replyEvent(a, { msg: { from: 'commander', text: 'wrong owner' } }));
    bus.emit('owner-b', c.cid, replyEvent(c, { msg: { from: 'commander', text: 'session two' } }));
    bus.emit('owner-a', a.cid, replyEvent(a, { msg: { from: 'commander', text: 'inactive owner must not settle' } }));
    bus.emit('owner-b', b.cid, replyEvent(b, { msg: { from: 'commander', text: 'owner b' } }));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['owner b']);
    expect((await collect(adapter, 'task-two')).texts).toEqual(['session two']);
    expect((await store.read('owner-a')).requests[0].state).toBe('dispatched');
    uid = 'owner-a';
    bus.emit('owner-a', a.cid, replyEvent(a, { msg: { from: 'commander', text: 'owner a' } }));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['owner a']);
  });

  it('restart parks uncertainty without reenqueue, accepts an exact late result and replays durable receipts with cursor', async () => {
    const bus = new FakeBus();
    const first = makeAdapter({ userId: () => UID, bus, replyTimeoutMs: 10 });
    await first.deliver(envelope());
    expect((await collect(first, 'tsk-conv-1')).kinds).toContain('input_required');
    const freshBus = new FakeBus();
    const resumed = makeAdapter({ userId: () => UID, bus: freshBus });
    await resumed.resume('ses-conv-1');
    expect((await collect(resumed, 'tsk-conv-1')).kinds).toContain('input_required');
    await resumed.deliver(envelope());
    expect(freshBus.calls).toHaveLength(0);
    freshBus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    // Snapshot is a persistence barrier for already received bus events.
    await resumed.snapshot('ses-conv-1');
    const restarted = makeAdapter({ userId: () => UID, bus: new FakeBus() });
    await restarted.resume('ses-conv-1');
    expect((await collect(restarted, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
    const tail = [];
    for await (const ev of restarted.stream('tsk-conv-1', 2)) tail.push(ev.kind);
    expect(tail).toEqual(['delta', 'completed']);
  });

  it('stopped task remains stopped after restart and delayed or duplicate receipts', async () => {
    const bus = new FakeBus();
    const first = makeAdapter({ userId: () => UID, bus });
    await first.deliver(envelope());
    await first.cancel('tsk-conv-1');
    const second = makeAdapter({ userId: () => UID, bus });
    await second.resume('ses-conv-1');
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    await second.snapshot('ses-conv-1');
    expect((await collect(second, 'tsk-conv-1')).kinds).toContain('cancelled');
    expect((await store.read(UID)).requests[0].state).toBe('stopped');
  });

  it('restores an exact native receipt via callback; waiting and legacy missing evidence stay parked', async () => {
    const bus = new FakeBus();
    const first = makeAdapter({ userId: () => UID, bus });
    await first.deliver(envelope());
    const second = makeAdapter({ userId: () => UID, bus: new FakeBus(),
      recoverRequest: async () => ({ state: 'completed', event: replyEvent(bus.calls[0]) }) });
    await second.resume('ses-conv-1');
    expect((await collect(second, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
    const waiting = makeAdapter({ userId: () => UID, bus: new FakeBus(), recoverRequest: async () => ({ state: 'waiting' }) });
    await waiting.deliver(envelope({ task_id: 'waiting', message_id: 'waiting' }));
    await waiting.resume('ses-conv-1');
    expect((await collect(waiting, 'waiting')).kinds).toContain('input_required');
    await store.update(UID, ledger => { const row = ledger.requests.find(r => r.protocolTaskId === 'waiting')!;
      delete row.dispatchTurnId; delete row.messageId; row.state = 'unknown'; });
    await waiting.resume('ses-conv-1');
    expect((await store.read(UID)).requests.find(r => r.protocolTaskId === 'waiting')!.dispatchTurnId).toBeUndefined();
    await expect(waiting.resume('missing-session')).rejects.toThrow('p3394_session_not_found');
  });

  it('cancellation during conversation preparation prevents later enqueue', async () => {
    const bus = new FakeBus();
    let release!: () => void;
    let registered!: () => void;
    const started = new Promise<void>(r => { registered = r; });
    const hold = new Promise<void>(r => { release = r; });
    const adapter = makeAdapter({ userId: () => UID, bus, ensureConversation: async () => { registered(); await hold; } });
    const delivering = adapter.deliver(envelope());
    await started;
    await adapter.cancel('tsk-conv-1');
    release(); await delivering;
    expect(bus.calls).toHaveLength(0);
    expect((await collect(adapter, 'tsk-conv-1')).kinds).toContain('cancelled');
  });

  it('parks colliding legacy cid hashes instead of merging unrelated protocol sessions', async () => {
    expect(stableCid('Aa')).toBe(stableCid('BB'));
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope({ session_id: 'Aa' }));
    await expect(adapter.deliver(envelope({ session_id: 'BB', task_id: 'other', message_id: 'other' })))
      .rejects.toThrow('p3394_conversation_binding_conflict');
    expect(bus.calls).toHaveLength(1);
  });

  it('never promotes a callback receipt with mismatched source message or child executor', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    const recovered = makeAdapter({ userId: () => UID, bus: new FakeBus(), recoverRequest: async () => ({
      state: 'completed', event: replyEvent(bus.calls[0], { source_msg_id: 'other', msg: { from: 'child', text: 'forged' } })
    }) });
    await recovered.resume('ses-conv-1');
    const result = await collect(recovered, 'tsk-conv-1');
    expect(result.kinds).toContain('input_required'); expect(result.texts).toEqual([]);
  });

  it('captures a receipt while the stream caller is paused at started', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, replyTimeoutMs: 100 });
    await adapter.deliver(envelope());
    const stream = adapter.stream('tsk-conv-1')[Symbol.asyncIterator]();
    expect((await stream.next()).value.kind).toBe('started');
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    await adapter.snapshot('ses-conv-1');
    expect((await stream.next()).value.kind).toBe('delta');
    expect((await stream.next()).value.kind).toBe('completed');
  });

  it('enqueuing uncertainty preserves the same identity and never retries on duplicate or resume', async () => {
    const bus = new FakeBus();
    bus.onEnqueue = () => { throw new Error('native accepted then connection lost'); };
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    const before = (await store.read(UID)).requests[0];
    expect(before.state).toBe('unknown');
    await adapter.deliver(envelope());
    await adapter.resume('ses-conv-1');
    expect(bus.calls).toHaveLength(1);
    expect((await store.read(UID)).requests[0].dispatchTurnId).toBe(before.dispatchTurnId);
  });

  it('does not let a closed session stop another session sharing an explicit conversation', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    await adapter.bindSession('outbound-other', bus.calls[0].cid);
    await adapter.closeSession('outbound-other');
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
  });

  it('resolves protocol task collisions and changed peers as conflicts without a second enqueue', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    await expect(adapter.deliver(envelope({ session_id: 'other-session', message_id: 'other-message' })))
      .rejects.toThrow('p3394_request_identity_conflict');
    await expect(adapter.deliver(envelope({ sender: { agent_id: 'other-peer' }, task_id: 'other-task', message_id: 'other' })))
      .rejects.toThrow('p3394_session_peer_conflict');
    expect(bus.calls).toHaveLength(1);
  });

  it('accepts a new request reply_to only in an already evidenced inbound session', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.openSession({ session_id: 'old-outgoing', agent_id: 'cogseed' });
    await expect(adapter.deliver(envelope({ session_id: 'old-outgoing', reply_to: 'old-request' })))
      .rejects.toThrow('p3394_not_inbound_request');
    await adapter.deliver(envelope());
    await adapter.deliver(envelope({ task_id: 'follow-up', message_id: 'follow-up', reply_to: 'prior-response' }));
    expect(bus.calls).toHaveLength(2);
    expect(bus.calls[1].cid).toBe(bus.calls[0].cid);
  });

  it('completed duplicate and late old receipts cannot consume a newer request', async () => {
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus });
    await adapter.deliver(envelope());
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0]));
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
    await adapter.deliver(envelope({ task_id: 'new-task', message_id: 'new-message' }));
    bus.emit(UID, bus.calls[0].cid, replyEvent(bus.calls[0], { msg: { from: 'commander', text: 'duplicate old reply' } }));
    bus.emit(UID, bus.calls[1].cid, replyEvent(bus.calls[1], { msg: { from: 'commander', text: 'new reply' } }));
    expect((await collect(adapter, 'new-task')).texts).toEqual(['new reply']);
    expect((await collect(adapter, 'tsk-conv-1')).texts).toEqual(['hello, i am cogseed']);
  });

  it('uses the captured host generation even when the active uid remains the same', async () => {
    let generation = 1;
    const captured = generation;
    const bus = new FakeBus();
    const adapter = makeAdapter({ userId: () => UID, bus, associationStore: undefined,
      assertCurrent: () => { if (generation !== captured) throw new Error('old account generation'); },
      ensureConversation: async () => { generation += 2; } });
    await expect(adapter.deliver(envelope())).rejects.toThrow('old account generation');
    expect(bus.calls).toHaveLength(0);
    await expect(adapter.snapshot('ses-conv-1')).rejects.toThrow('old account generation');
  });

});
