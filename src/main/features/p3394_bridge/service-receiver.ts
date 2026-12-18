/** Exact authenticated service receiver. Uses the existing bus/Runtime and hub;
 * no private conversation, Commander routing, scheduler, arbitrary scope or
 * restart resend. Transport authentication is supplied only by app-wiring.
 */
import * as crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileEditLock } from '../../util/locks';
import { addMember } from '../group_chat/state';
import { createLogger } from '../../logger';
import { captureServiceInboundRequest, serviceRequestGrantReference } from './service-admission';
import { captureServiceRemoteConnection } from './remote-nodes';
import { localServiceSigningKey } from '../contacts/service-authorizations';
import { prepareServiceExecutionContext, readServiceExecutionReceipt, authorizeServiceExecutionReceipt,
  type ServiceExecutionTerminalProof, type ServiceExecutionFailureProof } from '../a2a/service-execution-context';
import { P3394ServiceAssociationStore, serviceAssociationFile, type ServiceCallAssociation } from './service-execution-associations';
import { publicServiceAgentId, serviceDigest, signServiceEnvelope } from './service-identity';
import { validateP3394Envelope, type P3394Envelope } from './envelope';
import type { P3394ChannelListenerResult } from './channel-adapter';
import type { P3394ChannelAuthentication } from './channel-adapter';
import type { P3394ServiceDeliveryOptions, P3394OutboundHub } from './outbound-hub';
import type { P3394ServiceExecutionBinding } from './outbound-outbox';
import type { enqueue, subscribe } from '../group_chat/bus';
const log = createLogger('p3394-bridge:service-receiver');
export interface P3394ServiceReceiverDeps {
  userId: string;
  assertCurrent: () => void;
  bus: { enqueue: typeof enqueue; subscribe: typeof subscribe };
  sendOnce: P3394OutboundHub['sendOnce'];
  store?: P3394ServiceAssociationStore;
  /** Typed host seams for isolated synthetic contracts, never IPC/model args. */
  native?: { prepare: typeof prepareServiceExecutionContext; read: typeof readServiceExecutionReceipt; authorize: typeof authorizeServiceExecutionReceipt };
  captureInbound?: typeof captureServiceInboundRequest;
  captureRemote?: typeof captureServiceRemoteConnection;
  signingKey?: typeof localServiceSigningKey;
  ensureTarget?: (uid: string, cid: string, targetBotId: string, fence: () => boolean) => Promise<unknown>;
}
export function buildServiceExecutionResponse(row: Readonly<ServiceCallAssociation>, proof: Readonly<ServiceExecutionTerminalProof | ServiceExecutionFailureProof>, outcome: 'completed' | 'failed' = 'completed'): P3394Envelope {
  if (proof.reference !== row.reference || proof.conversationId !== row.conversationId || proof.targetBotId !== row.target.botId
    || proof.sourceMessageId !== row.call.sourceMessageId || proof.dispatchTurnId !== row.call.dispatchTurnId
    || proof.requestId !== `req-groupchat-turn-${row.call.dispatchTurnId}` || proof.scopeDigest !== row.grantReference.scopeDigest
    || !proof.taskId || (outcome === 'failed' ? !('errorCode' in proof) || !proof.errorCode || !proof.terminalEventId
      : !proof.messageId || typeof proof.text !== 'string' || !proof.text.trim())) throw new Error('service_terminal_association_mismatch');
  const digest = serviceDigest([row.call.semanticDigest, proof.reference, proof.taskId, outcome === 'failed' ? (proof as ServiceExecutionFailureProof).terminalEventId : proof.messageId]);
  return { spec_version: 'p3394/1.0', message_id: 'service-result-' + digest, idempotency_key: 'service-result-' + digest,
    session_id: row.original.session_id, task_id: row.original.task_id, kind: 'message', performative: outcome === 'failed' ? 'error' : 'response',
    sender: { agent_id: row.call.localPublicAgentId }, recipients: [{ agent_id: row.call.peerPublicAgentId }], reply_to: row.original.message_id,
    payload: { parts: [{ type: 'text', text: outcome === 'failed' ? (proof as ServiceExecutionFailureProof).errorCode : proof.text! }] },
    extensions: { service_result: { status: outcome, grant_id: row.grantReference.grantId, scope_digest: row.grantReference.scopeDigest } } };
}
/** Existing authenticated service lane only. Kernel admission always precedes
 * active waiter resolution; unmatched replies never become native requests. */
