/**
 * P3394 Bridge inbound execution pipeline (Phase 2).
 *
 * Turns a validated, de-duplicated envelope into a real CogSeed runtime
 * execution:
 *
 *   bridge.send(envelope)            → validation / peer resolve / replay /
 *                                      idempotency / audit (existing kernel)
 *   sessions.open / runtime.openSession → real CogSeed session
 *   runtime.deliver(envelope)        → real task admission
 *   tasks.submit + attachTask        → bridge-side lifecycle tracking
 *   forward(): runtime.stream        → real events → onEvent sink
 *   closeSession                     → runtime.closeSession (Recall/KSTAR
 *                                      recording) + contract close hook
 *
 * The executor is additive: P3394InboundServer keeps its existing receive()
 * semantics; consumers that want real execution construct the executor with
 * their own kernel/runtime wiring.
 */

import * as crypto from 'node:crypto';
import * as http from 'node:http';
import { P3394BridgeKernel, type P3394BridgeSendResult } from './bridge';
import { P3394BridgeKstarCloseHook } from './kstar-close-hook';
import { P3394BridgeSessionManager } from './session-manager';
import { P3394BridgeTaskManager } from './task-manager';
import {
  APPROVAL_GRANTED_EVENT, APPROVAL_REJECTED_EVENT, APPROVAL_REQUESTED_EVENT,
  P3394ApprovalQueue, buildApprovedReplay, requiresHumanApproval,
} from './approval-gate';
import type { P3394Envelope, P3394EnvelopeParticipant, P3394PayloadPart } from './envelope';
import { parseBackgroundAccepted } from './background-jobs';
import { normalizeDigest } from './artifact-parts';
import { P3394ByteBudget, P3394_CHANNEL_LIMITS } from './channel-limits';
import type { P3394RuntimeAdapter, P3394RuntimeEvent } from './runtime-adapter';

export type P3394BridgeExecutorResult =
  | { ok: true; receipt: Extract<P3394BridgeSendResult, { ok: true }>['receipt']; executed: boolean; completion?: Promise<void>; task_id?: string; session_id?: string }
  | { ok: false; error: Extract<P3394BridgeSendResult, { ok: false }>['error'] };

export interface P3394BridgeExecutorDeps {
  bridge: P3394BridgeKernel;
  runtime: P3394RuntimeAdapter;
  sessions?: P3394BridgeSessionManager;
  tasks?: P3394BridgeTaskManager;
  kstar?: P3394BridgeKstarCloseHook;
  /** Outbound reply matcher: called when an inbound envelope may be a peer's reply.
   *  `deliverBackgroundResult` is the decision-2 phase-2 channel: a terminal
   *  `background.finished` must never match a reply waiter. */
  outboundHub?: {
    tryResolveReply(envelope: P3394Envelope): boolean;
    deliverBackgroundResult?(envelope: P3394Envelope): boolean;
    /** Owned terminal ACK boundary; failures are awaited by the HTTP subscriber. */
    deliverBackgroundResultAwaited?(envelope: P3394Envelope): Promise<void>;
    reconsultBackgroundAcceptance?(envelope: P3394Envelope): void;
  };
  /** Sink for streamed runtime events (channel reply / caller hook). */
  onEvent?: (sessionId: string, event: P3394RuntimeEvent) => void | Promise<void>;
  /** §11 result auto-reply: when the peer speaks first and its envelope
   *  carries extensions.reply_endpoint/reply_token, the CogSeed answer is
   *  POSTed back automatically on task completion/failure. */
  autoReply?: P3394AutoReplyOptions;
  /** 自动回发信封的本节点身份（默认 cogseed，向后兼容；M-07：不得
   *  用远端或写死的身份声明本节点）。 */
  selfIdentity?: P3394EnvelopeParticipant;
  /** Durable session-state file per session id (SDK design §6: the six-state
   *  machine survives restarts). When absent, sessions stay in-memory. */
  sessionFileFor?: (sessionId: string) => string | null;
  /** Per-session cumulative auto artifact reply byte cap (0 disables; S-06). */
  maxArtifactAutoReplyBytes?: number;
  /** Per-session auto artifact reply count cap (0 disables; S-06). */
  maxArtifactAutoRepliesPerSession?: number;
  /** Clock for lifecycle records. */
  now?: () => string;
}

