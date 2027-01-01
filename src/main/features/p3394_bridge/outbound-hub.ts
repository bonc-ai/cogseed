/**
 * P3394 outbound hub — CogSeed's active calls to registered peers.
 *
 * Agent collaboration goes through the CogSeed agent itself: a host tool
 * (p3394_send) builds an envelope here, delivers it to a registered peer
 * endpoint, and waits for the peer's reply. Replies come back through the
 * inbound pipeline and are matched by session id (see tryResolveReply).
 */

import { isDeepStrictEqual } from 'node:util';
import { logErrorRef } from '../../util/log-redact';
import { createLogger } from '../../logger';
import { P3394HttpChannel, type P3394HttpDialConfig } from './http-channel';
import { publicServiceAgentId, isPublicServiceAgentId, serviceDigest, type ServicePeerPin } from './service-identity';
import { P3394A2AChannel } from './a2a-channel';
import { P3394ModelRuntimeAdapter } from './model-runtime-adapter';
import type { P3394ChannelAdapter } from './channel-adapter';
import { P3394OutboundClient } from './outbound';
import {
  outboxBackgroundResultDelivered,
  outboxBackgroundResultStatus,
  outboxListForReplay,
  outboxListRecords,
  outboxFindHostExecution,
  outboxFindBackgroundOrigin,
  outboxMarkUncertain,
  outboxMarkCancelled,
  validateHostExecutionBinding,
  validateDelegationDeliveryBinding,
  validateServiceExecutionBinding,
  type P3394ServiceExecutionBinding,
  type P3394DelegationDeliveryBinding,
  type P3394HostExecutionBinding,
  type P3394ReplyConversation,
  outboxMarkBackgroundResultDelivered,
  outboxMarkBackgroundResultIsolated,
  outboxMarkCompleted,
  outboxRecordForegroundTerminal,
  foregroundReplyMatches,
  serviceReplyMatches,
  outboxRecordServiceTerminal,
  outboxMarkFailed,
  outboxMarkIsolated,
  outboxMarkSent,
  outboxRecordBackgroundResult,
  outboxRecordBackgroundResultFailure,
  outboxRecordReplayFailure,
  outboxRecordSubmitted,
  outboxReplayDecision,
} from './outbound-outbox';
import {
  backgroundExecutionIsUnknown,
  P3394_BACKGROUND_JOB_DEADLINE_MS,
  backgroundJobId,
  parseBackgroundAccepted,
  parseBackgroundFinished,
  type P3394BackgroundAccepted,
  type P3394BackgroundFinished,
} from './background-jobs';
import {
  backgroundTimeoutResult,
  backgroundOutboundWire,
  loadBackgroundJobs,
  type P3394BackgroundOutboundWire,
  getBackgroundJob,
  listUndeliveredBackgroundJobs,
  patchBackgroundJob,
  putBackgroundJob,
  type P3394BackgroundJobRecord,
} from './background-job-store';
import type { P3394Envelope } from './envelope';
import type { P3394PeerRecord } from './registry';

const log = createLogger('p3394-bridge:outbound-hub');

export interface P3394OutboundReply {
  text: string;
  envelope: P3394Envelope;
  /** `background` when the peer answered phase 1 (`accepted`) instead of
   *  holding the request open. No further reply is expected on this waiter;
   *  the result arrives later as its own `background.finished` message. */
  kind?: 'reply' | 'background';
  background?: P3394BackgroundAccepted;
}

export interface P3394BackgroundResultInput {
  result: P3394BackgroundFinished;
  job: P3394BackgroundJobRecord;
  /** Present for a live phase-2 message, absent on a startup replay. */
  envelope?: P3394Envelope;
}

/** This is a LOCAL consumer receipt, not remote/model-declared proof.
 * B2 must return it only after original settlement and recoverable continuation.
 * B1 checks its exact identity; it does not implement that lifecycle. */
export interface P3394OwnedBackgroundDeliveryReceipt {
  status: 'delivered';
  job_id: string;
  hostBinding: P3394HostExecutionBinding;
  outboundWire: P3394BackgroundOutboundWire;
  result: P3394BackgroundFinished;
  resultWire: { message_id: string; idempotency_key: string };
}
export type P3394OwnedBackgroundConsumer = (userId: string, input: P3394BackgroundResultInput) => Promise<P3394OwnedBackgroundDeliveryReceipt>;

export interface P3394OutboundStreamEvent {
  text: string;
  /** 'delta' → 正文增量（可见气泡）；'progress' → process rail 过程日志（工具调用等）。 */
  kind: 'delta' | 'progress';
  /** 结构化过程事件（stream:'tool' / item reasoning 等，网关 claude 流解析
   *  产出）——宿主过程栏按 event 词表渲染；旧网关只有 text。 */
  event?: Record<string, unknown>;
  envelope: P3394Envelope;
  sequence?: number;
  sourceMessageId?: string;
}

interface PendingReply {
  resolve: (reply: P3394OutboundReply) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** 出站信封的 message_id —— 回复到达时据此把 outbox 记录标为 completed。 */
  outboundMessageId: string;
  /** Peer node id and the exact envelope we sent: phase 1 needs both to build
   *  the durable background-job record (reply target + session/task ids). */
  agentId: string;
  outboundEnvelope: P3394Envelope;
  onStream?: (event: P3394OutboundStreamEvent) => void;
  lastStreamSequence?: number;
  hostBinding?: P3394HostExecutionBinding;
  replyConversation?: P3394ReplyConversation;
  terminalBackground?: P3394OutboundWaitOptions['terminalBackground'];
  serviceDelivery?: boolean;
  serviceBinding?: P3394ServiceExecutionBinding;
  accepted?: Promise<void>;
  ownerUid?: string;
  accountGuard?:()=>void;
  wireAttempted?: () => boolean;
  cleanup?: () => void;
  expire?: () => void;
}

export interface P3394OutboundHubDeps {
  /** Live peer lookup — the app bridge registry. */
  listPeers: () => P3394PeerRecord[];
  /** Maximum idle period while waiting for the peer's reply. */
  replyTimeoutMs?: number;
  /** Active uid. Background jobs are user-scoped machine-private state; without
   *  it the hub can still resolve phase 1 but cannot persist/replay the job. */
  userId?: () => string;
  /** Owning app supplies its actual current-account generation fence. */
  captureAccountGuard?: (uid:string)=>()=>void;
  /** Independent ceiling for a promoted job (default 60 min). */
  backgroundJobDeadlineMs?: number;
  /** Delivery attempts before a phase-2 result is isolated (default 3). */
  isolateAfterAttempts?: number;
  /** Sink for a phase-2 result into the originating conversation. Returns
   *  `discarded` when that conversation no longer exists (drop, no retry). */
  deliverBackgroundResult?: (input: P3394BackgroundResultInput) => Promise<'delivered' | 'discarded'> | 'delivered' | 'discarded';
  /** Optional authoritative original-execution consumer; no legacy fallback. */
  deliverOwnedBackgroundResult?: P3394OwnedBackgroundConsumer;
  /** Native local deadline diagnosis, not execution-completion authority. */
  retainBackgroundUncertainty?: (uid:string,job:P3394BackgroundJobRecord)=>Promise<void>;
  /** Activated HOST rechecks business permission even for transport replay. */
  revalidateDeliveredBackground?: boolean;
  now?: () => number;
  /** Retry backoff for a failed conversation delivery (test seam). */
  backgroundRetryDelayMs?: (attempt: number) => number;
  /** Maps a P3394 session id to the user-visible conversation it belongs to.
   *  Recorded with the job so replay after a restart still reaches the right
   *  conversation even though the in-memory binding is gone. */
  conversationIdFor?: (sessionId: string) => string | undefined;
}

export interface P3394DelegationDeliveryOptions {
  delegationBinding: P3394DelegationDeliveryBinding;
  /** Host-only synchronous fence, never accepted from envelope fields. */
  authorize: () => void;
}

/** Native-only per-call signer. No model/wire/Renderer object can supply functions. */
export interface P3394ServiceDeliveryOptions {
  uid: string;
  pin: ServicePeerPin;
  serviceBinding: P3394ServiceExecutionBinding;
  dial: P3394HttpDialConfig;
  authorize(): Promise<void>;
}

export interface P3394OutboundWaitOptions {
  serviceDelivery?: P3394ServiceDeliveryOptions;
  /** Host acknowledgement at the actual wire attempt, after all admission. */
  onDispatched?: () => void;
  /** LOCAL original policy-backed caller only; phase one is progress. */
  terminalBackground?: (accepted: P3394BackgroundAccepted, text: string) => Promise<void>;
  authorizeBeforeSend?: () => Promise<()=>void>;
  /** Original-execution Stop authority; it may outlive active task lifecycle. */
  authorizeCancellation?: () => Promise<()=>void>;
  signal?: AbortSignal;
  hostBinding?: P3394HostExecutionBinding;
  replyConversation?: P3394ReplyConversation;
}

type DeliveryPhase = 'pre_send' | 'uncertain';
function deliveryError(message: string, deliveryPhase: DeliveryPhase, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { deliveryPhase }, extra);
}

function cancelEnvelopeFor(original: P3394Envelope): P3394Envelope {
  const { reply_to: _replyTo, ...base } = original;
  return { ...base, message_id: `${original.message_id}:cancel`, idempotency_key: `${original.idempotency_key}:cancel`,
    kind: 'control', performative: 'cancel',
    payload: { parts: [{ type: 'control', data: { task_id: original.task_id, message_id: original.message_id } }] } };
}

function replyOwns(envelope: P3394Envelope, original: P3394Envelope, peer: string): boolean {
  return envelope.sender.agent_id === peer && envelope.session_id === original.session_id
    && envelope.task_id === original.task_id
    && envelope.recipients.some(recipient => recipient.agent_id === original.sender.agent_id);
}

/** Exclusive rebind admission, transferable to the first outbound waiter. */
export interface P3394PeerWorkspaceChange {
  release(): void;
  sendAndWait(envelope: P3394Envelope, onStream?: (event: P3394OutboundStreamEvent) => void, options?: P3394OutboundWaitOptions): Promise<P3394OutboundReply>;
}