export async function consumeAuthenticatedServiceIngress(envelope: P3394Envelope,
  authentication: Extract<P3394ChannelAuthentication, { kind: 'service-bot' }>, deps: {
    admit(envelope: P3394Envelope): P3394ChannelListenerResult;
    receive(envelope: P3394Envelope, authentication: P3394ChannelAuthentication): Promise<unknown>;
    tryResolveReply(envelope: P3394Envelope): boolean;
    delegation(envelope: P3394Envelope, admitted: P3394ChannelListenerResult): Promise<P3394ChannelListenerResult | null>;
    assertCurrent(): void;
  }): Promise<P3394ChannelListenerResult> {
  deps.assertCurrent();
  const admitted = deps.admit(envelope);
  if (!admitted.ok) return admitted;
  deps.assertCurrent();
  if (envelope.reply_to) {
    if (envelope.kind !== 'message' || !['response','inform','error'].includes(envelope.performative)) return { ok:false,error:{message:'p3394_service_reply_unmatched'} };
    if (deps.tryResolveReply(envelope)) return admitted;
    const owned = await deps.delegation(envelope,admitted); deps.assertCurrent();
    return owned ?? { ok:false,error:{message:'p3394_service_reply_unmatched'} };
  }
  try { await deps.receive(envelope,authentication); deps.assertCurrent(); return admitted; }
  catch { deps.assertCurrent(); return { ok:false,error:{message:'p3394_service_execution_not_admitted'} }; }
}