export interface P3394AutoReplyOptions {
  /** Master switch (default: enabled). */
  enabled?: boolean;
  /** Endpoint allow-list beyond loopback (which is always allowed).
   *  Return true when the endpoint may receive an auto reply. */
  allowEndpoint?: (endpoint: string) => boolean;
  /** HTTP POST seam (tests inject a fake; default posts to /p3394/envelope). */
  post?: (endpoint: string, token: string, envelope: P3394Envelope) => Promise<void>;
}

const EXECUTABLE_KINDS = new Set(['task', 'message']);

export class P3394BridgeExecutor {
  readonly bridge: P3394BridgeKernel;
  readonly runtime: P3394RuntimeAdapter;
  readonly sessions: P3394BridgeSessionManager;
  readonly tasks: P3394BridgeTaskManager;
  readonly kstar: P3394BridgeKstarCloseHook;
  private readonly onEvent: ((sessionId: string, event: P3394RuntimeEvent) => void | Promise<void>) | undefined;
  private readonly outboundHub: P3394BridgeExecutorDeps['outboundHub'];
  private readonly autoReply: P3394AutoReplyOptions;
  private readonly selfIdentity: P3394EnvelopeParticipant;
  private readonly now: () => string;
  private readonly forwards = new Map<string, Promise<void>>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly forwardedSequences = new Map<string, number>();
  /** Retain only the actually admitted envelope for same-process late replies. */
  private readonly replyContexts = new Map<string, { envelope: P3394Envelope; text: string }>();
  /** §15 Human Approval：requires_approval 信封的挂起队列（accept/cancel
   *  控制帧驱动恢复/终止，见 approval-gate.ts）。 */
  private readonly approvals = new P3394ApprovalQueue();
  /** S-06：artifact 自动回发的按会话累计预算（字节 + 数量）。 */
  private readonly artifactBudgets = new Map<string, P3394ByteBudget>();
  private readonly artifactCounts = new Map<string, number>();
  private readonly maxArtifactAutoReplyBytes: number;
  private readonly maxArtifactAutoRepliesPerSession: number;

  constructor(deps: P3394BridgeExecutorDeps) {
    this.bridge = deps.bridge;
    this.runtime = deps.runtime;
    this.sessions = deps.sessions ?? new P3394BridgeSessionManager(deps.now, {
      filePathFor: deps.sessionFileFor,
    });
    this.tasks = deps.tasks ?? new P3394BridgeTaskManager(deps.now);
    this.kstar = deps.kstar ?? new P3394BridgeKstarCloseHook(deps.now);
    this.outboundHub = deps.outboundHub;
    this.onEvent = deps.onEvent;
    this.autoReply = deps.autoReply ?? {};
    this.selfIdentity = deps.selfIdentity ?? { agent_id: 'cogseed', alias: 'CogSeed', channel_instance_id: 'cogseed-app' };
    this.now = deps.now ?? (() => new Date().toISOString());
    this.maxArtifactAutoReplyBytes = deps.maxArtifactAutoReplyBytes ?? P3394_CHANNEL_LIMITS.maxArtifactAutoReplyBytes;
    this.maxArtifactAutoRepliesPerSession = deps.maxArtifactAutoRepliesPerSession ?? P3394_CHANNEL_LIMITS.maxArtifactAutoRepliesPerSession;
  }

