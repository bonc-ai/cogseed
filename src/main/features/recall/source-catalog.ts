import { cognitionStableSourceId as stableId, cognitionMessageSourceId, cognitionAttachmentSourceId } from './source-identity';
import { cognitionMessageSourceRef, readLocatedSource } from './source-locator';
export { cognitionMessageSourceId, cognitionAttachmentSourceId } from './source-identity';

import { safeId } from '../../storage';
import * as chatArtifacts from '../chat_artifacts';
import * as chats from '../chats';
import { listInstances } from '../connectors';
import { isConnectorUsable, type ConnectorStatus } from '../connectors/types';
import { listContextsTreeForUser, type ContextNode } from '../contexts';
import * as executionRecords from '../execution-records';
import type { GroupMessage } from '../group_chat/visibility';
import { isRecallAssistantMessage, isRecallConversationMessage } from './conversation-message-policy';
import {
  clearCognitionSourceFailure,
  listCognitionSourceControls,
  markCognitionSourceFailure,
  readCognitionSourceControl,
  pauseCognitionSource as pauseSourceControl,
  previewCognitionSourceRemoval as previewSourceRemoval,
  reconnectCognitionSource as reconnectSourceControl,
  removeCognitionSource as removeSourceControl,
  resumeCognitionSource as resumeSourceControl,
  type CognitionSourceAvailability,
  type CognitionSourceControlRecord,
  type CognitionSourceRemovalImpact,
  type RemoveCognitionSourceResult,
} from './source-control';
import {
  COGNITION_SOURCE_TYPES,
  cognitionSourceRefKey,
  normalizeCognitionSourceRef,
  normalizeSourceLocator,
  type CognitionSourceInput,
  type CognitionSourceRef,
  type CognitionSourceType,
} from './source-service';
import { listUserTeachingSignals } from './teaching-service';

export const COGNITION_CATALOG_KINDS = COGNITION_SOURCE_TYPES;

export type CognitionCatalogKind = CognitionSourceType;
export type CognitionSourceLifecycleStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'paused';
export type CognitionSourceGroupStatus = CognitionSourceLifecycleStatus | 'empty';
export type CognitionSourceAction = 'pause' | 'resume' | 'retry' | 'remove' | 'reconnect' | 'manage_connector';
export type CognitionSourceNextAction = 'wait' | 'use_source' | 'retry' | 'resume' | 'reconnect' | 'manage_connector' | 'none';

export interface ListCognitionSourcesQuery {
  kinds?: CognitionCatalogKind[];
  conversationId?: string;
  limit?: number;
}

export interface CognitionCatalogSource extends CognitionSourceRef {
  kind: CognitionCatalogKind;
  status: CognitionSourceLifecycleStatus;
  availability: CognitionSourceAvailability;
  /** Session-only preflight used by the manual capture picker. */
  captureReady?: boolean;
  /** Session-only: usable (capture-visible) message count, for filtering
   *  trivial conversations out of the manual capture picker. */
  messageCount?: number;
  /** Session-only low-signal signals for the organize view's "无需沉淀"
   *  bucket: the last user turn ended in a failed/interrupted reply. */
  lastTurnFailed?: boolean;
  /** Session-only low-signal signal: few useful messages and every user
   *  message is a greeting/trivial text. */
  chatLike?: boolean;
  statusReason?: string;
  actions: CognitionSourceAction[];
  nextAction: CognitionSourceNextAction;
}

export interface CognitionSourceGroup {
  kind: CognitionCatalogKind;
  status: CognitionSourceGroupStatus;
  count: number;
  statusCounts: Record<CognitionSourceLifecycleStatus, number>;
  items: CognitionCatalogSource[];
  reason?: string;
}

interface DiscoveredSource extends CognitionSourceRef {
  kind: CognitionCatalogKind;
  status: CognitionSourceLifecycleStatus;
  captureReady?: boolean;
  messageCount?: number;
  lastTurnFailed?: boolean;
  chatLike?: boolean;
  statusReason?: string;
}

interface SourceAdapterQuery {
  limit: number;
  readOnlyConversations?: boolean;
  conversationId?: string;
  disabledConversationIds?: ReadonlySet<string>;
}

type SourceAdapter = (
  userId: string,
  query: SourceAdapterQuery,
) => Promise<DiscoveredSource[]>;

function sourceRef(input: CognitionSourceInput): CognitionSourceRef & { kind: CognitionCatalogKind } {
  const ref = normalizeCognitionSourceRef(input);
  if (!ref || ref.taxonomyVersion !== 2 || !COGNITION_SOURCE_TYPES.includes(ref.kind as CognitionCatalogKind)) {
    throw new Error('invalid cognition source metadata');
  }
  return ref as CognitionSourceRef & { kind: CognitionCatalogKind };
}

function discovered(
  input: CognitionSourceInput,
  status: CognitionSourceLifecycleStatus = 'ready',
  statusReason?: string,
): DiscoveredSource {
  return { ...sourceRef(input), status, ...(statusReason ? { statusReason } : {}) };
}

export function cognitionArtifactSourceId(conversationId: string, artifactId: string): string {
  return stableId('art', conversationId, artifactId);
}