export class P3394OutboundHub {
  private readonly listPeers: () => P3394PeerRecord[];
  private readonly replyTimeoutMs: number;
  private readonly userId?: () => string;
  private readonly captureAccountGuard?: P3394OutboundHubDeps['captureAccountGuard'];
  private readonly deliverBackgroundResultToConversation?: P3394OutboundHubDeps['deliverBackgroundResult'];
  private readonly backgroundJobDeadlineMs: number;
  private readonly isolateAfterAttempts: number;
  private readonly now: () => number;
  private readonly backgroundRetryDelayMs: (attempt: number) => number;
  private readonly conversationIdFor?: (sessionId: string) => string | undefined;
  private readonly channels = new Map<string, { signature: string; channel: P3394ChannelAdapter }>();
  private readonly pending = new Map<string, PendingReply>();
  private readonly workspaceChanges = new Set<string>();
  private readonly backgroundTimers = new Map<string, NodeJS.Timeout>();
  private readonly backgroundRetryTimers = new Map<string, NodeJS.Timeout>();
  private ownedBackgroundConsumer?: P3394OwnedBackgroundConsumer;
  private readonly revalidateDeliveredBackground: boolean;
  private readonly retainBackgroundUncertainty?:P3394OutboundHubDeps['retainBackgroundUncertainty'];
  private readonly ownedBackgroundDeliveries = new Map<string, Promise<void>>();
  private readonly backgroundDeliveries = new Map<string, Promise<void>>();

  constructor(deps: P3394OutboundHubDeps) {
    this.listPeers = deps.listPeers;
    // Must stay comfortably ABOVE the managed gateway's agent timeout
    // (`P3394_AGENT_TIMEOUT_MS`, 8 min) so a deadline promotion still lands
    // inside this window instead of racing the hub into a timeout.
    this.replyTimeoutMs = deps.replyTimeoutMs ?? 12 * 60 * 1000;
    this.userId = deps.userId;
    this.captureAccountGuard=deps.captureAccountGuard;
    this.deliverBackgroundResultToConversation = deps.deliverBackgroundResult;
    this.backgroundJobDeadlineMs = deps.backgroundJobDeadlineMs ?? P3394_BACKGROUND_JOB_DEADLINE_MS;
    this.isolateAfterAttempts = Math.max(1, Math.floor(deps.isolateAfterAttempts ?? 3));
    this.now = deps.now ?? (() => Date.now());
    this.backgroundRetryDelayMs = deps.backgroundRetryDelayMs ?? ((attempt) => Math.min(30_000, 1000 * Math.max(1, attempt)));
    this.conversationIdFor = deps.conversationIdFor;
    this.ownedBackgroundConsumer = deps.deliverOwnedBackgroundResult;
    this.revalidateDeliveredBackground = deps.revalidateDeliveredBackground === true;
    this.retainBackgroundUncertainty=deps.retainBackgroundUncertainty;
  }

  private refreshReplyTimeout(sessionId: string, waiter: PendingReply): void {
    clearTimeout(waiter.timer);
    waiter.timer = setTimeout(() => waiter.expire?.(), this.replyTimeoutMs);
  }

  /** Builds the right outbound binding for a peer (guide §12 reduced-profile
   *  table): native P3394 HTTP by default, A2A for p3394+a2a endpoints, and a
   *  reduced model-runtime binding for model_runtime nodes / openai+ endpoints.
   *  Non-native bindings loop their reply envelopes back into the inbound
   *  matcher so sendAndWait waiters resolve normally. */
  private buildChannelFor(peer: P3394PeerRecord): P3394ChannelAdapter {
    const endpoint = peer.endpoints?.[0] ?? '';
    if (endpoint.startsWith('p3394+a2a')) {
      const channel = new P3394A2AChannel('cogseed-outbound-a2a', { endpoint: endpoint.slice('p3394+a2a:'.length) });
      channel.subscribe((envelope) => { this.tryResolveReply(envelope); });
      return channel;
    }
    if (endpoint.startsWith('openai+') || peer.node_kind === 'model_runtime') {
      const channel = new P3394ModelRuntimeAdapter('cogseed-outbound-model', {
        endpoint,
        model: process.env.COGSEED_P3394_MODEL_MODEL || 'auto',
      });
      channel.subscribe((envelope) => { this.tryResolveReply(envelope); });
      return channel;
    }
    return new P3394HttpChannel('cogseed-outbound', {
      dial: {
        endpoints: [...(peer.endpoints ?? [])],
        // Registry expected_identity → dial-time identity verification.
        ...(peer.expected_identity ? { expected_identity: peer.expected_identity } : {}),
        // Per-peer outbound credential (dial_token, optional) — the outbound
        // hub must be able to reach authenticated peers.
        ...(peer.dial_token ? { bearerToken: peer.dial_token } : {}),
      },
    });
  }

  private channelFor(peer: P3394PeerRecord): P3394ChannelAdapter {
    if (!peer.endpoints || peer.endpoints.length === 0) {
      throw new Error('p3394_peer_has_no_endpoint');
    }
    const signature = [...peer.endpoints].sort().join('|');
    const existing = this.channels.get(peer.identity.agent_id);
    if (existing && existing.signature === signature) return existing.channel;
    // Endpoint set changed → rebuild the channel so the new endpoints are used.
    if (existing) void existing.channel.close().catch(() => {});
    const channel = this.buildChannelFor(peer);
    this.channels.set(peer.identity.agent_id, { signature, channel });
    return channel;
  }

  /** Service signers belong to ONE call. Never cache them by target peer. */
  private serviceChannelFor(peer: P3394PeerRecord, envelope: P3394Envelope, input?: P3394ServiceDeliveryOptions, onDispatched?: () => void) {
    const declared = !!peer.service_pin_id || isPublicServiceAgentId(peer.identity.agent_id)
      || isPublicServiceAgentId(envelope.sender.agent_id) || envelope.recipients.some(r => isPublicServiceAgentId(r.agent_id));
    if (!declared && !input) return null;
    if (!input || !input.uid || typeof input.authorize !== 'function' || !input.dial?.signServiceEnvelope)
      throw deliveryError('p3394_service_host_admission_required', 'pre_send');
    if (!validateServiceExecutionBinding(input.serviceBinding) || input.serviceBinding.uid !== input.uid) throw deliveryError('p3394_service_native_binding_required', 'pre_send');
    const binding = structuredClone(input.serviceBinding);
    const pin = structuredClone(input.pin);
    const digest = serviceDigest(envelope);
    const account = this.captureAccountGuard?.(input.uid);
    const signer = input.dial.signServiceEnvelope;
    const check = () => {
      account?.();
      const current = this.listPeers().find(row => row.identity.agent_id === peer.identity.agent_id && !row.disabled);
      if (!isDeepStrictEqual(input.serviceBinding, binding) || this.userId?.() !== input.uid || !current || current.service_pin_id !== pin.id
        || current.identity.agent_id !== publicServiceAgentId(pin) || !current.endpoints?.includes(pin.endpoint)
        || !isDeepStrictEqual(input.pin, pin) || !isDeepStrictEqual(input.dial.expected_service_identity, pin)
        || input.dial.expected_identity !== pin.applicationId || input.dial.endpoints.length !== 1 || input.dial.endpoints[0] !== pin.endpoint
        || input.dial.tls?.rejectUnauthorized === false || !input.dial.bearerToken
        || !isPublicServiceAgentId(envelope.sender.agent_id) || envelope.recipients.length !== 1
        || envelope.recipients[0].agent_id !== peer.identity.agent_id || serviceDigest(envelope) !== digest)
        throw deliveryError('p3394_service_binding_changed', 'pre_send');
    };
    const authorize = async () => { check(); await input.authorize(); check(); };
    check();
    const channel = new P3394HttpChannel('cogseed-service-outbound', { ...(onDispatched ? { onDispatched } : {}), dial: {
      ...input.dial, endpoints: [pin.endpoint], expected_service_identity: pin,
      signServiceEnvelope: async (wire, endpoint) => {
        await authorize();
        if (endpoint !== pin.endpoint || serviceDigest(wire) !== digest) throw new Error('p3394_service_wire_changed');
        const proof = await signer(wire, endpoint);
        await authorize();
        if (proof.envelopeDigest !== digest || proof.audience !== endpoint
          || publicServiceAgentId(proof.identity) !== envelope.sender.agent_id
          || publicServiceAgentId(proof.target) !== publicServiceAgentId(pin)) throw new Error('p3394_service_proof_changed');
        return proof;
      },
    } });
    const negotiate = async () => {
      const result = await channel.negotiate();
      if (result.ok === false) throw deliveryError(result.error.message, 'pre_send', { recoveryAllowed: false });
      if (result.peer_agent_id !== pin.applicationId) throw deliveryError('p3394_service_application_changed', 'pre_send');
      await authorize();
    };
    const submitted = (deliveryOnly: boolean): boolean => {
      check();
      const prior = outboxListRecords().find(row => row.message_id === envelope.message_id);
      if (!prior) return false;
      if (prior.peer !== peer.identity.agent_id || !isDeepStrictEqual(prior.envelope, envelope) || !isDeepStrictEqual(prior.serviceBinding,binding))
        throw deliveryError('p3394_service_wire_conflict', 'pre_send', { recoveryAllowed: false });
      if (deliveryOnly && prior.status === 'completed') return true;
      if (prior.status !== 'failed') throw deliveryError('p3394_service_execution_uncertain', 'uncertain', { recoveryAllowed: false });
      return false; // Only a known pre-wire failure permits the exact original wire.
    };
    return { channel, authorize, negotiate, submitted };
  }

  /** Legacy dial deliberately tolerates failed HTTP negotiation. Bound host
   * executions must inspect the existing negotiation result BEFORE wire send. */
  private async dialBoundChannel(channel: P3394ChannelAdapter, agentId: string): Promise<void> {
    if (!(channel instanceof P3394HttpChannel)) { await channel.dial(agentId); return; }
    const result = await channel.negotiate();
    if (result.ok === false) {
      throw deliveryError(result.error.message, 'pre_send', { recoveryAllowed:
        !['p3394_identity_mismatch', 'identity_changed_across_endpoints'].includes(result.error.message) });
    }
    if (result.peer_agent_id !== agentId) throw deliveryError('p3394_host_binding_peer', 'pre_send', { recoveryAllowed: false });
  }

