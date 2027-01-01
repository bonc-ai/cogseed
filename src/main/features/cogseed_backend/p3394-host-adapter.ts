/**
 * CogSeed Runtime host-tool adapter for P3394 agent interop (outbound).
 *
 * The CogSeed agent itself collaborates through this adapter: p3394_send
 * builds a P3394 envelope, delivers it to a registered peer's endpoint via
 * the outbound hub, and waits for the peer's reply — which comes back through
 * the inbound bridge and is matched against the original wire tuple. Native
 * host calls revalidate persisted identity and p3394.interop before sending.
 */

import { createLogger } from '../../logger';
import { genId12 } from '../../storage';
import { getP3394BridgeInfo, getP3394BridgeHandle, getP3394OutboundHub, resolveP3394Peer } from '../p3394_bridge/app-wiring';
import { isDeepStrictEqual } from 'node:util';
import { fileEditLock } from '../../util/locks';
import { foregroundReplyMatches, outboxListRecords } from '../p3394_bridge/outbound-outbox';
import { assertSessionBinding, sessionFor } from '../p3394_bridge/session-store';
import { captureP3394WorkspaceScope } from '../p3394_bridge/workspace-scope';
import { filesToResourceParts } from '../p3394_bridge/artifact-parts';
import { normalizePeerParam } from '../p3394_bridge/mention-resolver';
import type { P3394Envelope, P3394PayloadPart } from '../p3394_bridge/envelope';

const log = createLogger('p3394-host-adapter');

export interface P3394HostToolContext {
  userId: string;
  /** Legacy context field. Native calls derive their source key exclusively
   * from the host protocol requestId/callId below. */
  sourceKey: string;
  /** Host protocol identity only; never copied from tool input. Missing parks
   * legacy/unbound direct callers before any external side effect. */
  requestId?: string;
  runtimeSessionId?: string;
  callId?: string;
  /** Workspace roots the caller may attach files from (path-sandbox gate). */
  allowedRoots?: string[];
  /** Current validated Runtime working directory. */
  workingDir?: string;
  signal?: AbortSignal | null;
}

/** Shared envelope builder — used by both the host-tool path and the
 *  core-agent (daily conversation) path of p3394_send. Carries the reply
 *  endpoint + token in extensions so the peer's gateway can answer back
 *  with zero configuration.
 *
 *  Session id is STABLE per (scope, peer): multi-turn collaboration with the
 *  same peer in the same conversation keeps one P3394 session (guide §5.2).
 *  Native Runtime hosts use an internal user+conversation scope. Other callers
 *  retain their existing scope contract; wire sessions are opaque random ids. */
/** Outbound reference snapshot carried in payload.metadata.references —
 *  the structured quote slot of the envelope (Tutti-style "@" reachability
 *  over P3394). Local structure on purpose (not imported from group_chat)
 *  to keep the adapter boundary dependency-free; file paths are excluded
 *  because the peer cannot resolve them. */
export interface P3394OutboundReference {
  source_cid: string;
  source_msg_id: string;
  from_actor: string;
  from_name?: string;
  source_ts: string;
  text: string;
}

/** Max references per envelope (mirrors the in-process 20-quote cap) and
 *  per-reference text cap for the metadata slot. */
const OUTBOUND_REFERENCES_MAX = 20;
const OUTBOUND_REFERENCE_TEXT_MAX = 500;

function toOutboundReferences(refs: P3394OutboundReference[]): P3394OutboundReference[] {
  return refs.slice(0, OUTBOUND_REFERENCES_MAX).map((r) => ({
    source_cid: String(r.source_cid || ''),
    source_msg_id: String(r.source_msg_id || ''),
    from_actor: String(r.from_actor || ''),
    ...(r.from_name ? { from_name: String(r.from_name).slice(0, 120) } : {}),
    source_ts: String(r.source_ts || ''),
    text: String(r.text || '').slice(0, OUTBOUND_REFERENCE_TEXT_MAX),
  }));
}

