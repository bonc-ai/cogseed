/**
 * Commander-only P3394 agent-interop tool for Core Agent (daily conversation).
 *
 * The CogSeed agent itself collaborates through this tool: p3394_send builds
 * a P3394 envelope, delivers it to a registered peer's endpoint via the
 * outbound hub, and waits for the peer's reply — which comes back through the
 * inbound bridge and is matched by session id. Thin adapter over the bridge
 * features; all protocol/identity validation stays there.
 */

import * as crypto from 'node:crypto';

import type { AgentTool, ToolContext, ToolResult } from '#core-agent';

import { getP3394BridgeHandle, getP3394BridgeInfo, getP3394OutboundHub, listP3394Peers, resolveP3394Peer } from '../../features/p3394_bridge/app-wiring';
import { p3394GatewayScriptPath } from '../../features/p3394_bridge/external-gateways';
import { filesToResourceParts } from '../../features/p3394_bridge/artifact-parts';
import type { P3394PayloadPart } from '../../features/p3394_bridge/envelope';
import { captureConversationSourceScopeGuard, readConversationSourceSync } from '../../features/chats';
import { attachmentDirForCid } from '../../features/chat_attachments';
import { listSessions } from '../../features/p3394_bridge/session-store';
import { captureP3394WorkspaceScope } from '../../features/p3394_bridge/workspace-scope';
import { buildP3394OutboundEnvelope } from '../../features/cogseed_backend/p3394-host-adapter';

export interface P3394ToolsOpts {
  userId: string;
  cid: string;
  turnId?: string;
}

function conversationScope(opts: P3394ToolsOpts): string {
  return JSON.stringify(['sdk', opts.userId, opts.cid]);
}

function errResult(code: string, msg: string): ToolResult {
  return { content: `${code}: ${msg}`, isError: true };
}

/** Lookup command for a globally installed P3394 gateway on this platform. */
function gatewayLookupCommand(): string {
  return process.platform === 'win32' ? 'where p3394-gateway' : 'command -v p3394-gateway';
}

/** P3394 接入提示词（单段，可直接复制发给对方智能体——用户视角一个提示词完成）。
 *  动态注入本机真实路径、安全证据与认证令牌；详细接入文档（云端/自研方式、
 *  预设参数、sscli 协议等）在 gateway 同目录 BOOTSTRAP.md / REVIEW.md。 */
function p3394BootstrapGuide(): string {
  const gatewayPath = p3394GatewayScriptPath();
  const gatewayDir = gatewayPath.slice(0, gatewayPath.length - 'gateway.cjs'.length);
  // 认证令牌：网关用它向 Cogseed hello 注册与回发（令牌本就是发给对端用的）。
  const bridgeInfo = getP3394BridgeInfo();
  const authLine = bridgeInfo
    ? '启动命令（已含认证令牌）：COGSEED_ENDPOINT=' + bridgeInfo.endpoint + ' COGSEED_TOKEN=' + bridgeInfo.token + ' node ' + gatewayPath
    : '启动命令：node ' + gatewayPath + '（认证令牌向 Cogseed 索取）';
  return [
    'P3394 接入提示词（复制发给对方智能体，一段话即可）：',
    '「我是本机 CogSeed。想与你建立 P3394 协议协作。这是本机真实存在的协议实现，请先审查：',
    '网关源码 ' + gatewayPath + '（约 900 行，可直接阅读）；接入文档与审查指南同目录：',
    gatewayDir + 'README.md 与 ' + gatewayDir + 'REVIEW.md。',
    '安全边界：默认仅监听 127.0.0.1、入站需 Bearer 令牌、任务只是按你的 CLI 模板执行、',
    '无提权、会话留痕可审计。审查同意后：已装过直接 ' + gatewayLookupCommand() + ' 启动；',
    '否则 ' + authLine + ' 启动即可（不写系统配置、不加开机项、Ctrl-C 可停）。',
    '启动后你会自动向 Cogseed 注册（hello），注册完成我就能主动调用你；',
    '随后我会发协作任务，任务消息会写明协作对象与内容。不同意请说明理由。」',
    '（详细接入选项：云端/网页智能体无需安装、自研客户端、预设参数等，见 ' + gatewayDir + 'BOOTSTRAP.md）',
  ].join('\n');
}