export function cognitionContextFileSourceId(relativePath: string): string {
  return stableId('ctx', relativePath);
}

export function cognitionConnectorSourceId(instanceId: string): string {
  return stableId('ext', instanceId);
}

export function cognitionEvaluationSourceId(executionId: string): string {
  return stableId('eval', executionId);
}

function usefulMessage(message: GroupMessage): boolean {
  return isRecallConversationMessage(message);
}

async function selectedConversations(
  userId: string,
  conversationId: string | undefined,
  readOnly = false,
): Promise<chats.Conversation[]> {
  if (conversationId) {
    const conversation = await chats.getConversation(userId, conversationId);
    return conversation ? [conversation] : [];
  }
  return (await chats.listConversations(userId, readOnly ? { persistBackfill: false } : undefined))
    .filter((conversation) => !conversation.deleted_at)
    .sort((left, right) => (
      right.last_active_at || right.updated_at
    ).localeCompare(left.last_active_at || left.updated_at));
}

async function loadRecentMessages(
  userId: string,
  conversationId: string | undefined,
  limit: number,
  disabledConversationIds: ReadonlySet<string> = new Set(),
  readOnly = false,
): Promise<Array<{ conversation: chats.Conversation; message: GroupMessage }>> {
  const conversations = await selectedConversations(userId, conversationId, readOnly);
  const rows: Array<{ conversation: chats.Conversation; message: GroupMessage }> = [];
  for (const conversation of conversations) {
    if (disabledConversationIds.has(conversation.conversation_id)) continue;
    const remaining = limit - rows.length;
    if (remaining <= 0) break;
    const fetchLimit = Math.min(2_000, Math.max(50, remaining * 4));
    const messages = await chats.getMessages(userId, conversation.conversation_id, fetchLimit);
    for (const message of messages.filter(usefulMessage).slice(-remaining)) {
      rows.push({ conversation, message });
    }
  }
  return rows.sort((left, right) => right.message.ts.localeCompare(left.message.ts)).slice(0, limit);
}

function conversationStatus(conversation: chats.Conversation): Pick<DiscoveredSource, 'status' | 'statusReason'> {
  return conversation.processing
    ? { status: 'processing', statusReason: 'conversation_processing' }
    : { status: 'ready' };
}

/** 未得到正常回复的回合残留：模型失败占位或中断占位（同属"回复失败"口径，
 *  与 resolveFailedTurnRetry 的失败判定同源：failure_kind/failure_code）。 */
function isFailurePlaceholder(message: GroupMessage): boolean {
  return Boolean(message.failure_kind || message.failure_code || message.system_kind === 'reply_interrupted');
}

/** 寒暄文本口径：规范化（小写、去空白与标点）后 ≤2 字符或命中词表。词表刻意
 *  保守——误把正经短消息（如"再试一次"）当寒暄的代价是它从整理列表消失，
 *  大于漏掉一条寒暄。 */
const CHATLIKE_NORMALIZED_TEXTS = new Set([
  'hi', 'yo', 'ok', 'ty', 'hello', 'hey', 'thanks', 'thankyou', 'hola',
  'goodmorning', 'goodevening', 'goodnight',
  '你好', '您好', '嗨', '哈喽', '在吗', '在么', '谢谢', '多谢', '感谢', '辛苦了',
  '早', '早安', '早上好', '午安', '晚上好', '晚安', '再见', '拜拜',
  '嗯', '嗯嗯', '好的', '哈哈', '哈哈哈',
]);
function isChatLikeText(text: string): boolean {
  const normalized = String(text || '').trim().toLocaleLowerCase().replace(/[\s\p{P}]+/gu, '');
  return normalized.length > 0 && (normalized.length <= 2 || CHATLIKE_NORMALIZED_TEXTS.has(normalized));
}

/** A manual capture must never offer an unfinished conversation as runnable.
 * Keep this as a small metadata preflight: message bodies are not returned in
 * the catalog, and the capture service still performs the authoritative check
 * immediately before creating a task. */
/** 会话的可整理预检：ready=最后一轮是否已有 assistant 回复（undefined=读不
 *  到无法判断）；messageCount=可整理视角的有用消息条数（供列表过滤一两句
 *  的简单对话）；lastTurnFailed/chatLike=整理页「无需沉淀」分类的低价值信
 *  号（最后回合失败 / 纯寒暄）。全部从同一次消息读取里得出，不产生额外 IO。 */
