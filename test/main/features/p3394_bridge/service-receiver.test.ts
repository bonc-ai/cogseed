import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { P3394ServiceReceiver } from '../../../../src/main/features/p3394_bridge/service-receiver';
import { P3394ServiceAssociationStore } from '../../../../src/main/features/p3394_bridge/service-execution-associations';
import { publicServiceAgentId, serviceDigest, verifyServiceEnvelope } from '../../../../src/main/features/p3394_bridge/service-identity';
const key = crypto.generateKeyPairSync('ed25519');
const localKey = { accountId: 'owner', botId: 'native-one', privateKey: key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const pin = { id: 'pin-one', ownerAccountId: 'owner', accountId: 'caller', botId: 'remote-bot', applicationId: 'cogseed', endpoint: 'https://peer.invalid', publicKey: localKey.publicKey, contactGeneration: 1, confirmedAt: 'fixture' };
const target = { accountId: 'owner', botId: 'native-one', applicationId: 'cogseed' };
const authentication = { kind: 'service-bot' as const, pin, target };
const envelope = { spec_version: 'p3394/1.0', session_id: 'wire-session', task_id: 'wire-task', message_id: 'wire-message', idempotency_key: 'once',
  kind: 'task', performative: 'request', sender: { agent_id: publicServiceAgentId(pin) }, recipients: [{ agent_id: publicServiceAgentId(target) }],
  extensions: { service_capability: 'workspace.summary.read.v1', service_grant_id: 'grant-one', service_scope_digest: 'a'.repeat(64) },
  payload: { parts: [{ type: 'text', text: 'Summarize approved workspace.' }] } } as const;
let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'service-receiver-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
function fixture() {
  let generation = 1; const captured = generation;
  const guard = () => { if (generation !== captured) throw new Error('account changed'); };
  const store = new P3394ServiceAssociationStore({ fileFor: uid => path.join(root, uid, 'calls.json'), assertCurrent: guard });
  const grant = { pin, receipt: { grant: { id: 'grant-one', scopeDigest: 'a'.repeat(64), issuerAccountId: 'owner', targetBotId: 'native-one', callerAccountId: 'caller', callerBotId: 'remote-bot', capability: 'workspace.summary.read.v1' } }, execution: { targetBotId: 'native-one', scopeDigest: 'a'.repeat(64), workspaceRoot: '/fixture-approved' } };
  let receipt: any = { state: 'unknown' }, routeLive = true, grantLive = true;
  let admitted: any;
  const native = {
    prepare: vi.fn(async (_uid, ref, call) => { admitted = { reference: 'original-ref', conversationId: 'guest-one', targetBotId: 'native-one', sourceActorId: call.peerPublicAgentId, sourceMessageId: call.sourceMessageId, dispatchTurnId: call.dispatchTurnId, requestId: 'req-groupchat-turn-' + call.dispatchTurnId }; return admitted; }),
    read: vi.fn(async () => receipt),
    authorize: vi.fn(async (_uid, ref, expected) => { guard(); if (!['completed','failed'].includes(receipt.state) || (receipt.state === 'failed' && expected.state !== 'failed') || ref !== receipt.proof.reference || expected.taskId !== receipt.proof.taskId || expected.messageId !== receipt.proof.messageId) throw new Error('native proof changed'); }),
  };
  const captureInbound = vi.fn(async (_uid, wire, auth) => {
    guard();
    if (!grantLive || auth.kind !== 'service-bot' || wire.extensions.service_grant_id !== 'grant-one' || wire.extensions.service_scope_digest !== 'a'.repeat(64)
      || wire.recipients[0].agent_id !== publicServiceAgentId(target)) throw new Error('exact grant denied');
    return { grant, reference: { pinId: pin.id, grantId: 'grant-one', scopeDigest: 'a'.repeat(64) }, assertCurrent: () => { guard(); if (!grantLive) throw new Error('grant changed'); } };
  });
  const sent: any[] = [], calls: any[] = [];
  let listen: ((event: any) => void) | undefined;
  const bus = { enqueue: vi.fn(async input => { calls.push(input); }), subscribe: vi.fn((_uid, _cid, callback) => { listen = callback; return () => {}; }) };
  const route = { nodeId: 'existing-node', bearerToken: 'host-only-token', assertCurrent: () => { guard(); if (!routeLive) throw new Error('route changed'); } };
  const deps = { ensureTarget:vi.fn(async()=>{}), userId: 'uid', assertCurrent: guard, store, bus, native, captureInbound, captureRemote: () => route,
    signingKey: vi.fn(async (_uid, bot) => bot === 'native-one' ? localKey : null),
    sendOnce: vi.fn(async (peer, wire, _cancel, _delegation, delivery) => {
      await delivery.authorize(); const proof = await delivery.dial.signServiceEnvelope(wire, pin.endpoint); await delivery.authorize();
      expect(verifyServiceEnvelope(wire, proof, { ...target, id: 'local', ownerAccountId: 'caller', endpoint: 'https://local.invalid', publicKey: localKey.publicKey, contactGeneration: 1, confirmedAt: 'fixture' }, pin, pin.endpoint)).toBe(true);
      sent.push({ peer, wire, delivery });
    }) };
  const receiver = new P3394ServiceReceiver(deps as never);
  const completed = () => { receipt = { state: 'completed', proof: { ...admitted, reference: admitted.reference, taskId: 'real-native-task', runtimeSessionId: 'real-runtime-session',
    scopeDigest: 'a'.repeat(64), messageId: 'real-terminal-message', text: 'Actual native summary.' } }; };
  return { deps, receiver, store, native, bus, sent, calls, completed, setReceipt: (next: any) => { receipt = next; },
    fail: () => { completed(); const {messageId:_msg,text:_text,...base}=receipt.proof; receipt={state:'failed',proof:{...base,errorCode:'actual_native_error',terminalEventId:'actual-task-failed-event'}}; },
    revoke: () => { grantLive = false; }, changeRoute: () => { routeLive = false; }, changeAccount: () => { generation += 2; },
    emit: () => listen?.({ type: 'message', cid: admitted.conversationId, turn_end: true, turn_id: admitted.dispatchTurnId, source_msg_id: admitted.sourceMessageId, msg: { from: admitted.targetBotId, turn_id: admitted.dispatchTurnId } }) };
}

describe('exact signed service receiver synthetic chain', () => {
  it('reserves before enqueue, executes exact native guest, signs only actual completed receipt through hub seam', async () => {
    const f = fixture();
    f.bus.enqueue.mockImplementation(async input => { expect((await f.store.read('uid')).calls[0]).toMatchObject({ state: 'enqueue_unknown', reference: 'original-ref', call: { dispatchTurnId: input.dispatchTurnId, sourceMessageId: input.messageId } }); f.calls.push(input); });
    await f.receiver.receive(envelope as never, authentication);
    expect(f.calls).toHaveLength(1); expect(f.sent).toHaveLength(0);
    expect(f.calls[0]).toMatchObject({ cid: 'guest-one', forceTo: ['native-one'], fromActorId: publicServiceAgentId(pin), serviceExecutionAdmission: expect.any(Object) });
    f.completed(); await f.receiver.recover();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].wire).toMatchObject({ kind: 'message', performative: 'response', sender: { agent_id: publicServiceAgentId(target) }, recipients: [{ agent_id: publicServiceAgentId(pin) }], session_id: 'wire-session', task_id: 'wire-task', reply_to: 'wire-message',
      extensions: { service_result: { status: 'completed', grant_id: 'grant-one', scope_digest: 'a'.repeat(64) } }, payload: { parts: [{ type: 'text', text: 'Actual native summary.' }] } });
    expect(f.sent[0].delivery.serviceBinding).toMatchObject({ uid: 'uid', cid: 'guest-one', actorId: 'native-one', nativeTaskId: 'real-native-task', sourceMessageId: f.calls[0].messageId, turnId: f.calls[0].dispatchTurnId, callId: 'real-terminal-message', direction: 'response' });
    await f.receiver.receive(envelope as never, authentication); await f.receiver.recover(); expect(f.calls).toHaveLength(1); expect(f.sent).toHaveLength(1);
  });
  it('rejects missing or conflicting exact scope and original identity without changing the first call', async () => {
    const f = fixture(); await f.receiver.receive(envelope as never, authentication);
    const before = await f.store.read('uid');
    for (const patch of [{ service_grant_id: undefined }, { service_scope_digest: 'b'.repeat(64) }]) await expect(f.receiver.receive({ ...envelope, extensions: { ...envelope.extensions, ...patch } } as never, authentication)).rejects.toThrow();
    await expect(f.receiver.receive({ ...envelope, session_id: 'other', message_id: 'other', idempotency_key: 'other' } as never, authentication)).rejects.toThrow('service_call_conflict');
    expect(await f.store.read('uid')).toEqual(before); expect(f.calls).toHaveLength(1);
  });
  it.each(['waiting', 'unknown', 'stopped', 'failed'])('retains real %s without signing a fabricated result', async state => {
    const f = fixture(); await f.receiver.receive(envelope as never, authentication); f.setReceipt({ state }); await f.receiver.recover();
    expect(f.sent).toHaveLength(0); expect((await f.store.read('uid')).calls[0].state).toBe(state === 'failed' ? 'unknown' : state);
    if (state === 'waiting' || state === 'unknown') { f.completed(); await f.receiver.recover(); expect(f.sent).toHaveLength(1); }
  });
  it('cold recovery never creates a new identity, prepares or enqueues an unknown existing call', async () => {
    const f = fixture(); await f.receiver.receive(envelope as never, authentication);
    f.native.prepare.mockClear(); f.bus.enqueue.mockClear();
    const restarted = new P3394ServiceReceiver(f.deps as never); await restarted.recover(); await restarted.receive(envelope as never, authentication);
    expect(f.native.prepare).not.toHaveBeenCalled(); expect(f.bus.enqueue).not.toHaveBeenCalled(); expect(f.sent).toHaveLength(0);
  });
  it.each(['grant', 'route', 'account', 'native'])('rechecks %s before signing and never retries an uncertain wire', async field => {
    const f = fixture(); await f.receiver.receive(envelope as never, authentication); f.completed();
    f.deps.sendOnce.mockImplementation(async (_peer, _wire, _c, _d, delivery) => {
      if (field === 'grant') f.revoke(); if (field === 'route') f.changeRoute(); if (field === 'account') f.changeAccount(); if (field === 'native') f.setReceipt({ state: 'unknown' });
      await delivery.authorize(); throw new Error('must not send');
    });
    await f.receiver.recover();
    if (field === 'account') await expect(f.receiver.recover()).rejects.toThrow('account changed');
    else await f.receiver.recover();
    expect(f.sent).toHaveLength(0); expect(f.deps.sendOnce).toHaveBeenCalledTimes(1);
  });
  it('present corrupt association bytes are never replaced', async () => {
    const f = fixture(); await fs.mkdir(path.join(root, 'uid'), { recursive: true }); await fs.writeFile(path.join(root, 'uid', 'calls.json'), '{torn');
    await expect(f.receiver.receive(envelope as never, authentication)).rejects.toThrow(); expect(await fs.readFile(path.join(root, 'uid', 'calls.json'), 'utf8')).toBe('{torn'); expect(f.calls).toHaveLength(0);
  });
  it('signs a failed/error service_result only from actual native task failure proof and event identity', async () => {
    const f=fixture(); await f.receiver.receive(envelope as never,authentication); f.fail(); await f.receiver.recover();
    expect(f.sent).toHaveLength(1); expect(f.sent[0].wire).toMatchObject({performative:'error',extensions:{service_result:{status:'failed',grant_id:'grant-one',scope_digest:'a'.repeat(64)}},payload:{parts:[{type:'text',text:'actual_native_error'}]}});
    expect(f.sent[0].delivery.serviceBinding).toMatchObject({nativeTaskId:'real-native-task',callId:'actual-task-failed-event',direction:'response'});
    expect(f.native.authorize).toHaveBeenCalledWith('uid','original-ref',expect.objectContaining({state:'failed',terminalEventId:'actual-task-failed-event',errorCode:'actual_native_error'}),expect.any(Function));
  });

  it('rejects a non-text service request before reserving or preparing any native identity',async()=>{
    const f=fixture();await expect(f.receiver.receive({...envelope,payload:{parts:[{type:'json',data:{path:'/unapproved'}}]}} as never,authentication)).rejects.toThrow('service_plaintext_request_required');
    expect((await f.store.read('uid')).calls).toEqual([]);expect(f.native.prepare).not.toHaveBeenCalled();expect(f.bus.enqueue).not.toHaveBeenCalled();
  });

});