export function buildP3394OutboundEnvelope(
  peer: string,
  message: string,
  sourceKey: string,
  opts: { scopeKey?: string; codexWorkspace?: boolean; codexThreadName?: string; sessionId?: string; parts?: P3394PayloadPart[]; workingDir?: string; executionPrefs?: { reasoningEffort?: 'off' | 'low' | 'high'; model?: string }; references?: P3394OutboundReference[] } = {},
): P3394Envelope {
  // @alias 便利写法（§7.2）：peer 参数允许 "@hermes"，剥前缀后由注册表
  // 按 alias/agent_id 解析；解析与身份验证仍在协商链（fail-closed）。
  peer = normalizePeerParam(peer);
  const sessionId = opts.sessionId ?? sessionFor(opts.scopeKey ?? peer, peer);
  // 约定（S-04 关联 id 脱敏前提）：P3394 的 message/session/task id 一律由
  // 无信息量随机值生成（genId12 / 前缀拼接），**禁止把任何 secret/token 编进
  // 这些 id**——审计/KSTAR 会"先掩码后还原"关联 id，id 内含秘密会绕过脱敏。
  const messageId = `msg-${genId12()}`;
  const bridgeInfo = getP3394BridgeInfo();
  // references（结构化引用快照，T1——
  // 正文文本里 llmPayload 已含 <referenced-messages> 人类可读版，这里是
  // 给对端网关程序化消费的对称槽位）。
  const metadata: Record<string, unknown> = {
    ...(opts.references && opts.references.length ? { references: toOutboundReferences(opts.references) } : {}),
  };
  return {
    spec_version: 'p3394/1.0',
    message_id: messageId,
    session_id: sessionId,
    task_id: `tsk-${messageId}`,
    kind: 'task',
    performative: 'request',
    role: 'requester',
    sender: { agent_id: 'cogseed', alias: 'CogSeed', channel_instance_id: 'cogseed-app', delegation: [] },
    recipients: [{ agent_id: peer }],
    payload: {
      parts: [{ type: 'text', text: message.slice(0, 20_000) }, ...(opts.parts ?? [])],
      ...(Object.keys(metadata).length ? { metadata } : {}),
    },
    idempotency_key: `${sourceKey}:${messageId}`,
    // 外接 agent 需要知道它在哪个工作区执行（否则 WorkBuddy/Codex 会退到
    // 根目录 `/`）。透传到 extensions，让 peer 的 gateway 注入其 CLI 的 cwd。
    extensions: {
      ...(bridgeInfo
        ? {
            reply_endpoint: bridgeInfo.endpoint,
            reply_token: bridgeInfo.token,
          }
        : {}),
      ...(peer === 'codex' && opts.codexThreadName && opts.workingDir && bridgeInfo
        ? { codex_thread_name: opts.codexThreadName } : {}),
      ...(opts.codexWorkspace && peer === 'codex' ? { codex_workspace: true } : {}),
      ...(opts.workingDir && opts.workingDir.trim()
        ? { working_dir: opts.workingDir.trim() }
        : {}),
      // CogSeed 私有扩展（对端旧版忽略未知 extension 字段，向后兼容）：
      // 单轮执行偏好。claude 网关 runtime 消费 reasoning_effort 与 model
      // （MAX_THINKING_TOKENS / --model），codex 网关 runtime 消费 model
      // （thread/start）与 reasoning_effort（config.model_reasoning_effort）。
      ...(opts.executionPrefs?.reasoningEffort || opts.executionPrefs?.model
        ? { execution_prefs: {
            ...(opts.executionPrefs?.reasoningEffort ? { reasoning_effort: opts.executionPrefs.reasoningEffort } : {}),
            ...(opts.executionPrefs?.model ? { model: opts.executionPrefs.model } : {}),
          } }
        : {}),
    },
  };
}