  /** Sends an envelope to a registered peer and waits for its reply.
   *  Transactional outbox（指南 §12）：信封先落盘（submitted），送达后 sent，
   *  收到回复 completed，投递失败 failed——重启后 submitted/sent 可重放。 */
  /** Validated local lookup seam for Stop/settlement after restart (F3b).
   * Caller authorization remains local; remote ids are correlation only. */
  findHostExecution(binding: P3394HostExecutionBinding) {
    if (!validateHostExecutionBinding(binding) || !this.userId || this.userId() !== binding.uid) {
      throw deliveryError('p3394_host_binding_account', 'pre_send');
    }
    return outboxFindHostExecution(binding);
  }

  async sendAndWait(
    agentId: string,
    envelope: P3394Envelope,
    onStream?: (event: P3394OutboundStreamEvent) => void,
    options: P3394OutboundWaitOptions = {},
  ): Promise<P3394OutboundReply> {
    const { signal, hostBinding, replyConversation } = options;
    if (hostBinding && options.serviceDelivery && hostBinding.uid !== options.serviceDelivery.uid) throw deliveryError('p3394_service_binding_changed', 'pre_send');
    const ownerUid = hostBinding?.uid ?? replyConversation?.uid ?? options.serviceDelivery?.uid;
    if (replyConversation && this.userId?.() !== replyConversation.uid) throw deliveryError('p3394_host_binding_account', 'pre_send');
    const accountGuard=ownerUid?this.captureAccountGuard?.(ownerUid):undefined;
    accountGuard?.();
    if (signal?.aborted) throw deliveryError('p3394_aborted', 'pre_send', { aborted: true });
    if (this.workspaceChanges.has(agentId)) throw deliveryError('p3394_gateway_workspace_busy', 'pre_send');
    const peer = this.listPeers().find(candidate => candidate.identity.agent_id === agentId && !candidate.disabled);
    if (!peer) throw deliveryError('p3394_peer_not_registered', 'pre_send');
    if (this.pending.has(envelope.session_id)) throw deliveryError('p3394_session_conflict', 'pre_send');
    if (hostBinding !== undefined) {
      const existing = this.findHostExecution(hostBinding);
      if (envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== agentId || !envelope.task_id
        || (existing && existing.peer !== agentId)) throw deliveryError('p3394_host_binding_peer', 'pre_send');
      if (existing) {
        // Only a durable known-pre-send failure permits another send. A submitted
        // snapshot may have lost its Stop receipt; require reconciliation.
        if (existing.status !== 'failed') throw deliveryError('p3394_execution_uncertain', 'uncertain');
        envelope = existing.envelope; // One immutable wire envelope across known pre-send attempts.
      }
    }
    const service = this.serviceChannelFor(peer, envelope, options.serviceDelivery, options.onDispatched);
    if (service) {
      try { await service.authorize(); }
      catch (error) { await service.channel.close(); throw error; }
      if (this.pending.has(envelope.session_id)) { await service.channel.close(); throw deliveryError('p3394_session_conflict', 'pre_send'); }
    }
    const channel = service?.channel ?? this.channelFor(peer);
    try { service?.submitted(false); outboxRecordSubmitted(envelope, agentId, hostBinding, undefined, undefined, options.serviceDelivery?.serviceBinding, replyConversation); }
    catch (error) { if (service) await service.channel.close(); throw error; }
    let wireAttempted = false;
    let sendReceipt: Promise<unknown> = Promise.resolve();
    let waiter!: PendingReply;
    const reply = new Promise<P3394OutboundReply>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', abort);
        if (this.pending.get(envelope.session_id) === waiter) this.pending.delete(envelope.session_id);
      };
      const abort = () => {
        if (this.pending.get(envelope.session_id) !== waiter) return;
        cleanup();
        if (!wireAttempted) {
          try { outboxMarkCancelled(envelope.message_id, true); }
          catch {
            // The submitted binding remains non-resendable after reload. We
            // know no wire send occurred, but cannot claim a durable Stop.
            reject(deliveryError('p3394_cancel_persistence_failed', 'pre_send', { aborted: true }));
            return;
          }
          reject(deliveryError('p3394_aborted', 'pre_send', { aborted: true }));
          return;
        }
        // Stop locally first. Cancellation is a separate control exchange, not
        // a successful original result. Wait for admission receipt/failure so
        // the control cannot overtake the original POST at the gateway.
        let stopDurable = true;
        try { outboxMarkCancelled(envelope.message_id); } catch { stopDurable = false; }
        void sendReceipt.catch(() => {}).then(async () => {
          try {
            const cancelCurrent = await options.authorizeCancellation?.();
            const authorizeCancel = () => { accountGuard?.(); cancelCurrent?.(); };
            authorizeCancel();
            if ((hostBinding || replyConversation) && this.userId?.() !== ownerUid) throw new Error('p3394_host_binding_account');
            await this.sendOnceWithOwner(agentId, cancelEnvelopeFor(envelope), envelope.message_id,
              { peer: agentId, envelope, ...(hostBinding ? { hostBinding } : {}), ownerUid: waiter.ownerUid, authorize: authorizeCancel, reauthorize: async () => {
                const fresh = await options.authorizeCancellation?.();
                return () => { accountGuard?.(); fresh?.(); };
              } });
            reject(deliveryError(stopDurable ? 'p3394_aborted' : 'p3394_cancel_persistence_failed', 'uncertain', { aborted: true, cancelDelivery: 'delivered' }));
          } catch {
            reject(deliveryError('p3394_cancel_delivery_failed', 'uncertain', { aborted: true, cancelDelivery: 'failed' }));
          }
        });
      };
      waiter = { resolve, reject, timer: undefined as unknown as NodeJS.Timeout, outboundMessageId: envelope.message_id,
        agentId, outboundEnvelope: envelope, hostBinding, replyConversation, ...(service ? {serviceDelivery:true,serviceBinding:options.serviceDelivery!.serviceBinding} : {}), terminalBackground:options.terminalBackground, ownerUid: ownerUid ?? this.userId?.(), accountGuard,onStream, cleanup, wireAttempted: () => wireAttempted,
        expire: () => {
          if (this.pending.get(envelope.session_id) !== waiter) return;
          cleanup();
          try { if ((hostBinding || replyConversation || service) && wireAttempted) outboxMarkUncertain(envelope.message_id); } catch { /* bound record remains excluded from replay */ }
          reject(deliveryError((hostBinding || replyConversation || service) && wireAttempted ? 'p3394_execution_uncertain' : 'p3394_reply_timeout',
            wireAttempted ? 'uncertain' : 'pre_send'));
        } };
      this.pending.set(envelope.session_id, waiter);
      this.refreshReplyTimeout(envelope.session_id, waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
    // Return the waiter immediately, including while manifest negotiation is
    // pending. The shared channel belongs to other turns; never close it on Stop.
    void (async () => {
      try {
        if (service) await service.negotiate();
        else if (hostBinding) await this.dialBoundChannel(channel, agentId);
        else await channel.dial(agentId);
        accountGuard?.();
        if ((hostBinding || replyConversation) && this.userId?.() !== ownerUid) {
          throw deliveryError('p3394_host_binding_account', 'pre_send', { recoveryAllowed: false });
        }
        if (signal?.aborted || this.pending.get(envelope.session_id) !== waiter) return;
        const beforeSend=await options.authorizeBeforeSend?.();
        if (service) await service.authorize();
        accountGuard?.();beforeSend?.();
        // Authorization may outlive Stop/expiry and a replacement on this same
        // session. Only the original still-live waiter may write or attempt wire.
        if (signal?.aborted || this.pending.get(envelope.session_id) !== waiter) return;
        if (hostBinding || replyConversation || service) outboxMarkUncertain(envelope.message_id); // persist BEFORE wire attempt
        wireAttempted = true;
        if (!service) options.onDispatched?.();
        sendReceipt = new P3394OutboundClient(channel).send(envelope);
        await sendReceipt;
        // A fast reply or Stop already owns its terminal status. Never reopen it.
        if (this.pending.get(envelope.session_id) === waiter && !waiter.accepted) outboxMarkSent(envelope.message_id);
      } catch (error) {
        if (this.pending.get(envelope.session_id) !== waiter) return;
        waiter.cleanup?.();
        const message = error instanceof Error ? error.message : String(error);
        let report = message;
        let recoveryAllowed = !wireAttempted && (error as { recoveryAllowed?: boolean }).recoveryAllowed !== false;
        try {
          if ((!hostBinding && !replyConversation && !service) || !wireAttempted) outboxMarkFailed(envelope.message_id, message);
        } catch (storageError) {
          // The write-ahead failure must reject the owned waiter even when the
          // failure receipt itself cannot be written. No wire attempt occurred.
          report = storageError instanceof Error ? storageError.message : String(storageError);
          recoveryAllowed = false;
        }
        waiter.reject(deliveryError((hostBinding || replyConversation || service) && wireAttempted ? 'p3394_execution_uncertain' : report,
          wireAttempted ? 'uncertain' : 'pre_send', { recoveryAllowed }));
      }
    })();
    return service ? reply.finally(() => service.channel.close()) : reply;
  }

  /** Same hub/channel/outbox control path, usable by F3b with a trusted binding.
   * Delivery receipt confirms transport only; it does NOT prove remote kill. */
  async cancelHostExecution(binding: P3394HostExecutionBinding): Promise<void> {
    const record = this.findHostExecution(binding);
    if (!record || !record.envelope.task_id || record.envelope.recipients.length !== 1
      || record.envelope.recipients[0].agent_id !== record.peer) throw new Error('p3394_host_binding_missing');
    if (record.status === 'submitted' || record.status === 'failed' || record.status === 'completed' || record.error === 'p3394_aborted_before_send') {
      throw new Error('p3394_host_binding_not_cancellable');
    }
    outboxMarkCancelled(record.message_id);
    await this.sendOnce(record.peer, cancelEnvelopeFor(record.envelope), record.message_id);
  }

