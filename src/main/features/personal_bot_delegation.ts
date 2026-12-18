/**
 * 个人 Bot 的 P3394 单次委派（P1-C1）。
 *
 * 用户显式授权后，把**一个**有边界的子任务交给具名对端，根任务仍归本机。
 * 这一层只做三件本机负责的事：
 *
 *   1. 绑定：父任务 → 对端 → 协议任务号 → 幂等键，先落盘再发出。
 *   2. 去重：同一对端、同一协议任务号的终态事件只应用一次。
 *   3. 对账：超时/断线不重发；确认不了就停在待核对。
 *
 * 不做什么：不改既有 `sendAndWait` 语义（它是"等回复"接口，超时不等于对端
 * 没执行），也不替对端承诺能力——查询与取消只在已声明的能力范围内调用。
 */

import { appendJsonlByIdIdempotent, nowIso, readJson, safeId, writeJson } from '../storage';
import { fileEditLock } from '../util/locks';
import { createReadInputProof } from '../util/read-input-proof';
import * as fsp from 'node:fs/promises';
import { userPersonalBotDelegationFile, userPersonalBotDelegationsDir } from '../paths';
import { createLogger } from '../logger';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { assertAssistantLifecycleAvailable } from './assistant_lifecycle/admission';
import { assistantLifecycleGateFile } from './assistant_lifecycle/store';
import { conversationLayout } from '../util/project-layout';
import { isDeepStrictEqual } from 'node:util';
import type { GroupMessage } from './group_chat/visibility';
import { sha256Hex } from './p3394_bridge/peer-output-parts';
import { cogseedTaskFile } from './cogseed_backend/paths';
import { capturePersonalBotConversationScopeProof, getConversationSourceSnapshot, type Conversation } from './chats';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { p3394GatewayErrorDetail, validateP3394Envelope, type P3394Envelope } from './p3394_bridge/envelope';
import { parseBackgroundPhase, backgroundJobId } from './p3394_bridge/background-jobs';

const log = createLogger('personal_bot_delegation');

export type PersonalBotDelegationState =
  | 'pending'        // 已绑定，等对端回执
  | 'delivered'      // 收到终态并已应用一次
  | 'failed'         // 对端明确失败
  | 'cancelled'      // 对端确认取消
  | 'awaiting_reconciliation'; // 超时/断线/回执缺失——只能查，不能重发

export interface PersonalBotDelegation {
  schemaVersion: 1;
  /** 本机父任务。委派结果只回到这条任务。 */
  parentTaskId: string;
  /** 对端稳定 ID（协议对端身份，不是显示名）。 */
  peerId: string;
  /** 协议任务号；重连核对时沿用，绝不新开一个。 */
  protocolTaskId: string;
  /** 幂等键：同一父任务的一次委派只有一个。 */
  idempotencyKey: string;
  /** Present together only on host-created, fully correlated requests. No tokens. */
  conversationId?: string;
  ownerAgentId?: string;
  protocolSessionId?: string;
  protocolMessageId?: string;
  protocolSenderId?: string;
  /** Host-only owner, space, project and conversation generation at send. */
  sourceDigest?: string;
  /** Committed together with delivered, never with an in-flight append. */
  projectionDigest?: string;
  state: PersonalBotDelegationState;
  createdAt: string;
  updatedAt: string;
  /** 已应用的终态事件 ID；重复回传只记一次。 */
  appliedEventIds: string[];
  errorCode?: string;
}

/** 表示一次委派的稳定幂等键（同一父任务 + 同一对端 + 同一目的）。 */
export function delegationIdempotencyKey(parentTaskId: string, peerId: string, purpose: string): string {
  const normalized = String(purpose || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
  return `pbdeleg_${parentTaskId}_${peerId}_${normalized || 'default'}`.slice(0, 200);
}

export interface DelegationPayloadGuard {
  ok: boolean;
  /** 被拒的字段路径（不含值本身，避免二次泄漏）。 */
  rejected: string[];
  /** 清洗后的载荷（ok=false 时调用方不得发送）。 */
  payload: Record<string, unknown>;
}

const LOCAL_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/|~[\\/]|\\\\|file:\/\/)/;
const PRIVATE_REF_KEYS = new Set(['assetId', 'asset_id', 'abilityAssetIds', 'ability_assets', 'knowledgeBaseId', 'kbId', 'contextId']);

/**
 * 委派载荷只允许"公开资料线索 + 必要文本"。
 *
 * 拒绝本机绝对路径、私有资产引用与文件协议地址——这些一旦发出去就再也收
 * 不回来。返回被拒的**字段路径**而不是值，避免把私密内容写进日志或错误。
 */