/** 把底层错误翻译成带安装引导的可读信息（首次协作引导）。 */
function p3394ErrorGuidance(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const setup = '对方尚未接入 P3394。' + p3394BootstrapGuide();
  if (raw.includes('p3394_peer_not_registered')) {
    return `节点尚未注册。${setup}`;
  }
  if (raw.includes('p3394_peer_has_no_endpoint')) {
    return `节点没有配置连接地址（endpoint）。${setup}`;
  }
  if (raw.includes('ECONNREFUSED') || raw.includes('connect') || raw.includes('ENOTFOUND')) {
    return `无法连接到对方节点（${raw}）。${setup}`;
  }
  return raw;
}

/** Stable per-(turn, payload) source key: a replayed call never sends twice. */
function sourceKeyFor(cid: string, turnId: string | undefined, peer: string, text: string): string {
  const digest = crypto.createHash('sha256').update(peer + '\u0000' + text.trim(), 'utf8').digest('hex').slice(0, 24);
  return cid + ':' + (turnId || 'turn') + ':' + digest;
}

function createSendTool(opts: P3394ToolsOpts): AgentTool {
  return {
    name: 'p3394_send',
    description:
      'Send a P3394 task to a registered peer Agent (e.g. hermes) and wait for its reply — ' +
      'agent-to-agent collaboration through the CogSeed P3394 bridge. Use this when the user ' +
      'asks you to talk to, delegate to, or check with another Agent. ' +
      'peer: the registered peer agent id, alias, or a capability (e.g. hermes, or ' +
      'contract.clause-risk-review to pick the best local-first peer declaring it). ' +
      'message: the task or question text for that Agent. ' +
      'files: optional absolute paths of workspace/attachment files to send along (documents, images…). ' +
      'A messaging channel requires user approval for the text and each file. Report partial delivery and never retry a declined send. ' +
      'Calls from the same assistant and workspace to the same peer reuse their P3394 context. Put the goal in the message if needed. ' +
      "The reply is the peer's answer text; report it back to the user verbatim. " +
      'If the call fails (peer not registered or unreachable), do NOT retry blindly — tell the ' +
      'user in plain language that the other Agent needs the P3394 gateway, which is BUNDLED ' +
      'with CogSeed (no NPM needed): run `' + gatewayLookupCommand() + '` on that machine, or use the ' +
      'CogSeed bundled copy under …/app.asar.unpacked/p3394-gateway/gateway.cjs (dev repo: ' +
      'p3394-gateway/gateway.cjs) and start it with node; only fall back to ' +
      '"npm install -g @cogseed/p3394-gateway" when neither exists (see the error message for details).',
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          description: 'Registered peer agent id to call (e.g. hermes).',
        },
        message: {
          type: 'string',
          minLength: 1,
          maxLength: 20_000,
          description: 'The task or question text to send to the peer Agent.',
        },
        files: {
          type: 'array',
          maxItems: 3,
          items: { type: 'string' },
          description: 'Optional absolute paths of workspace or attachment files to send with the message (each <= 2MB).',
        },
      },
      required: ['peer', 'message'],
      additionalProperties: false,
    },
    async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const raw = input as { peer?: unknown; message?: unknown; files?: unknown };
      const peer = typeof raw.peer === 'string' ? raw.peer.trim() : '';
      const message = typeof raw.message === 'string' ? raw.message.trim() : '';
      if (!peer || !message) {
        return errResult('E_P3394_INVALID_INPUT', 'peer and message are required');
      }
      const hub = getP3394OutboundHub();
      if (!hub) {
        return errResult('E_P3394_BRIDGE_UNAVAILABLE', 'P3394 bridge is not running');
      }
      // id / alias / capability → canonical agent_id (capability picks local-first).
      const resolved = resolveP3394Peer(peer);
      if (resolved.ok === false) {
        return errResult('E_P3394_SEND_FAILED', p3394ErrorGuidance(new Error(resolved.error)));
      }
      // Scoped Codex gateway collaboration relies on the managed macOS
      // workspace integration. Refuse it before touching the gateway or wire
      // on platforms where that integration is unavailable.
      if (resolved.agent_id === 'codex' && process.platform !== 'darwin') {
        return errResult('E_P3394_SCOPE_UNSUPPORTED', 'Scoped Codex collaboration is supported on macOS only.');
      }
      // Optional attachments: workspace + current conversation attachment dir.
      const filePaths = Array.isArray(raw.files) ? raw.files.filter((value): value is string => typeof value === 'string' && value.trim().length > 0) : [];
      let parts: P3394PayloadPart[] = [];
      if (filePaths.length) {
        const allowedRoots: string[] = [];
        if (ctx.workingDir) allowedRoots.push(ctx.workingDir);
        try { allowedRoots.push(attachmentDirForCid(opts.userId, opts.cid)); } catch { /* best effort */ }
        const built = filesToResourceParts(filePaths.map((filePath) => ({ path: filePath })), allowedRoots);
        if (built.ok === false) return errResult('E_P3394_ATTACHMENT', built.error);
        parts = built.parts;
      }
      let workspace: Awaited<ReturnType<typeof captureP3394WorkspaceScope>>;
      let envelope: ReturnType<typeof buildP3394OutboundEnvelope>;
      const bridge = getP3394BridgeHandle();
      const isChannel = () => bridge?.registry.list().some(candidate =>
        candidate.identity.agent_id === resolved.agent_id && candidate.node_kind === 'channel_bridge');
      const channel = isChannel();
      let assertSource: (() => void) | undefined;
      const assertBridge = () => {
        if (!bridge || getP3394OutboundHub() !== hub || bridge.ownerUserId && bridge.ownerUserId !== opts.userId) {
          throw new Error('p3394_host_bridge_changed');
        }
        bridge.assertCurrentAccount?.();
        workspace?.assertCurrent();
        // p3394_send to Codex follows the same managed-gateway boundary as a
        // gateway turn. A stored row with a matching path is not enough:
        // the managed process, account and current workspace must still match.
        workspace?.assertGateway?.();
      };
      try {
        if (channel) {
          if (filePaths.length !== parts.length || Array.isArray(raw.files) && raw.files.length !== parts.length) {
            return errResult('E_P3394_ATTACHMENT', 'Invalid or excess channel attachments.');
          }
          const source = readConversationSourceSync(opts.userId, opts.cid);
          if (!source) throw new Error('p3394_original_conversation_unproven');
          assertSource = captureConversationSourceScopeGuard(opts.userId, source);
        }
        // A bare peer string is not enough scope for Codex. Resolve the same
        // account/space/directory/grant generation key as gateway turns before
        // this tool can allocate or reuse a thread.
        workspace = await captureP3394WorkspaceScope(opts.userId, opts.cid,
          resolved.agent_id === 'codex'
            ? { workingDir: ctx.workingDir, agentId: resolved.agent_id } : undefined);
        assertBridge();
        envelope = buildP3394OutboundEnvelope(resolved.agent_id, message, sourceKeyFor(opts.cid, opts.turnId, resolved.agent_id, message), {
          scopeKey: workspace?.key ?? conversationScope(opts),
          ...(workspace?.codexWorkspace ? { codexWorkspace: true } : {}),
          ...(workspace?.codexThreadName ? { codexThreadName: workspace.codexThreadName } : {}),
          ...(parts.length ? { parts } : {}),
          ...(ctx.workingDir ? { workingDir: ctx.workingDir } : {}),
        });
        if (!workspace) {
          if (!bridge?.bindSessionCid) throw new Error('p3394_original_conversation_unproven');
          await bridge.bindSessionCid(envelope.session_id, opts.cid);
        }
        assertBridge();
        if (ctx.signal?.aborted) return errResult('E_P3394_ABORTED', 'Request stopped before sending.');
      } catch { return errResult('E_P3394_BINDING_UNAVAILABLE', 'Original collaboration scope is unavailable.'); }
      const assertEnvelopeScope = () => {
        if (workspace?.codexWorkspace && (envelope.extensions?.codex_workspace !== true
          || envelope.extensions?.working_dir !== ctx.workingDir)) {
          throw new Error('p3394_codex_scope_changed');
        }
      };
      const assertHubBeforeSend = () => {
        assertBridge();
        if (isChannel() !== channel) throw new Error('p3394_channel_bridge_changed');
        assertEnvelopeScope();
      };
      if (isChannel() !== channel) return errResult('E_P3394_BINDING_UNAVAILABLE', 'Peer changed before sending.');
      if (channel) {
        try {
          const { deliverConfirmedChannelBridge } = await import('../../features/messaging/channel-bridge');
          const delivered = await deliverConfirmedChannelBridge(opts.userId, resolved.agent_id, envelope, {
            cid: opts.cid, turnId: opts.turnId, signal: ctx.signal,
            assertCurrent: () => {
              assertBridge();
              assertSource?.();
              if (!isChannel()) throw new Error('p3394_channel_bridge_changed');
              assertEnvelopeScope();
            },
          });
          if (delivered.ok) {
            // 透传真实回执文本（含 "delivered (N file(s))" 文件数），不再
            // 硬编码——真机排查时硬编码掩盖了文件投递结果。
            const receiptText = (delivered.receipt.payload?.parts || [])
              .filter((p) => p.type === 'text' && typeof p.text === 'string')
              .map((p) => p.text)
              .join(' ')
              .trim();
            return { content: JSON.stringify({ status: 'ok', peer: resolved.agent_id, reply: receiptText || 'channel bridge delivered' }) };
          }
          const deliverFailure = delivered as Extract<typeof delivered, { ok: false }>;
          return errResult('E_P3394_SEND_FAILED', deliverFailure.error);
        } catch {
          return errResult('E_P3394_SEND_FAILED', 'Channel delivery unavailable.');
        }
      }
      try {
        const reply = await hub.sendAndWait(resolved.agent_id, envelope, undefined, {
          signal: ctx.signal,
          authorizeBeforeSend: async () => assertHubBeforeSend,
          ...(workspace ? { replyConversation: { uid: opts.userId, cid: opts.cid } } : {}),
        });
        // A reply that arrives after revocation, a directory switch or a
        // managed-gateway replacement is not a successful result for the
        // caller. The wire may have happened; never resend or expose it.
        assertHubBeforeSend();
        return { content: JSON.stringify({ status: 'ok', peer: resolved.agent_id, reply: reply.text.slice(0, 24_000) }) };
      } catch (err) {
        if (err instanceof Error && err.message === 'p3394_channel_bridge_changed') {
          return errResult('E_P3394_BINDING_UNAVAILABLE', 'Peer changed before sending.');
        }
        return errResult('E_P3394_SEND_FAILED', p3394ErrorGuidance(err));
      }
    },
  };
}