  /**
   * Runs the inbound pipeline for one envelope. Validation/duplicate/replay
   * handling stays in the kernel; only accepted envelopes reach the runtime.
   */
  execute(envelopeInput: unknown): P3394BridgeExecutorResult {
    const sent = this.bridge.send(envelopeInput, p3394EnvelopeEpochOption(envelopeInput));
    if (sent.ok === false) return { ok: false, error: sent.error };
    const background = sent.envelope.extensions?.background;
    if (background !== undefined && !parseBackgroundAccepted(background)) {
      // Terminal traffic, including malformed/unknown frames, never creates a
      // runtime task. Replay must reconsult durable delivery rather than ACK
      // kernel admission as if it were business settlement.
      const completion = this.outboundHub?.deliverBackgroundResultAwaited
        ? this.outboundHub.deliverBackgroundResultAwaited(sent.envelope)
        : Promise.resolve().then(() => {
          if (!this.outboundHub?.deliverBackgroundResult?.(sent.envelope)) throw new Error('p3394_background_delivery_unavailable');
        });
      // Generic synchronous users may ignore completion. Keep its rejection
      // observable to an awaiting subscriber without an unhandled rejection.
      void completion.catch(() => {});
      return { ok: true, receipt: sent.receipt, executed: false, completion };
    }
    // Generic replay remains no-execution.
    if (sent.receipt.replay) {
      if (background !== undefined) this.outboundHub?.reconsultBackgroundAcceptance?.(sent.envelope);
      return { ok: true, receipt: sent.receipt, executed: false };
    }
    const envelope = sent.envelope;
    if (envelope.kind === 'control' && envelope.performative === 'cancel' && envelope.task_id) {
      // Cross-node cancellation: hand the task id to the runtime without
      // opening a session; the running forward observes the terminal event.
      // S-07：高风险控制操作保留审计——sender 已通过内核身份/能力准入，
      // 审计记录谁取消了哪个任务，可追溯、不展示敏感字段。
      this.bridge.audit.append({
        event: 'control.cancel',
        actor_id: envelope.sender.agent_id,
        status: 'accepted',
        metadata: { task_id: envelope.task_id, session_id: envelope.session_id },
      });
      // §15 Human Approval：挂起等待批准的任务被取消 → 终态 cancelled，
      // 不再执行（runtime 里没有对应任务，直接结算状态机）。
      if (this.approvals.take(envelope.task_id)) {
        this.tasks.settle(envelope.task_id, 'cancelled');
        this.bridge.audit.append({
          event: APPROVAL_REJECTED_EVENT,
          actor_id: envelope.sender.agent_id,
          status: 'rejected',
          metadata: { task_id: envelope.task_id, session_id: envelope.session_id },
        });
      }
      void this.runtime.cancel(envelope.task_id).catch(() => {});
      return { ok: true, receipt: sent.receipt, executed: false, task_id: envelope.task_id };
    }
    // §15 Human Approval：accept 控制帧批准挂起任务 → 以唯一幂等键重放
    // 原始信封（审批标志清除，见 approval-gate.ts）走完整执行链；task
    // submit 幂等返回既有 input-required 任务，流内 started 自动转回
    // working。批准动作审计可追溯。
    if (envelope.kind === 'control' && envelope.performative === 'accept' && envelope.task_id) {
      const approved = this.approvals.take(envelope.task_id);
      if (!approved) {
        return { ok: true, receipt: sent.receipt, executed: false, task_id: envelope.task_id };
      }
      this.bridge.audit.append({
        event: APPROVAL_GRANTED_EVENT,
        actor_id: envelope.sender.agent_id,
        status: 'accepted',
        metadata: { task_id: envelope.task_id, session_id: envelope.session_id },
      });
      const replay = buildApprovedReplay(approved);
      return this.runApprovedReplay(replay);
    }
    // 决策 2 两段式：`background.finished` 是终态通知，走独立通道（按 job_id
    // 幂等、落对应会话），绝不参与 reply waiter 匹配——否则会被当成普通
    // 对端回复错配给同一 session 上的新请求。`accepted` 仍由 tryResolveReply
    // 处理（它只解析出 kind:'background' 后立即 resolve）。
    if (envelope.extensions && envelope.extensions.background !== undefined) {
      const consumedBackground = this.outboundHub?.deliverBackgroundResult?.(envelope) ?? false;
      if (consumedBackground) {
        this.bridge.audit.append({
          event: 'inbound.background.consumed',
          actor_id: envelope.sender.agent_id,
          status: 'accepted',
          metadata: { session_id: envelope.session_id, reply_to: envelope.reply_to },
        });
        return { ok: true, receipt: sent.receipt, executed: false };
      }
    }
    // A peer's reply may resolve a waiting outbound call; it still flows
    // into the conversation below so the exchange stays visible in the UI.
    const consumedReply = this.outboundHub?.tryResolveReply(envelope) ?? false;
    // S-03：对端回复只需解决出站等待方（tryResolveReply 已消费），不再作为
    // 新入站任务继续执行——否则同一回复既回给转发等待者、又被 executor 当
    // 新任务注入对话并触发额外一轮执行（A→B peer-forward 的重复副作用），
    // 无模型配置时还可能错误唤醒 Commander（镜像会话）。未匹配的信封仍
    // 继续走正常入站路径。对话展示由调用方负责。
    if (consumedReply) {
      this.bridge.audit.append({
        event: 'inbound.reply.consumed',
        actor_id: envelope.sender.agent_id,
        status: 'accepted',
        metadata: { reply_to: envelope.reply_to, session_id: envelope.session_id },
      });

      return { ok: true, receipt: sent.receipt, executed: false };
    }

    if (!EXECUTABLE_KINDS.has(envelope.kind)) {
      return { ok: true, receipt: sent.receipt, executed: false };
    }

    const taskId = envelope.task_id || `tsk-${envelope.message_id}`;
    const existing = this.tasks.get(taskId);
    if ((existing && (existing.session_id !== envelope.session_id || existing.message_id !== envelope.message_id))
      || this.admissions.has(taskId) || this.forwards.has(taskId)) {
      return { ok: false, error: { reason: 'task_identity_conflict', field: 'task_id', message: 'p3394_request_identity_conflict' } };
    }
    if (!this.runtime.assertInboundTaskIdentity) return this.executeInbound(sent);
    // Do not create/reactivate a session, submit/reuse a task, replace a reply
    // context or publish a failed task event before durable admission succeeds.
    // The separate admission slot also protects this gap from concurrent calls.
    const admission = (async () => {
      await this.runtime.assertInboundTaskIdentity!(envelope);
      const current = this.tasks.get(taskId);
      if (current && (current.session_id !== envelope.session_id || current.message_id !== envelope.message_id)) {
        throw new Error('p3394_request_identity_conflict');
      }
      this.executeInbound(sent);
      await this.forwards.get(taskId);
    })();
    this.admissions.set(taskId, admission);
    void admission.then(() => { if (this.admissions.get(taskId) === admission) this.admissions.delete(taskId); },
      () => { if (this.admissions.get(taskId) === admission) this.admissions.delete(taskId); });
    return { ok: true, receipt: sent.receipt, executed: !requiresHumanApproval(envelope),
      task_id: taskId, session_id: envelope.session_id, completion: admission };
  }