export function guardDelegationPayload(input: Record<string, unknown>): DelegationPayloadGuard {
  const rejected: string[] = [];
  const walk = (value: unknown, path: string): unknown => {
    if (typeof value === 'string') {
      if (LOCAL_PATH_RE.test(value.trim())) {
        rejected.push(path);
        return undefined;
      }
      return value;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      value.forEach((item, index) => {
        const next = walk(item, `${path}[${index}]`);
        if (next !== undefined) out.push(next);
      });
      return out;
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        const keyPath = path ? `${path}.${key}` : key;
        if (PRIVATE_REF_KEYS.has(key)) {
          rejected.push(keyPath);
          continue;
        }
        const next = walk(inner, keyPath);
        if (next !== undefined) out[key] = next;
      }
      return out;
    }
    return value;
  };
  const payload = walk(input, '') as Record<string, unknown>;
  return { ok: rejected.length === 0, rejected, payload: payload || {} };
}

async function readDelegation(userId: string, parentTaskId: string): Promise<PersonalBotDelegation | null> {
  if (!safeId(parentTaskId)) return null;
  const file = userPersonalBotDelegationFile(userId, parentTaskId);
  const raw = await readJson(file, { strict: true }) as PersonalBotRecordRow;
  const record = normaliseDelegation(raw);
  if (!record) {
    try { await fsp.stat(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    throw new Error('personal_bot_delegation_invalid');
  }
  if (record.parentTaskId !== parentTaskId) throw new Error('personal_bot_delegation_invalid');
  return record;
}

type PersonalBotRecordRow = Record<string, unknown>;

function normaliseDelegation(raw: unknown): PersonalBotDelegation | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (row.schemaVersion !== 1) return null;
  const parentTaskId = typeof row.parentTaskId === 'string' ? row.parentTaskId : '';
  const peerId = typeof row.peerId === 'string' ? row.peerId : '';
  const protocolTaskId = typeof row.protocolTaskId === 'string' ? row.protocolTaskId : '';
  if (!safeId(parentTaskId) || !safeId(peerId) || !protocolTaskId) return null;
  const wireKeys = ['conversationId', 'ownerAgentId', 'protocolSessionId', 'protocolMessageId', 'protocolSenderId'] as const;
  const declaredWire = wireKeys.some(key => key in row);
  if (declaredWire && wireKeys.some(key => typeof row[key] !== 'string' || !row[key]
    || String(row[key]).length > 256 || /[\x00-\x1f]/.test(String(row[key])))) return null;
  if ('sourceDigest' in row && (!declaredWire || typeof row.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.sourceDigest))) return null;
  if ('projectionDigest' in row && (!declaredWire || typeof row.projectionDigest !== 'string'
    || !/^[a-f0-9]{64}$/.test(row.projectionDigest))) return null;
  const state = row.state;
  if (state !== 'pending' && state !== 'delivered' && state !== 'failed'
    && state !== 'cancelled' && state !== 'awaiting_reconciliation') return null;
  return {
    schemaVersion: 1,
    parentTaskId,
    peerId,
    protocolTaskId,
    ...(declaredWire ? Object.fromEntries(wireKeys.map(key => [key, row[key]])) : {}),
    ...(typeof row.sourceDigest === 'string' ? { sourceDigest: row.sourceDigest } : {}),
    ...(typeof row.projectionDigest === 'string' ? { projectionDigest: row.projectionDigest } : {}),
    idempotencyKey: typeof row.idempotencyKey === 'string' ? row.idempotencyKey : '',
    state,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    appliedEventIds: Array.isArray(row.appliedEventIds)
      ? row.appliedEventIds.filter((item): item is string => typeof item === 'string').slice(0, 200)
      : [],
    ...(typeof row.errorCode === 'string' && row.errorCode ? { errorCode: row.errorCode } : {}),
  };
}

export interface BindDelegationInput {
  parentTaskId: string;
  peerId: string;
  protocolTaskId: string;
  purpose?: string;
  /** Internal host-derived association; never accepted by the bind IPC. */
  isCurrent?: () => boolean;
  sourceDigest?: string;
  association?: Pick<PersonalBotDelegation, 'conversationId' | 'ownerAgentId' | 'protocolSessionId' | 'protocolMessageId' | 'protocolSenderId'>;
}

/**
 * 先绑定再发送。同一父任务重复绑定同一对端不会产生第二条记录（幂等键相同），
 * 换了协议任务号则拒绝——那意味着有人想重发。
 */