async function conversationCaptureReadiness(
  userId: string,
  conversationId: string,
): Promise<{ ready?: boolean; messageCount?: number; lastTurnFailed?: boolean; chatLike?: boolean } | undefined> {
  try {
    const readinessFrom = (messages: GroupMessage[]): boolean | undefined => {
      let lastUserIndex = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].from === 'user') {
          lastUserIndex = index;
          break;
        }
      }
      if (lastUserIndex < 0) return undefined;
      return messages.slice(lastUserIndex + 1).some(isRecallAssistantMessage);
    };
    const analyze = (raw: GroupMessage[]) => {
      const sorted = [...raw].sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts));
      const useful = sorted.filter(usefulMessage);
      const ready = readinessFrom(useful);
      // 失败占位被 usefulMessage 排除，判定要回到原始序列：锚定 useful 视角
      // 的最后一条 user，看其后是否有失败/中断占位（ready=false 保证那一轮
      // 没有正常回复——失败后重试成功的会话不算）。
      let lastUser: GroupMessage | undefined;
      for (let index = useful.length - 1; index >= 0; index -= 1) {
        if (useful[index].from === 'user') { lastUser = useful[index]; break; }
      }
      const lastTurnFailed = ready === false && Boolean(lastUser)
        && sorted.slice(sorted.indexOf(lastUser as GroupMessage) + 1).some(isFailurePlaceholder);
      const userMessages = useful.filter((message) => message.from === 'user');
      const chatLike = useful.length <= 3
        && userMessages.length > 0
        && userMessages.every((message) => isChatLikeText(String(message.text || '')));
      return { ready, messageCount: useful.length, lastTurnFailed, chatLike };
    };
    const first = analyze(await chats.getMessages(userId, conversationId, 50));
    if (first.ready !== undefined) return first;
    const full = analyze(await chats.getMessages(userId, conversationId, 2_000));
    return { ...full, ready: full.ready ?? false };
  } catch {
    // An unreadable source remains actionable through the normal source error
    // path; do not claim that it is complete based on missing data.
    return undefined;
  }
}

async function conversationSources(userId: string, query: Parameters<SourceAdapter>[1]): Promise<DiscoveredSource[]> {
  const conversations = await selectedConversations(userId, query.conversationId, query.readOnlyConversations);
  const sessions = await Promise.all(conversations.slice(0, query.limit).map(async (conversation) => {
    const status = conversationStatus(conversation);
    const source = discovered({
      kind: 'conversation',
      subtype: 'session',
      scope: 'conversation',
      id: conversation.conversation_id,
      title: conversation.title,
      sourceVersion: conversation.updated_at,
    }, status.status, status.statusReason);
    const readiness = conversation.processing || query.disabledConversationIds?.has(conversation.conversation_id)
      ? undefined
      : await conversationCaptureReadiness(userId, conversation.conversation_id);
    return readiness === undefined ? source : {
      ...source,
      captureReady: readiness.ready,
      messageCount: readiness.messageCount,
      lastTurnFailed: readiness.lastTurnFailed,
      chatLike: readiness.chatLike,
    };
  }));
  if (sessions.length >= query.limit) return sessions;
  const messages = await loadRecentMessages(
    userId,
    query.conversationId,
    query.limit - sessions.length,
    query.disabledConversationIds,
    query.readOnlyConversations,
  );
  return [
    ...sessions,
    ...messages.map(({ conversation, message }) => discovered(
      cognitionMessageSourceRef(conversation.conversation_id, { id: message.id, text: message.text || '' }), conversationStatus(conversation).status, conversationStatus(conversation).statusReason)),
  ];
}

async function contextFilesForUser(userId: string): Promise<ContextNode[]> {
  const files: ContextNode[] = [];
  const visit = (nodes: ContextNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'file') files.push(node);
      if (node.children?.length) visit(node.children);
    }
  };
  visit(await listContextsTreeForUser(userId));
  return files;
}

async function contextFileStatuses(userId: string): Promise<Map<string, { status: CognitionSourceLifecycleStatus; reason?: string }>> {
  try {
    const kb = await import('../kb_vector');
    return new Map(kb.listFiles(userId).map((row) => [row.rel_path, {
      status: row.status === 'processing' ? 'processing'
        : row.status === 'failed' ? 'failed'
          : row.status === 'ready' ? 'ready'
            : 'pending',
      ...(row.status === 'failed' ? { reason: 'file_index_failed' } : {}),
    }]));
  } catch {
    return new Map();
  }
}