  /** Exact LOCAL background association, including phase1's completed outbox
   * marker. User Stop owns this call; delivery does not verify remote kill. */
  async cancelPersistedBackground(binding:P3394HostExecutionBinding,jobId:string,authorize:()=>void):Promise<void> {
    const account=this.captureAccountGuard?.(binding.uid);account?.();authorize();
    const job=getBackgroundJob(binding.uid,jobId);
    if(!job||job.hostBindingError||!job.outboundWire||!isDeepStrictEqual(job.hostBinding,binding)
      ||job.state!=='pending'&&!(job.result&&backgroundExecutionIsUnknown(job.result)))throw new Error('p3394_background_cancel_owner');
    const record=outboxFindBackgroundOrigin({session_id:job.session_id,task_id:job.task_id} as P3394Envelope,job.outboundWire.message_id);
    if(!record||record.peer!==job.peer||!isDeepStrictEqual(record.hostBinding,binding)
      ||!isDeepStrictEqual(backgroundOutboundWire(record.envelope),job.outboundWire)
      ||!['completed','sent','uncertain','cancelled'].includes(record.status))throw new Error('p3394_background_cancel_wire');
    const fence=()=>{account?.();authorize();const current=getBackgroundJob(binding.uid,jobId);
      if(!isDeepStrictEqual(current,job))throw new Error('p3394_background_cancel_changed');};
    fence();outboxMarkCancelled(record.message_id);
    await this.sendOnceWithOwner(record.peer,cancelEnvelopeFor(record.envelope),record.message_id,{...record,authorize:fence});
  }

  /**
   * Delivery-only send: delivers an envelope to a registered peer and
   * resolves on the delivery receipt — no reply is expected and no pending
   * reply waiter is registered (P1-3).
   *
   * Why this exists: some outbound envelopes are terminal confirmations
   * (the peer-forward relay carries the final result back to the original
   * sender, an error relay, …). Older code routed those through sendAndWait,
   * which registered a reply waiter keyed on session_id and held a `sent`
   * outbox record until a reply arrived. The sender never replies to a
   * terminal confirmation, so every such relay leaked a waiter for the full
   * replyTimeoutMs AND stayed in the outbox replay set — the bridge re-sent
   * it on every restart. sendOnce completes the outbox record as soon as the
   * delivery receipt is observed, so nothing lingers and nothing replays.
   */
  async sendOnce(agentId: string, envelope: P3394Envelope, cancelFor?: string, delegation?: P3394DelegationDeliveryOptions, serviceDelivery?: P3394ServiceDeliveryOptions): Promise<void> {
    return this.sendOnceWithOwner(agentId, envelope, cancelFor, undefined, delegation, serviceDelivery);
  }

  /** Same delivery-only path. A live Stop already owns a validated local
   * snapshot; unrelated ledger corruption cannot revoke that ownership. */
  private async sendOnceWithOwner(
    agentId: string, envelope: P3394Envelope, cancelFor?: string,
    liveOwner?: { peer: string; envelope: P3394Envelope; hostBinding?: P3394HostExecutionBinding; ownerUid?: string;authorize?:()=>void;reauthorize?:()=>Promise<()=>void> },
    delegation?: P3394DelegationDeliveryOptions,
    serviceDelivery?: P3394ServiceDeliveryOptions,
  ): Promise<void> {
    if (delegation && serviceDelivery && delegation.delegationBinding.uid !== serviceDelivery.uid) throw new Error('p3394_service_binding_changed');
    if (delegation && (!validateDelegationDeliveryBinding(delegation.delegationBinding) || typeof delegation.authorize !== 'function'
      || cancelFor || liveOwner)) throw new Error('p3394_delegation_binding_invalid');
    const account = delegation ? this.captureAccountGuard?.(delegation.delegationBinding.uid) : undefined;
    const checkDelegation = () => {
      if (!delegation) return;
      account?.(); delegation.authorize();
      if (this.userId?.() !== delegation.delegationBinding.uid) throw new Error('p3394_delegation_account');
    };
    checkDelegation();
    if (delegation && outboxListRecords().some(record => record.delegationBinding?.uid === delegation.delegationBinding.uid
      && record.delegationBinding.parentTaskId === delegation.delegationBinding.parentTaskId)) throw new Error('p3394_delegation_already_submitted');
    const peer = this.listPeers().find((candidate) => candidate.identity.agent_id === agentId && !candidate.disabled);
    if (!peer) throw new Error('p3394_peer_not_registered');
    const service = this.serviceChannelFor(peer, envelope, serviceDelivery);
    if (service) {
      try { await service.authorize(); }
      catch (error) { await service.channel.close(); throw error; }
    }
    // Same transactional outbox discipline as sendAndWait: persist the
    // envelope before the wire write so a crash before delivery can replay it.
    const owner = liveOwner ?? (cancelFor ? outboxListRecords().find(record => record.message_id === cancelFor && record.hostBinding) : undefined);
    let currentCancelAuthorization = liveOwner?.authorize;
    const checkCancelOwner = () => {
      checkDelegation();
      currentCancelAuthorization?.();
      if (!owner) return;
      const ownerUid = owner.hostBinding?.uid ?? liveOwner?.ownerUid;
      if ((owner.hostBinding && !validateHostExecutionBinding(owner.hostBinding))
        || (ownerUid !== undefined && ownerUid !== this.userId?.())
        || owner.envelope.message_id !== cancelFor || owner.peer !== agentId
        || JSON.stringify(envelope) !== JSON.stringify(cancelEnvelopeFor(owner.envelope))) throw new Error('p3394_host_binding_cancel');
    };
    checkCancelOwner();
    let wireAttempted = false;
    let submitted = false;
    try {
      if (service?.submitted(true)) return;
      outboxRecordSubmitted(envelope, agentId, undefined, cancelFor, delegation?.delegationBinding, serviceDelivery?.serviceBinding);
      submitted = true;
      const channel = service?.channel ?? this.channelFor(peer);
      if (service) await service.negotiate();
      else if (owner?.hostBinding || delegation) await this.dialBoundChannel(channel, agentId);
      else await channel.dial(agentId);
      // Local Stop lifecycle may settle during negotiation. Re-read the same
      // original binding after the await; do not reuse a now-stale file proof.
      if (liveOwner?.reauthorize) currentCancelAuthorization = await liveOwner.reauthorize();
      if (service) await service.authorize();
      checkCancelOwner();
      if (delegation || service) outboxMarkUncertain(envelope.message_id);
      wireAttempted = true;
      await new P3394OutboundClient(channel).send(envelope);
      outboxMarkSent(envelope.message_id);
      // Delivery receipt IS the terminal confirmation for this envelope (no
      // reply is expected). Complete the record so it leaves the replay set.
      outboxMarkCompleted(envelope.message_id);
    } catch (error) {
      // Delivery failed: fail-closed. The record stays submitted/sent-in-progress
      // (outboxMarkFailed) so recovery can retry; the caller sees the error.
      if (service) {
        if (submitted && !wireAttempted) outboxMarkFailed(envelope.message_id, 'p3394_service_pre_send_failed');
        throw deliveryError(error instanceof Error ? error.message : 'p3394_service_send_failed', wireAttempted || (error as {deliveryPhase?:string})?.deliveryPhase === 'uncertain' ? 'uncertain' : 'pre_send', { recoveryAllowed: false });
      }
      outboxMarkFailed(envelope.message_id, error instanceof Error ? error.message : String(error));
      throw error;
    } finally { if (service) await service.channel.close(); }
    log.info('P3394 outbound sendOnce (delivery receipt)', { peer: agentId, session_id: envelope.session_id, message_id: envelope.message_id });
  }

