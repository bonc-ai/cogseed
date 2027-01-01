import type { P3394ChannelListenerResult } from './channel-adapter';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
/**
 * Desktop P3394 loopback transport. No listener, token creation, gateway
 * recovery or replay until an external assistant or remote node needs it.
 * Explicit development/test port configuration opts in to the same transport.
 *
 *   COGSEED_P3394_PORT          (default 8444)
 *   COGSEED_P3394_TOKEN         (default: generated at boot)
 *   COGSEED_P3394_CONVERSATION  ('0' switches to the cogseed-task runtime)
 */

import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';
import { settleBackgroundJob } from '../background-job-settler';
import { t } from '../../i18n';
import { activeUserSignal, getActiveUserId } from '../users';
import { listAgentAvailabilitySpecsForUser, setGatewayCatalogListener } from '../agents';
import { hasEnabledRemoteNode } from './remote-nodes';
import { p3394StateFile, variantRoot } from './runtime-paths';
import { P3394BridgeKernel } from './bridge';
import { P3394BridgeExecutor, isP3394LoopbackEndpoint } from './executor';
import { buildP3394BridgeManifest, type P3394BridgeManifest } from './manifest';
import { P3394ConversationRuntimeAdapter, p3394PeerActorId, stableCid } from './conversation-runtime';
import { recoverP3394ConversationRequest } from './conversation-native-recovery';
import { P3394HttpChannel } from './http-channel';
import { missingP3394ChannelCapabilities, type P3394ChannelAdapter } from './channel-adapter';
import { createServiceHttpIdentity } from './service-admission';
import { P3394ServiceReceiver, consumeAuthenticatedServiceIngress } from './service-receiver';
import { publicServiceAgentId, isPublicServiceAgentId } from './service-identity';
import { getServicePeerPin } from '../contacts/service-authorizations';
import { findDelegationByProtocolTask, findDelegationByProtocolWire, consumePersonalBotDelegationEnvelope } from '../personal_bot_delegation';
import { outboxListRecords } from './outbound-outbox';
import { consumeDelegationIngress } from './delegation-ingress';
import { P3394OutboundHub, type P3394BackgroundResultInput } from './outbound-hub';
import { P3394PeerRegistry, type P3394Locality, type P3394NodeKind } from './registry';
import type { P3394Envelope } from './envelope';
import { projectP3394NodeToTeam, projectedTeamAgentId, removeProjection, suppressNodeProjection } from './team-projection';
import { buildP3394WiringDoctorInput, runP3394BridgeDoctor, type P3394DoctorReport } from './doctor';
import { loadP3394EventCursors, persistP3394EventCursors, recordP3394EventCursor } from './event-cursor-store';
import { P3394RecoveryController } from './recovery-controller';
import { redactP3394Secrets } from './secrets';
import * as groupChatBus from '../group_chat/bus';

const log = createLogger('p3394-bridge:app-wiring');

/** Default loopback port when COGSEED_P3394_PORT is not set. */
export const P3394_DEFAULT_PORT = 8444;

/** 僵尸 peer 自动清理阈值：节点超过该时长无任何活动（hello/心跳/入站）
 *  即在健康 sweep 中从注册表自动移除（并清理团队投影映射）。托管网关
 *  心跳 30s 一次，节点只要活着就远低于该阈值；30 分钟足够宽松，启动期
 *  与"派发时才拉起网关"的自愈流程互不干扰。可用 COGSEED_P3394_PEER_TTL_MS
 *  覆盖（测试/调参）。 */
export const P3394_PEER_TTL_MS = Number(process.env.COGSEED_P3394_PEER_TTL_MS || 30 * 60 * 1000);

/**
 * 启动门（SDK §5.4）：桥承诺的语义必须被所选 channel 完整承载，
 * 必需能力缺失 → 拒绝启动（fail-loud，绝不静默降级）。
 */
export const P3394_REQUIRED_CHANNEL_CAPABILITIES = {
  cancellation: true,
  durable_tasks: true,
  multi_party_sessions: true,
  identity_proofs: ['bearer-token'],
};

type P3394AppIngressChannel = Pick<P3394ChannelAdapter, 'descriptor' | 'subscribe' | 'close'>;

/** Native composition. The transport authenticates frames before delivering them to the bridge. */
type P3394AppTransportFactory = (context: {
  userId: string;
  assertCurrentAccount: () => void;
  manifest: P3394BridgeManifest;
  audit: P3394BridgeKernel['audit'];
}) => {
  endpoint: string;
  port: number;
  token: string;
  channel: P3394AppIngressChannel;
  connect: () => Promise<void>;
};

export interface P3394AppBridgeHandle {
  endpoint: string;
  port: number;
  token: string;
  channel: P3394AppIngressChannel;
  registry: P3394PeerRegistry;
  /** 出站会话绑定：conversation 模式下把 session 绑定到发起对话，对端
   *  回复路由回同一对话（不新建 [P3394] peer 独立对话）。 */
  bindSessionCid?: (sessionId: string, cid: string) => Promise<void> | void;
  close: () => Promise<void>;
  /** LOCAL bridge publication/account ownership, never a wire credential. */
  ownerUserId?: string;
  assertCurrentAccount?:()=>void;
}

let activeHandle: P3394AppBridgeHandle | null = null;
let outboundHub: P3394OutboundHub | null = null;
/**
 * Idempotency ledger for forwarded envelopes (H-05, M-03). Persisted so a
 * bridge restart does not re-forward a (target, idempotency_key) the old
 * process already forwarded (at-least-once without a fresh duplicate). Bounded
 * LRU-ish cap; forwarding volume is low, so 4096 is far above realistic load.
 */
const FORWARD_IDEM_FILE = () => p3394StateFile('p3394-forward-idempotency.json');

function loadForwardIdempotency(): Set<string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(FORWARD_IDEM_FILE(), 'utf8')) as { keys?: string[] };
    if (Array.isArray(parsed.keys)) return new Set(parsed.keys.slice(-4096));
  } catch { /* first run / unreadable -> empty */ }
  return new Set();
}