export async function runP3394HostTool(
  input: Record<string, unknown>,
  context: P3394HostToolContext,
): Promise<{ content: string; isError?: boolean }> {
  const peer = typeof input.peer === 'string' ? input.peer.trim() : '';
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!peer || !message) {
    return { content: JSON.stringify({ status: 'error', code: 'E_P3394_INVALID_INPUT', message: 'peer and message are required' }), isError: true };
  }
  const hub = getP3394OutboundHub();
  if (!hub) {
    return { content: JSON.stringify({ status: 'error', code: 'E_P3394_BRIDGE_UNAVAILABLE', message: 'P3394 bridge is not running' }), isError: true };
  }

  // id / alias / capability → canonical agent_id (capability picks local-first).
  const resolved = resolveP3394Peer(peer);
  if (resolved.ok === false) {
    return { content: JSON.stringify({ status: 'error', code: 'E_P3394_SEND_FAILED', message: resolved.error }), isError: true };
  }

  const parked = () => ({ content: JSON.stringify({ status: 'awaiting_reconciliation',
    code: 'E_P3394_EXECUTION_UNCONFIRMED', peer: resolved.agent_id, completed: false,
    message: 'Remote execution is not confirmed. Do not resend; native asynchronous recovery requires reconciliation.' }), isError: true });
  try {
    if (!context.requestId || !context.runtimeSessionId || !context.callId) throw new Error('p3394_host_identity_required');
    const { captureRuntimeP3394Binding } = await import('./p3394-host-trusted-binding');
    const trusted = await captureRuntimeP3394Binding(context.userId, {
      requestId: context.requestId, runtimeSessionId: context.runtimeSessionId, callId: context.callId,
    });
    const filePaths = Array.isArray(input.files)
      ? input.files.filter((value): value is string => typeof value === 'string' && value.trim().length > 0) : [];
    let parts: P3394PayloadPart[] = [];
    if (filePaths.length) {
      if (!context.allowedRoots?.length) {
        return { content: JSON.stringify({ status: 'error', code: 'E_P3394_ATTACHMENT', message: 'no workspace roots available for file attachments' }), isError: true };
      }
      const built = filesToResourceParts(filePaths.map(filePath => ({ path: filePath })), context.allowedRoots);
      if (built.ok === false) return { content: JSON.stringify({ status: 'error', code: 'E_P3394_ATTACHMENT', message: built.error }), isError: true };
      parts = built.parts;
    }
    return await fileEditLock(trusted.lockKey).runExclusive(async () => {
      const check = await trusted.authorize(); check();
      // The same request/call may not bind to another actor/cid/execution after
      // restart. Reuse the outbox itself as the index, not a second call ledger.
      if (outboxListRecords().some(record => record.hostBinding?.uid === context.userId
        && record.envelope.idempotency_key === `${trusted.sourceKey}:${record.message_id}`
        && !isDeepStrictEqual(record.hostBinding, trusted.binding))) throw new Error('p3394_host_call_rebound');
      const prior = hub.findHostExecution(trusted.binding);
      // `resolved.agent_id` is only the canonical peer lookup. capture below
      // still requires the current space membership and a local Codex runtime;
      // neither the input peer text nor the registry entry is authority.
      const workspace = await captureP3394WorkspaceScope(context.userId, trusted.binding.cid,
        resolved.agent_id === 'codex' ? { workingDir: context.workingDir, agentId: resolved.agent_id } : undefined);
      const scopeKey = workspace?.key ?? trusted.scopeKey;
      if (prior) assertSessionBinding(scopeKey, resolved.agent_id, prior.envelope.session_id);
      const candidate = buildP3394OutboundEnvelope(resolved.agent_id, message, trusted.sourceKey, {
        scopeKey,
        ...(workspace?.codexWorkspace ? { codexWorkspace: true } : {}),
        ...(workspace?.codexThreadName ? { codexThreadName: workspace.codexThreadName } : {}),
        ...(prior ? { sessionId: prior.envelope.session_id } : {}),
        ...(parts.length ? { parts } : {}),
        ...(context.workingDir ? { workingDir: context.workingDir } : {}),
      });
      workspace?.assertCurrent();
      if (prior && (prior.peer !== resolved.agent_id
        || prior.envelope.idempotency_key !== `${trusted.sourceKey}:${prior.message_id}`
        || !isDeepStrictEqual(prior.envelope.payload.parts, candidate.payload.parts)
        || prior.envelope.extensions?.working_dir !== candidate.extensions?.working_dir)) {
        throw new Error('p3394_host_call_conflict');
      }
      const success = (text: string) => ({ content: JSON.stringify({ status: 'ok', peer: resolved.agent_id, reply: text.slice(0, 24_000) }) });
      if (prior?.foreground) {
        if (context.signal?.aborted) return parked();
        (await trusted.authorize())();
        workspace?.assertCurrent();
        assertSessionBinding(scopeKey, resolved.agent_id, prior.envelope.session_id);
        return success(prior.foreground.text);
      }
      // completed without foreground includes background acceptance, ACK and
      // rich legacy replies, none of which authorizes native task completion.
      if (prior && prior.status !== 'failed') return parked();
      if (context.signal?.aborted) return parked();
      const envelope = prior?.envelope ?? candidate;
      const handle = getP3394BridgeHandle();
      if (!handle || !workspace && !handle.bindSessionCid) throw new Error('p3394_host_conversation_binding_unavailable');
      const assertBridge = () => {
        if (getP3394OutboundHub() !== hub || handle.ownerUserId && handle.ownerUserId !== context.userId)
          throw new Error('p3394_host_bridge_changed');
        handle.assertCurrentAccount?.();
        workspace?.assertCurrent();
        if (prior) assertSessionBinding(scopeKey, resolved.agent_id, envelope.session_id);
        workspace?.assertGateway?.();
        if (workspace?.codexWorkspace && (envelope.extensions?.codex_workspace !== true
          || envelope.extensions?.working_dir !== context.workingDir)) throw new Error('p3394_codex_scope_changed');
      };
      assertBridge();
      if (!workspace) await handle.bindSessionCid!(envelope.session_id, trusted.binding.cid);
      assertBridge();
      const reply = await hub.sendAndWait(resolved.agent_id, envelope, undefined, {
        hostBinding: trusted.binding,
        authorizeCancellation: trusted.authorizeCancellation,
        ...(context.signal ? { signal: context.signal } : {}),
        authorizeBeforeSend: async () => {
          const current = await trusted.authorize();
          return () => { current(); assertBridge(); };
        },
      });
      (await trusted.authorize())(); assertBridge();
      if (context.signal?.aborted || reply.kind === 'background' || reply.background
        || !foregroundReplyMatches(reply.envelope, envelope, resolved.agent_id)) return parked();
      const retained = hub.findHostExecution(trusted.binding);
      if (!retained?.foreground || !isDeepStrictEqual(retained.foreground.envelope, reply.envelope)) return parked();
      return success(retained.foreground.text);
    });
  } catch (error) {
    // Scope/storage errors can contain private paths; expose coarse outcomes.
    if ((error as { deliveryPhase?: string })?.deliveryPhase === 'uncertain') return parked();
    log.warn('P3394 Runtime host interop refused', { peer: resolved.agent_id });
    return { content: JSON.stringify({ status: 'error', code: 'E_P3394_HOST_SCOPE_OR_SEND_FAILED', completed: false }), isError: true };
  }
}