export class P3394ServiceReceiver {
  private readonly store: P3394ServiceAssociationStore;
  private readonly native: NonNullable<P3394ServiceReceiverDeps['native']>;
  private readonly captureInbound: typeof captureServiceInboundRequest;
  private readonly captureRemote: typeof captureServiceRemoteConnection;
  private readonly signingKey: typeof localServiceSigningKey;
  private readonly subscriptions = new Map<string, () => void>();
  private stopped = false;
  constructor(private readonly deps: P3394ServiceReceiverDeps) {
    this.store = deps.store ?? new P3394ServiceAssociationStore({ assertCurrent: () => this.current() });
    this.native = deps.native ?? { prepare: prepareServiceExecutionContext, read: readServiceExecutionReceipt, authorize: authorizeServiceExecutionReceipt };
    this.captureInbound = deps.captureInbound ?? captureServiceInboundRequest;
    this.captureRemote = deps.captureRemote ?? captureServiceRemoteConnection;
    this.signingKey = deps.signingKey ?? localServiceSigningKey;
  }
  private current = () => { if (this.stopped) throw new Error('service_receiver_closed'); this.deps.assertCurrent(); };
  private async row(id: string): Promise<ServiceCallAssociation> {
    this.current(); const row = (await this.store.read(this.deps.userId)).calls.find(item => item.id === id); this.current();
    if (!row) throw new Error('service_original_call_missing'); return row;
  }
  private lock(id: string) { return fileEditLock(serviceAssociationFile(this.deps.userId) + ':' + id); }
  private subscribed(row: ServiceCallAssociation): void {
    if (!row.reference || !row.conversationId || this.subscriptions.has(row.id)) return;
    const unsubscribe = this.deps.bus.subscribe(this.deps.userId, row.conversationId, event => {
      // A wake-up is not authority: native read below supplies real Runtime,
      // task, source, root and terminal proof. Child/unrelated events are inert.
      if (event.type !== 'message' || event.cid !== row.conversationId || !event.turn_end
        || event.turn_id !== row.call.dispatchTurnId || event.source_msg_id !== row.call.sourceMessageId
        || event.msg?.from !== row.targetBotId) return;
      void this.reconcile(row.id).catch(() => { log.warn('Service receipt deferred', { call_id: row.id }); });
    });
    this.subscriptions.set(row.id, unsubscribe);
  }
  async receive(input: P3394Envelope, authentication: P3394ChannelAuthentication): Promise<{ callId: string }> {
    this.current();
    const checked = validateP3394Envelope(input);
    if (checked.ok === false) throw new Error('service_envelope_invalid');
    const wire = checked.envelope;
    const text = wire.payload.parts.filter(p => p.type === 'text').map(p => p.text || '').join('\n').trim();
    if (!text || wire.payload.parts.some(p => p.type !== 'text')) throw new Error('service_plaintext_request_required');
    const reference = serviceRequestGrantReference(wire,authentication);
    const capture = await this.captureInbound(this.deps.userId,wire,authentication,this.current);
    this.current(); capture.assertCurrent();
    if (authentication.kind !== 'service-bot' || !isDeepStrictEqual(capture.reference,reference)) throw new Error('service_exact_scope_mismatch');
    const reserved = await this.store.reserve(this.deps.userId,wire,authentication.pin,authentication.target,reference);
    this.current(); capture.assertCurrent();
    await this.lock(reserved.row.id).runExclusive(async () => {
      this.current(); capture.assertCurrent();
      if (!reserved.fresh) { this.subscribed(await this.row(reserved.row.id)); return; }
      const admission = await this.native.prepare(this.deps.userId,reference,reserved.row.call,this.current);
      this.current(); capture.assertCurrent();
      if (admission.targetBotId !== capture.grant.execution.targetBotId || admission.targetBotId !== authentication.target.botId
        || admission.sourceActorId !== reserved.row.call.peerPublicAgentId || admission.sourceMessageId !== reserved.row.call.sourceMessageId
        || admission.dispatchTurnId !== reserved.row.call.dispatchTurnId || admission.requestId !== `req-groupchat-turn-${reserved.row.call.dispatchTurnId}`) throw new Error('service_native_admission_mismatch');
      const row = await this.store.update(this.deps.userId, ledger => {
        this.current(); capture.assertCurrent();
        const item = ledger.calls.find(r => r.id === reserved.row.id)!;
        if (item.state !== 'reserved' || item.reference) throw new Error('service_call_conflict');
        item.reference = admission.reference; item.conversationId = admission.conversationId; item.targetBotId = admission.targetBotId;
        // Conservative write-ahead: a crash from here can only read evidence,
        // never assume enqueue failed and dispatch the work again.
        item.state = 'enqueue_unknown'; return item;
      });
      this.current(); capture.assertCurrent(); this.subscribed(row);
      const fence = () => { this.current(); capture.assertCurrent(); return true; };
      if (this.deps.ensureTarget) await this.deps.ensureTarget(this.deps.userId,admission.conversationId,admission.targetBotId,fence);
      else await addMember(this.deps.userId,admission.conversationId,{ kind:'agent',id:admission.targetBotId,name:admission.targetBotId },undefined,fence);
      fence();
      try {
        await this.deps.bus.enqueue({ uid: this.deps.userId, cid: admission.conversationId, fromActorId: admission.sourceActorId,
          text, forceTo: [admission.targetBotId], messageId: admission.sourceMessageId, dispatchTurnId: admission.dispatchTurnId,
          externalInbound: true, skipKstarRouting: true, serviceExecutionAdmission: admission,
          isCurrent: () => { try { this.current(); capture.assertCurrent(); return true; } catch { return false; } } });
      } catch { /* Attempt uncertainty is already durable; never redispatch. */ }
    });
    await this.reconcile(reserved.row.id);
    return { callId: reserved.row.id };
  }
  /** Called by the existing bridge recovery sweep. Reads only, never prepares
   * an admission or enqueues after restart, including reserved/unknown gaps. */
  async recover(): Promise<void> {
    this.current();
    for (const row of (await this.store.read(this.deps.userId)).calls) {
      if (!row.reference || ['stopped','response_unknown','responded'].includes(row.state)) continue;
      this.subscribed(row);
      try { await this.reconcile(row.id); } catch { /* Scope/read/route uncertainty remains parked. */ }
    }
  }
  private async reconcile(id: string): Promise<void> {
    await this.lock(id).runExclusive(async () => {
      let row = await this.row(id);
      if (!row.reference || ['stopped','response_unknown','responded'].includes(row.state)) return;
      const capture = await this.captureInbound(this.deps.userId,row.original,{ kind: 'service-bot', pin: row.pin, target: row.target },this.current);
      this.current(); capture.assertCurrent();
      const result = await this.native.read(this.deps.userId,row.reference,this.current);
      this.current(); capture.assertCurrent();
      if (result.state !== 'completed' && !(result.state === 'failed' && result.proof)) {
        await this.store.update(this.deps.userId, ledger => { this.current(); capture.assertCurrent(); ledger.calls.find(r => r.id === id)!.state = result.state === 'failed' ? 'unknown' : result.state; });
        return;
      }
      const response = buildServiceExecutionResponse(row,result.proof,result.state);
      row = await this.store.update(this.deps.userId, ledger => {
        this.current(); capture.assertCurrent(); const item = ledger.calls.find(r => r.id === id)!;
        item.proof = structuredClone(result.proof); item.outcome = result.state; item.state = result.state; return item;
      });
      await this.sendResponse(row,response,result.proof);
    });
  }
  private async sendResponse(row: ServiceCallAssociation, wire: P3394Envelope, proof: ServiceExecutionTerminalProof | ServiceExecutionFailureProof): Promise<void> {
    const uid = this.deps.userId;
    const route = this.captureRemote(uid,row.pin,this.current); route.assertCurrent();
    const key = await this.signingKey(uid,row.target.botId); this.current(); route.assertCurrent();
    if (!key || key.accountId !== row.target.accountId || key.botId !== row.target.botId) throw new Error('service_local_signer_unavailable');
    const expectedProof = serviceDigest(proof), original = serviceDigest(row.original), wireDigest = serviceDigest(wire);
    const authorize = async () => {
      this.current(); route.assertCurrent();
      const current = await this.row(row.id);
      if (serviceDigest(current.original) !== original || !isDeepStrictEqual(current.call,row.call)
        || !isDeepStrictEqual(current.grantReference,row.grantReference) || !isDeepStrictEqual(current.pin,row.pin)
        || !isDeepStrictEqual(current.target,row.target) || current.reference !== row.reference
        || !current.proof || serviceDigest(current.proof) !== expectedProof
        || !['completed','failed','response_unknown'].includes(current.state) || serviceDigest(wire) !== wireDigest) throw new Error('service_original_call_changed');
      const live = await this.captureInbound(uid,current.original,{ kind:'service-bot',pin:current.pin,target:current.target },this.current);
      live.assertCurrent(); this.current(); route.assertCurrent();
      await this.native.authorize(uid,current.reference!,{ taskId:proof.taskId,messageId:proof.messageId,
        ...(row.outcome === 'failed' ? { state:'failed' as const,errorCode:(proof as ServiceExecutionFailureProof).errorCode,terminalEventId:(proof as ServiceExecutionFailureProof).terminalEventId } : {}) },this.current);
      this.current(); route.assertCurrent(); live.assertCurrent();
      const actual = await this.native.read(uid,current.reference!,this.current);
      this.current(); route.assertCurrent(); live.assertCurrent();
      if ((actual.state !== 'completed' && actual.state !== 'failed') || actual.state !== (row.outcome ?? 'completed') || serviceDigest(actual.proof) !== expectedProof) throw new Error('service_native_receipt_changed');
      const currentKey = await this.signingKey(uid,row.target.botId);
      this.current(); route.assertCurrent(); live.assertCurrent();
      if (!currentKey || currentKey.publicKey !== key.publicKey || currentKey.accountId !== key.accountId || currentKey.botId !== key.botId) throw new Error('service_signer_changed');
    };
    await authorize();
    const serviceBinding: P3394ServiceExecutionBinding = { version:1, uid,cid:proof.conversationId,actorId:proof.targetBotId,
      nativeTaskId:proof.taskId,requestId:proof.requestId,sourceMessageId:proof.sourceMessageId,turnId:proof.dispatchTurnId,
      callId:proof.messageId ?? (proof as ServiceExecutionFailureProof).terminalEventId,grantId:row.grantReference.grantId,scopeDigest:row.grantReference.scopeDigest,direction:'response' };
    const delivery: P3394ServiceDeliveryOptions = { uid,pin:structuredClone(row.pin),serviceBinding,authorize,
      dial: { endpoints:[row.pin.endpoint],expected_identity:row.pin.applicationId,expected_service_identity:structuredClone(row.pin),
        bearerToken:route.bearerToken,serviceChallenge:crypto.randomBytes(32).toString('hex'),
        signServiceEnvelope: async (envelope,endpoint) => {
          await authorize();
          if (endpoint !== row.pin.endpoint || serviceDigest(envelope) !== wireDigest || envelope.sender.agent_id !== publicServiceAgentId(row.target)) throw new Error('service_response_wire_changed');
          return signServiceEnvelope(envelope,row.target,row.pin,endpoint,key.privateKey);
        } } };
    await this.store.update(uid,ledger => { this.current(); route.assertCurrent(); const item = ledger.calls.find(r => r.id === row.id)!;
      item.state='response_unknown'; item.response=structuredClone(wire); });
    // No caller may repeat an uncertain send after this durable barrier.
    try {
      await this.deps.sendOnce(row.call.peerPublicAgentId,wire,undefined,undefined,delivery);
      await authorize();
      await this.store.update(uid,ledger => { this.current(); route.assertCurrent(); ledger.calls.find(r => r.id === row.id)!.state='responded'; });
    } catch { /* Original response/native ids survive; no automatic wire replay. */ }
  }
  close(): void { this.stopped=true; for (const dispose of this.subscriptions.values()) dispose(); this.subscriptions.clear(); }
}