function persistForwardIdempotency(set: Set<string>): void {
  try {
    const file = FORWARD_IDEM_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    // 0600：幂等账本不含 token，但沿用私有文件惯例。
    fs.writeFileSync(tmp, JSON.stringify({ schema_version: 1, keys: [...set].slice(-4096) }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn('P3394 forward idempotency persist failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

const forwardedIdempotency = loadForwardIdempotency();
/**
 * In-flight (pending) forwards (P1-2). Kept in-memory only: pending is a
 * per-process reservation to dedupe concurrent duplicate forwards; it must NOT
 * survive a restart (a failed/unknown in-flight becomes retryable on boot,
 * which is correct for at-least-once — the target idempots the retry anyway).
 */
const forwardedPending = new Set<string>();


function generatedToken(): string {
  return `p3394-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

/** Bridge runtime state file: holds the stable inbound token so the peer's
 *  gateway keeps working across app restarts. */
function bridgeStateFile(): string {
  return path.join(variantRoot(), 'p3394-bridge.json');
}

function readStoredToken(): string {
  try {
    if (fs.existsSync(bridgeStateFile())) {
      // R-05（迁移）：修复前遗留的 0644 token 文件在此顺手续到 0600。
      try { fs.chmodSync(bridgeStateFile(), 0o600); } catch { /* best effort */ }
      const parsed = JSON.parse(fs.readFileSync(bridgeStateFile(), 'utf8')) as { token?: unknown };
      if (typeof parsed.token === 'string' && parsed.token.length >= 8 && parsed.token.length <= 256) {
        return parsed.token;
      }
    }
  } catch {
    // fall through to generation
  }
  return '';
}

function persistToken(token: string): void {
  try {
    const file = bridgeStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    // 0500/0600：桥 token 是唯一入站认证因子，必须仅本进程/本用户可读
    //（父目录 755 时 0644 会让同机用户读到）。
    fs.writeFileSync(tmp, JSON.stringify({ token }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn('P3394 token persist failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Resolves the inbound token: env override > stored token > generated+stored. */
function resolveToken(): string {
  const envToken = process.env.COGSEED_P3394_TOKEN;
  if (envToken && envToken.trim()) return envToken.trim();
  const stored = readStoredToken();
  if (stored) return stored;
  const fresh = generatedToken();
  persistToken(fresh);
  return fresh;
}

/** Deterministic projected-message key for one background job: the same job
 *  hit twice must reuse its bubble, while two jobs that sanitize to the same
 *  readable prefix still get distinct turn ids. */
function backgroundResultTurnId(jobId: string): string {
  const readable = String(jobId || 'job').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  let hash = 0;
  for (let index = 0; index < jobId.length; index += 1) {
    hash = ((hash << 5) - hash + jobId.charCodeAt(index)) | 0;
  }
  return 'bgjob_' + readable + '_' + Math.abs(hash).toString(36);
}

function legacyHttpTransport(port: number, token: string): P3394AppTransportFactory {
  const host = '127.0.0.1';
  const endpoint = `http://${host}:${port}`;
  return ({ userId, assertCurrentAccount, manifest, audit }) => {
    const channel = new P3394HttpChannel('cogseed-app', {
      listen: { host, port },
      authToken: token,
      serviceIdentity: createServiceHttpIdentity(userId, () => process.env.COGSEED_P3394_SERVICE_ENDPOINT || endpoint, assertCurrentAccount),
      audit: record => { audit.append({ ...record, actor_id: 'http-listener' }); },
    });
    channel.setLocalManifest(manifest);
    return { endpoint, port, token, channel, connect: () => channel.listen() };
  };
}

export async function startP3394AppBridge(createTransport: P3394AppTransportFactory, conversation: boolean): Promise<{
  handle: P3394AppBridgeHandle; hub: P3394OutboundHub;
} | null> {
  const resultFile = path.join(variantRoot(), 'p3394-bridge-result.jsonl');

  const userId = getActiveUserId();
  const bridgeAccount = captureSessionAccountGuard(userId);
  const manifestOf = (id: string) => {
    const r = buildP3394BridgeManifest({
      agent_id: id, name: id, description_zh: '', description_en: '', workflow: '', category: 'general',
    } as never);
    if (r.ok === false) throw new Error(r.error.message);
    return r.manifest;
  };

  // 本地 Cell：peer 注册表持久化到 Agent Home（重启不丢节点）。
  const registry = new P3394PeerRegistry({ filePath: p3394StateFile('p3394-peers.json') });
  const bridge = new P3394BridgeKernel({ registry });
  const manifest = manifestOf('cogseed');
  bridge.registry.register({ identity: { agent_id: 'cogseed', display_name: 'CogSeed' }, manifest });
  const { channel, endpoint, port, token, connect } = createTransport({
    userId, assertCurrentAccount: bridgeAccount, manifest, audit: bridge.audit,
  });
  const missingCapabilities = missingP3394ChannelCapabilities(channel.descriptor, P3394_REQUIRED_CHANNEL_CAPABILITIES);
  if (missingCapabilities.length > 0) {
    log.error('P3394 bridge refused to start: channel cannot carry required semantics', {
      missing: missingCapabilities, channel: channel.descriptor.id,
    });
    await channel.close();
    return null;
  }
  // H-01：不再硬编码注册 hermes→9000 类的"假节点"。外部/其他 CLI 节点一律
  // 通过 hello 自注册（loopback 端点）或用户外接流程建立；硬编码会让
  // @hermes 在 9000 无人监听时表现为"貌似在线实则误路由"（9000 可能被
  // 其它网关占用，如 claude）。Hermes 默认不注册静态地址——派发时由
  // p3394-gateway-turn 的 recoverGateway 自动拉起 Hermes 自己的 external
  // gateway（空闲端口）并动态注册。仅当显式配置 COGSEED_P3394_HERMES_ENDPOINT
  // （对端自托管网关）时按配置注册。
  const hermesEndpoint = process.env.COGSEED_P3394_HERMES_ENDPOINT || '';
  if (hermesEndpoint) {
    bridge.registry.register({
      identity: { agent_id: 'hermes', display_name: 'Hermes' },
      manifest: manifestOf('hermes'),
      endpoints: [hermesEndpoint],
    });
  }

  const { hub, adapter } = await createBridgeHub(userId, { conversation, bridgeAccount, bridge, token, channel });

  const serviceReceiver = new P3394ServiceReceiver({ userId,assertCurrent:bridgeAccount,bus:groupChatBus,
    sendOnce:(peer,envelope,cancelFor,delegation,serviceDelivery) => hub.sendOnce(peer,envelope,cancelFor,delegation,serviceDelivery) });

  // 事件游标（R-06/S-05）：记录最后确认写入 resultFile 的事件序列，
  // 断线恢复按游标续读，不重放已确认事件。
  const eventCursors = loadP3394EventCursors();
  let cursorEventsSincePersist = 0;

  const executor = new P3394BridgeExecutor({
    bridge,
    runtime: adapter,
    outboundHub: hub,
    // 会话状态持久化（SDK §6/§7）：六态状态机落盘到 Agent Home 风格
    // sessions/<id>/session.json——桥/应用重启后 open() 恢复同一状态。
    sessionFileFor: (sessionId) => {
      const safe = String(sessionId || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
      if (!safe) return null;
      return p3394StateFile('p3394-sessions/' + safe + '.json');
    },
    autoReply: {
      // §11 结果自动回发默认开启；COGSEED_P3394_AUTO_REPLY=0 关闭。
      enabled: process.env.COGSEED_P3394_AUTO_REPLY !== '0',
      // 回发目标必须是 loopback（同机网关）或已注册 peer 的端点——防 SSRF。
      allowEndpoint: (endpoint) => {
        return bridge.registry.list().some((peer) => (peer.endpoints ?? []).includes(endpoint));
      },
    },
    onEvent: (sessionId, event) => {
      const line = redactP3394Secrets(JSON.stringify({ at: new Date().toISOString(), session_id: sessionId, event }));
      // 事件/结果文件改 0600 私有（含完整文本与转发扩展字段，同机用户不可读）。
      fs.mkdirSync(path.dirname(resultFile), { recursive: true });
      try {
        const fd = fs.openSync(resultFile, 'a', 0o600);
        try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
      } catch {
        fs.appendFileSync(resultFile, line + '\n');
      }
      try { fs.chmodSync(resultFile, 0o600); } catch { /* best effort */ }
      recordP3394EventCursor(eventCursors, event.task_id, event.sequence);
      cursorEventsSincePersist += 1;
      if (
        event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled'
        || cursorEventsSincePersist >= 10
      ) {
        persistP3394EventCursors(eventCursors);
        cursorEventsSincePersist = 0;
      }
    },
  });

  // 自动恢复（C-03/R-06/S-05）：transport 失败 → recoverable → 定时 sweep
  // 按持久化游标 resumeForward 续读；尝试受控制器 maxAttempts 封顶。
  const recoveryController = new P3394RecoveryController(executor, {
    cursorFor: (taskId) => eventCursors.get(taskId) ?? 0,
    onAttempt: (taskId, ok, error) => {
      log.info('P3394 recovery attempt', { task_id: taskId, ok, ...(error ? { error } : {}) });
    },
  });
  const recover = () => {
    void recoveryController.sweep().then(async (result) => {
      await serviceReceiver.recover();
      if (result.recovered.length > 0 || result.pending.length > 0) {
        log.info('P3394 recovery sweep', result);
      }
    }).catch(() => { log.warn('P3394 recovery deferred'); });
    // Peer 健康 sweep：长期无活动的节点自动清理（僵尸防堆积），与任务恢复
    // 共用同一个低频定时器，不额外起定时器。
    void sweepP3394Peers();
  };
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  const consumeOwnedDelegation = (envelope: P3394Envelope, admitted?: import('./channel-adapter').P3394ChannelListenerResult) => consumeDelegationIngress(userId, envelope, {
    find: findDelegationByProtocolTask, findByWire: findDelegationByProtocolWire, records: outboxListRecords,
    admit: input => admitted ?? bridge.send(input), consume: consumePersonalBotDelegationEnvelope,
    assertCurrent: bridgeAccount,
  });
  const unsubscribe = subscribeBridgeChannel(userId, {
    channel, bridgeAccount, bridge, manifestOf, serviceReceiver, hub, consumeOwnedDelegation, endpoint,
    token, executor
  });

  const handle: P3394AppBridgeHandle = {
    endpoint,
    port,
    token,
    channel,
    registry: bridge.registry,
    ownerUserId:userId,
    assertCurrentAccount:bridgeAccount,
    // conversation 模式下出站会话绑定（对端回复回当前对话）。
    ...(adapter instanceof P3394ConversationRuntimeAdapter
      ? {
          bindSessionCid: (sessionId: string, cid: string) => {
            return (adapter as P3394ConversationRuntimeAdapter).bindSession(sessionId, cid);
          },
        }
      : {}),
    close: async () => {
      unsubscribe();
      serviceReceiver.close();
      clearInterval(recoveryTimer);
      await Promise.all([channel.close(), hub.close()]);
    },
  };
  try {
    bridgeAccount();
    await connect();
    bridgeAccount();
  } catch (error) {
    log.error('P3394 bridge transport start failed', { error: error instanceof Error ? error.message : String(error) });
    await handle.close();
    return null;
  }
  void serviceReceiver.recover().catch(() => { log.warn('Service receiver recovery deferred'); });
  recoveryTimer = setInterval(recover, 30_000);
  recoveryTimer.unref();
  log.info('P3394 bridge transport ready', {
    endpoint: handle.endpoint,
    result_file: resultFile,
  });
  // §12 Transactional Outbox：启动重放上次运行未确认的出站信封
  // （at-least-once；对端按 idempotency_key 幂等）。
  try {
    const outcome = await hub.replayOutbox();
    if (outcome.replayed > 0 || outcome.failed > 0) {
      log.info('P3394 outbox replay done', outcome);
    }
  } catch (error) {
    log.warn('P3394 outbox replay failed', { error: error instanceof Error ? error.message : String(error) });
  }
  // 决策 2 · 第 4 步：扫未投递的后台作业——已完成的补发一次，未完成未超时
  // 的重挂 watchdog，超时的补发 timeout。job_id 幂等，重复不会二次入站。
  try {
    const outcome = await hub.replayBackgroundJobs();
    if (outcome.replayed || outcome.timedOut || outcome.delivered || outcome.isolated) {
      log.info('P3394 background job replay done', outcome);
    }
  } catch (error) {
    log.warn('P3394 background job replay failed', { error: error instanceof Error ? error.message : String(error) });
  }
  return { handle, hub };
}

async function authorizeServiceEnvelope(userId: string, {
  service, bridgeAccount, envelope, senderRecord, registeredSender, bridge, manifestOf,
  serviceReceiver, hub, consumeOwnedDelegation
}: {
  service: Extract<import('./channel-adapter').P3394ChannelAuthentication, { kind: 'service-bot' }>;
  bridgeAccount: () => void;
  envelope: P3394Envelope;
  senderRecord: import('./registry').P3394PeerRecord;
  registeredSender: ReturnType<P3394BridgeKernel['registry']['resolve']>;
  bridge: P3394BridgeKernel;
  manifestOf: (id: string) => P3394BridgeManifest;
  serviceReceiver: P3394ServiceReceiver;
  hub: P3394OutboundHub;
  consumeOwnedDelegation: (envelope: P3394Envelope, admitted?: import("./channel-adapter").P3394ChannelListenerResult) => Promise<P3394ChannelListenerResult>;
}): Promise<P3394ChannelListenerResult> {
  const pin = await getServicePeerPin(userId, service.pin.id);
  bridgeAccount();
  if (!pin || pin.publicKey !== service.pin.publicKey || publicServiceAgentId(pin) !== envelope.sender.agent_id
    || envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== publicServiceAgentId(service.target)
    || senderRecord && (senderRecord.disabled || senderRecord.service_pin_id !== pin.id)) {
    return { ok: false, error: { message: 'p3394_service_pin_changed' } };
  }
  // This registry row comes from the confirmed pin, never a remote hello.
  if (!registeredSender.ok) {
    const registered = bridge.registry.register({ identity: { agent_id: publicServiceAgentId(pin), display_name: pin.botId }, manifest: manifestOf(publicServiceAgentId(pin)),
      endpoints: [pin.endpoint], expected_identity: pin.applicationId, locality: 'external', service_pin_id: pin.id, trust_policy: 'owner-pinned-service' });
    if (!registered.ok) return registered;
  }
  // Authenticated requests and replies share kernel admission only. Native
  // execution is a separate exact guest lane, never ConversationRuntime.
  const recipientId = publicServiceAgentId(service.target);
  const recipient = bridge.registry.list().find(peer => peer.identity.agent_id === recipientId);
  if (recipient && (recipient.disabled || recipient.service_pin_id || recipient.trust_policy !== 'local-service-bot')) {
    return { ok: false, error: { message: 'p3394_service_target_conflict' } };
  }
  if (!recipient) {
    const registered = bridge.registry.register({ identity: { agent_id: recipientId, display_name: service.target.botId },
      manifest: manifestOf(recipientId), locality: 'in_process', trust_policy: 'local-service-bot' });
    if (!registered.ok) return registered;
  }
  return consumeAuthenticatedServiceIngress(envelope,service,{
    admit:input => bridge.send(input),
    receive:(input,principal) => serviceReceiver.receive(input,principal),
    tryResolveReply:input => hub.tryResolveReply(input),
    delegation:(input,admitted) => consumeOwnedDelegation(input,admitted),
    assertCurrent:bridgeAccount,
  });
}

function subscribeBridgeChannel(userId: string, {
  channel, bridgeAccount, bridge, manifestOf, serviceReceiver, hub, consumeOwnedDelegation, endpoint,
  token, executor
}: {
  channel: P3394AppIngressChannel;
  bridgeAccount: () => void;
  bridge: P3394BridgeKernel;
  manifestOf: (id: string) => P3394BridgeManifest;
  serviceReceiver: P3394ServiceReceiver;
  hub: P3394OutboundHub;
  consumeOwnedDelegation: (envelope: P3394Envelope, admitted?: import("./channel-adapter").P3394ChannelListenerResult) => Promise<P3394ChannelListenerResult>;
  endpoint: string;
  token: string;
  executor: P3394BridgeExecutor;
}) {
  return channel.subscribe(async (envelope, authentication) => {
    bridgeAccount();
    // Only the existing local bearer lane may bootstrap hello identities.
    // It is not an account/BOT identity and cannot impersonate a pinned peer.
    const service = authentication?.kind === 'service-bot' ? authentication : null;
    const senderRecord = bridge.registry.list().find(peer => peer.identity.agent_id === envelope.sender.agent_id);
    const registeredSender = bridge.registry.resolve(envelope.sender.agent_id);
    if (!service && (!['local-bearer', 'legacy-bearer'].includes(authentication?.kind ?? '') || senderRecord?.service_pin_id || isPublicServiceAgentId(envelope.sender.agent_id))) {
      return { ok: false, error: { message: 'p3394_service_identity_required' } };
    }
    if (service) return await authorizeServiceEnvelope(userId, {
      service, bridgeAccount, envelope, senderRecord, registeredSender, bridge, manifestOf,
      serviceReceiver, hub, consumeOwnedDelegation
    });
    if (envelope.reply_to) {
      const ownedDelegation = await consumeOwnedDelegation(envelope);
      bridgeAccount();
      if (ownedDelegation) {
        if (ownedDelegation.ok) bridge.registry.touch(envelope.sender.agent_id);
        return ownedDelegation;
      }
    }
    // 自举接入：本机已通过 Bearer 认证但尚未注册的 sender，自报身份即注册
    // （minimal manifest）。这样任何本机智能体/自研 Agent 无需预配置即可入网。
    // 发送方可用 sender.alias 声明人类可读的显示名（用户自建 Agent 用来自报名字）。
    // 对端网关启动时发的 hello 信封在 extensions.endpoints 里自报本端地址——
    // 记录它，CogSeed 随后就能主动回叫（p3394_send）该节点。
    //
    // 设计决策（S-02/冒用评估）：首次声明一个"此前未注册"的 id 仍会自举成功，
    // 这是"轻点即入网"的既有设计；依赖三点兜底——(1) 入站唯一认证因子是桥
    // token，已 0600 私有（本机恶意进程读不到）；(2) hello 端点仅接受回环，
    // 无法把出站引向任意第三方；(3) 已注册节点不被覆盖。若未来需要更强
    // 控管，可改为"受管 CLI 由 CogSeed 代注册、外部节点首次注册需 UI 确认"
    //（会破坏无头 hello 自动入网，故当前不做）。
    const senderId = envelope.sender.agent_id;
    const senderAlias =
      typeof envelope.sender.alias === 'string' && envelope.sender.alias.trim()
        ? envelope.sender.alias.trim().slice(0, 60)
        : '';
    const rawEndpoints = envelope.extensions && Array.isArray(envelope.extensions.endpoints)
      ? envelope.extensions.endpoints
      : [];
    // S-02/SSRF：hello 自报端点只接受 loopback（回环）——入站自注册不应
    // 把出站/对象拉取引向任意非回环地址（loose hello 自注册 + 端点即信任
    // 的组合会被冒用者扩展成 SSRF/端点劫持）。非回环端点记 warn 并丢弃。
    const helloEndpoints = rawEndpoints
      .filter((value): value is string => typeof value === 'string' && value.startsWith('http'))
      .filter((value) => isP3394LoopbackEndpoint(value))
      .slice(0, 8);
    const rejectedNonLoopback = rawEndpoints
      .filter((value): value is string => typeof value === 'string' && value.startsWith('http'))
      .filter((value) => !isP3394LoopbackEndpoint(value));
    if (rejectedNonLoopback.length > 0) {
      log.warn('P3394 hello endpoints rejected (non-loopback, S-02)', { from: senderId, endpoints: rejectedNonLoopback.slice(0, 4) });
    }
    // 对端可在 hello 里自报能力（capability discovery）与部署位置（local-first 排序）。
    const helloCapabilities = envelope.extensions && Array.isArray(envelope.extensions.capabilities)
      ? envelope.extensions.capabilities.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).slice(0, 64)
      : [];
    const helloLocality = envelope.extensions && typeof envelope.extensions.locality === 'string'
      ? (['in_process', 'same_host', 'enterprise', 'external'].includes(envelope.extensions.locality) ? envelope.extensions.locality as P3394Locality : undefined)
      : undefined;
    const ext = envelope.extensions;
    const helloNodeKind = ext && typeof ext.node_kind === 'string'
      ? (['agent', 'sub_agent', 'task_agent', 'capability', 'model_runtime'].includes(ext.node_kind) ? ext.node_kind as P3394NodeKind : undefined)
      : undefined;
    const helloProfiles = ext && Array.isArray(ext.supported_profiles)
      ? ext.supported_profiles.filter((value): value is string => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120).slice(0, 32)
      : [];
    const helloChannels = ext && Array.isArray(ext.preferred_channels)
      ? ext.preferred_channels.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).slice(0, 16)
      : [];
    const helloDataPolicy = ext && typeof ext.data_policy === 'string' && ext.data_policy.trim() ? ext.data_policy.trim().slice(0, 120) : undefined;
    const helloCostPolicy = ext && typeof ext.cost_policy === 'string' && ext.cost_policy.trim() ? ext.cost_policy.trim().slice(0, 120) : undefined;
    // G-18：对端网关自报 pid（探活数据源）——仅采纳正整数。
    const helloPid = ext && typeof ext.pid === 'number' && Number.isInteger(ext.pid) && ext.pid > 0 ? ext.pid : undefined;
    // 投影触发：任何带可回叫端点的 hello/首次来信都尝试把本地节点投影
    // 进 AI 团队（projectP3394NodeToTeam 内部幂等 + 查重，重复调用无害）。
    const existing = bridge.registry.resolve(senderId);
    // Disabled is a user decision. A heartbeat must not re-register the peer.
    if (existing.ok === false && existing.error.reason === 'peer_disabled') return existing;
    if (!existing.ok) {
      bridge.registry.register({
        identity: { agent_id: senderId, display_name: senderAlias || senderId },
        manifest: manifestOf(senderId),
        ...(helloEndpoints.length ? { endpoints: helloEndpoints } : {}),
        ...(helloCapabilities.length ? { capabilities: helloCapabilities } : {}),
        ...(helloNodeKind ? { node_kind: helloNodeKind } : {}),
        ...(helloProfiles.length ? { supported_profiles: helloProfiles } : {}),
        ...(helloChannels.length ? { preferred_channels: helloChannels } : {}),
        ...(helloDataPolicy ? { data_policy: helloDataPolicy } : {}),
        ...(helloCostPolicy ? { cost_policy: helloCostPolicy } : {}),
        ...(helloPid ? { gateway_pid: helloPid } : {}),
        ...(helloLocality ? { locality: helloLocality } : { locality: 'same_host' as P3394Locality }),
        trust_policy: 'p3394-bearer',
      });
    } else {
      // 已注册节点：hello/心跳带来的新信息刷新注册记录（能力/node_kind/
      // profile/位置更新），显示名只在首次注册时锁定。
      // L-02：hello 自报端点是节点"当前真实地址"的权威声明——用 hello 集合
      // 替换旧端点（而非合并），避免托管网关重启换端口后旧端口在 failover
      // 列表里无限累积。心跳（无端点）则保留既有端点。
      const fresh = {
        identity: existing.value.identity,
        aliases: existing.value.aliases,
        manifest: existing.value.manifest,
        endpoints: helloEndpoints.length > 0 ? helloEndpoints.slice(0, 8) : (existing.value.endpoints ?? []),
        ...(helloCapabilities.length ? { capabilities: helloCapabilities } : {}),
        ...(helloNodeKind ? { node_kind: helloNodeKind } : {}),
        ...(helloProfiles.length ? { supported_profiles: helloProfiles } : {}),
        ...(helloChannels.length ? { preferred_channels: helloChannels } : {}),
        ...(helloDataPolicy ? { data_policy: helloDataPolicy } : {}),
        ...(helloCostPolicy ? { cost_policy: helloCostPolicy } : {}),
        ...(helloPid ? { gateway_pid: helloPid } : {}),
        ...(helloLocality ? { locality: helloLocality } : {}),
        ...(existing.value.trust_policy ? { trust_policy: existing.value.trust_policy } : {}),
        ...(existing.value.expected_identity ? { expected_identity: existing.value.expected_identity } : {}),
      };
      bridge.registry.register(fresh);
    }
    // 在线状态：hello/心跳/任意入站信封都刷新该节点的 last_seen。
    bridge.registry.touch(senderId);
    // AI 团队投影（异步、幂等）：本地节点自动获得团队卡片。
    // 心跳只刷新在线状态，不触发投影（避免高频 listAgents）。
    const isHeartbeat = envelope.payload && envelope.payload.metadata && (envelope.payload.metadata as Record<string, unknown>).heartbeat === true;
    if (helloEndpoints.length > 0 && !isHeartbeat) {
      try {
        await projectP3394NodeToTeam({
          nodeId: senderId,
          ...(senderAlias ? { alias: senderAlias } : {}),
          ...(helloEndpoints.length ? { endpoints: helloEndpoints } : {}),
        });
      } catch (error) {
        log.warn('P3394 identity projection failed; continuing inbound delivery', {
          sender_id: senderId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    bridgeAccount();
    // 网关 A → 网关 B 互调（peer forwarding）：入站信封带
    // extensions.forward_to 时，本桥作为受信任中枢把任务转发给目标节点，
    // 并把目标回复回发给原 sender。不进入本地 executor（不本地执行）。
    // 安全：sender/target 都必须已注册；幂等按 (target, idempotency_key)；
    // 审计每条转发。gateway 永远只与本桥通信，不暴露其他节点端点。
    if (!envelope.reply_to) {
      const ownedDelegation = await consumeOwnedDelegation(envelope);
      bridgeAccount();
      if (ownedDelegation) return ownedDelegation;
    }
    const rawForwardTo = ext && typeof ext.forward_to === 'string' ? ext.forward_to.trim() : '';
    if (rawForwardTo && ext?.background === undefined) {
      const { forwardEnvelopeToPeer } = await import('./peer-forward');
      try {
        const outcome = await forwardEnvelopeToPeer(envelope, rawForwardTo, {
          resolveAgent: (id) => bridge.registry.resolve(id),
          sendAndWait: (agentId, env) => hub.sendAndWait(agentId, env),
          // P1-3: relay legs are terminal — delivery receipt only, no reply
          // waiter, no lingering outbox replay.
          sendOnce: (agentId, env) => hub.sendOnce(agentId, env),
          audit: (record) => { bridge.audit.append(record); },
          // P1-2: pending/completed/failed 状态机——isDuplicate 只在 key 处于
          // in-flight 或已成功完成时返回 true；失败后 markFailed 释放 pending，
          // 同 key 可重试，不会被永久当作重复而丢弃。
          isDuplicate: (key) => forwardedIdempotency.has(key) || forwardedPending.has(key),
          markPending: (key) => { forwardedPending.add(key); },
          markCompleted: (key) => {
            forwardedPending.delete(key);
            forwardedIdempotency.add(key);
            if (forwardedIdempotency.size > 4096) {
              const first = forwardedIdempotency.values().next().value;
              if (first !== undefined) forwardedIdempotency.delete(first);
            }
            // 持久化幂等账本（H-05）：重启后不重转发已处理过的信封。
            persistForwardIdempotency(forwardedIdempotency);
          },
          markFailed: (key) => { forwardedPending.delete(key); },
          bridgeInfo: { endpoint, token },
        });
        if (outcome.ok === false) {
          log.warn('P3394 peer forward rejected', { from: senderId, to: rawForwardTo, error: outcome.error });
          // 转发失败必须回传错误信封给 sender：否则发起方（gateway 的
          // /p3394/call）会因 bridge 只回 200-ack、失败仅记日志而空等
          // replyWaiters 直到自身超时（3 分钟）。带 reply_to 的错误信封
          // 会让 gateway 的 reply_to waiter 立即命中并返回失败原因。
          try {
            const errReply: P3394Envelope = {
              spec_version: 'p3394/1.0',
              message_id: 'fwd-err-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
              session_id: envelope.session_id,
              task_id: envelope.task_id,
              kind: 'message',
              performative: 'inform',
              role: 'responder',
              sender: { agent_id: 'cogseed', alias: 'CogSeed' },
              recipients: [{ agent_id: senderId }],
              payload: { parts: [{ type: 'text', text: '[p3394_forward_error] ' + outcome.error }] },
              reply_to: envelope.message_id,
              idempotency_key: 'forward-error:' + envelope.idempotency_key,
            };
            // P1-3: 错误信封同样是终端消息——sender 不会对它再回复，用
            // delivery-only 的 sendOnce（送达即 completed），避免登记回复
            // waiter 与 outbox 残留重放。
            await hub.sendOnce(senderId, errReply);
          } catch (relayError) {
            log.warn('P3394 forward error relay failed', { from: senderId, to: rawForwardTo, error: relayError instanceof Error ? relayError.message : String(relayError) });
          }
        }
      } catch (error) {
        log.warn('P3394 peer forward failed', { from: senderId, to: rawForwardTo, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const result = executor.execute(envelope);
    if (result.ok) await result.completion;
    bridgeAccount();
    return result;
  });
}

async function createBridgeHub(userId: string, { conversation, bridgeAccount, bridge, token, channel }: {
  conversation: boolean;
  bridgeAccount: () => void;
  bridge: P3394BridgeKernel;
  token: string;
  channel: P3394AppIngressChannel;
}) {
  // Default: messages enter the normal conversation flow and are visible in
  // the UI. COGSEED_P3394_CONVERSATION=0 switches to the cogseed-task backend.
  const adapter = conversation
    ? new P3394ConversationRuntimeAdapter({
        userId: () => { bridgeAccount(); return userId; },
        assertCurrent: bridgeAccount,
        recoverRequest: async (uid, request) => {
          bridgeAccount();
          const evidence = await recoverP3394ConversationRequest(uid, request);
          bridgeAccount();
          return evidence;
        },
        bus: groupChatBus,
        // Peer display names come from the registry (Hermes, …); auto-registered
        // senders fall back to their agent id.
        displayNameFor: (agentId) => {
          const resolved = bridge.registry.resolve(agentId);
          return resolved.ok ? resolved.value.identity.display_name : undefined;
        },
        teamAgentIdForPeer: projectedTeamAgentId,
        // §12 resource endpoint: pull p3394-object parts from the sender's
        // registered endpoint (authenticated object fetch).
        fetchObject: (senderAgentId, digest) => {
          const peer = bridge.registry.resolve(senderAgentId);
          if (peer.ok === false || !peer.value.endpoints || peer.value.endpoints.length === 0) {
            return Promise.resolve(null);
          }
          return fetchP3394ObjectFromEndpoint(peer.value.endpoints[0], digest, token);
        },
      })
    : new (await import('./cogseed-runtime-adapter')).P3394CogseedRuntimeAdapter({ userId: () => userId });

  // 决策 2 两段式（第二段）：后台结果走独立通道落回发起会话——按 job_id
  // 幂等（`appendProjectedAgentMessage` 的 turn_id 即 job_id），不触发额外模型
  // 回合；会话已被删除时返回 null → 上层按「丢弃不重试」处理。
  const deliverBackgroundResultToConversation = async (input: P3394BackgroundResultInput, authorize?:()=>Promise<()=>void>): Promise<'delivered' | 'discarded'> => {
    // Bound jobs require the separately installed original-execution consumer.
    // This compatibility projection/neutral settler can never authorize them.
    if (input.job.hostBindingError || input.job.hostBinding && !authorize) throw new Error('p3394_owned_background_consumer_required');
    const uid = userId;
    if (!uid) return 'discarded';
    const cid = input.job.conversation_id || stableCid(input.job.session_id);
    const actorId = input.job.hostBinding?.actorId || projectedTeamAgentId(input.job.peer) || p3394PeerActorId(input.job.peer);
    const headingKey = input.result.outcome === 'completed'
      ? 'p3394.background.completed'
      : input.result.outcome === 'timeout'
        ? 'p3394.background.timeout'
        : 'p3394.background.failed';
    const heading = t(headingKey, { job_id: input.result.job_id });
    const detail = input.result.summary
      || input.result.error?.message
      || (input.result.outcome === 'timeout' ? t('p3394.background.retry_hint') : '');
    const text = [heading, detail, ...(input.result.artifacts ?? [])].filter(Boolean).join('\n');
    const appended = await groupChatBus.appendProjectedAgentMessage({
      uid,
      cid,
      ...(authorize?{authorize}:{}),
      agentId: actorId,
      // Deterministic idempotency key: a duplicate phase 2 must reuse the same
      // projected message instead of creating a second bubble.
      turnId: backgroundResultTurnId(input.result.job_id),
      text,
      ...(input.result.outcome !== 'completed' ? { failureKind: 'runtime' as const } : {}),
    });
    // Decision 1B/2: tell the backend the job finished so it can close the task
    // (`background` → completed/failed). Delivery already happened; this must not
    // fail the turn if the task is gone.
    await settleBackgroundJob({
      uid,
      job_id: input.result.job_id,
      outcome: input.result.outcome,
      ...(input.result.summary ? { summary: input.result.summary } : {}),
      ...(input.result.error?.message ? { errorMessage: input.result.error.message } : {}),
    });
    return appended ? 'delivered' : 'discarded';
  };
  const hub = new P3394OutboundHub({
    captureAccountGuard:uid=>{bridgeAccount();const guard=captureSessionAccountGuard(uid);return()=>{bridgeAccount();guard();};},
    // Service peers are visible to the host sender only; the hub requires a
    // per-call signed serviceDelivery and refuses every legacy svc send.
    listPeers: () => bridge.registry.list(),
    userId: () => userId,
    deliverBackgroundResult: deliverBackgroundResultToConversation,
    deliverOwnedBackgroundResult:(uid,input)=>consumeP3394OwnedBackgroundResult(uid,input,deliverBackgroundResultToConversation,()=>{try{bridgeAccount();return activeHandle?.channel===channel;}catch{return false;}}),
    revalidateDeliveredBackground:true,
    retainBackgroundUncertainty:retainLocalBackgroundUncertainty,
    // A turn may bind its P3394 session to the user-visible conversation
    // (`bindSessionCid`); persist that binding with the job so phase 2 reaches
    // the same conversation after a restart.
    conversationIdFor: (sessionId) => (
      adapter instanceof P3394ConversationRuntimeAdapter
        ? adapter.conversationIdForSession(sessionId)
        : stableCid(sessionId)
    ),
  });
  return { hub, adapter };
}

/** Restore the managed CLI gateways against the connected legacy endpoint before publishing it. */
async function recoverLegacyGateways(handle: P3394AppBridgeHandle, blockedClis: ReadonlySet<string>): Promise<void> {
  const { endpoint, token, ownerUserId, assertCurrentAccount } = handle;
  if (!ownerUserId || !assertCurrentAccount) return;
  try {
    const { respawnManagedGateways } = await import('./external-gateways');
    assertCurrentAccount();
    const outcome = await respawnManagedGateways({ blockedClis, bridgeInfo: { endpoint, token },
      captureBackgroundBootstrap: async peer => {
        assertCurrentAccount();
        const proof = await captureManagedBackgroundBootstrap(ownerUserId, peer);
        assertCurrentAccount();
        return { associations: proof.associations, isCurrent: () => { assertCurrentAccount(); proof.isCurrent(); } };
      },
    });
    if (outcome.restarted.length > 0 || outcome.failed.length > 0) {
      log.info('P3394 managed gateways recovered at boot', outcome);
    }
  } catch (error) {
    log.warn('P3394 managed gateway respawn failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Finds a free loopback port (bind-0 style allocation). */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// All requests share a serialized lifecycle. Close invalidates earlier queued
// requests immediately, including starts still waiting on gateway recovery.
let lifecycle = Promise.resolve();
let generation = 0;
let watching = false;
let starting = false;
const requestedGateways = new Set<{ cli: string; epoch: number }>();

function managementRegistry(): P3394PeerRegistry {
  return activeHandle?.registry ?? new P3394PeerRegistry({ filePath: p3394StateFile('p3394-peers.json') });
}

/** Drop live endpoint/heartbeat fields for a gateway that was explicitly
 * stopped. The peer stays in the management list (disabled state, identity
 * and history preserved) but no longer reports online during the heartbeat
 * grace window. */
export function retireManagedPeerEndpoints(ids: readonly string[]): void {
  managementRegistry().retireManagedEndpoints(ids);
}

function watchAccount(): void {
  activeUserSignal().addEventListener('abort', accountChanged, { once: true });
}

function accountChanged(): void {
  if (!watching) return;
  generation++;
  watchAccount();
  const outgoing = activeHandle;
  activeHandle = null;
  outboundHub = null;
  // Drain the old activation before publishing any incoming listener. Keep
  // durable recovery intent in the outgoing owner's local directory.
  lifecycle = lifecycle.then(async () => {
    const { retireManagedGateways } = await import('./external-gateways');
    const retiring = await retireManagedGateways();
    await outgoing?.close();
    managementRegistry().retireManagedEndpoints(retiring);
  });
  void reconcileBridge();
}

export function maybeStartP3394Bridge(): Promise<P3394AppBridgeHandle | null> {
  if (!watching) {
    watching = true;
    watchAccount();
    setGatewayCatalogListener(async (userId, created) => {
      // Recovery waits for hello. Its own projection must never wait for recovery.
      if (userId !== getActiveUserId() || (created && (starting || activeHandle))) return;
      await reconcileBridge();
    });
  }
  return reconcileBridge();
}

function reconcileBridge(requestedCli?: string): Promise<P3394AppBridgeHandle | null> {
  const epoch = generation;
  const operation = lifecycle.then(async () => {
    if (!watching || epoch !== generation) return null;
    const uid = getActiveUserId();
    const current = captureSessionAccountGuard(uid);
    if (activeHandle) {
      try { activeHandle.assertCurrentAccount?.(); }
      catch { await closePublishedBridge(); }
    }
    const { recordedGatewayClis } = await import('./external-gateways');
    const rows = await listAgentAvailabilitySpecsForUser(uid);
    current();
    if (!watching || epoch !== generation) return null;
    const disabledPeers = new Set(managementRegistry().list()
      .filter(peer => peer.disabled && !peer.service_pin_id && !isPublicServiceAgentId(peer.identity.agent_id))
      .map(peer => peer.identity.agent_id));
    const blockedClis = new Set(disabledPeers);
    let enabled = false;
    for (const { agent, enable_state, raw_disabled_reason } of rows) {
      if (agent.runtime?.kind !== 'p3394-gateway') continue;
      // 版本迁移（1.5.0→2.1.0）把旧 CLI agent 做了 tombstone
      // （disabled_reason='cli-runtime-retired'），本意只是让旧 agent 不再被调度
      // （见 gateway-dispatch-gate.ts），不是用户停用这条 CLI。若把它算进
      // blockedClis，新版「外接智能体」页点「接入」会被永久挡死
      // （p3394_bridge_unavailable）。
      if (raw_disabled_reason === 'cli-runtime-retired') continue;
      if (enable_state === 'known' && agent.enabled && agent.interaction_mode !== 'management_only'
          && !disabledPeers.has(agent.runtime.cli)) enabled = true;
      else blockedClis.add(agent.runtime.cli);
    }
    if (requestedCli && blockedClis.has(requestedCli)) return null;
    const requested = [...requestedGateways].some(item => item.epoch === epoch && !blockedClis.has(item.cli));
    if (!enabled && !requested && process.env.COGSEED_P3394_PORT === undefined
        && !hasEnabledRemoteNode(disabledPeers) && !recordedGatewayClis().some(cli => !blockedClis.has(cli))) {
      await closePublishedBridge();
      return null;
    }
    if (activeHandle) return activeHandle;
    starting = true;
    try { return await openBridge(epoch, blockedClis, current); }
    finally { starting = false; }
  }).catch(error => {
    log.warn('P3394 lifecycle reconciliation failed', { error: logErrorRef(error) });
    return null;
  });
  lifecycle = operation.then(() => {});
  return operation;
}

/** The first external CLI needs an endpoint before it can register. Keep
 * this temporary demand only until registration succeeds or fails. */
export async function startRequestedGateway(input: { cli: string; alias?: string; binPath?: string }) {
  const uid = getActiveUserId();
  const current = captureSessionAccountGuard(uid);
  const request = { cli: input.cli, epoch: generation };
  const unavailable = { ok: false as const, error: 'p3394_bridge_unavailable' };
  const { p3394ExternalGatewayIdFor, startExternalGateway } = await import('./external-gateways');
  if (request.epoch !== generation || !watching) return unavailable;
  current();
  if (!p3394ExternalGatewayIdFor(input.cli)) return { ok: false as const, error: 'p3394_unsupported_cli: ' + input.cli };
  requestedGateways.add(request);
  try {
    const handle = await reconcileBridge(input.cli);
    if (request.epoch !== generation || !handle || handle.ownerUserId !== uid) return unavailable;
    current();
    handle.assertCurrentAccount?.();
    const result = await startExternalGateway(input);
    if (request.epoch !== generation) return unavailable;
    current();
    return result;
  } finally {
    requestedGateways.delete(request);
    if (request.epoch === generation) await reconcileBridge();
  }
}

/** Apply persisted node and gateway changes before acknowledging the action. */
export async function reconcileAfterP3394Change<T extends { ok: boolean }>(result: T): Promise<T> {
  if (result.ok) await reconcileBridge();
  return result;
}

async function openBridge(epoch: number, blockedClis: ReadonlySet<string>, current: () => void): Promise<P3394AppBridgeHandle | null> {
  let started: Awaited<ReturnType<typeof startP3394AppBridge>> = null;
  try {
    const envPort = process.env.COGSEED_P3394_PORT;
    const port = envPort !== undefined ? Number(envPort) : P3394_DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      log.warn('COGSEED_P3394_PORT ignored (invalid port)', { port: envPort });
      return null;
    }
    const token = resolveToken();
    const conversation = process.env.COGSEED_P3394_CONVERSATION !== '0';
    started = await startP3394AppBridge(legacyHttpTransport(port, token), conversation);
    // 默认端口被本机其它实例（安装版 CogSeed / DSH 网关等）占用时，自动换
    // 空闲端口，保证 P3394 入站（对端网关回发地址）始终可用；显式配置的
    // COGSEED_P3394_PORT 不兜底（fail-loud，让配置错误暴露）。
    if (!started && envPort === undefined && generation === epoch) {
      current();
      const fallback = await freeLoopbackPort();
      current();
      if (generation !== epoch) return null;
      log.warn('P3394 bridge default port in use — falling back to a free port', { desired: port, fallback });
      started = await startP3394AppBridge(legacyHttpTransport(fallback, token), conversation);
    }
    const handle = started?.handle ?? null;
    current();
    if (handle && epoch === generation) await recoverLegacyGateways(handle, blockedClis);
    if (epoch !== generation) {
      await handle?.close();
      return null;
    }
    handle?.assertCurrentAccount?.();
    activeHandle = handle;
    outboundHub = started?.hub ?? null;
    if(handle)await resumePublishedBackgroundContinuations(handle.ownerUserId!,handle);
    // 运行时 wiring 事实落盘：CLI p3394:doctor 读这份导出反映真实 14 项
    // 检查（V-01/A15——此前 CLI 只能读到磁盘布局 3 项）。
    exportP3394DoctorState();
    return handle;
  } catch (error) {
    log.warn('P3394 bridge start failed', { error: error instanceof Error ? error.message : String(error) });
    if (started) {
      if (activeHandle === started.handle) {
        activeHandle = null;
        outboundHub = null;
      }
      await started.handle.close();
    }
    return null;
  }
}

/** Inbound endpoint + token — carried in outbound envelopes so the peer's
 *  gateway can reply back with zero configuration. */
export function getP3394BridgeInfo(): { endpoint: string; token: string } | null {
  if (!activeHandle) return null;
  return { endpoint: activeHandle.endpoint, token: activeHandle.token };
}

/** 当前桥 handle（出站会话绑定等）。桥未启动返回 null。 */
export function getP3394BridgeHandle(): P3394AppBridgeHandle | null {
  return activeHandle;
}

/** 当前对端注册表（渠道即节点等进程内虚拟节点的注册入口）。桥未启动返回 null。 */
export function getP3394PeerRegistry(): P3394PeerRegistry | null {
  return activeHandle?.registry ?? null;
}

/**
 * V-01：把真实 wiring/listener 状态自动注入 Doctor。桥未启动时只返回
 * 全 warn 报告（不虚报绑定）；启动后逐项反映：
 *
 * - manifest：本节点 CogSeed Manifest；
 * - registry / agent-home：本地状态文件与数据根是否存在；
 * - runtime-adapter / replay / idempotency / audit / policy：内核默认装配，
 *   入站 extensions.epoch 已接入 replay protector；
 * - channel-adapter / channel-capabilities：按 live descriptor 复核启动门；
 * - resource-limits：HTTP body 上限 + 统一入站速率已接入；
 * - auto-reply：按 COGSEED_P3394_AUTO_REPLY。
 */
export function runP3394WiringDoctor(): P3394DoctorReport {
  if (!activeHandle) return runP3394BridgeDoctor({});
  return runP3394BridgeDoctor(buildP3394WiringDoctorInput(collectWiringDoctorFacts()));
}

/** 运行时 wiring 事实（V-01）。CLI doctor 经落盘导出消费同一份事实，
 *  呈现与运行中的应用一致的 14 项检查，而不是"未上报"。 */
function collectWiringDoctorFacts(): import('./doctor').P3394WiringDoctorFacts {
  const manifestOf = (id: string) => {
    const result = buildP3394BridgeManifest({
      agent_id: id, name: id, description_zh: '', description_en: '', workflow: '', category: 'general',
    } as never);
    return result.ok ? result.manifest : undefined;
  };
  const missingCapabilities = missingP3394ChannelCapabilities(
    activeHandle!.channel.descriptor,
    P3394_REQUIRED_CHANNEL_CAPABILITIES,
  );
  return {
    manifest: manifestOf('cogseed'),
    agentHomeExists: fs.existsSync(variantRoot()),
    registryPersisted: fs.existsSync(p3394StateFile('p3394-peers.json')),
    runtimeAdapterBound: true,
    replayProtectionBound: true,
    idempotencyBound: true,
    auditJournalBound: true,
    policyBound: true,
    channelAdapterBound: true,
    objectStorePresent: true,
    channelCapabilitiesMissing: missingCapabilities,
    resourceLimitsMissing: [],
    autoReplyEnabled: process.env.COGSEED_P3394_AUTO_REPLY !== '0',
  };
}

/** 把 wiring 事实导出到 variant 目录（fire-and-forget，失败静默——doctor
 *  的落盘导出不得影响桥启动）。CLI p3394:doctor 优先读这份运行时状态。 */
export function exportP3394DoctorState(): void {
  if (!activeHandle) return;
  try {
    const facts = collectWiringDoctorFacts();
    const state = {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      pid: process.pid,
      facts,
    };
    fs.writeFileSync(p3394StateFile('p3394-doctor-state.json'), JSON.stringify(state, null, 2) + '\n');
  } catch (error) {
    log.warn('P3394 doctor state export failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Resolve a p3394_send peer argument: agent id / alias first, then a
 *  capability (best local-first match). Returns the canonical agent_id the
 *  envelope must address, plus its display name. */
export function resolveP3394Peer(
  input: string,
): { ok: true; agent_id: string; display_name: string } | { ok: false; error: string } {
  const requested = String(input || '').trim();
  if (!requested) return { ok: false, error: 'p3394_peer_not_registered' };
  if (!activeHandle) return { ok: false, error: 'p3394_bridge_unavailable' };
  const byId = activeHandle.registry.resolve(requested);
  if (byId.ok) {
    if (byId.value.service_pin_id || isPublicServiceAgentId(byId.value.identity.agent_id)) return { ok: false, error: 'p3394_service_host_admission_required' };
    return { ok: true, agent_id: byId.value.identity.agent_id, display_name: byId.value.identity.display_name };
  }
  const byCapability = activeHandle.registry.findByCapability(requested, { preferLocal: true });
  if (byCapability.ok) {
    if (byCapability.value.service_pin_id || isPublicServiceAgentId(byCapability.value.identity.agent_id)) return { ok: false, error: 'p3394_service_host_admission_required' };
    return { ok: true, agent_id: byCapability.value.identity.agent_id, display_name: byCapability.value.identity.display_name };
  }
  return { ok: false, error: 'p3394_peer_not_registered' };
}

/** Registry snapshot for the p3394_peers tool (id / name / capabilities /
 *  locality / endpoints — never secrets). */
export interface P3394PeerSummary {
  agent_id: string;
  display_name: string;
  capabilities: string[];
  node_kind: string;
  locality: string;
  endpoints: string[];
  supported_profiles: string[];
  trust_policy: string;
  data_policy: string;
  cost_policy: string;
  disabled: boolean;
  /** 在线状态：最近一次 hello/心跳/入站活动在窗口内视为 online。 */
  online: boolean;
  last_seen_at?: string;
  /** G-18：网关进程自报 pid（hello 数据源，正整数）。 */
  gateway_pid?: number;
}

const ONLINE_WINDOW_MS = 90 * 1000;

export function listP3394Peers(includeOffline = false): P3394PeerSummary[] {
  // Only the management view can see persisted peers when the transport is off.
  if (!activeHandle && !(watching && includeOffline)) return [];
  const now = Date.now();
  return managementRegistry().list().filter(peer => !peer.service_pin_id && !isPublicServiceAgentId(peer.identity.agent_id)).map((peer) => ({
    agent_id: peer.identity.agent_id,
    display_name: peer.identity.display_name,
    capabilities: [...(peer.capabilities ?? [])],
    node_kind: peer.node_kind ?? 'agent',
    locality: peer.locality ?? 'external',
    endpoints: [...(peer.endpoints ?? [])],
    supported_profiles: [...(peer.supported_profiles ?? [])],
    trust_policy: peer.trust_policy ?? '',
    data_policy: peer.data_policy ?? '',
    cost_policy: peer.cost_policy ?? '',
    disabled: peer.disabled === true,
    online: !!activeHandle && !peer.disabled && !!peer.last_seen_at && now - new Date(peer.last_seen_at).getTime() < ONLINE_WINDOW_MS,
    ...(peer.last_seen_at ? { last_seen_at: peer.last_seen_at } : {}),
    ...(typeof peer.gateway_pid === 'number' ? { gateway_pid: peer.gateway_pid } : {}),
  }));
}

/** Reconcile live local P3394 peers into the same Agent directory shown by
 * the AI team UI. The peer registry is the online truth; team-projection owns
 * idempotent Agent creation and stale-mapping recovery. */
export async function syncP3394TeamDirectory(): Promise<void> {
  const peers = listP3394Peers().filter((peer) => (
    peer.online
    && peer.locality === 'same_host'
    && peer.endpoints.length > 0
    && peer.agent_id !== 'cogseed'
  ));
  await Promise.all(peers.map((peer) => projectP3394NodeToTeam({
    nodeId: peer.agent_id,
    alias: peer.display_name,
    endpoints: peer.endpoints,
  })));
}

/** Fetches one content-addressed object from a peer's resource endpoint
 *  (§12). Uses the local store when the endpoint is our own. */
export function fetchP3394ObjectFromEndpoint(endpoint: string, digest: string, bearerToken: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    // H-01（SSRF 防御钳制）：对象拉取端点必须回环——hello 自注册已限 loopback，
    // 这里再加一道，防 registry 里出现非回环端点（显式配置等）时拉任意内网地址。
    if (!isP3394LoopbackEndpoint(endpoint)) {
      log.warn('P3394 object fetch rejected (non-loopback endpoint, H-01)', { endpoint: String(endpoint).slice(0, 120) });
      resolve(null);
      return;
    }
    let url: URL;
    try {
      url = new URL(endpoint.replace(/\/$/, '') + '/p3394/objects/' + digest);
    } catch {
      resolve(null);
      return;
    }
    const headers: Record<string, string> = {};
    if (bearerToken) headers.Authorization = 'Bearer ' + bearerToken;
    const request = http.request(
      { hostname: url.hostname, port: url.port ? Number(url.port) : 80, path: url.pathname, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          resolve(Buffer.concat(chunks));
        });
      },
    );
    request.setTimeout(15_000, () => {
      request.destroy();
      resolve(null);
    });
    request.on('error', () => resolve(null));
    request.end();
  });
}

/** Shuts the bridge down (app quit). */
export async function stopP3394Bridge(): Promise<void> {
  generation++;
  watching = false;
  activeUserSignal().removeEventListener('abort', accountChanged);
  setGatewayCatalogListener(undefined);
  lifecycle = lifecycle.then(closePublishedBridge);
  await lifecycle;
}

async function closePublishedBridge(): Promise<void> {
  const handle = activeHandle;
  activeHandle = null;
  outboundHub = null;
  await handle?.close();
}

/** Outbound hub for host tools (p3394_send); null when the bridge is off. */
/** Feature seam for the original remote-node owner flow. Parent IPC supplies
 * the active uid; it must never accept a model-supplied owner/caller/root. No
 * network probe, service grant, Renderer API or new dispatcher is implied. */
export async function configureP3394RemoteService(userId: string, remoteNodeId: string, input: Parameters<typeof import('./remote-nodes').bindRemoteNodeServiceIdentity>[2]) {
  const handle = activeHandle;
  if (!handle || handle.ownerUserId !== userId || !handle.assertCurrentAccount) throw new Error('service_bridge_owner_required');
  const assert = () => {
    if (activeHandle !== handle || getActiveUserId() !== userId) throw new Error('service_bridge_owner_changed');
    handle.assertCurrentAccount!();
  };
  assert();
  const { bindRemoteNodeServiceIdentity, registerServiceRemoteNode } = await import('./remote-nodes');
  assert();
  const paired = await bindRemoteNodeServiceIdentity(userId, remoteNodeId, input, assert);
  assert();
  const registered = await registerServiceRemoteNode(userId, remoteNodeId, paired.pin.id, handle.registry, assert);
  assert();
  if (!registered.ok) throw new Error('service_registry_registration_failed');
  return { pin: paired.pin, nodeId: paired.nodeId, publicAgentId: paired.publicAgentId };
}

export function getP3394OutboundHub(): P3394OutboundHub | null {
  return outboundHub;
}

/**
 * Peer 健康 sweep（稳定）：清理"长期无任何活动"且没有存活托管网关进程的
 * 注册节点，避免僵尸 peer 在注册表里无限堆积、团队目录越滚越大。
 *
 * 保守规则：
 *  - 跳过 cogseed 自身与用户显式停用的节点（disabled 是用户选择，保留）；
 *  - 跳过仍有托管网关进程存活已映射到该节点的 cli（网关可能刚拉起还没
 *    心跳，或静默故障——清注册表前应先给它机会心跳/重注册），避免启动期
 *    误删导致 churn；
 *  - 只清注册表条目 + 对应团队投影映射，不删 AI 团队 agent 卡片：下次
 *    派发时 p3394-gateway-turn 的 recoverGateway 会自动拉起网关重新注册，
 *    卡片即重新可用（自愈，不漏可用入口）。
 *
 * 返回本次清理的 agent_id 列表（幂等，可直接反复调用）。
 */
export async function sweepP3394Peers(): Promise<{ revoked: string[] }> {
  if (!activeHandle) return { revoked: [] };
  const peers = activeHandle.registry.list();
  const staleIds = new Set(activeHandle.registry.listStale(P3394_PEER_TTL_MS));
  let liveGatewayNodeIds = new Set<string>();
  try {
    const { listExternalGateways, p3394ExternalGatewayIdFor } = await import('./external-gateways');
    for (const g of listExternalGateways()) {
      if (g.running) liveGatewayNodeIds.add(g.agent_id ?? p3394ExternalGatewayIdFor(g.cli) ?? '');
    }
    liveGatewayNodeIds = new Set([...liveGatewayNodeIds].filter(Boolean));
  } catch { /* 网关模块不可用 → 放弃"存活网关"豁免，仅凭 stale 判定 */ }

  const revoked: string[] = [];
  for (const peer of peers) {
    const agentId = peer.identity.agent_id;
    if (agentId === 'cogseed') continue;
    if (peer.disabled) continue;
    if (!staleIds.has(agentId)) continue;
    if (liveGatewayNodeIds.has(agentId)) continue;
    activeHandle.registry.revoke(agentId);
    removeProjection(agentId);
    revoked.push(agentId);
  }
  if (revoked.length > 0) {
    log.info('P3394 stale peers auto-removed', { revoked, ttlMs: P3394_PEER_TTL_MS });
  }
  return { revoked };
}

/** 用户主动移除一个已注册 P3394 节点：停掉映射到该节点的托管网关（否则
 *  网关会继续心跳 hello 重新注册，移除就失效）→ 清注册表 + 清投影映射 →
 *  记入投影抑制表。顺序不能反过来：先 revoke 注册表的话，仍在心跳/hello
 *  的网关会立刻重新自注册（且已排队的 watchdog 重启 timer 若在 stop 之前
 *  触发，也会把同名节点复活）。投影抑制保证残留的网关进程（SIGKILL 兜底
 *  失败/孤儿）持续 hello 时只注册为 peer、不再自动投影重建同名 agent；
 *  用户显式重新外接（p3394.external.start）时解除抑制。 */
export async function revokeP3394Peer(
  agentId: string,
): Promise<{ ok: true; removed: string } | { ok: false; error: string }> {
  const id = String(agentId || '').trim();
  if (!watching) return { ok: false, error: 'p3394_bridge_unavailable' };
  if (id === 'cogseed') return { ok: false, error: 'p3394_cannot_revoke_self' };
  const current = captureSessionAccountGuard(getActiveUserId());
  await lifecycle;
  current();
  const exists = managementRegistry().list().some(p => p.identity.agent_id === id && !p.service_pin_id && !isPublicServiceAgentId(id));
  if (!exists) return { ok: false, error: 'p3394_peer_not_registered' };
  // 1) 先停托管网关：stopExternalGateway 内部 detachWatch 会取消 watchdog
  //    重启 timer，进程确认退出后才返回（SIGKILL 兜底）。
  try {
    const { listExternalGateways, p3394ExternalGatewayIdFor, stopExternalGateway } = await import('./external-gateways');
    const gateways = listExternalGateways()
      .filter((g) => (g.agent_id && g.agent_id === id) || p3394ExternalGatewayIdFor(g.cli) === id);
    for (const g of gateways) {
      await stopExternalGateway(g.cli).catch(() => {});
    }
  } catch { /* best effort — 网关停止失败不阻塞移除 */ }
  // 2) 再清注册表与投影映射。
  await lifecycle;
  current();
  if (!watching) return { ok: false, error: 'p3394_bridge_unavailable' };
  managementRegistry().revoke(id);
  removeProjection(id);
  // 3) 投影抑制：残留/孤儿网关进程的 hello 不再自动重建同名 agent。
  suppressNodeProjection(id);
  log.info('P3394 peer revoked (user)', { agent_id: id });
  return { ok: true, removed: id };
}

/** 用户停用/启用一个已注册 P3394 节点。停用节点 resolve()/findByCapability()
 *  直接拒绝（不可被 @ 派发），但保留注册信息；再次启用即恢复。 */
export async function setP3394PeerEnabled(
  agentId: string,
  disabled: boolean,
): Promise<{ ok: true; agent_id: string; disabled: boolean } | { ok: false; error: string }> {
  const id = String(agentId || '').trim();
  if (!watching) return { ok: false, error: 'p3394_bridge_unavailable' };
  if (id === 'cogseed') return { ok: false, error: 'p3394_cannot_toggle_self' };
  const current = captureSessionAccountGuard(getActiveUserId());
  await lifecycle;
  current();
  if (!watching) return { ok: false, error: 'p3394_bridge_unavailable' };
  const registry = managementRegistry();
  const peer = registry.list().find(p => p.identity.agent_id === id && !p.service_pin_id && !isPublicServiceAgentId(id));
  if (!peer) return { ok: false, error: 'p3394_peer_not_registered' };
  if (disabled) registry.disable(id);
  else registry.enable(id);
  await reconcileBridge();
  current();
  log.info('P3394 peer toggled', { agent_id: id, disabled });
  return { ok: true, agent_id: id, disabled };
}

/** Installed before listen/replay. Startup replay can retain an owed claim;
 * only the published bridge may admit the existing FIFO continuation. */
export async function consumeP3394OwnedBackgroundResult(uid:string,input:P3394BackgroundResultInput,legacySink?:(input:P3394BackgroundResultInput,authorize:()=>Promise<()=>void>)=>Promise<'delivered'|'discarded'>,mayResume?:()=>boolean):Promise<import('./outbound-hub').P3394OwnedBackgroundDeliveryReceipt> {
  const guard=captureSessionAccountGuard(uid);guard();
  const {job}=input,binding=job.hostBinding;
  if(job.hostBindingError||!binding||binding.uid!==uid||!job.outboundWire||!job.resultWire||!job.result)throw new Error('p3394_owned_background_proof_required');
  if((await import('./background-jobs')).backgroundExecutionIsUnknown(input.result)) {
    // Keep the original durable no-fallback barrier. This is diagnosis only;
    // there is no known-failure accounting, canonical result or FIFO claim.
    await retainOwnedBackgroundUncertainty(uid,job);guard();
    throw Object.assign(new Error('original background execution is unknown'),{code:'unsupported'});
  }
  if(!('parentInvocation' in binding)) {
    if(!legacySink)throw new Error('p3394_legacy_local_sink_unavailable');
    const authorize=()=>captureLegacyFlatBackgroundDelivery(uid,input);
    const fence=await authorize();guard();fence();
    if(await legacySink(input,authorize)!=='delivered')throw new Error('p3394_legacy_original_projection_unavailable');guard();
    const readback=await authorize();guard();readback();
    return {status:'delivered',job_id:job.job_id,hostBinding:binding,outboundWire:job.outboundWire,result:job.result,resultWire:job.resultWire};
  }
  const receipts=await import('../group_chat/execution-receipts');guard();
  const settled=await receipts.consumeOriginalExternalDelivery(uid,binding);guard();
  // A delivered original replay already has its durable own receipt and
  // remaining batch obligation. Revalidating/retiring a continuation here is
  // unrelated authority and may race normal parent final writes. First
  // delivery still owns the existing preparation/retired recovery flow below.
  if(job.state!=='delivered' && !settled.remainingOriginalBatchCalls.length) {
    const {readRun}=await import('../group_chat/run_store');guard();
    const run=await readRun(uid,binding.cid,binding.runId!);guard();
    const owners=run?.execution_ledger?.executions.filter(e=>e.policy?.planHash===settled.planHash)||[];
    // A native form can have a committed SDK result while business execution
    // still waits for its durable F2 token. Preserve it; do not wait for humans.
    if(owners.length && owners.every(e=>e.settlement)) {
      const existing=run!.execution_ledger!.continuations.find(c=>c.policy?.planHash===settled.planHash);
      const prepared=existing ? {claim:existing} : await receipts.prepareRunContinuation(uid,binding.cid,binding.runId!,settled.owner.parentInvocation);guard();
      if(!groupChatBus.isOriginalExternalTurnLive(uid,settled.owner) && mayResume?.() && getActiveUserId()===uid) {
        await groupChatBus.recoverOwedRunContinuation(uid,binding.cid,binding.runId!,prepared.claim.id);guard();
      }
    }
  }
  await receipts.readOriginalExternalDelivery(uid,binding);guard();
  return {status:'delivered',job_id:job.job_id,hostBinding:binding,outboundWire:job.outboundWire,result:job.result,resultWire:job.resultWire};
}

/** Exact existing direct/flat route only. This LOCAL projection authorization
 * cannot create execution/P/continuation authority or adopt declared parents. */
async function captureLegacyFlatBackgroundDelivery(uid:string,input:Pick<P3394BackgroundResultInput,"job">,pending=false,cancelOnly=false):Promise<()=>void> {
  const guard=captureSessionAccountGuard(uid);guard();const b=input.job.hostBinding!;
  const {validateHostExecutionBinding,outboxFindHostExecution}=await import('./outbound-outbox');guard();
  if(!validateHostExecutionBinding(b)||b.uid!==uid||b.executionId!==`turn-${b.turnId}`||b.nested===true
    ||['parentInvocation','workflowRunId','workflowAttempt'].some(k=>k in b)
    ||!b.runId||!b.rootTaskId||!b.observedTaskId||!b.sourceMessageId)throw new Error('p3394_legacy_original_binding_invalid');
  const origin=outboxFindHostExecution(b);
  if(!origin||origin.peer!==input.job.peer||!(['completed',...(cancelOnly?['cancelled']:[])].includes(origin.status))||origin.message_id!==input.job.outboundWire?.message_id)throw new Error('p3394_legacy_original_wire_invalid');
  const proof=(await import('../../util/read-input-proof')).createReadInputProof();guard();
  const {cogseedTaskFile}=await import('../cogseed_backend/paths');guard();
  const rootFile=cogseedTaskFile(uid,b.rootTaskId);
  const rootPath=fs.realpathSync(rootFile);
  let rootInput=JSON.parse(fs.readFileSync(rootFile,'utf8'));
  proof.file(cogseedTaskFile(uid,b.observedTaskId));
  const {readCogSeedTask}=await import('../cogseed_backend/task-store');guard();
  const root=await readCogSeedTask(uid,b.rootTaskId);guard();const task=await readCogSeedTask(uid,b.observedTaskId);guard();
  const scope=(t:typeof task)=>t&&!t.archivedAt&&t.ownerId===uid&&t.conversationId===b.cid&&t.executionKind==='group-chat'&&t.groupChatRunId===b.runId;
  if(!scope(root)||root!.parentTaskId||!scope(task)||task!.parentTaskId!==root!.taskId||task!.agentId!==b.actorId
    ||task!.groupChatActorKind!=='agent'||task!.groupChatTurnId!==b.turnId||task!.groupChatSourceMessageId!==b.sourceMessageId
    ||(!cancelOnly&&['cancelled','failed'].includes(root!.status))
    ||!(cancelOnly?['running','completed','cancelled']:pending?['running','completed']:['completed']).includes(task!.status)
    ||(task!.status==='completed'&&!task!.groupChatMessageId))throw new Error('p3394_legacy_original_task_invalid');
  // convergeCogSeedTaskForRun can finish this same foreground root while
  // the independent background reply arrives. Accept only that one forward
  // transition. Pin the completed record for every subsequent fence.
  const assertRoot=()=>{
    if(fs.realpathSync(rootFile)!==rootPath)throw new Error('p3394_legacy_original_root_changed');
    const current=JSON.parse(fs.readFileSync(rootFile,'utf8'));
    if(isDeepStrictEqual(current,rootInput))return;
    if(!pending&&!cancelOnly&&rootInput.status==='running'&&current.status==='completed'
      &&typeof current.updatedAt==='string'&&Number.isFinite(Date.parse(current.updatedAt))
      // Older roots only wrote updatedAt. Current convergence stamps both
      // fields in one write. No independent terminal timestamp is admissible.
      &&rootInput.terminalAt===undefined
      &&isDeepStrictEqual(current,{
        ...rootInput,status:'completed',updatedAt:current.updatedAt,
        ...(current.terminalAt===undefined?{}:{terminalAt:current.updatedAt}),
        // Root terminal publication may bind the exact durable reply that was
        // already observed on the child task. Admit only that one additional
        // field. Any other root mutation remains a fence failure.
        ...(rootInput.groupChatMessageId===undefined&&task!.groupChatMessageId
          &&current.groupChatMessageId===task!.groupChatMessageId
          ?{groupChatMessageId:task!.groupChatMessageId}:{}),
      })){
      rootInput=current;
      return;
    }
    throw new Error('p3394_legacy_original_root_changed');
  };
  const {conversationLayout}=await import('../../util/project-layout');guard();const layout=conversationLayout(uid,b.cid);
  const chats=await import('../chats');guard();
  const assertConversation=chats.captureDirectResultConversationGuard(uid,b.cid,b.actorId);
  const members=await(await import('../group_chat/state')).readMembers(uid,b.cid);guard();
  const agent=await(await import('../agents')).getAgentForChatDispatch(uid,b.actorId,proof);guard();
  if(!agent||agent.enabled===false||agent.interaction_mode==='management_only'
    ||!members.actors.some(a=>a.kind==='agent'&&a.id===b.actorId))throw new Error('p3394_legacy_original_permission_invalid');
  const store=await import('../group_chat/run_store');guard();
  // Observe exact owning inputs BEFORE either asynchronous reader. Absence of
  // the ephemeral edit/direct Run is itself an input, never a fabricated Run.
  // Select only this actor/source/result; sibling ledger/message writes may
  // proceed without invalidating this independent LOCAL projection proof.
  const runSelection=(r:any)=>{
    if(r===null)return null;
    const actors=r.actors?.filter((a:any)=>a.agent_id===b.actorId);
    return {id:r.run_id,cid:r.cid,stopped:r.status==='stopped',interruption:r.interruption_reason,
      input:r.input_snapshot,actors:actors?.map((a:any)=>({latest:a.dispatched?.at(-1),terminal:a.terminal,retry:a.retry_operation_id})),
      declared:r.execution_ledger?.executions?.filter((e:any)=>e.owner?.executionId===b.executionId)};
  };
  const readRunInput=()=>{
    try{return JSON.parse(fs.readFileSync(store.runFileOf(uid,b.cid,b.runId!),'utf8'));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  };
  const messageSelection=(rows:any[])=>({source:rows.filter(m=>m.id===b.sourceMessageId),result:rows.filter(m=>m.id===task!.groupChatMessageId),
    laterUsers:rows.slice(rows.findIndex(m=>m.id===b.sourceMessageId)+1).filter(m=>m.from==='user'&&!m.deleted_at)});
  const readMessages=()=>fs.readFileSync(layout.messageFile,'utf8').split('\n').filter(l=>l.trim()).map(l=>JSON.parse(l));
  const runInput=runSelection(readRunInput()),messageInput=messageSelection(readMessages());
  const same=(a:unknown,c:unknown)=>JSON.stringify(a)===JSON.stringify(c);
  const finalFence=()=>{
    guard();proof.assertCurrent();assertRoot();assertConversation();
    if(!same(runInput,runSelection(readRunInput()))||!same(messageInput,messageSelection(readMessages())))throw new Error('p3394_legacy_original_inputs_changed');
  };
  const run=await store.readRun(uid,b.cid,b.runId);guard();
  if(!same(runInput,runSelection(run)))throw new Error('p3394_legacy_original_run_changed');
  const actor=run?.actors.find(a=>a.agent_id===b.actorId);
  if(run&&(run.cid!==b.cid||run.run_id!==b.runId||(!cancelOnly&&run.status==='stopped')||run.interruption_reason||!actor||actor.dispatched.at(-1)!==b.turnId
    ||(!cancelOnly&&['stopped','removed'].includes(actor.terminal))||run.execution_ledger?.executions.some(e=>e.owner.executionId===b.executionId)))throw new Error('p3394_legacy_original_run_invalid');
  const rows=await(await import('../../storage')).readJsonl<any>(layout.messageFile,0);guard();
  if(!same(messageInput,messageSelection(rows)))throw new Error('p3394_legacy_original_messages_changed');
  const source=rows.filter(m=>m.id===b.sourceMessageId),result=rows.filter(m=>m.id===task!.groupChatMessageId);
  if(source.length!==1||source[0].deleted_at||source[0].from!=='user'||(run?source[0].run_id!==b.runId:source[0].run_id!==undefined)||b.fromActorId!=='user'
    ||(task!.status==='completed'&&(result.length!==1||result[0].deleted_at||result[0].from!==b.actorId||result[0].turn_id!==b.turnId||!result[0].turn_end))
    ||(task!.status==='running'&&result.length)
    ||(pending&&run&&actor?.terminal!=='pending'&&!(cancelOnly&&['stopped','removed'].includes(actor!.terminal))))throw new Error('p3394_legacy_original_message_invalid');
  finalFence();return finalFence;
}

export interface ManagedBackgroundAssociation {
  job_id:string; gateway_id:string; peer:string; message_id:string; session_id:string; task_id:string;
}
export interface ManagedBackgroundBootstrap {
  associations:ManagedBackgroundAssociation[];
  isCurrent:()=>void;
}
/** LOCAL bootstrap only: per-UID ledger plus the exact LOCAL saved outbox wire.
 * The variant-wide bridge token/home and remote binding metadata confer no
 * ownership. A stale generation invalidates even an empty/partially built set. */
export async function captureManagedBackgroundBootstrap(uid:string,peer:string):Promise<ManagedBackgroundBootstrap> {
  const account=captureSessionAccountGuard(uid);account();
  const jobs=await import('./background-job-store');account();
  const associations:ManagedBackgroundAssociation[]=[],fences:Array<()=>void>=[];
  for(const job of jobs.loadBackgroundJobs(uid)) {
    if(job.peer!==peer||job.hostBindingError||!job.hostBinding||job.hostBinding.uid!==uid
      ||!job.outboundWire||!job.task_id||!['pending','finished','delivered'].includes(job.state)
      ||job.result?.outcome==='timeout')continue;
    try {
      account();
      const fence=await captureBackgroundCallbackOwner(uid,job);account();
      const association:ManagedBackgroundAssociation={job_id:job.job_id,gateway_id:peer,peer:job.outboundWire.sender_id,
        message_id:job.outboundWire.message_id,session_id:job.session_id,task_id:job.task_id};
      if(associations.length===128||Buffer.byteLength(JSON.stringify([...associations,association]))>32768)break;
      fence();associations.push(association);fences.push(fence);
    } catch { account(); /* An invalid original row remains retained, unrefreshed. */ }
  }
  const isCurrent=()=>{account();for(const fence of fences)fence();};isCurrent();return{associations,isCurrent};
}

export async function captureBackgroundCallbackOwner(uid:string,job:import('./background-job-store').P3394BackgroundJobRecord):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);account();
  const jobs=await import('./background-job-store'),transport=await import('./outbound-outbox');account();
  const same=isDeepStrictEqual;
  if(job.hostBindingError||!job.hostBinding||job.hostBinding.uid!==uid||!job.outboundWire||!job.task_id)throw new Error('managed original binding unavailable');
  const origin=transport.outboxFindBackgroundOrigin({session_id:job.session_id,task_id:job.task_id} as P3394Envelope,job.outboundWire.message_id);
  if(!origin||origin.peer!==job.peer||origin.status!=='completed'||!same(origin.hostBinding,job.hostBinding)
    ||!same(jobs.backgroundOutboundWire(origin.envelope),job.outboundWire)
    ||job.session_id!==origin.envelope.session_id||job.task_id!==origin.envelope.task_id
    ||job.outboundWire.recipient_ids.length!==1||job.outboundWire.recipient_ids[0]!==job.peer)throw new Error('managed original wire unavailable');
  const owner='parentInvocation' in job.hostBinding
    ? await(await import('../group_chat/execution-receipts')).captureOriginalExternalRecoveryOwnership(uid,job.hostBinding)
    : await captureLegacyFlatBackgroundDelivery(uid,{job},job.state==='pending'||job.result?.outcome==='timeout'||job.result?.error?.code==='p3394_execution_uncertain');
  const fence=()=>{
    account();owner();
    if(!same(jobs.getBackgroundJob(uid,job.job_id),job))throw new Error('managed original job changed');
    if(!same(transport.outboxFindBackgroundOrigin(origin.envelope,origin.message_id),origin))throw new Error('managed original outbox changed');
  };fence();return fence;
}

/** Existing Run write lock + original callback proof. Stop/removal/rebind
 * wins; a rejected diagnostic may remain on the job without new authority. */
async function retainOwnedBackgroundUncertainty(uid:string,job:import('./background-job-store').P3394BackgroundJobRecord):Promise<void> {
  const account=captureSessionAccountGuard(uid);account();const b=job.hostBinding!;
  const store=await import('../group_chat/run_store');account();
  if(!b.runId)return;
  const run=await store.readRun(uid,b.cid,b.runId);account();
  if(!run)return; // actual no-Run flat/direct route; never fabricate one
  const actor=run.actors.find(a=>a.agent_id===b.actorId);
  if(!actor||run.status==='stopped'||run.interruption_reason||['stopped','removed','done'].includes(actor.terminal)
    ||actor.dispatched.at(-1)!==b.turnId)return;
  if(actor.reason==='p3394_execution_uncertain')return;
  let authorize:(()=>void)|undefined;
  let failed:unknown;
  const result=await store.updateRun(uid,b.cid,b.runId,async current=>{
    try {
      account();const own=current.actors.find(a=>a.agent_id===b.actorId);
      if(!own||own.terminal!=='pending'||own.dispatched.at(-1)!==b.turnId
        ||own.retry_operation_id!==actor.retry_operation_id||current.status!=='running'||current.interruption_reason)throw new Error('unknown original superseded');
      authorize=await captureBackgroundCallbackOwner(uid,job);account();authorize();
      own.terminal='failed';own.reason='p3394_execution_uncertain';return current;
    } catch(error){failed=error;return null;}
  },undefined,(expected,persisted)=>{
    account();
    if(failed)return;
    if(!persisted||JSON.stringify(expected.actors)!==JSON.stringify(persisted.actors)
      ||JSON.stringify(expected.execution_ledger)!==JSON.stringify(persisted.execution_ledger))throw new Error('unknown original barrier readback failed');
  },()=>{account();authorize?.();return !failed;});
  account();if(failed)throw failed;if(!result)throw new Error('unknown original barrier persistence failed');
}

/** Only the existing bridge-published owning flow may wake retained strong
 * claims, including jobs already delivered during prepublication replay. */
export async function resumePublishedBackgroundContinuations(uid:string,handle:P3394AppBridgeHandle|null):Promise<{admitted:number;deferred:number}> {
  const account=captureSessionAccountGuard(uid);account();const result={admitted:0,deferred:0};
  const current=()=>{account();if(!handle||activeHandle!==handle||handle.ownerUserId!==uid||!handle.assertCurrentAccount)throw new Error('original bridge not published');handle.assertCurrentAccount();};
  const {listConversations}=await import('../chats'),{listRunIds,readRun}=await import('../group_chat/run_store');account();
  const receipts=await import('../group_chat/execution-receipts');account();
  const {readOriginalBackgroundProtection}=await import('./background-recovery');account();
  for(const conversation of await listConversations(uid)) {
    account();const cid=conversation.conversation_id;
    for(const runId of await listRunIds(uid,cid)) {
      account();const run=await readRun(uid,cid,runId);account();const deferredPlans=new Set<string>();
      // An actual foreground terminal has no background job to replay. The
      // published owner alone may finish its protected retired P stage, using
      // unchanged narrow H2 producer proof. Pure boot/history stays read-only.
      for(const execution of (run?.status==='running'?run.execution_ledger?.executions:[])||[]) {
        if(execution.kind!=='external'||!execution.policy||execution.retainedOutcome?.source.kind!=='foreground')continue;
        try {
          current();const staged=await receipts.captureOriginalStagedExternalProtection(uid,cid,runId,execution.owner.executionId);current();staged.isCurrent();
          // H3's live delivery reader is background-only. H2 already verifies
          // an existing foreground canonical without replacing it, including
          // the exact retained normal message/task/workflow receipt.
          const settled=await receipts.settleRetainedRunExternalExecution(uid,cid,runId,execution.owner.executionId);current();
          if(!settled.remainingOriginalBatchCalls.length) {
            const saved=await readRun(uid,cid,runId);current();
            const owned=saved?.execution_ledger?.executions.filter(e=>e.policy?.planHash===settled.planHash)||[];
            if(owned.length&&owned.every(e=>e.settlement))await receipts.prepareRunContinuation(uid,cid,runId,settled.owner.parentInvocation);
            current();
          }
        } catch(error) {
          account();current();result.deferred++;deferredPlans.add(execution.policy.planHash);
          log.warn('original foreground stage recovery deferred',{error:logErrorRef(error)});
        }
      }
      const proof=await readOriginalBackgroundProtection(uid,cid,runId);account();
      const latest=deferredPlans.size?await readRun(uid,cid,runId):null;account();
      for(const claimId of proof.claimIds) {
        if(latest?.execution_ledger?.continuations.some(c=>c.id===claimId&&c.policy&&deferredPlans.has(c.policy.planHash)))continue;
        try {
          current();proof.isCurrent();
          const outcome=await groupChatBus.recoverOwedRunContinuation(uid,cid,runId,claimId);current();
          if(outcome==='admitted')result.admitted++;
        } catch { account();result.deferred++; }
      }
    }
  }
  return result;
}

/** Native local-deadline diagnosis only; never a remote terminal receipt. */
export async function retainLocalBackgroundUncertainty(uid:string,job:import('./background-job-store').P3394BackgroundJobRecord):Promise<void> {
  if(!job.result||!(await import('./background-jobs')).backgroundExecutionIsUnknown(job.result))throw new Error('local background uncertainty required');
  await retainOwnedBackgroundUncertainty(uid,job);
}

/** Same independently LOCAL flat source/task/permission proof, restricted to
 * cancelling the exact original. It confers no strong/P/continuation right. */
export async function captureFlatBackgroundCancellation(uid:string,job:import('./background-job-store').P3394BackgroundJobRecord):Promise<()=>void> {
  return captureLegacyFlatBackgroundDelivery(uid,{job},job.state==='pending'||!!job.result&&job.result.outcome==='timeout',true);
}

/** Existing start/watchdog routes capture the actually published LOCAL bridge
 * and real current account generation before any launch await. An unrelated
 * explicit bridge pair never obtains recovery authority through token match. */
export function capturePublishedManagedBackgroundBootstrap(uid:string,bridgeInfo:{endpoint:string;token:string}):((peer:string)=>Promise<ManagedBackgroundBootstrap>)|undefined {
  const handle=activeHandle;
  if(!handle||handle.endpoint!==bridgeInfo.endpoint||handle.token!==bridgeInfo.token)return undefined;
  const account=captureSessionAccountGuard(uid);if(getActiveUserId()!==uid)throw new Error('managed active account changed');
  const current=()=>{account();if(activeHandle!==handle||handle.ownerUserId!==uid||!handle.assertCurrentAccount)throw new Error('managed bridge owner changed');handle.assertCurrentAccount();};
  current();return async peer=>{
    current();const proof=await captureManagedBackgroundBootstrap(uid,peer);current();
    return{associations:proof.associations,isCurrent:()=>{current();proof.isCurrent();}};
  };
}
