/**
 * Ordinary P3394 inbound requests share the normal conversation bus. Durable
 * associations are reserved before enqueue; receipts require the exact host
 * turn, source message and root actor. No FIFO ownership or restart resends.
 * Outbound bindings are explicit and cannot create inbound conversations.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../logger';
import { COMMANDER_ID, addMember, type Actor } from '../group_chat/state';
import { genId12 } from '../../storage';
import { P3394ConversationAssociationStore, conversationRequestEvents, type ConversationRequestAssociation, type ConversationSessionAssociation } from './conversation-association-store';
import { attachmentDirForCid } from '../chat_attachments';
import { objectPartsToFiles, resourcePartsToFiles } from './artifact-parts';
import type { P3394Envelope } from './envelope';
import type {
  P3394RuntimeAdapter,
  P3394RuntimeEvent,
  P3394RuntimeSessionBinding,
  P3394RuntimeSnapshot,
} from './runtime-adapter';

const log = createLogger('p3394-bridge:conversation-runtime');

/** Minimal structural shape of a group-chat message event. */
export interface P3394ConversationMessageEvent {
  type: string;
  cid?: string;
  /**
   * `turn_end: true` ONLY when this message is the actor's own runTurn-end
   * output (the "official" end-of-turn reply). Tool-emitted side-effect
   * messages (plan announcements, dispatches) carry false/absent.
   */
  turn_end?: boolean;
  turn_id?: string;
  source_msg_id?: string;
  /** member_joined carries a roster Actor; receipt events carry its exact id. */
  actor?: string | Actor;
  error?: string;
  msg?: { id?: string; from?: string; text?: string; turn_id?: string; terminal_status?: string; form?: unknown; native_form_owner?: unknown; failure_kind?: string; failure_code?: string };
}

export interface P3394ConversationBus {
  enqueue(params: {
    uid: string;
    cid: string;
    messageId?: string;
    dispatchTurnId?: string;
    isCurrent?: () => boolean;
    fromActorId: string;
    text: string;
    /** External agent traffic skips the Recall projection-confirmation gate. */
    skipKstarRouting?: boolean;
    /** Attachment names (conversation attachment dir) carried on the message. */
    attachments?: string[];
    /** Route this message to explicit recipients instead of the router. */
    forceTo?: string[];
    /** Trusted external-channel inbound: keeps the abort-reset / task-run
     *  semantics of a user message while persisting the peer's own actor
     *  identity (only the bridge wiring sets this). */
    externalInbound?: boolean;
  }): Promise<unknown>;
  subscribe(uid: string, cid: string, listener: (ev: P3394ConversationMessageEvent) => void): () => void;
}

export interface P3394ConversationRuntimeDeps {
  userId?: () => string;
  /** Host-only account-generation authority, never accepted from the model/wire. */
  assertCurrent?: (uid: string) => void;
  associationStore?: P3394ConversationAssociationStore;
  /** Read native evidence using these existing ids. Never enqueue/retry here.
   * Completed evidence is validated with the same matcher as live events. */
  recoverRequest?: (uid: string, request: Readonly<ConversationRequestAssociation>) => Promise<
    { state: 'completed'; event: P3394ConversationMessageEvent } | { state: 'waiting' | 'stopped' | 'unknown' }
  >;
  bus?: P3394ConversationBus;
  /** P3394 session_id → conversation id; defaults to 'p3394-' + hash(session). */
  conversationForSession?: (sessionId: string) => string;
  /**
   * Registers the conversation in the chats index (idempotent) so it appears
   * in the sidebar. Defaults to chats.createConversation; tests inject a fake.
   */
  ensureConversation?: (uid: string, cid: string, title: string) => Promise<unknown>;
  /** Human-readable name for a peer agent (registry display name), used for
   *  the conversation title and the peer's roster entry. Falls back to the
   *  agent id when unknown. */
  displayNameFor?: (agentId: string) => string | undefined;
  /** Resolves the stable P3394 peer id to the projected AI-team Agent id.
   *  Unknown peers fall back to a temporary p3394_<peer> actor. */
  teamAgentIdForPeer?: (peerAgentId: string) => string | undefined;
  /** Registers the peer as a real conversation actor (agent kind) so its
   *  messages render under the peer's own identity, not the user's. Defaults
   *  to the group-chat roster writer. */
  ensurePeerActor?: (uid: string, cid: string, actor: { kind: 'agent'; id: string; name: string }) => Promise<unknown>;
  /** Fetches a p3394-object resource part from the sender's resource
   *  endpoint (§12). Receives the sender agent id + digest; returns content
   *  or null. */
  fetchObject?: (senderAgentId: string, digest: string) => Promise<Buffer | null>;
  now?: () => string;
  /** Upper bound waiting for the CogSeed reply. */
  replyTimeoutMs?: number;
}