  /**
   * Phase 1 (`extensions.background.phase === 'accepted'`) resolved inside
   * `tryResolveReply`. Persist the job *before* the caller can observe the
   * resolution, so a crash between accepted and finished still leaves a
   * replayable record.
   */
  private acceptBackground(waiter: PendingReply, accepted: P3394BackgroundAccepted): void {
    const uid = this.backgroundUid();
    if (!uid) {
      if (waiter.hostBinding || waiter.replyConversation) throw new Error('p3394_host_binding_account');
      log.warn('P3394 background accepted without an active user; job not persisted', { job_id: accepted.job_id });
      return;
    }
    try {
      if (waiter.replyConversation && (uid !== waiter.replyConversation.uid
        || accepted.job_id !== backgroundJobId(waiter.agentId, waiter.outboundEnvelope.task_id || ''))) {
        throw new Error('p3394_background_owner_conflict');
      }
      if (waiter.hostBinding) {
        if (uid !== waiter.hostBinding.uid || accepted.job_id !== backgroundJobId(waiter.agentId, waiter.outboundEnvelope.task_id || '')) {
          throw new Error('p3394_background_owner_conflict');
        }
        const origin = outboxFindBackgroundOrigin(waiter.outboundEnvelope, waiter.outboundMessageId);
        if (!origin || origin.peer !== waiter.agentId || !isDeepStrictEqual(origin.hostBinding, waiter.hostBinding)
          || !isDeepStrictEqual(origin.envelope, waiter.outboundEnvelope)) throw new Error('p3394_background_origin_conflict');
      }
      const existing = getBackgroundJob(uid, accepted.job_id);
      if (existing) {
        if (waiter.hostBinding && (existing.hostBindingError || !isDeepStrictEqual(existing.hostBinding, waiter.hostBinding)
          || !isDeepStrictEqual(existing.outboundWire, backgroundOutboundWire(waiter.outboundEnvelope)))) {
          throw new Error('p3394_background_owner_conflict');
        }
        if (waiter.replyConversation && (existing.peer !== waiter.agentId || existing.conversation_id !== waiter.replyConversation.cid
          || existing.session_id !== waiter.outboundEnvelope.session_id || existing.task_id !== waiter.outboundEnvelope.task_id)) {
          throw new Error('p3394_background_owner_conflict');
        }
        // Gateway retried phase 1 (at-least-once): keep the original deadline
        // and watchdog instead of extending it on every duplicate.
        if (existing.state === 'pending') this.armBackgroundWatchdog(existing);
        return;
      }
      const acceptedAt = new Date(this.now()).toISOString();
      const ext = waiter.outboundEnvelope.extensions ?? {};
      let conversationId = waiter.replyConversation?.cid;
      if (!conversationId) {
        try { conversationId = this.conversationIdFor?.(waiter.outboundEnvelope.session_id) || undefined; } catch { /* legacy fallback */ }
      }
      const job: P3394BackgroundJobRecord = {
        job_id: accepted.job_id,
        peer: waiter.agentId,
        reply_endpoint: typeof ext.reply_endpoint === 'string' ? ext.reply_endpoint : '',
        reply_token: typeof ext.reply_token === 'string' ? ext.reply_token : '',
        deadline: new Date(this.now() + this.backgroundJobDeadlineMs).toISOString(),
        state: 'pending',
        accepted_at: acceptedAt,
        updated_at: acceptedAt,
        session_id: waiter.outboundEnvelope.session_id,
        ...(waiter.hostBinding ? { hostBinding: structuredClone(waiter.hostBinding),
          outboundWire: backgroundOutboundWire(waiter.outboundEnvelope), conversation_id: waiter.hostBinding.cid }
          : conversationId ? { conversation_id: conversationId } : {}),
        ...(typeof waiter.outboundEnvelope.task_id === 'string' ? { task_id: waiter.outboundEnvelope.task_id } : {}),
        ...(accepted.eta_seconds ? { eta_seconds: accepted.eta_seconds } : {}),
      };
      const saved = putBackgroundJob(uid, job);
      this.armBackgroundWatchdog(saved);
      log.info('P3394 background job accepted', {
        job_id: saved.job_id,
        peer: saved.peer,
        deadline: saved.deadline,
      });
    } catch (error) {
      if (waiter.hostBinding || waiter.replyConversation) throw error;
      // Persistence failure must not turn an accepted task into a rejected
      // turn; it only loses replay (the live phase-2 path can still deliver).
      log.warn('P3394 background job could not be recorded', {
        job_id: accepted.job_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private backgroundUid(): string | null {
    try {
      const uid = this.userId?.();
      return uid ? String(uid) : null;
    } catch {
      return null;
    }
  }

  private armBackgroundWatchdog(job: P3394BackgroundJobRecord): void {
    this.clearBackgroundTimer(job.job_id);
    const uid = this.backgroundUid();
    if (!uid) return;
    const deadline = Date.parse(job.deadline);
    const delay = Number.isFinite(deadline) ? Math.max(0, deadline - this.now()) : 0;
    const timer = setTimeout(() => { this.onBackgroundDeadline(uid, job.job_id); }, delay);
    timer.unref?.();
    this.backgroundTimers.set(job.job_id, timer);
  }

  private clearBackgroundTimer(jobId: string): void {
    const timer = this.backgroundTimers.get(jobId);
    if (!timer) return;
    clearTimeout(timer);
    this.backgroundTimers.delete(jobId);
  }

  private clearBackgroundRetryTimer(jobId: string): void {
    const timer = this.backgroundRetryTimers.get(jobId);
    if (!timer) return;
    clearTimeout(timer);
    this.backgroundRetryTimers.delete(jobId);
  }

  private onBackgroundDeadline(uid: string, jobId: string): void {
    this.backgroundTimers.delete(jobId);
    if (this.backgroundUid() !== uid) return;
    const job = getBackgroundJob(uid, jobId);
    if (!job || job.state !== 'pending') return;
    const result = backgroundTimeoutResult(jobId);
    const updated = patchBackgroundJob(uid, jobId, { state: 'timeout', result }) ?? job;
    if (job.hostBinding || job.hostBindingError) {
      if(job.hostBinding&&!job.hostBindingError)void this.diagnoseBackgroundUncertainty(uid,updated);
      return; // Local ceiling is NOT remote terminal authority.
    }
    log.warn('P3394 background job timed out locally', { job_id: jobId, peer: job.peer });
    void this.startBackgroundDelivery(updated, result);
  }

  private diagnoseBackgroundUncertainty(uid:string,job:P3394BackgroundJobRecord):Promise<void> {
    const active=this.backgroundDeliveries.get(job.job_id);if(active)return active;
    const account=this.captureAccountGuard?.(uid);account?.();
    const run=(async()=>{try{account?.();await this.retainBackgroundUncertainty?.(uid,job);account?.();}
      catch(error){log.warn('original background deadline remains unknown',{job_id:job.job_id,error:logErrorRef(error)});}
    })().finally(()=>this.backgroundDeliveries.delete(job.job_id));
    this.backgroundDeliveries.set(job.job_id,run);return run;
  }

  /** Admission replay cannot hide an earlier failed bound phase-1 write.
   * This is read-only: no synthetic waiter or automatic resend/reconciliation. */
  reconsultBackgroundAcceptance(envelope: P3394Envelope): void {
    const accepted = parseBackgroundAccepted(envelope.extensions?.background);
    if (!accepted) throw new Error('p3394_background_acceptance_invalid');
    const origin = outboxFindBackgroundOrigin(envelope);
    if (!origin?.hostBinding) return; // Generic/unbound replay stays no-execution.
    const uid = this.backgroundUid();
    if (!uid || origin.hostBinding.uid !== uid || !replyOwns(envelope, origin.envelope, origin.peer)
      || envelope.reply_to !== origin.message_id || envelope.recipients.length !== 1) throw new Error('p3394_background_origin_conflict');
    const job = getBackgroundJob(uid, accepted.job_id);
    if (!job || job.hostBindingError || origin.status !== 'completed'
      || !isDeepStrictEqual(job.hostBinding, origin.hostBinding)
      || !isDeepStrictEqual(job.outboundWire, backgroundOutboundWire(origin.envelope))) throw new Error('p3394_background_acceptance_uncertain');
  }

  /** Local registration seam for B2; never exposed through UMF/model tools. */
  setOwnedBackgroundConsumer(consumer: P3394OwnedBackgroundConsumer): void {
    if (this.ownedBackgroundConsumer || this.ownedBackgroundDeliveries.size) throw new Error('p3394_owned_background_consumer_installed');
    this.ownedBackgroundConsumer = consumer;
  }

  /** Actual terminal transport boundary. Strict ownership is resolved before
   * missing-job adoption or legacy outbox markers can confer any authority. */
  async deliverBackgroundResultAwaited(envelope: P3394Envelope): Promise<void> {
    const result = parseBackgroundFinished(envelope.extensions?.background);
    if (envelope.extensions?.forward_to !== undefined) throw new Error('p3394_background_forward_invalid');
    if (!result) throw new Error('p3394_background_result_invalid');
    for (const proof of [envelope.extensions, envelope.extensions?.background]) {
      if (proof && typeof proof === 'object' && ['hostBinding', 'hostBindingError', 'outboundWire', 'resultWire'].some(key =>
        Object.prototype.hasOwnProperty.call(proof, key))) throw new Error('p3394_background_remote_proof');
    }
    const uid = this.backgroundUid();
    if (!uid) throw new Error('p3394_host_binding_account');
    let job = getBackgroundJob(uid, result.job_id);
    if (job?.hostBindingError) throw new Error('p3394_host_binding_invalid');
    const origin = outboxFindBackgroundOrigin(envelope, job?.outboundWire?.message_id);
    if (origin?.hostBinding && origin.hostBinding.uid !== uid) throw new Error('p3394_host_binding_account');
    if (job?.hostBinding || origin?.hostBinding) {
      this.captureAccountGuard?.(uid)();
      if (!origin?.hostBinding || origin.hostBinding.uid !== uid
        || !replyOwns(envelope, origin.envelope, origin.peer) || envelope.reply_to !== origin.message_id
        || envelope.recipients.length !== 1 || origin.envelope.recipients.length !== 1
        || result.job_id !== backgroundJobId(origin.peer, origin.envelope.task_id || '')
        || !['sent', 'uncertain', 'completed'].includes(origin.status)) throw new Error('p3394_background_origin_conflict');
      const wire = backgroundOutboundWire(origin.envelope);
      if (job && (!isDeepStrictEqual(job.hostBinding, origin.hostBinding) || job.peer !== origin.peer
        || job.session_id !== wire.session_id || job.task_id !== wire.task_id
        || !isDeepStrictEqual(job.outboundWire, wire))) throw new Error('p3394_background_owner_conflict');
      // Only independently verified LOCAL current-account outbox proof may
      // reconstruct a missing row. Quarantine/declared invalid never gets here.
      if (!job) {
        if (loadBackgroundJobs(uid).some(other => other.outboundWire?.message_id === origin.message_id)) throw new Error('p3394_background_job_conflict');
        const now = new Date(this.now()).toISOString();
        job = putBackgroundJob(uid, { job_id: result.job_id, peer: origin.peer, reply_endpoint: '', reply_token: '',
          deadline: now, state: 'pending', accepted_at: now, updated_at: now, session_id: wire.session_id, task_id: wire.task_id,
          conversation_id: origin.hostBinding.cid, hostBinding: structuredClone(origin.hostBinding), outboundWire: wire });
      }
      const terminalWire = { message_id: envelope.message_id, idempotency_key: envelope.idempotency_key };
      if (job.state === 'timeout' || job.state === 'isolated' || job.state === 'discarded'
        // Gateway restart/retry generates a new transport message_id with the
        // same stable phase/job idempotency key. The first retained wire stays
        // authoritative for settlement/readback; only its nonce may differ.
        || (job.result && (!isDeepStrictEqual(job.result, result)
          || !job.resultWire || job.resultWire.idempotency_key !== terminalWire.idempotency_key))) {
        throw new Error('p3394_background_result_conflict');
      }
      if (!job.result) {
        job = patchBackgroundJob(uid, job.job_id, { state: 'finished', result, resultWire: terminalWire })!;
        this.clearBackgroundTimer(job.job_id);
      }
      // The first terminal is durable BEFORE the original caller resumes.
      // Release before consumer awaits the bus's own normal terminal receipt.
      const waiter=this.pending.get(job.session_id);
      if(waiter?.terminalBackground && isDeepStrictEqual(waiter.hostBinding,job.hostBinding)
        && waiter.outboundMessageId===job.outboundWire?.message_id && waiter.agentId===job.peer) {
        await waiter.accepted;
        waiter.accountGuard?.();
        if(this.pending.get(job.session_id)!==waiter)throw new Error('p3394_original_waiter_retired');
        waiter.cleanup?.();clearTimeout(waiter.timer);
        const text=result.outcome==='completed' ? result.summary||'' : '[p3394_gateway_error] '+(result.error?.message||result.summary||result.outcome);
        if(backgroundExecutionIsUnknown(result)) waiter.reject(deliveryError(result.error?.message||'p3394_background_execution_unknown','uncertain',{recoveryAllowed:false}));
        else waiter.resolve({text,envelope});
      }
      await this.startOwnedBackgroundDelivery(uid, job, envelope);
      return;
    }
    if (origin?.replyConversation) {
      const replyConversation = origin.replyConversation;
      this.captureAccountGuard?.(uid)();
      if (replyConversation.uid !== uid || envelope.reply_to !== origin.message_id
        || !replyOwns(envelope, origin.envelope, origin.peer) || envelope.recipients.length !== 1
        || result.job_id !== backgroundJobId(origin.peer, origin.envelope.task_id || '')
        || !['sent', 'uncertain', 'completed'].includes(origin.status)
        || job && (job.peer !== origin.peer || job.session_id !== origin.envelope.session_id
          || job.task_id !== origin.envelope.task_id || job.conversation_id !== replyConversation.cid)) {
        throw new Error('p3394_background_origin_conflict');
      }
    }
    this.deliverBackgroundResultLegacy(envelope, origin?.replyConversation?.cid);
  }

  private ownedReceipt(job: P3394BackgroundJobRecord): P3394OwnedBackgroundDeliveryReceipt {
    if (!job.hostBinding || !job.outboundWire || !job.result || !job.resultWire) throw new Error('p3394_background_receipt_missing');
    return { status: 'delivered', job_id: job.job_id, hostBinding: job.hostBinding,
      outboundWire: job.outboundWire, result: job.result, resultWire: job.resultWire };
  }

  private startOwnedBackgroundDelivery(uid: string, job: P3394BackgroundJobRecord, envelope?: P3394Envelope): Promise<void> {
    const accountGuard = this.captureAccountGuard?.(uid);
    accountGuard?.();
    const key = JSON.stringify([uid, job.job_id]);
    const existing = this.ownedBackgroundDeliveries.get(key);
    // A joining callback has its own account-generation boundary too.
    if (existing) return existing.then(() => { accountGuard?.(); });
    const run = (async () => {
      const expected = this.ownedReceipt(job);
      const assertCurrent = () => {
        accountGuard?.();
        if (this.backgroundUid() !== uid) throw new Error('p3394_host_binding_account');
        const current = getBackgroundJob(uid, job.job_id);
        if (!current || current.hostBindingError || !isDeepStrictEqual(this.ownedReceipt(current), expected)
          || !['finished', 'delivered'].includes(current.state)) throw new Error('p3394_background_owner_conflict');
        const origin = outboxFindBackgroundOrigin(envelope ?? { session_id: job.session_id, task_id: job.task_id } as P3394Envelope, job.outboundWire!.message_id);
        if (!origin || origin.peer !== job.peer || !isDeepStrictEqual(origin.hostBinding, job.hostBinding)
          || !isDeepStrictEqual(backgroundOutboundWire(origin.envelope), job.outboundWire)
          || !['sent', 'uncertain', 'completed'].includes(origin.status)) throw new Error('p3394_background_origin_conflict');
        return current;
      };
      if (assertCurrent().state !== 'delivered' || this.revalidateDeliveredBackground) {
        if (!this.ownedBackgroundConsumer) throw new Error('p3394_owned_background_consumer_missing');
        const receipt = await this.ownedBackgroundConsumer(uid, structuredClone({ job, result: job.result!, ...(envelope ? { envelope } : {}) }));
        if (!isDeepStrictEqual(receipt, expected)) throw new Error('p3394_owned_background_receipt_conflict');
        assertCurrent(); // account/Stop/conflicting disk write while sink awaited
        patchBackgroundJob(uid, job.job_id, { state: 'delivered', delivered_at: new Date(this.now()).toISOString(), last_error: undefined });
      }
      // A local legacy/global job-id marker alone is never owned authority.
      // If this append failed after the job write, retry only the marker.
      outboxMarkBackgroundResultDelivered(job.job_id);
    })().finally(() => { this.ownedBackgroundDeliveries.delete(key); });
    // Preserve rejection for HTTP/flush callers, also safe for sync legacy users.
    void run.catch(() => {});
    this.ownedBackgroundDeliveries.set(key, run);
    return run;
  }

  /** Phase 2 (`background.finished`). Returns true when the envelope was a
   *  background result and must not continue through the normal inbound task
   *  path; false when it is an ordinary envelope. Idempotent by job_id.
   *
   *  Delivery itself is asynchronous (it can be a conversation write), but the
   *  inbound pipeline is synchronous: the terminal payload is persisted before
   *  this returns, and the actual sink write runs through
   *  `startBackgroundDelivery` so a crash cannot lose the result. */
  deliverBackgroundResult(envelope: P3394Envelope): boolean {
    if (!parseBackgroundFinished(envelope.extensions?.background)) return false;
    void this.deliverBackgroundResultAwaited(envelope).catch(() => {});
    return true;
  }

  private deliverBackgroundResultLegacy(envelope: P3394Envelope, conversationId?: string): boolean {
    const result = parseBackgroundFinished(envelope.extensions?.background);
    if (!result) return false;
    const uid = this.backgroundUid();
    if (!uid) {
      log.warn('P3394 background result dropped: no active user', { job_id: result.job_id, peer: envelope.sender.agent_id });
      return true;
    }
    let job = getBackgroundJob(uid, result.job_id);
    if (!job) {
      // Ledger missing (fresh install/corrupt file): adopt the result so a
      // duplicate can still be deduped by the outbox job_id marker.
      const now = new Date(this.now()).toISOString();
      job = putBackgroundJob(uid, {
        job_id: result.job_id,
        peer: envelope.sender.agent_id,
        reply_endpoint: '',
        reply_token: '',
        deadline: now,
        state: 'finished',
        accepted_at: now,
        updated_at: now,
        session_id: envelope.session_id,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(typeof envelope.task_id === 'string' ? { task_id: envelope.task_id } : {}),
        result,
      });
    } else {
      if (job.state === 'delivered' || job.state === 'discarded' || job.state === 'isolated') {
        log.info('P3394 background result already settled; duplicate ignored', { job_id: result.job_id, state: job.state });
        return true;
      }
      if (outboxBackgroundResultDelivered(job.job_id)) {
        this.markBackgroundDelivered(uid, job.job_id);
        return true;
      }
      // A finished frame supersedes a pending watchdog: the gateway reported
      // the real outcome before our local ceiling.
      this.clearBackgroundTimer(job.job_id);
      job = patchBackgroundJob(uid, job.job_id, { state: 'finished', result }) ?? job;
    }
    void this.startBackgroundDelivery(job, result);
    return true;
  }

  /** Dedupe in-flight conversation writes per job_id (a duplicate phase 2 must
   *  not race the first delivery). */
  private startBackgroundDelivery(job: P3394BackgroundJobRecord, result: P3394BackgroundFinished): Promise<void> {
    const existing = this.backgroundDeliveries.get(job.job_id);
    if (existing) return existing;
    const run = this.deliverBackgroundJob(job, result)
      .catch((error) => {
        // Never let a disk/sink failure become an unhandled rejection: the job
        // stays `finished` and the next boot replay retries it.
        log.warn('P3394 background delivery failed unexpectedly', {
          job_id: job.job_id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.backgroundDeliveries.delete(job.job_id);
      });
    this.backgroundDeliveries.set(job.job_id, run);
    return run;
  }

  /** Await every in-flight background delivery (tests / graceful shutdown). */
  async flushBackgroundDeliveries(): Promise<void> {
    await Promise.all([...this.backgroundDeliveries.values(), ...this.ownedBackgroundDeliveries.values()]);
  }

  private markBackgroundDelivered(uid: string, jobId: string): void {
    const job = getBackgroundJob(uid, jobId);
    if (!job || job.state === 'delivered') return;
    patchBackgroundJob(uid, jobId, {
      state: 'delivered',
      delivered_at: new Date(this.now()).toISOString(),
      last_error: undefined,
    });
    outboxMarkBackgroundResultDelivered(jobId);
  }

  private async deliverBackgroundJob(job: P3394BackgroundJobRecord, result: P3394BackgroundFinished): Promise<void> {
    const uid = this.backgroundUid();
    if (!uid) return;
    if (job.hostBindingError) throw new Error('p3394_host_binding_invalid');
    if (job.hostBinding) {
      if (job.state === 'timeout') return;
      await this.startOwnedBackgroundDelivery(uid, job);
      return;
    }
    // Terminal dedupe (job_id is the idempotency key): a duplicate phase 2 or
    // a restart replay after success must never enter the conversation twice.
    if (outboxBackgroundResultDelivered(job.job_id)) {
      this.markBackgroundDelivered(uid, job.job_id);
      return;
    }
    if (outboxBackgroundResultStatus(job.job_id) === 'isolated') {
      patchBackgroundJob(uid, job.job_id, { state: 'isolated' });
      return;
    }
    if (!outboxRecordBackgroundResult(job.job_id, job.peer)) {
      if (outboxBackgroundResultDelivered(job.job_id)) this.markBackgroundDelivered(uid, job.job_id);
      return;
    }
    const sink = this.deliverBackgroundResultToConversation;
    try {
      if (!sink) throw new Error('p3394_background_delivery_sink_missing');
      const outcome = await sink({ result, job });
      if (outcome === 'discarded') {
        // Failure-mode table: the originating conversation was deleted → drop
        // with a warning and never retry.
        patchBackgroundJob(uid, job.job_id, {
          state: 'discarded',
          delivered_at: new Date(this.now()).toISOString(),
        });
        outboxMarkBackgroundResultDelivered(job.job_id);
        log.warn('P3394 background result discarded (conversation gone)', { job_id: job.job_id, peer: job.peer });
        return;
      }
      this.markBackgroundDelivered(uid, job.job_id);
      log.info('P3394 background result delivered', { job_id: job.job_id, peer: job.peer, outcome: result.outcome });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const attempts = outboxRecordBackgroundResultFailure(job.job_id, message);
      const updated = patchBackgroundJob(uid, job.job_id, { attempts, last_error: message }) ?? job;
      if (attempts >= this.isolateAfterAttempts) {
        patchBackgroundJob(uid, job.job_id, { state: 'isolated' });
        outboxMarkBackgroundResultIsolated(job.job_id, message);
        log.warn('P3394 background result isolated', { job_id: job.job_id, attempts, error: message });
        return;
      }
      log.warn('P3394 background result delivery deferred', { job_id: job.job_id, attempts, error: message });
      this.scheduleBackgroundRetry(updated, result, attempts);
    }
  }

  private scheduleBackgroundRetry(job: P3394BackgroundJobRecord, result: P3394BackgroundFinished, attempts: number): void {
    this.clearBackgroundRetryTimer(job.job_id);
    // Keep a short retry from racing the caller's completion continuation.
    // On Windows, a 0–1 ms timer can fire while `flushBackgroundDeliveries`
    // is yielding to the event loop, making the first retry appear as a
    // duplicate delivery. A small floor preserves prompt retries while giving
    // the durable first-attempt state one turn to settle.
    const delay = Math.max(10, this.backgroundRetryDelayMs(attempts));
    const timer = setTimeout(() => {
      this.backgroundRetryTimers.delete(job.job_id);
      const uid = this.backgroundUid();
      if (!uid) return;
      const current = getBackgroundJob(uid, job.job_id);
      if (!current || (current.state !== 'finished' && current.state !== 'timeout')) return;
      void this.deliverBackgroundJob(current, current.result ?? result);
    }, delay);
    timer.unref?.();
    this.backgroundRetryTimers.set(job.job_id, timer);
  }

  /** Startup replay (decision 2, step 4): every job that has not entered the
   *  conversation is revisited exactly once per boot.
   *
   *  - finished/timeout with a recorded result → deliver (idempotent);
   *  - pending past its ceiling → synthesize `timeout` and deliver;
   *  - pending within its ceiling → re-arm the watchdog.
   */
  async replayBackgroundJobs(): Promise<{ replayed: number; timedOut: number; delivered: number; isolated: number; deferred: number }> {
    const uid = this.backgroundUid();
    const outcome = { replayed: 0, timedOut: 0, delivered: 0, isolated: 0, deferred: 0 };
    if (!uid) return outcome;
    const replayedJobIds = listUndeliveredBackgroundJobs(uid).map((job) => job.job_id);
    for (const job of listUndeliveredBackgroundJobs(uid)) {
      try {
        if (job.state === 'pending') {
          const deadline = Date.parse(job.deadline);
          if (!Number.isFinite(deadline) || deadline <= this.now()) {
            const result = backgroundTimeoutResult(job.job_id);
            const updated = patchBackgroundJob(uid, job.job_id, { state: 'timeout', result });
            if (updated) {
              outcome.timedOut += 1;
              if(updated.hostBinding&&!updated.hostBindingError)await this.diagnoseBackgroundUncertainty(uid,updated);
              else await this.startBackgroundDelivery(updated, result);
            }
          } else {
            this.armBackgroundWatchdog(job);
            outcome.deferred += 1;
          }
          continue;
        }
        if (job.result) {
          outcome.replayed += 1;
          await this.startBackgroundDelivery(job, job.result);
        }
      } catch (error) {
        log.warn('P3394 background job replay failed', {
          job_id: job.job_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const jobId of replayedJobIds) {
      const current = getBackgroundJob(uid, jobId);
      if (current?.state === 'delivered') outcome.delivered += 1;
      else if (current?.state === 'isolated') outcome.isolated += 1;
    }
    return outcome;
  }

  /** 桥启动重放：把 outbox 里 submitted/sent 的信封重发给对应 peer
   *  （at-least-once；对端按 idempotency_key 幂等）。不等待回复——
   *  回复到达时若没有 waiter，会照常进入会话流程。 */
  async replayOutbox(options: { isolateAfterAttempts?: number } = {}): Promise<{ replayed: number; failed: number; isolated: number }> {
    const isolateAfterAttempts = options.isolateAfterAttempts ?? 3;
    let replayed = 0;
    let failed = 0;
    let isolated = 0;
    for (const record of outboxListForReplay()) {
      try {
        const peer = this.listPeers().find((candidate) => candidate.identity.agent_id === record.peer && !candidate.disabled);
        if (!peer) throw new Error('p3394_peer_not_registered');
        const channel = this.channelFor(peer);
        await channel.dial(record.peer);
        await new P3394OutboundClient(channel).send(record.envelope);
        outboxMarkSent(record.message_id);
        replayed += 1;
        log.info('P3394 outbox replayed', { peer: record.peer, message_id: record.message_id });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Replay is a recovery attempt, not a terminal delivery decision: a
        // transiently unavailable peer stays in the replay set and never
        // consumes the record's budget. Configuration-level unreachability
        // (peer gone / no endpoint) never succeeds by retrying, so after the
        // configured attempts it is isolated — kept on disk, out of replay.
        const configLevel = message === 'p3394_peer_not_registered' || message === 'p3394_peer_has_no_endpoint';
        const attempts = configLevel ? outboxRecordReplayFailure(record.message_id, message) : 0;
        if (outboxReplayDecision(message, attempts, isolateAfterAttempts) === 'isolate') {
          outboxMarkIsolated(record.message_id, message);
          isolated += 1;
          log.warn('P3394 outbox record isolated', { peer: record.peer, message_id: record.message_id, attempts, error: message });
        } else {
          failed += 1;
          log.warn('P3394 outbox replay deferred', { peer: record.peer, message_id: record.message_id, attempts, error: message });
        }
      }
    }
    return { replayed, failed, isolated };
  }

  /** Whether a reply waiter is currently registered for this outbound session.
   *  A stable session (per scope and peer) has at most one in-flight envelope;
   *  while it awaits its reply, a second sendAndWait on the same session throws
   *  `p3394_session_conflict`. Callers that want to append another message to a
   *  busy session can wait for it to drain instead of failing instantly. */
  isSessionBusy(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /** Workspace rebinding must not stop another foreground or background
   * execution on the shared managed gateway. This is observation only. */
  isPeerBusy(agentId: string): boolean {
    if ([...this.pending.values()].some(waiter => waiter.agentId === agentId)) return true;
    const uid = this.backgroundUid();
    if (uid) {
      const records = outboxListRecords();
      // A delivered cancel means the peer gateway accepted the control frame and
      // aborts that turn; keeping the original `cancelled` record busy forever
      // would permanently wedge the workspace (no later turn could ever start).
      // Only a delivered cancel frees it: a failed/in-flight cancel stays
      // conservative, and a pre-send abort never touched the wire.
      const cancelDelivered = new Set(records
        .filter(record => record.cancelFor && (record.status === 'completed' || record.status === 'sent'))
        .map(record => record.cancelFor));
      if (records.some(record => record.hostBinding?.uid === uid && record.peer === agentId
        && record.error !== 'p3394_aborted_before_send'
        && (['uncertain', 'sent'].includes(record.status)
          || (record.status === 'cancelled' && !cancelDelivered.has(record.message_id))))) return true;
    }
    return !!uid && listUndeliveredBackgroundJobs(uid).some(job => job.peer === agentId && job.state === 'pending');
  }

  /** Synchronous admission shared with outbound sends. Holding it across the
   * owning manager's async rebind prevents a new job entering the old process. */
  tryReservePeerWorkspaceChange(agentId: string): P3394PeerWorkspaceChange | null {
    if (this.workspaceChanges.has(agentId) || this.isPeerBusy(agentId)) return null;
    this.workspaceChanges.add(agentId);
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.workspaceChanges.delete(agentId);
    };
    return {
      release,
      sendAndWait: (envelope, onStream, options) => {
        if (!held) return Promise.reject(new Error('p3394_gateway_workspace_busy'));
        // No await or caller callback between release and send admission:
        // sendAndWait installs pending synchronously before its first await.
        // The waiter (then any accepted background job) owns busy protection.
        release();
        return this.sendAndWait(agentId, envelope, onStream, options);
      },
    };
  }

  /** Bounded wait until the session's in-flight waiter drains (i.e. its reply
   *  matched or its timeout released it). Resolves true when free, false on
   *  timeout or abort. Used by the conversation turn path so a second message
   *  to the same workspace and peer waits for the previous
   *  turn to settle instead of failing with p3394_session_conflict. */
  async waitForSessionFree(sessionId: string, timeoutMs: number = this.replyTimeoutMs, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.has(sessionId)) {
      // 用户主动取消必须立即放行：等待中的调用方据此返回 aborted，
      // 而不是把取消拖到超时窗口结束。
      if (signal?.aborted) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return true;
  }

  /** Only orphan/late traffic needs the durable lookup. Corruption quarantines
   * replay, not independently validated live ownership. Explicit new requests
   * still pass to normal admission; orphan replies/ACKs must never do so. */
  private consumeUnmatchedReply(envelope: P3394Envelope): boolean {
    try {
      const records = outboxListRecords();
      const local = records.filter(record => record.replyConversation || record.hostBinding?.uid === this.userId?.() && record.hostBinding);
      for (const record of local) {
        if (!replyOwns(envelope, record.envelope, record.peer)) continue;
        if (envelope.reply_to === `${record.message_id}:cancel` && records.some(control =>
          control.cancelFor === record.message_id && control.message_id === envelope.reply_to
          && control.peer === record.peer && replyOwns(envelope, control.envelope, control.peer))) return true;
        if (envelope.reply_to === record.message_id
          && this.pending.get(envelope.session_id)?.outboundMessageId !== record.message_id) return true;
      }
    } catch {
      // No trustworthy durable match can be established. Consume reply/control
      // traffic rather than throwing after executor admission/dedupe or turning
      // it into a new task. This is NOT permission to settle an active waiter.
      return envelope.performative !== 'request';
    }
    return false;
  }

  /** Exact old-call retention also runs when this session has a NEW waiter. */
  private retainServiceReply(envelope: P3394Envelope): boolean {
    if (isPublicServiceAgentId(envelope.sender.agent_id) && envelope.reply_to) {
        const uid = this.userId?.();
        const account = uid ? this.captureAccountGuard?.(uid) : undefined;
        account?.();
        const original = outboxListRecords().find(row=>row.message_id===envelope.reply_to && row.serviceBinding?.uid===uid
          && row.serviceBinding.direction==='request' && serviceReplyMatches(envelope,row.envelope,row.peer));
        if (original?.serviceBinding) {
          account?.();
          outboxRecordServiceTerminal(original.serviceBinding,original.envelope,original.peer,envelope);
          return true;
        }
      }
    return false;
  }

  /** Inbound-pipeline hook: live ownership is checked without reading a ledger. */
  tryResolveReply(envelope: P3394Envelope): boolean {
    const waiter = this.pending.get(envelope.session_id);
    // Phase 2 is a terminal notification with no waiter. It is consumed by
    // `deliverBackgroundResult` in the executor; never let a duplicate fall
    // through into the task path (an empty/boilerplate message would wake the
    // Commander for nothing).
    const accepted = parseBackgroundAccepted(envelope.extensions?.background);
    const finished = parseBackgroundFinished(envelope.extensions?.background);
    if (finished) return true;
    if (waiter) {
      try{waiter.accountGuard?.();}catch{
        waiter.cleanup?.();clearTimeout(waiter.timer);this.pending.delete(envelope.session_id);
        const error=deliveryError('p3394_foreground_account_uncertain','uncertain',{recoveryAllowed:false});waiter.reject(error);throw error;
      }
      const ownerUid = waiter.hostBinding?.uid ?? waiter.ownerUid;
      if ((ownerUid !== undefined && ownerUid !== this.userId?.())
        || !replyOwns(envelope, waiter.outboundEnvelope, waiter.agentId)
        || (waiter.hostBinding || waiter.replyConversation || waiter.serviceDelivery ? envelope.reply_to !== waiter.outboundMessageId
          : !!envelope.reply_to && envelope.reply_to !== waiter.outboundMessageId)) {
        if (accepted && waiter.replyConversation && this.consumeUnmatchedReply(envelope)) return true;
        if (accepted && (waiter.hostBinding || waiter.replyConversation)) throw new Error('p3394_background_origin_conflict');
        if (this.retainServiceReply(envelope)) return true;
        return this.consumeUnmatchedReply(envelope);
      }
    }
    if (accepted) {
      if (waiter?.serviceDelivery) {
        waiter.cleanup?.(); outboxMarkUncertain(waiter.outboundMessageId);
        waiter.reject(deliveryError('p3394_service_execution_uncertain', 'uncertain', { recoveryAllowed: false }));
        return true;
      }
      if (!waiter) {
        this.reconsultBackgroundAcceptance(envelope);
        log.info('P3394 duplicate background accepted ignored', { job_id: accepted.job_id, session_id: envelope.session_id });
        return true;
      }
      if (typeof envelope.reply_to === 'string' && envelope.reply_to && waiter.outboundMessageId !== envelope.reply_to) {
        return false;
      }
      try {
        this.acceptBackground(waiter, accepted);
        // Resolve ONLY after both bound durability steps succeed. A remote
        // acceptance has already happened; failure is uncertain, never pre-send.
        outboxMarkCompleted(waiter.outboundMessageId);
      } catch (error) {
        waiter.cleanup?.();
        const uncertain = deliveryError('p3394_background_acceptance_uncertain', 'uncertain', { recoveryAllowed: false });
        waiter.reject(uncertain);
        throw uncertain;
      }
      if (waiter.terminalBackground) {
        const text=envelopeText(envelope);
        waiter.accepted ??= waiter.terminalBackground(accepted,text);
        void waiter.accepted.catch(error=>{waiter.cleanup?.();waiter.reject(error);});
        // Use the already declared job ceiling; no new model/global deadline.
        clearTimeout(waiter.timer);
        const job=getBackgroundJob(waiter.hostBinding!.uid,accepted.job_id)!;
        waiter.timer=setTimeout(()=>waiter.expire?.(),Math.max(1,Date.parse(job.deadline)-this.now()));
        try{waiter.onStream?.({kind:'progress',text,envelope});}catch{/* UI observer is not authority */}
        return true;
      }
      waiter.cleanup?.();
      clearTimeout(waiter.timer);
      this.pending.delete(envelope.session_id);
      const text = envelopeText(envelope);
      log.info('P3394 outbound background accepted', {
        session_id: envelope.session_id,
        from: envelope.sender.agent_id,
        job_id: accepted.job_id,
      });
      waiter.resolve({ text, envelope, kind: 'background', background: accepted });
      return true;
    }
    if (!waiter) {
      if (this.retainServiceReply(envelope)) return true;
      return this.consumeUnmatchedReply(envelope);
    }
    // 匹配粒度细化（S-03/S-04）：入站若带 reply_to，必须回指向本 waiter 期待
    // 的出站消息才算"回复"；否则它是同 session 上的新 task/另一条消息，不应
    // 被当回复消费（否则会被 executor 短路吞掉、不进 UI）。Older gateways
    // omit reply_to, so the check is only strict when the field is present.
    if (typeof envelope.reply_to === 'string' && envelope.reply_to && waiter.outboundMessageId !== envelope.reply_to) {
      return false;
    }
    const streamEvent = p3394EnvelopeStreamEvent(envelope);
    if (streamEvent) {
      if (streamEvent.sourceMessageId && streamEvent.sourceMessageId !== waiter.outboundMessageId) return this.consumeUnmatchedReply(envelope);
      if (
        streamEvent.sequence !== undefined
        && waiter.lastStreamSequence !== undefined
        && streamEvent.sequence <= waiter.lastStreamSequence
      ) {
        return true;
      }
      if (streamEvent.sequence !== undefined) waiter.lastStreamSequence = streamEvent.sequence;
      // Streaming peers can legitimately run longer than replyTimeoutMs. Treat
      // the timeout as an inactivity watchdog so live output keeps the turn
      // attached until its terminal envelope arrives.
      this.refreshReplyTimeout(envelope.session_id, waiter);
      try {
        waiter.onStream?.(streamEvent);
      } catch (error) {
        log.warn('P3394 outbound stream listener failed', {
          session_id: envelope.session_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // Stream frames are intermediate events. Keep the waiter alive until
      // the terminal message arrives, and never feed them to the executor.
      return true;
    }
    // Control/ACK/rich frames are not foreground terminal proof. Keep ordinary
    // unbound behavior; an owned call needs the exact plaintext reply boundary.
    if ((waiter.hostBinding || waiter.serviceDelivery) && (envelope.kind==='control' || envelope.payload.metadata?.stream_event!==undefined || ['accept','negotiate','cancel'].includes(envelope.performative))) return true;
    if (waiter.serviceDelivery) {
      if (!serviceReplyMatches(envelope,waiter.outboundEnvelope,waiter.agentId)) return true;
      waiter.accountGuard?.();
      if (!waiter.serviceBinding || waiter.serviceBinding.uid !== this.userId?.()) throw new Error('p3394_service_terminal_account');
      outboxRecordServiceTerminal(waiter.serviceBinding,waiter.outboundEnvelope,waiter.agentId,envelope);
    }
    const text = envelopeText(envelope);
    if (waiter.hostBinding) {
      try {
        if (this.userId?.()!==waiter.hostBinding.uid) throw new Error('p3394_host_binding_account');
        if (foregroundReplyMatches(envelope,waiter.outboundEnvelope,waiter.agentId)) {
          outboxRecordForegroundTerminal(waiter.hostBinding,waiter.outboundEnvelope,waiter.agentId,envelope,text);
        } else outboxMarkCompleted(waiter.outboundMessageId); // rich legacy result: no terminal proof
      } catch (cause) {
        waiter.cleanup?.(); clearTimeout(waiter.timer); this.pending.delete(envelope.session_id);
        const uncertain=deliveryError('p3394_foreground_retention_uncertain','uncertain',{recoveryAllowed:false,cause});
        waiter.reject(uncertain); throw uncertain;
      }
    }
    waiter.cleanup?.();
    clearTimeout(waiter.timer);
    this.pending.delete(envelope.session_id);
    log.info('P3394 outbound reply matched', { session_id: envelope.session_id, from: envelope.sender.agent_id });
    waiter.resolve({ text, envelope });
    if (!waiter.hostBinding && !waiter.serviceDelivery) outboxMarkCompleted(waiter.outboundMessageId);
    return true;
  }

  /** A managed process that exited cannot finish an in-flight foreground
   * exchange. Use the existing uncertainty path without retrying its wire. */
  disconnectManagedPeer(peerId: string): void {
    for (const waiter of this.pending.values()) {
      if (waiter.agentId === peerId && !waiter.serviceDelivery && !waiter.accepted) waiter.expire?.();
    }
  }

  /** Best-effort cleanup on app quit. */
  async close(): Promise<void> {
    for (const waiter of this.pending.values()) {
      waiter.cleanup?.();
      clearTimeout(waiter.timer);
      waiter.reject(waiter.hostBinding || waiter.serviceDelivery ? deliveryError('p3394_bridge_closing', waiter.wireAttempted?.() ? 'uncertain' : 'pre_send')
        : new Error('p3394_bridge_closing'));
    }
    this.pending.clear();
    for (const timer of this.backgroundTimers.values()) clearTimeout(timer);
    this.backgroundTimers.clear();
    for (const timer of this.backgroundRetryTimers.values()) clearTimeout(timer);
    this.backgroundRetryTimers.clear();
    await Promise.allSettled([...this.backgroundDeliveries.values(), ...this.ownedBackgroundDeliveries.values()]);
    this.backgroundDeliveries.clear();
    await Promise.all([...this.channels.values()].map((entry) => entry.channel.close().catch(() => {})));
    this.channels.clear();
  }
}

/** Joins the text parts of an envelope into a plain reply string. */
export function p3394EnvelopeReplyText(envelope: P3394Envelope): string {
  const texts: string[] = [];
  for (const part of envelope.payload.parts) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      texts.push(part.text);
    }
  }
  return texts.join('\n').trim();
}

function envelopeText(envelope: P3394Envelope): string {
  return p3394EnvelopeReplyText(envelope);
}

function p3394EnvelopeStreamEvent(envelope: P3394Envelope): P3394OutboundStreamEvent | null {
  if (envelope.kind !== 'event') return null;
  const metadata = envelope.payload.metadata;
  const streamEvent = metadata && metadata.stream_event;
  if (streamEvent !== 'delta' && streamEvent !== 'progress') return null;
  // Do not trim deltas: a chunk can intentionally end with a space or a
  // newline, and the renderer appends it directly to the visible bubble.
  const text = envelope.payload.parts
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n');
  if (!text) return null;
  const sequence = typeof metadata.stream_seq === 'number' ? metadata.stream_seq : undefined;
  const sourceMessageId = typeof metadata.stream_source_message_id === 'string'
    ? metadata.stream_source_message_id
    : undefined;
  // 网关 claude 流解析产出的结构化过程事件（工具调用/思考起止）。
  const structuredEvent = (metadata.stream_data && typeof metadata.stream_data === 'object')
    ? (metadata.stream_data as Record<string, unknown>)
    : undefined;
  return {
    text,
    kind: streamEvent,
    ...(structuredEvent ? { event: structuredEvent } : {}),
    envelope,
    ...(sequence !== undefined ? { sequence } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
  };
}