export async function bindDelegation(
  userId: string,
  input: BindDelegationInput,
): Promise<{ ok: true; delegation: PersonalBotDelegation } | { ok: false; reason: 'invalid' | 'already_bound' | 'conflict'; delegation?: PersonalBotDelegation }> {
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const peerId = typeof input.peerId === 'string' ? input.peerId.trim() : '';
  const protocolTaskId = typeof input.protocolTaskId === 'string' ? input.protocolTaskId.trim() : '';
  if (!safeId(parentTaskId) || !safeId(peerId) || !protocolTaskId) return { ok: false, reason: 'invalid' };
  if (input.association && (!normaliseDelegation({ schemaVersion: 1, parentTaskId, peerId, protocolTaskId,
    state: 'pending', ...input.association }) || Object.keys(input.association).length !== 5)) return { ok: false, reason: 'invalid' };
  const file = userPersonalBotDelegationFile(userId, parentTaskId);
  return fileEditLock(file).runExclusive(async () => {
    const existing = await readDelegation(userId, parentTaskId);
    if (existing) {
      if (existing.protocolTaskId === protocolTaskId && existing.peerId === peerId) {
        return { ok: false as const, reason: 'already_bound' as const, delegation: existing };
      }
      log.warn(`delegation rebind refused parent=${parentTaskId} peer=${peerId}`);
      return { ok: false as const, reason: 'conflict' as const, delegation: existing };
    }
    const now = nowIso();
    const delegation: PersonalBotDelegation = {
      schemaVersion: 1,
      parentTaskId,
      peerId,
      protocolTaskId,
      ...(input.association || {}),
      ...(input.sourceDigest ? { sourceDigest: input.sourceDigest } : {}),
      idempotencyKey: delegationIdempotencyKey(parentTaskId, peerId, input.purpose || ''),
      state: 'pending',
      createdAt: now,
      updatedAt: now,
      appliedEventIds: [],
    };
    await writeJson(file, delegation, input.isCurrent);
    return { ok: true as const, delegation };
  });
}

/** 读一条委派（供工作台展示；没有绑定返回 null）。 */
export async function readDelegationByParent(
  userId: string,
  parentTaskId: string,
): Promise<PersonalBotDelegation | null> {
  return readDelegation(userId, parentTaskId);
}

const MAX_DELEGATION_MESSAGE_CHARS = 4_000;
/** 自由文本里出现本机路径同样不该发出（结构化字段由 guardDelegationPayload 管）。 */
const EMBEDDED_LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\|file:\/\/|~\/)/;

export interface SendDelegationInput {
  parentTaskId: string;
  peerId: string;
  message: string;
  purpose?: string;
  workingDir?: string;
}

/**
 * 用户显式授权后发出**一个**有边界的子任务。
 *
 * 顺序是硬约束：载荷校验 → 父任务归属 → 构建信封 → **先绑定再发送**。
 * 绑定失败就不发；发送失败分两类：对端未注册这类"确定没发出去"记 failed，
 * 其余（超时/断线）记 awaiting_reconciliation——没证据说对端没执行，就不能
 * 当作没发。
 */