export const P3394_CONVERSATION_DEFAULTS = {
  // Aligned with outbound-hub's default: gateway agent timeout (8 min) + margin,
  // so a promotion at the deadline never competes with the hub giving up.
  replyTimeoutMs: 12 * 60 * 1000,
} as const;

function hashString(value: string, seed: number): number {
  let hash = seed | 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

export function stableCid(sessionId: string): string {
  // Legacy deterministic candidate only: polynomial hashes can collide.
  // The durable association store reserves ownership and rejects collisions;
  // recovery reads the saved cid rather than reconstructing identity.
  return 'p3394-' + hashString(sessionId, 0).toString(36) + '-' + hashString(sessionId, 5381).toString(36);
}

/** Deterministic per-peer conversation actor id.
 *
 *  Prefixed + sanitized so a remote agent identity can never collide with
 *  reserved ids (`user`/`commander`) or local agent ids, and always passes
 *  the group-chat `safeId` gate. Same peer → same actor across sessions and
 *  restarts, so its roster entry and bubbles stay consistent. */
export function p3394PeerActorId(agentId: string): string {
  const sanitized = String(agentId || '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return `p3394_${sanitized || 'peer'}`;
}

/** Joins text payload parts into one conversation message. */
function p3394Text(envelope: P3394Envelope): string {
  const texts: string[] = [];
  for (const part of envelope.payload.parts) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      texts.push(part.text);
    }
  }
  return texts.join('\n').trim();
}