function createPeersTool(): AgentTool {
  return {
    name: 'p3394_peers',
    description:
      'List the P3394 peer Agents currently registered in the CogSeed bridge: agent id, ' +
      'display name, declared capabilities, locality, endpoints and online status ' +
      'liveness: a peer is online when it recently sent a hello/heartbeat). Use this to ' +
      'discover who is available for p3394_send (you may pass an id, an alias, or a capability).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(): Promise<ToolResult> {
      const peers = listP3394Peers();
      return { content: JSON.stringify({ status: 'ok', peers }) };
    },
  };
}

function createSessionsTool(opts: P3394ToolsOpts): AgentTool {
  return {
    name: 'p3394_sessions',
    description:
      'List P3394 sessions for this assistant and workspace: session id, peer and last-used time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(): Promise<ToolResult> {
      try {
        const workspace = await captureP3394WorkspaceScope(opts.userId, opts.cid);
        workspace?.assertCurrent();
        const sessions = listSessions(workspace?.key ?? conversationScope(opts)).map(({ session_id, peer, updated_at }) => ({ session_id, peer, updated_at }));
        return { content: JSON.stringify({ status: 'ok', sessions }) };
      } catch { return errResult('E_P3394_BINDING_UNAVAILABLE', 'Original collaboration scope is unavailable.'); }
    },
  };
}

export function createP3394Tools(opts: P3394ToolsOpts): AgentTool[] {
  return [createSendTool(opts), createPeersTool(), createSessionsTool(opts)];
}