  private executeInbound(sent: Extract<P3394BridgeSendResult, { ok: true }>): P3394BridgeExecutorResult {
    const envelope = sent.envelope;
    // §15 Human Approval：入站信封显式请求人工确认时挂起不执行——任务
    // 置 input-required 等待 accept（恢复执行）或 cancel（终止），全程
    // 审计（approval.requested/granted/rejected）。
    if (requiresHumanApproval(envelope)) {
      const pendingTaskId = envelope.task_id || `tsk-${envelope.message_id}`;
      this.tasks.submit({ task_id: pendingTaskId, session_id: envelope.session_id, message_id: envelope.message_id });
      this.tasks.start(pendingTaskId);
      this.tasks.awaitInput(pendingTaskId);
      this.approvals.park(pendingTaskId, envelope);
      this.bridge.audit.append({
        event: APPROVAL_REQUESTED_EVENT,
        actor_id: envelope.sender.agent_id,
        status: 'accepted',
        metadata: { task_id: pendingTaskId, session_id: envelope.session_id },
      });
      return { ok: true, receipt: sent.receipt, executed: false, task_id: pendingTaskId, session_id: envelope.session_id };
    }

    const recipientAgentId = sent.receipt.recipient_ids[0] ?? envelope.recipients[0]?.agent_id ?? 'local';
    const goal = p3394EnvelopeGoal(envelope);
    // SDK design §7.1: sessions negotiate before work; the kernel above has
    // already verified identity + capability, so the session moves to active.
    // A waiting session (input-required) re-activates when a new message lands.
    const session = this.sessions.open({
      session_id: envelope.session_id,
      goal,
      agent_id: recipientAgentId,
    });
    this.sessions.accept(envelope.session_id);
    this.sessions.addParticipant(envelope.session_id, envelope.sender.agent_id);

    const p3394TaskId = envelope.task_id || `tsk-${envelope.message_id}`;
    this.tasks.submit({ task_id: p3394TaskId, session_id: envelope.session_id, message_id: envelope.message_id });
    this.replyContexts.set(p3394TaskId, { envelope, text: '' });
    session.task_ids.push(p3394TaskId);

    // Fire-and-forward: the runtime stream is drained in the background and
    // pushed to the onEvent sink; the receipt returns immediately.
    const forward = (async () => {
      let lastDelta = '';
      try {
        await this.runtime.openSession({ session_id: envelope.session_id, agent_id: recipientAgentId });
        await this.runtime.deliver(envelope);
        for await (const event of this.runtime.stream(p3394TaskId)) {
          try {
            await this.onEvent?.(envelope.session_id, event);
          } catch (error) {
            this.tasks.markRecoverable(p3394TaskId);
            this.sessions.toWaiting(envelope.session_id);
            this.bridge.audit.append({ event: 'stream.pause', actor_id: envelope.sender.agent_id, status: 'accepted', metadata: { task_id: p3394TaskId, error: error instanceof Error ? error.message : String(error) } });
            return;
          }
          this.noteForwardedSequence(p3394TaskId, event.sequence);
          if (event.kind === 'artifact') {
            await this.postAutoArtifact(envelope, event.data ?? {});
          }
          if (event.kind === 'delta' && event.data && typeof event.data.text === 'string') {
            lastDelta = event.data.text;
            const context = this.replyContexts.get(p3394TaskId);
            if (context) context.text = lastDelta;
          }
          // Task/session state advancement (SDK design §7.1): started → working,
          // input_required → waiting, further events → back to working/active.
          if (event.kind === 'started') {
            this.tasks.start(p3394TaskId);
          } else if (event.kind === 'input_required') {
            this.tasks.awaitInput(p3394TaskId);
            this.sessions.toWaiting(envelope.session_id);
          } else if (this.tasks.get(p3394TaskId)?.state === 'input-required') {
            this.tasks.start(p3394TaskId);
            this.sessions.activate(envelope.session_id);
          }
          if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled') {
            this.tasks.settle(p3394TaskId, event.kind);
            // §11 结果自动回发：对端先开口 → CogSeed 回答自动送回（若对端
            // 声明了 reply_endpoint）。失败也回发 error 信封。
            if (event.kind === 'completed' && lastDelta.trim()) {
              void this.postAutoReply(envelope, lastDelta.slice(0, 24_000), 'inform');
            } else if (event.kind === 'failed') {
              const failureText = event.data && typeof event.data.error === 'string'
                ? event.data.error
                : 'task failed';
              void this.postAutoReply(envelope, failureText.slice(0, 4_000), 'error');
            }
          }
        }
      } catch (error) {
        try {
          this.tasks.settle(p3394TaskId, 'failed');
        } catch {
          // Terminal already recorded — the failure is a late stream error.
        }
        const message = error instanceof Error ? error.message : String(error);
        if (this.onEvent) {
          await this.onEvent(envelope.session_id, { sequence: 0, task_id: p3394TaskId, kind: 'failed', data: { error: message } });
        }
      } finally {
        this.forwards.delete(p3394TaskId);
        if (['completed', 'failed', 'cancelled'].includes(this.tasks.get(p3394TaskId)?.state)) this.replyContexts.delete(p3394TaskId);
      }
    })();
    this.forwards.set(p3394TaskId, forward);