interface ReplyWaiter {
  timer: NodeJS.Timeout;
  promise: Promise<ConversationRequestAssociation>;
  resolve: (request: ConversationRequestAssociation) => void;
}
const terminal = (row: ConversationRequestAssociation) => ['completed', 'stopped', 'failed'].includes(row.state);
const exact = (row: ConversationRequestAssociation) => !!row.messageId && !!row.dispatchTurnId && !!row.expectedActorId;
const key = (uid: string, id: string) => JSON.stringify([uid, id]);
/** Canonical semantic digest: transport object-key order is irrelevant. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
function requestDigest(envelope: P3394Envelope): string {
  const { extensions: _extensions, traceparent: _traceparent, ...semantic } = envelope;
  return createHash('sha256').update(canonical(semantic)).digest('hex');
}
function matches(row: ConversationRequestAssociation, cid: string, ev: P3394ConversationMessageEvent): boolean {
  if (!exact(row) || row.cid !== cid || ev.cid !== cid || ev.source_msg_id !== row.messageId
    || (ev.actor !== undefined && ev.actor !== row.expectedActorId)) return false;
  const turn = ev.turn_id ?? ev.msg?.turn_id;
  if (turn !== row.dispatchTurnId || (ev.msg?.turn_id !== undefined && ev.msg.turn_id !== row.dispatchTurnId)) return false;
  if (ev.type === 'turn_silent') return ev.actor === row.expectedActorId;
  return ev.type === 'message' && ev.turn_end === true && ev.msg?.from === row.expectedActorId;
}

export class P3394ConversationRuntimeAdapter implements P3394RuntimeAdapter {
  private readonly store: P3394ConversationAssociationStore;
  private readonly recoverRequest: P3394ConversationRuntimeDeps['recoverRequest'];
  private readonly hostAssertCurrent: (uid: string) => void;
  private readonly userId: () => string;
  private readonly bus: P3394ConversationBus;
  private readonly conversationForSession: (sessionId: string) => string;
  private readonly ensureConversation: (uid: string, cid: string, title: string) => Promise<unknown>;
  private readonly displayNameFor: (agentId: string) => string | undefined;
  private readonly teamAgentIdForPeer: (peerAgentId: string) => string | undefined;
  private readonly ensurePeerActor: (uid: string, cid: string, actor: { kind: 'agent'; id: string; name: string }) => Promise<unknown>;
  private readonly fetchObject: ((senderAgentId: string, digest: string) => Promise<Buffer | null>) | undefined;
  private readonly now: () => string;
  private readonly replyTimeoutMs: number;

  /** Cache only for the synchronous outbound-hub lookup; never allocates. */
  private readonly sessionCache = new Map<string, ConversationSessionAssociation>();
  private readonly pendingBindings = new Map<string, Promise<void>>();
  private readonly bindingErrors = new Map<string, unknown>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly revoked = new Set<string>();
  private readonly waiters = new Map<string, ReplyWaiter>();
  private readonly eventWork = new Map<string, Promise<void>>();

  constructor(deps: P3394ConversationRuntimeDeps = {}) {
    this.userId = deps.userId ?? (() => '');
    this.hostAssertCurrent = deps.assertCurrent ?? (() => {});
    this.store = deps.associationStore ?? new P3394ConversationAssociationStore({ assertCurrent: uid => this.assertActive(uid) });
    this.recoverRequest = deps.recoverRequest;
    if (!deps.bus) throw new Error('p3394_conversation_bus_unavailable');
    this.bus = deps.bus;
    this.conversationForSession = deps.conversationForSession ?? stableCid;
    this.ensureConversation =
      deps.ensureConversation ??
      (async (uid, cid, title) => {
        const chats = await import('../chats');
        await chats.createConversation(uid, { conversationId: cid, title });
      });
    this.displayNameFor = deps.displayNameFor ?? (() => undefined);
    this.teamAgentIdForPeer = deps.teamAgentIdForPeer ?? (() => undefined);
    this.ensurePeerActor =
      deps.ensurePeerActor ??
      (async (uid, cid, actor) => {
        await addMember(uid, cid, actor);
      });
    this.fetchObject = deps.fetchObject;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.replyTimeoutMs = deps.replyTimeoutMs ?? P3394_CONVERSATION_DEFAULTS.replyTimeoutMs;
  }

  private activeUser(): string {
    const uid = this.userId();
    if (!uid) throw new Error('p3394_user_not_active');
    this.assertActive(uid);
    return uid;
  }
  private assertActive(uid: string): void {
    if (this.userId() !== uid) throw new Error('p3394_user_changed');
    this.hostAssertCurrent(uid);
  }
  private async bindingBarrier(uid: string, sessionId: string): Promise<void> {
    const id = key(uid, sessionId);
    await this.pendingBindings.get(id);
    if (this.bindingErrors.has(id)) throw this.bindingErrors.get(id);
  }
  conversationIdForSession(sessionId: string): string {
    const id = key(this.activeUser(), sessionId);
    if (this.bindingErrors.has(id)) throw this.bindingErrors.get(id);
    const session = this.sessionCache.get(id);
    if (!session || session.closed) throw new Error('p3394_session_not_found');
    return session.cid;
  }

  /** Explicit outbound-only mapping. Callers should await persistence; even
   * legacy void callers get an immediate cache entry and a delivery barrier.
   * Persistence errors are retained for subsequent operations, never ignored. */
  bindSession(sessionId: string, cid: string): Promise<void> {
    const uid = this.activeUser();
    if (!sessionId || !cid) throw new Error('p3394_invalid_session_binding');
    const id = key(uid, sessionId);
    const row: ConversationSessionAssociation = { protocolSessionId: sessionId, cid, direction: 'outbound' };
    const cached = this.sessionCache.get(id);
    if (cached && (cached.cid !== cid || cached.direction !== 'outbound' || cached.closed)) throw new Error('p3394_session_binding_conflict');
    this.sessionCache.set(id, row);
    const pending = this.store.update(uid, ledger => {
      this.assertActive(uid);
      const existing = ledger.sessions.find(s => s.protocolSessionId === sessionId);
      if (existing && (existing.cid !== cid || existing.direction !== 'outbound' || existing.closed)) throw new Error('p3394_session_binding_conflict');
      if (!existing) ledger.sessions.push(row);
    });
    // Attach a handler for old synchronous wiring, while returning the actual
    // rejection to callers that await the durable binding contract.
    const barrier = pending.then(() => { this.bindingErrors.delete(id); }, error => { this.bindingErrors.set(id, error); });
    this.pendingBindings.set(id, barrier);
    return pending;
  }

  private ensureSubscribed(uid: string, cid: string): void {
    const id = key(uid, cid);
    if (this.subscriptions.has(id)) return;
    const unsubscribe = this.bus.subscribe(uid, cid, ev => {
      const next = (this.eventWork.get(uid) ?? Promise.resolve()).then(() => this.onBusEvent(uid, cid, ev));
      this.eventWork.set(uid, next.catch(() => {
        // No text/peer payload in logs. A failed durable receipt cannot be
        // exposed as success; the waiter will park as unknown on its deadline.
        log.warn('P3394 receipt persistence failed', { cid });
      }));
    });
    this.subscriptions.set(id, unsubscribe);
  }
  private settle(uid: string, row: ConversationRequestAssociation): void {
    const id = key(uid, row.protocolTaskId);
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(id);
    waiter.resolve(row);
  }
  private async onBusEvent(uid: string, cid: string, ev: P3394ConversationMessageEvent): Promise<void> {
    this.assertActive(uid);
    if (ev.type !== 'message' && ev.type !== 'turn_silent') return;
    if (!ev.source_msg_id || !(ev.turn_id ?? ev.msg?.turn_id) || (ev.type === 'message' && ev.turn_end !== true)) return;
    // Avoid rewriting the ledger for unrelated traffic.
    const ledger = await this.store.read(uid);
    const found = ledger.requests.find(r => matches(r, cid, ev));
    if (!found || terminal(found)) return;
    const row = await this.store.update(uid, current => {
      this.assertActive(uid);
      const request = current.requests.find(r => r.protocolTaskId === found.protocolTaskId)!;
      if (terminal(request)) return request;
      if (ev.type === 'turn_silent') {
        request.state = 'unknown'; request.error = ev.error ? 'p3394_turn_failed_without_receipt' : 'p3394_turn_silent';
      } else if (ev.msg?.terminal_status === 'cancelled') {
        request.state = 'stopped'; request.error = 'p3394_task_cancelled';
      } else if (ev.msg?.terminal_status === 'waiting_input' || ev.msg?.form != null || ev.msg?.native_form_owner != null) {
        request.state = 'waiting'; delete request.error;
      } else if (ev.msg?.failure_kind || ev.msg?.terminal_status === 'failed') {
        request.state = 'failed'; request.error = ev.msg.failure_code || 'p3394_root_turn_failed';
      } else if (ev.msg?.terminal_status !== undefined && ev.msg.terminal_status !== 'completed') {
        request.state = 'unknown'; request.error = 'p3394_unrecognized_root_status';
      } else {
        const text = ev.msg?.text?.trim();
        if (!text) return request;
        request.state = 'completed'; request.reply = { text, ...(ev.msg?.id ? { messageId: ev.msg.id } : {}) };
        delete request.error;
      }
      return request;
    });
    if (row.state !== 'prepared' && row.state !== 'dispatched') this.settle(uid, row);
  }
  private armWaiter(uid: string, row: ConversationRequestAssociation): ReplyWaiter {
    const id = key(uid, row.protocolTaskId);
    const existing = this.waiters.get(id);
    if (existing) return existing;
    let resolve!: ReplyWaiter['resolve'];
    const promise = new Promise<ConversationRequestAssociation>(r => { resolve = r; });
    const timer = setTimeout(() => {
      void this.store.update(uid, ledger => {
        this.assertActive(uid);
        const request = ledger.requests.find(r => r.protocolTaskId === row.protocolTaskId)!;
        if (!terminal(request) && request.state !== 'waiting') { request.state = 'unknown'; request.error = 'p3394_reply_timeout'; }
        return request;
      }).then(request => this.settle(uid, request)).catch(() => {
        this.settle(uid, { ...row, state: 'unknown', error: 'p3394_receipt_store_unavailable' });
      });
    }, this.replyTimeoutMs);
    timer.unref?.();
    const waiter = { timer, promise, resolve };
    this.waiters.set(id, waiter);
    return waiter;
  }

  async openSession(input: { session_id: string; agent_id: string }): Promise<P3394RuntimeSessionBinding> {
    const uid = this.activeUser();
    await this.bindingBarrier(uid, input.session_id);
    const row = await this.store.update(uid, ledger => {
      this.assertActive(uid);
      const existing = ledger.sessions.find(s => s.protocolSessionId === input.session_id);
      if (existing?.closed) throw new Error('p3394_session_closed');
      if (existing) return existing;
      const cid = this.conversationForSession(input.session_id);
      if (ledger.sessions.some(s => s.cid === cid)) throw new Error('p3394_conversation_binding_conflict');
      const fresh: ConversationSessionAssociation = { protocolSessionId: input.session_id, cid, direction: 'inbound' };
      ledger.sessions.push(fresh); return fresh;
    });
    this.sessionCache.set(key(uid, input.session_id), row);
    return { session_id: input.session_id, native_session_id: row.cid, agent_id: input.agent_id };
  }

  /** Read-only preflight used by executor before it touches task/context state. */
  async assertInboundTaskIdentity(envelope: P3394Envelope): Promise<void> {
    const uid = this.activeUser();
    await this.bindingBarrier(uid, envelope.session_id);
    const ledger = await this.store.read(uid);
    this.assertActive(uid);
    this.existingRequest(ledger.requests, envelope);
  }

  private existingRequest(requests: ConversationRequestAssociation[], envelope: P3394Envelope): ConversationRequestAssociation | undefined {
    const taskId = envelope.task_id || `tsk-${envelope.message_id}`;
    const peerId = envelope.sender.agent_id;
    const existing = requests.find(r => r.protocolTaskId === taskId
      || (r.protocolSessionId === envelope.session_id && r.peerId === peerId && r.protocolMessageId === envelope.message_id));
    if (existing && (existing.protocolTaskId !== taskId || existing.requestDigest !== requestDigest(envelope)
      || existing.protocolSessionId !== envelope.session_id || existing.peerId !== peerId
      || existing.protocolMessageId !== envelope.message_id)) throw new Error('p3394_request_identity_conflict');
    return existing;
  }

  async deliver(envelope: P3394Envelope): Promise<{ task_id: string }> {
    if (envelope.performative !== 'request' || envelope.role === 'responder') throw new Error('p3394_not_inbound_request');
    const text = p3394Text(envelope);
    if (!text) throw new Error('p3394_message_has_no_text_part');
    const uid = this.activeUser();
    await this.bindingBarrier(uid, envelope.session_id);
    const agentId = envelope.sender.agent_id;
    const taskId = envelope.task_id || `tsk-${envelope.message_id}`;
    const digest = requestDigest(envelope);
    const reservation = await this.store.update(uid, ledger => {
      this.assertActive(uid);
      let session = ledger.sessions.find(s => s.protocolSessionId === envelope.session_id);
      if (session?.direction === 'outbound') throw new Error('p3394_outbound_session');
      if (session?.closed) throw new Error('p3394_session_closed');
      // An unbound reply (including an old outbound result after restart)
      // cannot mint a private inbound conversation. Evidenced inbound peers
      // may send subsequent requests referencing their previous reply.
      if (envelope.reply_to && (!session?.peerId || !ledger.requests.some(r => r.protocolSessionId === envelope.session_id))) {
        throw new Error('p3394_not_inbound_request');
      }
      if (session?.peerId && session.peerId !== agentId) throw new Error('p3394_session_peer_conflict');
      const existing = this.existingRequest(ledger.requests, envelope);
      if (existing) return { row: existing, fresh: false };
      if (!session) {
        const cid = this.conversationForSession(envelope.session_id);
        if (ledger.sessions.some(s => s.cid === cid)) throw new Error('p3394_conversation_binding_conflict');
        session = { protocolSessionId: envelope.session_id, cid, direction: 'inbound' };
        ledger.sessions.push(session);
      }
      session.peerId = agentId;
      const row: ConversationRequestAssociation = { userId: uid, cid: session.cid, peerId: agentId,
        protocolSessionId: envelope.session_id, protocolTaskId: taskId, protocolMessageId: envelope.message_id,
        requestDigest: digest, messageId: genId12(), dispatchTurnId: genId12(), expectedActorId: COMMANDER_ID, state: 'prepared' };
      ledger.requests.push(row);
      return { row, fresh: true };
    });
    const { row } = reservation;
    const cid = row.cid;
    this.sessionCache.set(key(uid, envelope.session_id), { protocolSessionId: envelope.session_id, cid, direction: 'inbound', peerId: agentId });
    this.ensureSubscribed(uid, cid);
    if (!reservation.fresh) return { task_id: taskId };
    // Both subscription and waiter precede any enqueue-time receipt.
    this.armWaiter(uid, row);
    // Protocol identity remains stable on the wire (`claude`, `hermes`, …),
    // while CogSeed's team/chat identity reuses the projected Agent id. This
    // keeps cards, permissions, avatars, mentions and message authorship on one
    // identity instead of creating a second `p3394_<peer>` actor.
    const actorId = this.teamAgentIdForPeer(agentId) || p3394PeerActorId(agentId);
    // Display-name precedence: the sender's self-declared alias (P3394's
    // human-readable participant name), then the registry display name,
    // then the agent id itself. User-built agents name themselves via alias.
    const senderAlias =
      typeof envelope.sender.alias === 'string' && envelope.sender.alias.trim()
        ? envelope.sender.alias.trim()
        : '';
    const displayName =
      (senderAlias || this.displayNameFor(agentId) || agentId).trim().slice(0, 60) || agentId;

    // Register the conversation in the chats index so the exchange is
    // visible in the sidebar (idempotent on an explicit cid).
    try {
      await this.ensureConversation(uid, cid, `[P3394] ${displayName}`);
    } catch (error) {
      log.warn('P3394 conversation index registration failed', {
        cid,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    this.assertActive(uid);
    // Give the peer its own conversation actor identity (agent kind, named
    // after the peer). Its messages must render under the peer's identity —
    // never the user's. Idempotent; failure must not block inbound delivery.
    try {
      await this.ensurePeerActor(uid, cid, { kind: 'agent', id: actorId, name: displayName });
    } catch (error) {
      log.warn('P3394 peer actor registration failed', {
        cid,
        actor_id: actorId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Subscribe BEFORE enqueue: a fast reply can arrive on the same
    // microtask cycle as enqueue returns, and must not be missed.
    this.ensureSubscribed(uid, cid);

    this.assertActive(uid);
    // Inline artifact parts → conversation attachment dir (digest-verified),
    // so the Commander's read tools and the UI can both reach the files.
    // p3394-object parts are pulled from the sender's resource endpoint (§12)
    // when a fetcher is wired, then verified by digest.
    let attachmentNames: string[] = [];
    let artifactNote = '';
    try {
      const decoded = resourcePartsToFiles(envelope.payload.parts, attachmentDirForCid(uid, cid));
      if (decoded.ok && decoded.files.length) {
        attachmentNames = decoded.files.map((file) => file.name);
      }
    } catch (error) {
      log.warn('P3394 inbound artifact save failed', {
        cid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (this.fetchObject) {
      try {
        const fetched = await objectPartsToFiles(envelope.payload.parts, attachmentDirForCid(uid, cid), (digest) => {
          return this.fetchObject!(envelope.sender.agent_id, digest);
        });
        if (fetched.ok === false) {
          log.warn('P3394 inbound object fetch failed', { cid, error: fetched.error });
        } else if (fetched.files.length) {
          attachmentNames = attachmentNames.concat(fetched.files.map((file) => file.name));
        }
      } catch (error) {
        log.warn('P3394 inbound object fetch failed', {
          cid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (attachmentNames.length) {
      artifactNote = '\n\n📎 对端发来文件：' + attachmentNames.join('、') + '（已保存到本会话附件目录）';
    }

    try {
      this.assertActive(uid);
      const admission = (await this.store.read(uid)).requests.find(r => r.protocolTaskId === taskId)!;
      if (admission.state !== 'prepared' || this.revoked.has(key(uid, taskId))) {
        this.settle(uid, admission);
        return { task_id: taskId };
      }
      await this.bus.enqueue({
        messageId: row.messageId,
        dispatchTurnId: row.dispatchTurnId,
        isCurrent: () => {
          try { this.assertActive(uid); return !this.revoked.has(key(uid, taskId)); }
          catch { return false; }
        },
        uid,
        cid,
        // The peer speaks under its own agent identity — this is what makes
        // the bubble show "Hermes" instead of "user".
        fromActorId: actorId,
        ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
        text: (text.slice(0, 16_000) + artifactNote),
        // Route straight to the Commander so CogSeed answers the peer.
        // Security boundary (guide §15): external messages NEVER wake a named
        // local agent directly — only the Commander can dispatch, and that
        // dispatch goes through the ordinary wake-approval gate.
        forceTo: [COMMANDER_ID],
        // External agent traffic must not be parked behind the Recall
        // projection-confirmation gate; it flows straight into the conversation.
        skipKstarRouting: true,
        // Trusted inbound: keeps the user-message abort-reset / task-run
        // lifecycle semantics while persisting the peer's own identity.
        externalInbound: true,
      });

      await this.store.update(uid, ledger => {
        this.assertActive(uid);
        const current = ledger.requests.find(r => r.protocolTaskId === taskId)!;
        if (current.state === 'prepared') current.state = 'dispatched';
      });
    } catch {
      // enqueue may already have persisted/scheduled the turn. Retain the
      // same ids and uncertainty; neither retry nor fabricate failure proof.
      const current = await this.store.update(uid, ledger => {
        this.assertActive(uid);
        const request = ledger.requests.find(r => r.protocolTaskId === taskId)!;
        if (!terminal(request)) { request.state = 'unknown'; request.error = 'p3394_enqueue_uncertain'; }
        return request;
      });
      this.settle(uid, current);
    }
    return { task_id: taskId };
  }

  /** Deterministic replay cursor over durable request state, never a new run. */
  async *stream(taskId: string, afterSequence = 0): AsyncIterable<P3394RuntimeEvent> {
    const uid = this.activeUser();
    await this.eventWork.get(uid);
    let row = (await this.store.read(uid)).requests.find(r => r.protocolTaskId === taskId);
    if (!row) throw new Error('p3394_task_not_found');
    const after = Math.max(0, Math.floor(Number(afterSequence) || 0));
    this.assertActive(uid);
    if (!exact(row) && !terminal(row)) {
      row = await this.store.update(uid, ledger => {
        this.assertActive(uid);
        const current = ledger.requests.find(r => r.protocolTaskId === taskId)!;
        if (!terminal(current)) current.state = 'unknown';
        return current;
      });
    }
    // Capture the existing promise BEFORE yielding started: a receipt arriving
    // while the caller is paused at yield must not create a second waiter.
    const pending = row.state === 'prepared' || row.state === 'dispatched' ? this.armWaiter(uid, row).promise : undefined;
    if (after < 1) yield { sequence: 1, task_id: taskId, kind: 'started' };
    if (pending) row = await pending;
    this.assertActive(uid);
    for (const event of conversationRequestEvents(row)) {
      if (event.sequence > Math.max(1, after)) { this.assertActive(uid); yield event; }
    }
  }

  async eventSequenceFor(taskId: string): Promise<number> {
    const uid = this.activeUser();
    await this.eventWork.get(uid);
    const row = (await this.store.read(uid)).requests.find(r => r.protocolTaskId === taskId);
    this.assertActive(uid);
    return row ? conversationRequestEvents(row).at(-1)?.sequence ?? 0 : 0;
  }

  async resume(sessionId: string): Promise<void> {
    const uid = this.activeUser();
    await this.bindingBarrier(uid, sessionId);
    await this.eventWork.get(uid);
    const ledger = await this.store.read(uid);
    const session = ledger.sessions.find(s => s.protocolSessionId === sessionId);
    if (!session || session.closed) throw new Error('p3394_session_not_found');
    this.sessionCache.set(key(uid, sessionId), session);
    if (session.direction === 'outbound') return;
    this.ensureSubscribed(uid, session.cid);
    for (const original of ledger.requests.filter(r => r.protocolSessionId === sessionId && !terminal(r))) {
      this.assertActive(uid);
      let evidence: Awaited<ReturnType<NonNullable<P3394ConversationRuntimeDeps['recoverRequest']>>> = { state: 'unknown' };
      if (exact(original) && this.recoverRequest) {
        try { evidence = await this.recoverRequest(uid, Object.freeze({ ...original })); }
        catch { /* Read failures retain uncertainty and the original ids. */ }
      }
      this.assertActive(uid);
      if (evidence.state === 'completed' && evidence.event.type === 'message'
        && matches(original, original.cid, evidence.event)
        && (evidence.event.msg?.text?.trim() || evidence.event.msg?.failure_kind || ['cancelled', 'failed'].includes(evidence.event.msg?.terminal_status))) {
        await this.onBusEvent(uid, original.cid, evidence.event);
      } else {
        const state = evidence.state === 'completed' ? 'unknown' : evidence.state;
        const current = await this.store.update(uid, currentLedger => {
          this.assertActive(uid);
          const row = currentLedger.requests.find(r => r.protocolTaskId === original.protocolTaskId)!;
          if (!terminal(row)) {
            // A durable stop/wait must not silently become a running retry.
            row.state = row.state === 'waiting' && state === 'unknown' ? 'waiting' : state;
          }
          return row;
        });
        this.settle(uid, current);
      }
    }
  }
  async cancel(taskId: string): Promise<void> {
    const uid = this.activeUser();
    this.revoked.add(key(uid, taskId));
    const row = await this.store.update(uid, ledger => {
      this.assertActive(uid);
      const request = ledger.requests.find(r => r.protocolTaskId === taskId);
      if (!request) throw new Error('p3394_task_not_found');
      if (!terminal(request)) { request.state = 'stopped'; request.error = 'p3394_task_cancelled'; }
      return request;
    });
    this.settle(uid, row);
  }
  async snapshot(sessionId: string): Promise<P3394RuntimeSnapshot> {
    const uid = this.activeUser();
    await this.bindingBarrier(uid, sessionId);
    await this.eventWork.get(uid);
    const ledger = await this.store.read(uid);
    const session = ledger.sessions.find(s => s.protocolSessionId === sessionId && !s.closed);
    if (!session) throw new Error('p3394_session_not_found');
    this.assertActive(uid);
    return { session_id: sessionId, native_session_id: session.cid, at: this.now(),
      state: { conversation: session.cid, direction: session.direction,
        tasks: ledger.requests.filter(r => r.protocolSessionId === sessionId).map(r => ({ task_id: r.protocolTaskId, state: r.state })) } };
  }
  async closeSession(sessionId: string): Promise<void> {
    const uid = this.activeUser();
    await this.bindingBarrier(uid, sessionId);
    const result = await this.store.update(uid, ledger => {
      this.assertActive(uid);
      const session = ledger.sessions.find(s => s.protocolSessionId === sessionId);
      if (!session) throw new Error('p3394_session_not_found');
      session.closed = true;
      const rows = ledger.requests.filter(r => r.protocolSessionId === sessionId);
      for (const row of rows) if (!terminal(row)) { row.state = 'stopped'; row.error = 'p3394_session_closed'; }
      return { cid: session.cid, rows, stillUsed: ledger.sessions.some(s => !s.closed && s.cid === session.cid) };
    });
    for (const row of result.rows) { this.revoked.add(key(uid, row.protocolTaskId)); this.settle(uid, row); }
    this.sessionCache.delete(key(uid, sessionId));
    if (!result.stillUsed) {
      const id = key(uid, result.cid);
      this.subscriptions.get(id)?.();
      this.subscriptions.delete(id);
    }
  }
}