export async function sendDelegation(
  userId: string,
  input: SendDelegationInput,
): Promise<{ ok: true; delegation: PersonalBotDelegation } | { ok: false; error: string; delegation?: PersonalBotDelegation }> {
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const peerId = typeof input.peerId === 'string' ? input.peerId.trim() : '';
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!safeId(parentTaskId) || !safeId(peerId)) return { ok: false, error: 'invalid' };
  if (!message) return { ok: false, error: 'empty_message' };
  if (message.length > MAX_DELEGATION_MESSAGE_CHARS) return { ok: false, error: 'message_too_long' };
  if (EMBEDDED_LOCAL_PATH_RE.test(message)) return { ok: false, error: 'payload_contains_local_path' };

  const account = captureSessionAccountGuard(userId);
  let parent: import('./cogseed_backend/types').CogSeedTaskRecord;
  try {
    const { readCogSeedTask } = await import('./cogseed_backend/task-store');
    const stored = await readCogSeedTask(userId, parentTaskId);
    if (!stored) return { ok: false, error: 'parent_task_not_found' };
    if (stored.ownerId !== userId || !stored.conversationId || !stored.agentId) return { ok: false, error: 'parent_task_scope_unavailable' };
    parent = stored;
  } catch {
    return { ok: false, error: 'parent_task_not_found' };
  }

  let sourceDigest: string | undefined;
  let assertScopeCurrent: () => void = account;
  let workspace: Awaited<ReturnType<typeof import('./p3394_bridge/workspace-scope').captureP3394WorkspaceScope>>;
  try {
    const snapshot = await getConversationSourceSnapshot(userId, parent.conversationId);
    workspace = await (await import('./p3394_bridge/workspace-scope')).captureP3394WorkspaceScope(userId, parent.conversationId);
    if (!snapshot && parent.spaceId !== undefined) return { ok: false, error: 'parent_task_scope_unavailable' };
    if (snapshot?.conversation.personal_bot_agent_id) {
      sourceDigest = delegationSourceDigest(snapshot.conversation);
      const ownerId = snapshot.conversation.personal_bot_agent_id;
      const spaceId = snapshot.conversation.space_id || null;
      if (ownerId !== parent.agentId || (parent.spaceId !== undefined && parent.spaceId !== spaceId)) {
        return { ok: false, error: 'parent_task_scope_unavailable' };
      }
      const proof = createReadInputProof();
      proof.file(assistantLifecycleGateFile(userId, ownerId));
      await assertAssistantLifecycleAvailable(userId, ownerId);
      await resolvePersonalBotAgent(userId, ownerId, { submit: true, proof });
      await validatePersonalBotSpace(userId, spaceId, ownerId, proof, 'execute');
      assertScopeCurrent = () => {
        account();
        snapshot.assertCurrent();
        proof.assertCurrent();
        workspace?.assertCurrent();
      };
      assertScopeCurrent();
    }
  } catch {
    return { ok: false, error: 'parent_task_scope_unavailable' };
  }

  const wiring = await import('./p3394_bridge/app-wiring');
  const hub = wiring.getP3394OutboundHub();
  if (!hub) return { ok: false, error: 'bridge_unavailable' };
  const { buildP3394OutboundEnvelope } = await import('./cogseed_backend/p3394-host-adapter');
  const envelope = buildP3394OutboundEnvelope(peerId, message, `pbdeleg:${parentTaskId}`, {
    scopeKey: workspace?.key ?? JSON.stringify(['personal-bot', userId, parent.conversationId]),
    ...(parent.workingDir ? { workingDir: parent.workingDir } : {}),
  });

  const bound = await bindDelegation(userId, {
    parentTaskId,
    peerId,
    protocolTaskId: envelope.task_id,
    purpose: input.purpose || '',
    isCurrent: () => { assertScopeCurrent(); return true; },
    sourceDigest,
    association: { conversationId: parent.conversationId, ownerAgentId: parent.agentId,
      protocolSessionId: envelope.session_id, protocolMessageId: envelope.message_id, protocolSenderId: envelope.sender.agent_id },
  });
  if (bound.ok === false) {
    // 同一父任务同一协议任务号 = 同一次委派的重试尝试；换号才是冲突。
    if (bound.reason === 'already_bound' && bound.delegation) {
      return { ok: false as const, error: 'already_sent', delegation: bound.delegation };
    }
    return { ok: false as const, error: bound.reason === 'conflict' ? 'delegation_conflict' : 'invalid' };
  }

  try {
    assertScopeCurrent();
    await hub.sendOnce(peerId, envelope, undefined, { delegationBinding: { uid: userId, cid: parent.conversationId!,
      actorId: parent.agentId!, parentTaskId }, authorize: assertScopeCurrent });
    return { ok: true, delegation: bound.delegation };
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    log.warn('personal bot delegation send failed', { peer: peerId, reason: messageText.slice(0, 120) });
    if (messageText.includes('p3394_peer_not_registered')) {
      // 对端不在注册表：确定没发出，绑定可安全作废。
      const failed = await updateDelegationState(userId, parentTaskId, 'failed', 'peer_unavailable', () => { account(); return true; });
      return { ok: false, error: 'peer_unavailable', ...(failed ? { delegation: failed } : {}) };
    }
    const parked = await markDelegationAwaitingReconciliation(userId, parentTaskId, 'send_unconfirmed', () => { account(); return true; });
    return { ok: false, error: 'send_unconfirmed', ...(parked ? { delegation: parked } : {}) };
  }
}

async function findRetainedDelegation(
  userId: string,
  protocolTaskId: string,
  matches: (delegation: PersonalBotDelegation) => boolean,
): Promise<PersonalBotDelegation | null> {
  if (!protocolTaskId) return null;
  const dir = userPersonalBotDelegationsDir(userId);
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const parentTaskId = name.slice(0, -'.json'.length);
    if (!safeId(parentTaskId)) continue;
    const delegation = await readDelegation(userId, parentTaskId).catch(() => null);
    if (delegation?.protocolTaskId === protocolTaskId && matches(delegation)) return delegation;
  }
  return null;
}