    return { ok: true, receipt: sent.receipt, executed: true, task_id: p3394TaskId, session_id: envelope.session_id };
  }

  /** §15 批准后的重放入口：完整执行链（内核准入/幂等/会话/流）原样复用。 */
  private runApprovedReplay(replay: P3394Envelope): P3394BridgeExecutorResult {
    const rerun = this.execute;
    return rerun.call(this, replay);
  }

  private async postAutoArtifact(envelope: P3394Envelope, data: Record<string, unknown>): Promise<void> {
    if (this.autoReply.enabled === false) return;
    const ext = envelope.extensions;
    const endpoint = ext && typeof ext.reply_endpoint === 'string' ? ext.reply_endpoint.trim() : '';
    if (!endpoint) return;
    if (!this.autoReplyEndpointAllowed(endpoint)) {
      this.bridge.audit.append({ event: 'autoreply.reject', actor_id: envelope.sender.agent_id, status: 'rejected', metadata: { endpoint, kind: 'artifact' } });
      return;
    }
    const part: P3394PayloadPart = { type: 'artifact' };
    for (const key of ['uri', 'name', 'media_type'] as const) {
      if (typeof data[key] === 'string' && data[key].length <= 256) part[key] = data[key];
    }
    if (typeof data.digest === 'string') {
      const digest = normalizeDigest(data.digest);
      if (!digest) {
        this.bridge.audit.append({ event: 'autoreply.reject', actor_id: envelope.sender.agent_id, status: 'rejected', metadata: { endpoint, kind: 'artifact', reason: 'invalid_digest' } });
        return;
      }
      part.digest = digest;
    }
    if (!part.uri && part.data === undefined) return;
    // S-06：按会话累计的 artifact 自动回发总量/数量预算（默认不限，超限 fail-closed）。
    const budget = this.artifactBudgets.get(envelope.session_id)
      ?? new P3394ByteBudget(this.maxArtifactAutoReplyBytes);
    this.artifactBudgets.set(envelope.session_id, budget);
    const count = (this.artifactCounts.get(envelope.session_id) ?? 0) + 1;
    if (this.maxArtifactAutoRepliesPerSession > 0 && count > this.maxArtifactAutoRepliesPerSession) {
      this.bridge.audit.append({ event: 'autoreply.reject', actor_id: envelope.sender.agent_id, status: 'rejected', metadata: { endpoint, kind: 'artifact', reason: 'artifact_count_exceeded' } });
      return;
    }
    this.artifactCounts.set(envelope.session_id, count);
    const cost = Buffer.byteLength(JSON.stringify(part), 'utf8');
    if (!budget.tryReserve(cost)) {
      this.bridge.audit.append({ event: 'autoreply.reject', actor_id: envelope.sender.agent_id, status: 'rejected', metadata: { endpoint, kind: 'artifact', reason: 'artifact_budget_exceeded' } });
      return;
    }
    const token = ext && typeof ext.reply_token === 'string' ? ext.reply_token : '';
    const reply: P3394Envelope = {
      spec_version: 'p3394/1.0',
      message_id: deriveAutoArtifactMessageId(envelope.message_id, part.digest),
      session_id: envelope.session_id,
      task_id: envelope.task_id,
      kind: 'artifact',
      performative: 'inform',
      role: 'responder',
      sender: { ...this.selfIdentity },
      recipients: [{ agent_id: envelope.sender.agent_id }],
      payload: { parts: [part] },
      reply_to: envelope.message_id,
      idempotency_key: 'auto-artifact:' + envelope.message_id + ':' + (part.digest ?? 'unknown'),
    };
    try {
      if (this.autoReply.post) await this.autoReply.post(endpoint, token, reply);
      else await postP3394AutoReplyHttp(endpoint, token, reply);
      this.bridge.audit.append({ event: 'autoreply.send', actor_id: envelope.sender.agent_id, status: 'accepted', metadata: { endpoint, reply_to: envelope.message_id, kind: 'artifact' } });
    } catch (error) {
      this.bridge.audit.append({ event: 'autoreply.send', actor_id: envelope.sender.agent_id, status: 'rejected', metadata: { endpoint, kind: 'artifact', error: error instanceof Error ? error.message : String(error) } });
    }
  }

  /**
   * §11 结果自动回发：向对端声明的 reply_endpoint POST 一个 reply 信封.
   * 安全边界（guide §15）：
   *  - 仅当入站信封 extensions.reply_endpoint 存在且通过 allow-list；
   *  - 默认允许 loopback（同机网关）；额外端点由 wiring 注入（已注册
   *    peer 的 endpoints）—— 绝不回发到任意外部地址；
   *  - idempotency_key 由入站 message_id 派生：重放不会重复回发。
   */
  private async postAutoReply(envelope: P3394Envelope, text: string, performative: 'inform' | 'error'): Promise<void> {
    if (this.autoReply.enabled === false) return;
    const ext = envelope.extensions;
    const endpoint = ext && typeof ext.reply_endpoint === 'string' ? ext.reply_endpoint.trim() : '';
    if (!endpoint) return;
    if (!this.autoReplyEndpointAllowed(endpoint)) {
      this.bridge.audit.append({
        event: 'autoreply.reject',
        actor_id: envelope.sender.agent_id,
        status: 'rejected',
        metadata: { endpoint },
      });
      return;
    }
    const token = ext && typeof ext.reply_token === 'string' ? ext.reply_token : '';
    const reply: P3394Envelope = {
      spec_version: 'p3394/1.0',
      message_id: deriveAutoReplyMessageId(envelope.message_id, performative),
      session_id: envelope.session_id,
      task_id: envelope.task_id,
      kind: performative === 'error' ? 'error' : 'message',
      performative,
      role: 'responder',
      sender: { ...this.selfIdentity },
      recipients: [{ agent_id: envelope.sender.agent_id }],
      payload: {
        parts: performative === 'error'
          ? [{ type: 'json', data: { error: text } }]
          : [{ type: 'text', text }],
      },
      reply_to: envelope.message_id,
      idempotency_key: 'auto-reply:' + envelope.message_id,
    };
    try {
      if (this.autoReply.post) {
        await this.autoReply.post(endpoint, token, reply);
      } else {
        await postP3394AutoReplyHttp(endpoint, token, reply);
      }
      this.bridge.audit.append({
        event: 'autoreply.send',
        actor_id: envelope.sender.agent_id,
        status: 'accepted',
        metadata: { endpoint, reply_to: envelope.message_id },
      });
    } catch (error) {
      this.bridge.audit.append({
        event: 'autoreply.send',
        actor_id: envelope.sender.agent_id,
        status: 'rejected',
        metadata: { endpoint, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private autoReplyEndpointAllowed(endpoint: string): boolean {
    if (isP3394LoopbackEndpoint(endpoint)) return true;
    if (this.autoReply.allowEndpoint) {
      try {
        return this.autoReply.allowEndpoint(endpoint);
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Last event consumed by this executor after successful sink acknowledgement. */
  forwardedSequenceFor(taskId: string): number { return this.forwardedSequences.get(taskId) ?? 0; }
  private noteForwardedSequence(taskId: string, sequence: number): void {
    if (Number.isSafeInteger(sequence) && sequence > this.forwardedSequenceFor(taskId)) this.forwardedSequences.set(taskId, sequence);
  }

  /** Resumes forwarding persisted runtime events without re-admitting the task. */
  async resumeForward(taskId: string, sessionId: string, afterSequence = 0): Promise<void> {
    const inFlight = this.forwards.get(taskId);
    if (inFlight) return inFlight;
    const resume = (async () => {
      // Rehydrate exact native associations before consuming persisted events.
      // A failed recovery leaves the original task parked; never re-admit it.
      await this.runtime.resume(sessionId);
      for await (const event of this.runtime.stream(taskId, afterSequence)) {
        // An empty replay after an acknowledged wait is still waiting.
        this.sessions.activate(sessionId);
        try {
          await this.onEvent?.(sessionId, event);
        } catch (error) {
          this.tasks.markRecoverable(taskId);
          this.sessions.toWaiting(sessionId);
          throw error;
        }
        this.noteForwardedSequence(taskId, event.sequence);
        const context = this.replyContexts.get(taskId);
        if (context && event.kind === 'delta' && typeof event.data?.text === 'string') context.text = event.data.text;
        if (event.kind === 'started') {
          this.tasks.start(taskId);
        } else if (event.kind === 'input_required') {
          if (['recoverable', 'submitted'].includes(this.tasks.get(taskId)?.state)) this.tasks.start(taskId);
          this.tasks.awaitInput(taskId);
          this.sessions.toWaiting(sessionId);
        } else if (this.tasks.get(taskId)?.state === 'input-required') {
          this.tasks.start(taskId);
          this.sessions.activate(sessionId);
        }
        if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled') {
          this.tasks.settle(taskId, event.kind);
          // Reuse the original admitted auto-reply contract. No reconstructed
          // request/endpoints or fresh deliver operation is introduced.
          if (context && event.kind === 'completed' && context.text.trim()) {
            await this.postAutoReply(context.envelope, context.text.slice(0, 24_000), 'inform');
          } else if (context && event.kind === 'failed') {
            await this.postAutoReply(context.envelope, String(event.data?.error || 'task failed').slice(0, 4_000), 'error');
          }
          this.replyContexts.delete(taskId);
        }
      }
    })();
    this.forwards.set(taskId, resume);
    try {
      await resume;
    } finally {
      if (this.forwards.get(taskId) === resume) this.forwards.delete(taskId);
    }
  }

  /** Waits for in-flight forwarding of one task (test/diagnostic helper). */
  async awaitForward(taskId: string, timeoutMs = 30_000): Promise<void> {
    const forward = this.admissions.get(taskId) ?? this.forwards.get(taskId);
    if (!forward) return;
    const timeout = new Promise<void>((_, reject) => {
      setTimeout(() => reject(new Error('p3394_forward_timeout')), timeoutMs);
    });
    await Promise.race([forward, timeout]);
  }

  /** Sessions whose runtime close (terminal-task Recall recording) already ran. */
  private readonly runtimeClosedSessions = new Set<string>();

  /**
   * Closes a P3394 session: contract close hook first, then the real runtime
   * close (terminal-task Recall recording). Idempotent: the runtime close
   * runs at most once per session; repeat calls return the same KSTAR record.
   */
  async closeSession(sessionId: string): Promise<unknown> {
    // closing → closed: the KSTAR close hook journals before commit.
    this.sessions.beginClose(sessionId);
    const record = this.kstar.close(this.sessions.close(sessionId));
    if (this.runtimeClosedSessions.has(sessionId)) return record;
    this.runtimeClosedSessions.add(sessionId);
    try {
      await this.runtime.closeSession(sessionId);
    } catch (error) {
      // Runtime close must not fail the audit record; Recall is best-effort.
      const message = error instanceof Error ? error.message : String(error);
      record.proposed_updates.push({ kind: 'close_error', message });
    }
    return record;
  }
}

export function deriveAutoArtifactMessageId(messageId: string, digest?: unknown): string {
  const value = typeof digest === 'string' ? digest : 'unknown';
  const hash = crypto.createHash('sha256').update(`p3394:auto-artifact:${messageId}:${value}`).digest('hex').slice(0, 32);
  return `msg-artifact-${hash}`;
}

export function deriveAutoReplyMessageId(messageId: string, performative: 'inform' | 'error'): string {
  const digest = crypto.createHash('sha256').update(`p3394:auto-reply:${performative}:${messageId}`).digest('hex').slice(0, 32);
  return `msg-reply-${digest}`;
}

function p3394EnvelopeGoal(envelope: P3394Envelope): string {
  const metadata = envelope.payload.metadata;
  if (metadata && typeof metadata === 'object' && typeof (metadata as Record<string, unknown>).goal === 'string') {
    return (metadata as Record<string, unknown>).goal as string;
  }
  return 'p3394-inbound-task';
}

/**
 * Inbound replay watermark: envelope.extensions.epoch (non-negative safe
 * integer) engages the kernel's per-sender replay protector. Peers that do
 * not carry epochs keep idempotency-only semantics; malformed epochs are
 * ignored rather than crashing admission.
 */
function p3394EnvelopeEpochOption(input: unknown): { epoch: number } | undefined {
  if (input && typeof input === 'object') {
    const ext = (input as { extensions?: unknown }).extensions;
    if (ext && typeof ext === 'object') {
      const epoch = (ext as { epoch?: unknown }).epoch;
      if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0) return { epoch };
    }
  }
  return undefined;
}

/** Loopback hosts that may always receive auto replies (same-host gateway). */
export function isP3394LoopbackEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** Default HTTP auto-reply transport: POST /p3394/envelope with Bearer token. */
export function postP3394AutoReplyHttp(endpoint: string, token: string, envelope: P3394Envelope): Promise<void> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(endpoint.replace(/\/$/, '') + '/p3394/envelope');
    } catch (error) {
      reject(error);
      return;
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const request = http.request(
      { hostname: url.hostname, port: url.port ? Number(url.port) : 80, path: url.pathname, method: 'POST', headers },
      (res) => {
        res.resume();
        res.on('end', () => {
          if (res.statusCode === 200) resolve();
          else reject(new Error('p3394_autoreply_http_' + res.statusCode));
        });
      },
    );
    request.setTimeout(10_000, () => request.destroy(new Error('p3394_autoreply_timeout')));
    request.on('error', reject);
    request.end(JSON.stringify({ envelope }), 'utf8');
  });
}