async function artifactFileSources(userId: string, query: Parameters<SourceAdapter>[1]): Promise<DiscoveredSource[]> {
  const files = await contextFilesForUser(userId);
  const statuses = await contextFileStatuses(userId);
  const contexts = files.slice(0, query.limit).map((node) => {
    const lifecycle = statuses.get(node.path) || { status: 'pending' as const, reason: 'file_index_pending' };
    return discovered({
      kind: 'artifact_file',
      subtype: 'context_file',
      scope: 'personal',
      id: cognitionContextFileSourceId(node.path),
      title: node.name,
      sourceVersion: String(node.mtime),
    }, lifecycle.status, lifecycle.reason);
  });
  if (contexts.length >= query.limit) return contexts;

  const rows = await loadRecentMessages(
    userId,
    query.conversationId,
    Math.min(2_000, Math.max(100, (query.limit - contexts.length) * 20)),
    query.disabledConversationIds,
    query.readOnlyConversations,
  );
  const items = contexts.slice(0, query.limit);
  const seen = new Set(items.map((item) => item.id));
  for (const { conversation, message } of rows) {
    for (const attachmentName of message.attachments || []) {
      if (!/\.(txt|md|markdown|csv|tsv|json|yaml|yml|log)$/i.test(attachmentName)) continue;
      const locator = normalizeSourceLocator({ conversationId: conversation.conversation_id, messageId: message.id, attachmentName });
      if (!locator) continue;
      const id = cognitionAttachmentSourceId(conversation.conversation_id, message.id, attachmentName);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(discovered({ kind: 'artifact_file', subtype: 'artifact', scope: 'conversation', id,
        title: attachmentName, locator }));
      if (items.length >= query.limit) return items;
    }
    for (const artifact of message.artifacts || []) {
      const sourceConversationId = artifact.source_cid || conversation.conversation_id;
      const id = cognitionArtifactSourceId(sourceConversationId, artifact.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const meta = chatArtifacts.readArtifactMeta(userId, sourceConversationId, artifact.id);
      items.push(discovered({
        kind: 'artifact_file',
        subtype: 'artifact',
        scope: 'conversation',
        id,
        title: meta?.title || artifact.title || 'Artifact',
        sourceVersion: message.ts,
      }));
      if (items.length >= query.limit) return items;
    }
  }
  return items;
}

function executionLifecycle(status: executionRecords.ExecutionStatus): { status: CognitionSourceLifecycleStatus; reason?: string } {
  if (status === 'queued') return { status: 'pending', reason: 'execution_queued' };
  if (status === 'running') return { status: 'processing', reason: 'execution_running' };
  if (status === 'completed') return { status: 'ready' };
  // 用户主动取消=正常终止，不是故障：把它算 failed 会让"待我处理"永驻一条
  // 无从处理的假警报（2026-09-14 修：实机出现 [failed] execution_cancelled）。
  // 超时/真失败仍算 failed（用户可能需重跑）。
  if (status === 'cancelled') return { status: 'ready' };
  return { status: 'failed', reason: `execution_${status}` };
}

function connectorLifecycle(status: ConnectorStatus): { status: CognitionSourceLifecycleStatus; reason?: string } {
  if (status.kind === 'connected') return { status: 'ready' };
  if (status.kind === 'connecting') return { status: 'processing', reason: 'connector_connecting' };
  if (status.kind === 'disconnected') return { status: 'paused', reason: 'connector_disconnected' };
  return { status: 'failed', reason: status.kind === 'degraded' ? 'connector_degraded' : 'connector_error' };
}

const adapters: Record<CognitionCatalogKind, SourceAdapter> = {
  conversation: conversationSources,
  artifact_file: artifactFileSources,
  execution_evaluation: async (userId, query) => (await executionRecords.list(userId))
    .filter((record) => !query.conversationId || record.conversationId === query.conversationId)
    .flatMap((record) => {
      const lifecycle = record.boundary === 'degraded'
        ? { status: 'failed' as const, reason: 'degraded_execution' }
        : executionLifecycle(record.status);
      return [
        discovered({
          kind: 'execution_evaluation',
          subtype: 'execution',
          scope: record.conversationId ? 'conversation' : 'personal',
          id: record.executionId,
          sourceVersion: record.updatedAt,
        }, lifecycle.status, lifecycle.reason),
        ...(record.status === 'completed' || record.receiptId || record.resultRef ? [discovered({
          kind: 'execution_evaluation',
          subtype: 'evaluation',
          scope: record.conversationId ? 'conversation' : 'personal',
          id: cognitionEvaluationSourceId(record.executionId),
          sourceVersion: record.completedAt || record.updatedAt,
        }, lifecycle.status, lifecycle.reason)] : []),
      ];
    })
    .slice(0, query.limit),
  user_teaching_signal: async (userId, query) => (await listUserTeachingSignals(userId, {
    ...(query.conversationId ? { conversationId: query.conversationId } : {}),
    limit: query.limit,
  })).map((signal) => discovered({
    kind: 'user_teaching_signal',
    subtype: 'teaching',
    scope: signal.scope,
    id: signal.id,
    sourceVersion: signal.revokedAt || signal.createdAt,
  }, signal.status === 'revoked' ? 'paused' : 'ready', signal.status === 'revoked' ? 'teaching_revoked' : undefined)),
  authorized_external_system: async (userId, query) => listInstances(userId)
    .slice(0, query.limit)
    .map((instance) => {
      const lifecycle = connectorLifecycle(instance.status);
      return discovered({
        kind: 'authorized_external_system',
        subtype: 'connector_record',
        scope: 'external',
        id: cognitionConnectorSourceId(instance.id),
        title: instance.display_name || instance.id,
        sourceVersion: String(instance.tools_cached_at || 0),
        ...(isConnectorUsable(instance.status) ? { authorizationRef: stableId('auth', instance.id) } : {}),
      }, lifecycle.status, lifecycle.reason);
    }),
};

function controlSourceRef(control: CognitionSourceControlRecord): CognitionSourceRef & { kind: CognitionCatalogKind } {
  return sourceRef({
    kind: control.kind,
    id: control.sourceId,
    subtype: control.subtype,
    scope: control.scope,
    title: control.title,
    sourceVersion: control.sourceVersion,
    locator: control.locator,
  });
}

function sourceActions(
  source: DiscoveredSource,
  control: CognitionSourceControlRecord | undefined,
): Pick<CognitionCatalogSource, 'availability' | 'status' | 'statusReason' | 'actions' | 'nextAction'> {
  if (control?.availability === 'removed') {
    return {
      availability: 'removed',
      status: 'paused',
      statusReason: control.lastErrorCode || 'source_removed',
      actions: ['reconnect'],
      nextAction: 'reconnect',
    };
  }
  if (control?.availability === 'paused') {
    return {
      availability: 'paused',
      status: 'paused',
      statusReason: control.lastErrorCode || 'source_paused',
      actions: ['resume', 'remove'],
      nextAction: 'resume',
    };
  }
  const status = control?.lastErrorCode ? 'failed' : source.status;
  const statusReason = control?.lastErrorCode || source.statusReason;
  const connectorActions: CognitionSourceAction[] = source.kind === 'authorized_external_system'
    ? ['manage_connector']
    : [];
  const supportsRetry = source.kind === 'artifact_file' && source.subtype === 'context_file';
  const actions: CognitionSourceAction[] = status === 'failed'
    ? [...connectorActions, ...(supportsRetry ? ['retry' as const] : []), 'remove']
    : status === 'processing'
      ? [...connectorActions, 'pause', 'remove']
      : status === 'pending'
        ? [...connectorActions, 'pause', ...(supportsRetry ? ['retry' as const] : []), 'remove']
        : status === 'paused' && source.kind === 'authorized_external_system'
          ? ['manage_connector', 'remove']
          : [...connectorActions, 'pause', 'remove'];
  const nextAction: CognitionSourceNextAction = status === 'failed'
    ? source.kind === 'authorized_external_system' ? 'manage_connector' : supportsRetry ? 'retry' : 'none'
    : status === 'processing' || status === 'pending' ? 'wait'
      : status === 'paused' && source.kind === 'authorized_external_system' ? 'manage_connector'
        : 'use_source';
  return {
    availability: 'active',
    status,
    ...(statusReason ? { statusReason } : {}),
    actions: [...new Set(actions)],
    nextAction,
  };
}

function emptyStatusCounts(): Record<CognitionSourceLifecycleStatus, number> {
  return { pending: 0, processing: 0, ready: 0, failed: 0, paused: 0 };
}

function groupStatus(items: CognitionCatalogSource[]): CognitionSourceGroupStatus {
  if (!items.length) return 'empty';
  if (items.some((item) => item.status === 'failed')) return 'failed';
  if (items.some((item) => item.status === 'processing')) return 'processing';
  if (items.some((item) => item.status === 'pending')) return 'pending';
  if (items.every((item) => item.status === 'paused')) return 'paused';
  return 'ready';
}

async function discoverSelectedSources(
  userId: string,
  kind: CognitionCatalogKind,
  query: SourceAdapterQuery,
): Promise<DiscoveredSource[]> {
  const items = await adapters[kind](userId, query);
  const unique = new Map<string, DiscoveredSource>();
  for (const item of items) unique.set(cognitionSourceRefKey(item), item);
  return [...unique.values()];
}

interface ExactControlLookup {
  control?: CognitionSourceControlRecord;
  /** A present but unreadable record: hold this related source only. */
  held: boolean;
}

/**
 * Exact per-identity control reads for owners that already hold the real
 * source identity (a frozen capture set, a known ref, a scoped conversation).
 * Decoding the whole account here made one corrupt record in an unrelated
 * conversation fail every learning caller, so unrelated sources must not be
 * parsed. Absence stays legacy; a corrupt record holds only its own source.
 * Management listings that genuinely span the account keep using
 * `listCognitionSourceControls` and its explicit error.
 */
async function readExactSourceControls(
  userId: string,
  keys: readonly { kind: CognitionCatalogKind; id: string }[],
): Promise<Map<string, ExactControlLookup>> {
  const unique = new Map<string, { kind: CognitionCatalogKind; id: string }>();
  for (const key of keys) {
    if (!COGNITION_CATALOG_KINDS.includes(key.kind) || !safeId(key.id)) continue;
    unique.set(cognitionSourceRefKey(key), key);
  }
  const result = new Map<string, ExactControlLookup>();
  await Promise.all([...unique].map(async ([key, value]) => {
    try {
      const control = await readCognitionSourceControl(userId, value);
      result.set(key, control ? { control, held: false } : { held: false });
    } catch {
      result.set(key, { held: true });
    }
  }));
  return result;
}

function conversationControlKey(conversationId: string): { kind: CognitionCatalogKind; id: string } {
  return { kind: 'conversation', id: conversationId };
}

function unavailable(lookup: ExactControlLookup | undefined): boolean {
  return !lookup || lookup.held || (!!lookup.control && lookup.control.availability !== 'active');
}

/** Parent availability for a discovered source. Only an exact parent control is
 *  consulted; unrelated conversations are never decoded. */
async function parentUnavailable(userId: string, source: Pick<CognitionSourceRef, 'kind' | 'id' | 'locator'>): Promise<boolean> {
  const parent = source.locator?.conversationId
    || (source.kind === 'conversation' ? source.id : undefined);
  if (!parent || !safeId(parent)) return false;
  const row = (await readExactSourceControls(userId, [conversationControlKey(parent)]))
    .get(cognitionSourceRefKey(conversationControlKey(parent)));
  return unavailable(row);
}

/** Exact related controls for a scoped discovery page, never the account. */
async function scopedSourceControls(
  userId: string,
  sources: readonly DiscoveredSource[],
): Promise<{ byKey: Map<string, CognitionSourceControlRecord>; held: Set<string> }> {
  const lookup = await readExactSourceControls(userId, sources.map((source) => ({ kind: source.kind as CognitionCatalogKind, id: source.id })));
  const byKey = new Map<string, CognitionSourceControlRecord>();
  const held = new Set<string>();
  for (const source of sources) {
    const key = cognitionSourceRefKey(source);
    const row = lookup.get(key);
    if (!row) continue;
    if (row.held) held.add(key);
    else if (row.control) byKey.set(key, row.control);
  }
  return { byKey, held };
}

export async function listCognitionSources(
  userId: string,
  query: ListCognitionSourcesQuery = {},
): Promise<CognitionSourceGroup[]> {
  const limit = Math.max(1, Math.min(100, Math.floor(Number(query.limit) || 25)));
  if (query.conversationId !== undefined && !safeId(query.conversationId)) {
    throw new Error('invalid conversation id');
  }
  const kinds = query.kinds?.length ? query.kinds : [...COGNITION_CATALOG_KINDS];
  const selected = [...new Set(kinds)];
  if (selected.some((kind) => !COGNITION_CATALOG_KINDS.includes(kind))) {
    throw new Error('invalid cognition source kind');
  }
  const scopedConversationId = query.conversationId;
  // An unscoped management listing still answers for the whole account and
  // keeps its explicit error. A scoped discovery only touches its own controls.
  const controls = scopedConversationId === undefined ? await listCognitionSourceControls(userId) : undefined;
  const scopedControls = new Map<string, ExactControlLookup>();
  let disabledConversationIds: Set<string>;
  if (scopedConversationId === undefined) {
    disabledConversationIds = new Set((controls || [])
      .filter((control) => control.kind === 'conversation' && control.availability !== 'active')
      .map((control) => control.sourceId));
  } else {
    const parent = await readExactSourceControls(userId, [conversationControlKey(scopedConversationId)]);
    for (const [key, row] of parent) scopedControls.set(key, row);
    disabledConversationIds = unavailable(scopedControls.get(cognitionSourceRefKey(conversationControlKey(scopedConversationId))))
      ? new Set([scopedConversationId]) : new Set();
  }
  const accountControlsByKey = new Map((controls || []).map((control) => [
    cognitionSourceRefKey({ kind: control.kind, id: control.sourceId }),
    control,
  ]));

  return Promise.all(selected.map(async (kind): Promise<CognitionSourceGroup> => {
    try {
      const discoveredItems = await discoverSelectedSources(userId, kind, {
        limit,
        ...(query.conversationId ? { conversationId: query.conversationId } : {}),
        disabledConversationIds,
      });
      const controlsByKey = new Map(accountControlsByKey);
      let usable = discoveredItems;
      if (scopedConversationId !== undefined) {
        const scoped = await scopedSourceControls(userId, discoveredItems);
        for (const [key, control] of scoped.byKey) controlsByKey.set(key, control);
        usable = discoveredItems.filter((item) => !scoped.held.has(cognitionSourceRefKey(item)));
      } else {
        const discoveredKeys = new Set(discoveredItems.map(cognitionSourceRefKey));
        for (const control of (controls || []).filter((item) => item.kind === kind && item.availability === 'removed')) {
          const ref = controlSourceRef(control);
          if (!discoveredKeys.has(cognitionSourceRefKey(ref))) {
            usable.push({ ...ref, status: 'paused', statusReason: 'source_removed' });
          }
        }
      }
      const items = usable.slice(0, limit).map((source): CognitionCatalogSource => ({
        ...source,
        ...sourceActions(source, controlsByKey.get(cognitionSourceRefKey(source))),
      }));
      const statusCounts = emptyStatusCounts();
      for (const item of items) statusCounts[item.status] += 1;
      return {
        kind,
        status: groupStatus(items),
        count: items.length,
        statusCounts,
        items,
      };
    } catch {
      return {
        kind,
        status: 'failed',
        count: 0,
        statusCounts: { ...emptyStatusCounts(), failed: 1 },
        items: [],
        reason: 'source_unavailable',
      };
    }
  }));
}

/**
 * **存在性**查询：这个 kind + id 是不是一个真实来源。
 *
 * 与 `listCognitionSources` 职责分开，这一点是有意的：
 *  - `listCognitionSources` 回答「给用户看哪些可选来源」，所以它有展示窗口
 *    （limit 上限 100），而且窗口是在 adapter **内部**生效的
 *    （`conversations.slice(0, query.limit)`、`files.slice(0, query.limit)`）。
 *  - 这里回答「这一条到底存不存在」，**不能有窗口**。拿列表窗口当存在性判据，
 *    来源超过窗口时合法的第 101 条会被判成不存在——把展示分页伪装成真实性结论。
 *
 * 所以这里按 kind 全量枚举后精确匹配 id，不设上限。多数来源 id 是单向哈希
 * （`stableId('msg', conversationId, messageId)`），无法从 id 反解出原始键，
 * 因此没有比枚举更精确的做法；真要做到 O(1) 得先给来源建索引，那是另一件事。
 *
 * 另外：有控制记录（暂停/移除过）的来源一律算存在——它确实存在过，只是当前
 * 不可用。可用性由 `isCognitionSourceEnabled` 另行判断，两个问题不要混。
 */
export async function cognitionExistingSourceIds(
  userId: string,
  kind: CognitionCatalogKind,
  sourceIds: readonly string[],
): Promise<Set<string>> {
  const wanted = new Set(sourceIds.filter((id) => safeId(id)));
  const found = new Set<string>();
  if (!COGNITION_CATALOG_KINDS.includes(kind) || !wanted.size) return found;
  // Known identities are read exactly. A corrupt record holds only its own
  // source instead of failing an unrelated caller's account-wide decode.
  const lookup = await readExactSourceControls(userId, [...wanted].map((id) => ({ kind, id })));
  for (const row of lookup.values()) {
    if (row.control && wanted.has(row.control.sourceId)) found.add(row.control.sourceId);
  }
  // 控制记录已经答完的就不必再枚举了——这是"尽早返回"的第一档。
  if (found.size === wanted.size) return found;
  const remaining = [...wanted].filter((id) => !found.has(id));
  try {
    // **一个 kind 只枚举一次**，把这一批 id 一起判掉。逐条调用会让一次
    // candidate update 新增 N 条同类引用时全量扫 N 遍。
    const items = await discoverSelectedSources(userId, kind, { limit: Number.MAX_SAFE_INTEGER });
    for (const item of items) {
      if (!remaining.includes(item.id)) continue;
      // The frozen parent-availability rule: a message/attachment inside a
      // stopped conversation is not offered as an existing usable source.
      if (item.locator && await parentUnavailable(userId, item)) continue;
      found.add(item.id);
      if (found.size === wanted.size) break;   // 这一批都齐了，不必扫完
    }
  } catch {
    // 来源不可读时不要武断说"不存在"——那会把一次读故障变成一条永久拒绝。
    // 调用方按"无法确认"处理（当前是放行已有引用、拒绝新增）。
  }
  return found;
}

/** Read current metadata for attached sources. Unlike existence checks, an old
 * control entry cannot stand in for a removed source. No source body is returned. */
export async function readCognitionSourceBaselines(userId: string, refs: readonly CognitionSourceRef[], options?: { readOnlyConversations?: boolean }): Promise<Map<string, string>> {
  const wanted = new Set(refs.filter(ref => ref.taxonomyVersion === 2 && !ref.degraded).map(cognitionSourceRefKey));
  const result = new Map<string, string>();
  if (!wanted.size) return result;
  // Exact identity reads only: the caller holds the real refs, so no unrelated
  // control may decide this baseline set. A corrupt related record holds that
  // source (no baseline) rather than silently treating it as legacy.
  const lookup = await readExactSourceControls(userId, refs
    .filter(ref => ref.taxonomyVersion === 2 && !ref.degraded)
    .map(ref => ({ kind: ref.kind as CognitionCatalogKind, id: ref.id })));
  const disabled = new Set<string>();
  for (const [key, row] of lookup) {
    if (row.held || (row.control && row.control.availability !== 'active')) disabled.add(key);
  }
  const disabledConversationIds = new Set<string>();
  const parentKeys = new Map<string, { kind: CognitionCatalogKind; id: string }>();
  for (const ref of refs) {
    if (ref.taxonomyVersion !== 2 || ref.degraded) continue;
    const parent = ref.locator?.conversationId || (ref.kind === 'conversation' ? ref.id : undefined);
    if (parent && safeId(parent)) parentKeys.set(parent, conversationControlKey(parent));
  }
  const parents = await readExactSourceControls(userId, [...parentKeys.values()]);
  for (const [parentId, key] of parentKeys) {
    if (unavailable(parents.get(cognitionSourceRefKey(key)))) disabledConversationIds.add(parentId);
  }
  // Session references have a canonical metadata read. Do not enumerate other
  // conversations or load their message bodies to resolve attached sessions.
  const sessions = refs.filter(ref => ref.taxonomyVersion === 2 && ref.kind === 'conversation' && ref.subtype === 'session');
  for (const ref of sessions) {
    const key = cognitionSourceRefKey(ref);
    if (!wanted.has(key) || disabled.has(key)) continue;
    const row = await chats.getConversation(userId, ref.id);
    if (row && !row.deleted_at) result.set(key, JSON.stringify({ sourceVersion: row.updated_at, subtype: 'session', scope: 'conversation' }));
  }
  for (const ref of refs.filter(ref => ref.locator)) {
    const read = await readLocatedSource(userId, ref);
    if (read.state === 'available') {
      const { range: _range, ...locator } = ref.locator!;
      result.set(cognitionSourceRefKey(ref), JSON.stringify({ sourceVersion: read.sourceVersion, locator }));
    }
  }
  const kinds = [...new Set(refs.filter(ref => ref.taxonomyVersion === 2 && !ref.locator && !(ref.kind === 'conversation' && ref.subtype === 'session'))
    .map(ref => ref.kind as CognitionCatalogKind))];
  for (const kind of kinds) {
    if (!COGNITION_CATALOG_KINDS.includes(kind)) continue;
    const items = await discoverSelectedSources(userId, kind, { limit: Number.MAX_SAFE_INTEGER, disabledConversationIds,
      readOnlyConversations: options?.readOnlyConversations });
    for (const item of items) {
      const key = cognitionSourceRefKey(item);
      if (!wanted.has(key) || result.has(key) || refs.some(ref => cognitionSourceRefKey(ref) === key && ref.locator) || disabled.has(key)) continue;
      // A legacy ref cannot reveal its parent until discovery resolves its
      // locator. Check that real parent before offering a usable baseline.
      if (item.locator && await parentUnavailable(userId, item)) continue;
      result.set(key, JSON.stringify({ sourceVersion: item.sourceVersion, subtype: item.subtype, scope: item.scope }));
    }
  }
  return result;
}

/** 单条形态。内部走同一条批量实现，不另写一份判据。 */
export async function cognitionSourceExists(
  userId: string,
  kind: CognitionCatalogKind,
  sourceId: string,
): Promise<boolean> {
  return (await cognitionExistingSourceIds(userId, kind, [sourceId])).has(sourceId);
}

async function resolveCognitionSource(
  userId: string,
  kind: CognitionCatalogKind,
  sourceId: string,
): Promise<CognitionSourceRef & { kind: CognitionCatalogKind }> {
  if (!COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) throw new Error('invalid cognition source');
  const controls = await listCognitionSourceControls(userId);
  const disabledConversationIds = new Set(controls
    .filter((control) => control.kind === 'conversation' && control.availability !== 'active')
    .map((control) => control.sourceId));
  const items = await discoverSelectedSources(userId, kind, { limit: 100, disabledConversationIds });
  const discoveredSource = items.find((item) => item.id === sourceId);
  if (discoveredSource) return discoveredSource;
  const control = controls.find((item) => item.kind === kind && item.sourceId === sourceId);
  if (control) return controlSourceRef(control);
  throw new Error('cognition source not found');
}

export async function pauseCognitionSource(userId: string, kind: CognitionCatalogKind, sourceId: string): Promise<CognitionSourceControlRecord> {
  return pauseSourceControl(userId, await resolveCognitionSource(userId, kind, sourceId));
}

export async function resumeCognitionSource(userId: string, kind: CognitionCatalogKind, sourceId: string): Promise<CognitionSourceControlRecord> {
  return resumeSourceControl(userId, await resolveCognitionSource(userId, kind, sourceId));
}

export async function reconnectCognitionSource(userId: string, kind: CognitionCatalogKind, sourceId: string): Promise<CognitionSourceControlRecord> {
  return reconnectSourceControl(userId, await resolveCognitionSource(userId, kind, sourceId));
}

export async function removeCognitionSource(
  userId: string,
  kind: CognitionCatalogKind,
  sourceId: string,
  revokeAssets: boolean,
): Promise<RemoveCognitionSourceResult> {
  return removeSourceControl(userId, await resolveCognitionSource(userId, kind, sourceId), revokeAssets);
}

/**
 * Write a source tombstone from a durable reference when the backing object
 * has already been deleted. The catalog resolver intentionally only discovers
 * live objects, so deletion workflows must use this narrow path after a
 * successful delete rather than guessing from a now-missing source.
 */
export async function removeCognitionSourceRef(
  userId: string,
  source: CognitionSourceInput,
  revokeAssets: boolean,
): Promise<RemoveCognitionSourceResult> {
  return removeSourceControl(userId, sourceRef(source), revokeAssets);
}

export async function previewCognitionSourceRemoval(
  userId: string,
  kind: CognitionCatalogKind,
  sourceId: string,
): Promise<CognitionSourceRemovalImpact> {
  return previewSourceRemoval(userId, await resolveCognitionSource(userId, kind, sourceId));
}

export async function retryCognitionSource(userId: string, kind: CognitionCatalogKind, sourceId: string): Promise<CognitionSourceControlRecord> {
  const source = await resolveCognitionSource(userId, kind, sourceId);
  if (source.kind !== 'artifact_file' || source.subtype !== 'context_file') {
    throw new Error('cognition source retry is not supported');
  }
  try {
    const node = (await contextFilesForUser(userId)).find((file) => cognitionContextFileSourceId(file.path) === source.id);
    if (!node) throw new Error('source_missing');
    const indexer = await import('../kb_indexer');
    indexer.enqueue(userId, node.path, 'upsert', { reason: 'manual' });
    return await clearCognitionSourceFailure(userId, source);
  } catch {
    await markCognitionSourceFailure(userId, source, 'source_retry_failed');
    throw new Error('cognition source retry failed');
  }
}