/** Exact account/peer lookup used by the receipt owner. */
export async function findDelegationByProtocolTask(
  userId: string,
  peerId: string,
  protocolTaskId: string,
): Promise<PersonalBotDelegation | null> {
  if (!safeId(peerId)) return null;
  return findRetainedDelegation(userId, protocolTaskId, delegation => delegation.peerId === peerId);
}

/** Wire correlation used only to reject replies from a different peer. */
export function findDelegationByProtocolWire(
  userId: string,
  protocolTaskId: string,
  sessionId: string,
): Promise<PersonalBotDelegation | null> {
  return findRetainedDelegation(userId, protocolTaskId, delegation => delegation.protocolSessionId === sessionId);
}

/**
 * 入站终态回执的入口：对端只给 (peer, 协议任务号, 事件 ID, 结果)。
 *
 * 先用反查找到本机父任务，再走同一套去重与终态锁定规则；找不到就明确
 * 返回 `not_found`（调用方应记日志而不是丢弃或新建）。
 */
export async function applyDelegationReceiptByProtocol(
  userId: string,
  input: { peerId: string; protocolTaskId: string; eventId: string; outcome: DelegationReceiptOutcome; errorCode?: string },
): Promise<{ ok: true; applied: boolean; parentTaskId: string; reason?: string } | { ok: false; reason: 'not_found' | 'mismatch' | 'invalid' }> {
  const found = await findDelegationByProtocolTask(userId, input.peerId, input.protocolTaskId);
  if (!found) return { ok: false, reason: 'not_found' };
  const result = await applyDelegationReceipt(userId, {
    parentTaskId: found.parentTaskId,
    peerId: input.peerId,
    protocolTaskId: input.protocolTaskId,
    eventId: input.eventId,
    outcome: input.outcome,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
  });
  if (result.ok === false) return { ok: false, reason: result.reason };
  return {
    ok: true,
    applied: result.applied,
    parentTaskId: found.parentTaskId,
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

export type DelegationReceiptOutcome = 'delivered' | 'failed' | 'cancelled';

export interface ApplyDelegationReceiptInput {
  parentTaskId: string;
  peerId: string;
  protocolTaskId: string;
  eventId: string;
  outcome: DelegationReceiptOutcome;
  errorCode?: string;
}

/**
 * 应用一条对端回执。
 *
 * 只接受与绑定完全一致的对端与协议任务号；同一事件 ID 重复回传返回
 * `duplicate` 且不改状态。终态不可撤销：已 delivered/failed/cancelled 的
 * 委派再收到不同结果只记一条日志，不覆盖。
 */
export async function applyDelegationReceipt(
  userId: string,
  input: ApplyDelegationReceiptInput,
  wire?: P3394Envelope,
  isCurrent?: () => boolean,
): Promise<{ ok: true; applied: boolean; reason?: 'duplicate' | 'terminal_locked'; delegation?: PersonalBotDelegation } | { ok: false; reason: 'not_found' | 'mismatch' | 'invalid' }> {
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const eventId = typeof input.eventId === 'string' ? input.eventId.trim() : '';
  if (!safeId(parentTaskId) || !eventId) return { ok: false, reason: 'invalid' };
  const file = userPersonalBotDelegationFile(userId, parentTaskId);
  return fileEditLock(file).runExclusive(async () => {
    const delegation = await readDelegation(userId, parentTaskId);
    if (!delegation) return { ok: false as const, reason: 'not_found' as const };
    if (delegation.protocolMessageId && (!wire || !delegationWireMatches(delegation, wire)
      || input.eventId !== wire.message_id || terminalOutcome(wire) !== input.outcome)) return { ok: false as const, reason: 'mismatch' as const };
    if (delegation.peerId !== input.peerId || delegation.protocolTaskId !== input.protocolTaskId) {
      log.warn(`delegation receipt mismatch parent=${parentTaskId}`);
      return { ok: false as const, reason: 'mismatch' as const };
    }
    if (delegation.appliedEventIds.includes(eventId)) {
      return { ok: true as const, applied: false, reason: 'duplicate' as const, delegation };
    }
    const terminal = delegation.state === 'delivered' || delegation.state === 'failed' || delegation.state === 'cancelled';
    if (terminal) {
      return { ok: true as const, applied: false, reason: 'terminal_locked' as const, delegation };
    }
    const projection = wire && delegation.protocolMessageId
      ? await projectDelegationReceipt(userId, delegation, wire, input.outcome, isCurrent) : undefined;
    const { errorCode: _uncertainty, ...settled } = delegation;
    const next: PersonalBotDelegation = {
      ...settled,
      ...(projection?.digest ? { projectionDigest: projection.digest } : {}),
      state: input.outcome === 'delivered' ? 'delivered' : input.outcome === 'cancelled' ? 'cancelled' : 'failed',
      updatedAt: nowIso(),
      appliedEventIds: [...delegation.appliedEventIds, eventId].slice(-200),
      ...(input.outcome === 'failed' && input.errorCode ? { errorCode: input.errorCode } : {}),
    };
    await writeJson(file, next, projection?.check ?? isCurrent);
    return { ok: true as const, applied: true, delegation: next };
  });
}

async function updateDelegationState(
  userId: string,
  parentTaskId: string,
  state: PersonalBotDelegationState,
  reason: string,
  isCurrent?: () => boolean,
): Promise<PersonalBotDelegation | null> {
  if (!safeId(parentTaskId)) return null;
  const file = userPersonalBotDelegationFile(userId, parentTaskId);
  return fileEditLock(file).runExclusive(async () => {
    const delegation = await readDelegation(userId, parentTaskId);
    if (!delegation) return null;
    if (['delivered', 'failed', 'cancelled'].includes(delegation.state)) return delegation;
    const next: PersonalBotDelegation = {
      ...delegation,
      state,
      updatedAt: nowIso(),
      ...(reason ? { errorCode: reason } : {}),
    };
    await writeJson(file, next, isCurrent);
    return next;
  });
}

/** 超时/断线/回执缺失：停在待核对，绝不重发。 */
export async function markDelegationAwaitingReconciliation(
  userId: string,
  parentTaskId: string,
  reason: string,
  isCurrent?: () => boolean,
): Promise<PersonalBotDelegation | null> {
  return updateDelegationState(userId, parentTaskId, 'awaiting_reconciliation', reason, isCurrent);
}

function delegationSourceDigest(row: Conversation): string {
  return sha256Hex(JSON.stringify([row.conversation_id, row.kind, row.personal_bot_agent_id, row.space_id ?? null,
    row.project_id ?? null, row._cogseed_result_generation ?? null]));
}

function projectionDigest(binding: PersonalBotDelegation, eventId: string, row: Conversation, message: GroupMessage) {
  return sha256Hex(JSON.stringify([
    binding.parentTaskId, binding.peerId, binding.protocolTaskId, binding.protocolMessageId,
    binding.protocolSessionId, binding.protocolSenderId, binding.sourceDigest, eventId, delegationSourceDigest(row),
    message.id, message.from, message.to, message.text, message.produced, message.exec_meta?.cli,
  ]));
}

/** Reads can race the two JSONL appends and the final binding write. Only a
 * matching committed receipt makes the original publication discoverable. */
export async function verifyDelegationProjection(userId: string, row: Conversation, message: GroupMessage,
  proof: ReturnType<typeof createReadInputProof>): Promise<boolean> {
  const taskId = message.delegation_task_id;
  const owner = row.personal_bot_agent_id;
  if (!taskId || !safeId(taskId) || !owner || message.source_scope?.assistant_id !== owner
    || !message.turn_end || message.terminal_status !== 'completed' || message.run_id) return false;
  proof.file(userPersonalBotDelegationFile(userId, taskId));
  const binding = await readDelegation(userId, taskId);
  if (binding?.state !== 'delivered' || !binding.projectionDigest || binding.appliedEventIds.length !== 1
    || binding.ownerAgentId !== owner || binding.conversationId !== row.conversation_id || binding.peerId !== message.exec_meta?.cli
    || binding.projectionDigest !== projectionDigest(binding, binding.appliedEventIds[0], row, message)) return false;
  proof.file(cogseedTaskFile(userId, taskId));
  const parent = await (await import('./cogseed_backend/task-store')).readCogSeedTask(userId, taskId);
  return parent?.ownerId === userId && parent.taskId === taskId && parent.agentId === owner
    && parent.conversationId === row.conversation_id && (parent.spaceId === undefined || parent.spaceId === (row.space_id ?? null));
}

/** The one-way C1 lane has no group worker to own a return turn. Persist
 * only on the original personal thread and the original owner's visibility
 * slice. A replay after either append reuses the same id and exact contents. */
async function projectDelegationReceipt(
  userId: string, binding: PersonalBotDelegation, wire: P3394Envelope, outcome: DelegationReceiptOutcome,
  current?: () => boolean,
): Promise<{ check?: () => boolean; digest?: string }> {
  const account = captureSessionAccountGuard(userId);
  const cid = binding.conversationId!;
  const owner = binding.ownerAgentId!;
  const { readCogSeedTask } = await import('./cogseed_backend/task-store');
  const parent = await readCogSeedTask(userId, binding.parentTaskId);
  const row = (await getConversationSourceSnapshot(userId, cid))?.conversation;
  const invalid = () => new Error('personal_bot_delegation_scope_changed');
  if (!parent || parent.ownerId !== userId || parent.agentId !== owner || parent.conversationId !== cid
    || parent.taskId !== binding.parentTaskId) throw invalid();
  const hasOutput = wire.payload.parts.some(part => part.type !== 'text');
  if (!binding.sourceDigest && !row?.personal_bot_agent_id && parent.spaceId === undefined && !hasOutput) {
    // Legacy unscoped transport receipts carry no authority to project data.
    return { check: current };
  }
  if (!row || row.kind !== 'normal' || row.personal_bot_agent_id !== owner
    || (binding.sourceDigest && delegationSourceDigest(row) !== binding.sourceDigest)
    || (parent.spaceId !== undefined && parent.spaceId !== (row.space_id ?? null))) throw invalid();
  const proof = capturePersonalBotConversationScopeProof(userId, cid, owner, row);
  proof.file(assistantLifecycleGateFile(userId, owner));
  await assertAssistantLifecycleAvailable(userId, owner);
  await resolvePersonalBotAgent(userId, owner, { submit: true, proof });
  await validatePersonalBotSpace(userId, row.space_id ?? null, owner, proof, 'execute');
  const check = () => {
    account();
    proof.assertCurrent();
    if (current && !current()) throw invalid();
    return true;
  };
  check();
  if (outcome !== 'delivered') return { check };
  const produced = hasOutput ? await (await import('./p3394_bridge/peer-outputs')).retainPeerOutputs(
    userId, cid, wire.payload.parts, check) : [];
  const text = wire.payload.parts.filter(p => p.type === 'text').map(p => p.text).join('\n').trim();
  if (!text && !produced.length) return { check };
  const id = 'peer-' + sha256Hex(JSON.stringify([binding.parentTaskId, binding.protocolMessageId])).slice(0, 32);
  const { projectedTeamAgentId } = await import('./p3394_bridge/team-projection');
  const { p3394PeerActorId } = await import('./p3394_bridge/conversation-runtime');
  const msg: GroupMessage = {
    delegation_task_id: binding.parentTaskId,
    id, ts: nowIso(), from: projectedTeamAgentId(binding.peerId) || p3394PeerActorId(binding.peerId), to: ['user', owner], text,
    source_scope: { version: 1, assistant_id: owner, workspace_id: row.space_id ?? null,
      ...(row.project_id ? { project_id: row.project_id } : {}) },
    exec_meta: { cli: binding.peerId }, turn_end: true, terminal_status: 'completed',
    ...(produced.length ? { produced } : {}),
  };
  const layout = conversationLayout(userId, cid, row.project_id ?? null);
  const same = (stored: GroupMessage, incoming: GroupMessage) =>
    isDeepStrictEqual(stored, { ...incoming, ts: stored.ts });
  const result = await appendJsonlByIdIdempotent(layout.messageFile, msg, same, check);
  await appendJsonlByIdIdempotent(layout.visibilityFile(owner), result.record, same, check);
  return { check, digest: projectionDigest(binding, wire.message_id.trim(), row, result.record) };
}

/** Correlation is authorization only within the bridge's authenticated transport.
 * It does not claim the shared app token proves an end-user/BOT principal. */
function delegationWireMatches(binding: PersonalBotDelegation, envelope: P3394Envelope): boolean {
  return validateP3394Envelope(envelope).ok && !!binding.protocolMessageId
    && envelope.sender.agent_id === binding.peerId && envelope.task_id === binding.protocolTaskId
    && envelope.session_id === binding.protocolSessionId && envelope.reply_to === binding.protocolMessageId
    && envelope.recipients.length === 1 && envelope.recipients[0].agent_id === binding.protocolSenderId;
}

function terminalOutcome(envelope: P3394Envelope): DelegationReceiptOutcome | null {
  if (envelope.kind === 'control' || envelope.extensions?.stream || envelope.payload.metadata?.stream_event !== undefined
    || ['accept', 'negotiate', 'cancel'].includes(envelope.performative)) return null;
  if (envelope.extensions?.background !== undefined) {
    const phase = parseBackgroundPhase(envelope.extensions.background);
    if (!phase || phase.phase !== 'finished' || phase.job_id !== backgroundJobId(envelope.sender.agent_id, envelope.task_id || '')
      || phase.outcome === 'timeout' || phase.error?.code === 'p3394_execution_uncertain') return null;
    return phase.outcome === 'completed' ? 'delivered' : 'failed';
  }
  if (envelope.kind === 'error' && envelope.performative === 'error') return 'failed';
  if (envelope.kind !== 'message' || !['inform', 'response'].includes(envelope.performative)
    || !envelope.payload.parts.length || !envelope.payload.parts.every(part => ['text', 'resource', 'artifact'].includes(part.type))) return null;
  const text = envelope.payload.parts.find(part => part.type === 'text' && part.text?.trim())?.text;
  if (!text && envelope.payload.parts.some(part => part.type !== 'text')) return 'delivered';
  return text ? p3394GatewayErrorDetail(text) ? 'failed' : 'delivered' : null;
}

/** Called only by the admitted bridge subscriber. True means the original
 * delegation owns this frame (including progress); never start another chat. */
export async function consumePersonalBotDelegationEnvelope(userId: string, envelope: P3394Envelope): Promise<boolean> {
  if (!validateP3394Envelope(envelope).ok || !envelope.task_id) return false;
  const account = captureSessionAccountGuard(userId);
  const binding = await findDelegationByProtocolTask(userId, envelope.sender.agent_id, envelope.task_id);
  account();
  if (!binding || !delegationWireMatches(binding, envelope)) return false;
  const outcome = terminalOutcome(envelope);
  const background = parseBackgroundPhase(envelope.extensions?.background);
  if (!outcome && background?.phase === 'finished' && background.job_id === backgroundJobId(binding.peerId, binding.protocolTaskId)
    && (background.outcome === 'timeout' || background.error?.code === 'p3394_execution_uncertain')) {
    await markDelegationAwaitingReconciliation(userId, binding.parentTaskId, 'remote_execution_uncertain', () => { account(); return true; });
  }
  if (outcome) {
    const text = envelope.payload.parts.find(part => part.type === 'text' && part.text?.trim())?.text;
    const errorCode = outcome === 'failed' && text && p3394GatewayErrorDetail(text) ? 'p3394_gateway_error' : undefined;
    try {
      const applied = await applyDelegationReceipt(userId, { parentTaskId: binding.parentTaskId, peerId: binding.peerId,
        protocolTaskId: binding.protocolTaskId, eventId: envelope.message_id, outcome, errorCode }, envelope, () => { account(); return true; });
      if (!applied.ok) throw new Error('personal_bot_delegation_receipt_not_retained');
    } catch {
      account();
      await markDelegationAwaitingReconciliation(userId, binding.parentTaskId, 'receipt_unverified', () => { account(); return true; });
      throw new Error('personal_bot_delegation_receipt_not_retained');
    }
  }
  return true;
}

/** A managed gateway may disappear after its HTTP ACK. The durable outbox
 * identifies this account's sends, including the pre-ACK race. A replacement
 * binding, another peer or an already settled business result is untouched. */
export async function reconcileDisconnectedDelegations(userId: string, peerId: string): Promise<void> {
  const account = captureSessionAccountGuard(userId);
  const { outboxListRecords } = await import('./p3394_bridge/outbound-outbox');
  account();
  for (const entry of outboxListRecords()) {
    const owner = entry.delegationBinding;
    if (!owner || owner.uid !== userId || entry.peer !== peerId) continue;
    const file = userPersonalBotDelegationFile(userId, owner.parentTaskId);
    await fileEditLock(file).runExclusive(async () => {
      account();
      const row = await readDelegation(userId, owner.parentTaskId);
      if (!row || row.state !== 'pending' || row.peerId !== peerId || row.conversationId !== owner.cid
        || row.ownerAgentId !== owner.actorId || row.protocolMessageId !== entry.message_id
        || row.protocolSessionId !== entry.session_id || row.protocolTaskId !== entry.envelope.task_id
        || row.protocolSenderId !== entry.envelope.sender.agent_id) return;
      await writeJson(file, { ...row, state: 'awaiting_reconciliation', errorCode: 'gateway_disconnected',
        updatedAt: nowIso() }, () => { account(); return true; });
    });
  }
}
