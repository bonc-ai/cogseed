import { isDeepStrictEqual } from 'node:util';
import { isPublicServiceAgentId } from './service-identity';
/**
 * P3394 Transactional Outbox（指南 §12 第 8 步）——出站信封先落盘再发送，
 * Unbound callers replay after restart (at-least-once, memory-only peer dedupe).
 * Bound host executions never auto-replay; unknown wire outcomes require reconciliation.
 *
 * 状态机：submitted（已落盘未送达）→ sent（已送达等回复）→ completed
 * （收到回复）| failed（投递失败）。重放集 = submitted + sent（sent 但回复
 * 丢失时重发，对端按 idempotency_key 幂等）。
 *
 * 存储为追加式 JSONL（事件溯源）：每条状态变化追加一行，读取时按
 * message_id 折叠出最新状态——简单、原子、可恢复。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { sanitizeLogTextForUpload } from '../../util/log-sanitize';
import { p3394StateFile } from './runtime-paths';
import { redactP3394Secrets } from './secrets';
import { validPeerReplyParts } from './peer-output-parts';
import { validateP3394Envelope, type P3394Envelope } from './envelope';
import { backgroundJobId, parseBackgroundPhase } from './background-jobs';

const log = createLogger('p3394-bridge:outbound-outbox');

/** Append with a private 0600 file (outbox snapshots carry the bridge
 *  token in extensions.reply_token — it must not be world-readable).
 *  openSync mode applies on create; chmodSync reasserts it on existing.
 *  P1-4: fail-closed — a swallowed write here would silently drop the
 *  at-least-once record that must be replayed after a crash. Any write error
 *  propagates to the caller so the omission cannot go unnoticed. */
function appendSecure(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
  // chmod is defense-in-depth on the 0600 guarantee, not the write itself —
  // a chmod failure alone must not fail the append.
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

function serviceWire(envelope: P3394Envelope): boolean {
  return isPublicServiceAgentId(envelope?.sender?.agent_id) || !!envelope?.recipients?.some(r => isPublicServiceAgentId(r.agent_id));
}

export type P3394OutboxStatus = 'submitted' | 'sent' | 'completed' | 'failed' | 'isolated' | 'uncertain' | 'cancelled';

/** Trusted host input only. Never copied into UMF extensions/model metadata.
 * turnId/executionId identify ONE attempt; run/root/task/workflow correlate it.
 * Remote ids are stored with the exact envelope, never accepted as authority. */
/** Captured at execute(input, ctx), before any await. SDK numeric turnId and
 * parent UI turn/message/task identities are independent from the child/wire.
 * A direct nonpersistent caller can retain only the invocation it actually has.
 * Declared persistent identity requires the complete original UI association. */
export interface P3394ParentInvocationBinding {
  readonly toolUseId: string;
  readonly toolName: 'dispatch_to' | 'hand_off_to';
  readonly sessionId?: string;
  readonly turnId?: number;
  readonly uiTurnId?: string;
  readonly sourceMessageId?: string;
  readonly actorId?: string;
  readonly runId?: string;
  readonly rootTaskId?: string;
  readonly observedTaskId?: string;
}

function identityString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && value.length <= 512 && !/[\x00-\x1f]/.test(value);
}

export function validateParentInvocationBinding(value: unknown): value is P3394ParentInvocationBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const parent = value as Record<string, unknown>;
  const allowed = ['toolUseId', 'toolName', 'sessionId', 'turnId', 'uiTurnId', 'sourceMessageId', 'actorId', 'runId', 'rootTaskId', 'observedTaskId'];
  if (Object.keys(parent).some(key => !allowed.includes(key)) || !identityString(parent.toolUseId)
    || !['dispatch_to', 'hand_off_to'].includes(String(parent.toolName))) return false;
  if (!Object.entries(parent).every(([key, v]) => key === 'turnId'
    ? Number.isSafeInteger(v) && Number(v) > 0 : identityString(v))) return false;
  if (parent.sessionId !== undefined && (!identityString(parent.sessionId)
    || /[\\/]/.test(parent.sessionId) || !Number.isSafeInteger(parent.turnId)
    || !['uiTurnId', 'sourceMessageId', 'actorId'].every(key => identityString(parent[key])))) return false;
  return true;
}

export interface P3394HostExecutionBinding {
  uid: string;
  cid: string;
  actorId: string;
  turnId: string;
  executionId: string;
  runId?: string;
  rootTaskId?: string;
  observedTaskId?: string;
  workflowStepId?: string;
  /** Actual persisted workflow run + latest attempt after authoritative start. */
  workflowRunId?: string;
  workflowAttempt?: number;
  parentInvocation?: P3394ParentInvocationBinding;
  sourceMessageId?: string;
  fromActorId?: string;
  nested?: boolean;
  outputDelivery?: 'final' | 'process';
}

export function validateHostExecutionBinding(value: unknown): value is P3394HostExecutionBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  const required = ['uid', 'cid', 'actorId', 'turnId', 'executionId'];
  const allowed = [...required, 'runId', 'rootTaskId', 'observedTaskId', 'workflowStepId', 'workflowRunId', 'workflowAttempt', 'parentInvocation', 'sourceMessageId', 'fromActorId', 'nested', 'outputDelivery'];
  if (Object.keys(binding).some(key => !allowed.includes(key))) return false;
  if (required.some(key => !(key in binding))) return false;
  if (!Object.entries(binding).every(([key, v]) => key === 'nested' ? typeof v === 'boolean'
    : key === 'outputDelivery' ? v === 'final' || v === 'process'
    : key === 'parentInvocation' ? validateParentInvocationBinding(v)
    : key === 'workflowAttempt' ? Number.isSafeInteger(v) && Number(v) > 0
    : binding.parentInvocation !== undefined || key === 'workflowRunId' ? identityString(v)
    // Preserve the frozen F3a legacy string contract when new identity is absent.
    : typeof v === 'string' && v.trim().length > 0 && v.length <= 512 && !/[\x00-\x1f]/.test(v))) return false;
  if (binding.workflowAttempt !== undefined && (!binding.workflowStepId || !binding.workflowRunId)) return false;
  if (binding.workflowRunId !== undefined && !binding.workflowStepId) return false;
  const parent = binding.parentInvocation as P3394ParentInvocationBinding | undefined;
  if (parent && (['runId', 'rootTaskId'] as const).some(key => parent[key] !== undefined && binding[key] !== parent[key])) return false;
  return typeof binding.uid === 'string' && !/[\\/]/.test(binding.uid) && binding.uid !== '.' && binding.uid !== '..';
}

/** Original local destination for a workspace-scoped call without a native task binding. */
export interface P3394ReplyConversation { uid: string; cid: string }
function isReplyConversation(value: unknown): value is P3394ReplyConversation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 2 && [row.uid, row.cid].every(id =>
    identityString(id) && !/[\\/]/.test(id) && id !== '.' && id !== '..');
}

/** One-way delegated request ownership, distinct from a Runtime executor turn.
 * Retained locally for reconciliation; never automatically replayed. */
export interface P3394DelegationDeliveryBinding { uid: string; cid: string; actorId: string; parentTaskId: string }
export function validateDelegationDeliveryBinding(value: unknown): value is P3394DelegationDeliveryBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 4 && ['uid', 'cid', 'actorId', 'parentTaskId'].every(key => identityString(row[key]))
    && !/[\\/]/.test(String(row.uid)) && row.uid !== '.' && row.uid !== '..';
}

/** Native task/source/call ownership for signed services, without inventing
 * a Runtime execution id for observed group-chat tasks. Local-only evidence. */
export interface P3394ServiceExecutionBinding {
  version: 1; uid: string; cid: string; actorId: string; nativeTaskId: string;
  requestId: string; sourceMessageId: string; turnId: string; callId: string;
  grantId: string; scopeDigest: string; direction: 'request' | 'response'; rootTaskId?: string;
}
export function validateServiceExecutionBinding(value: unknown): value is P3394ServiceExecutionBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = ['uid','cid','actorId','nativeTaskId','requestId','sourceMessageId','turnId','callId','grantId','scopeDigest'];
  return row.version === 1 && keys.every(key => identityString(row[key]))
    && Object.keys(row).every(key => ['version','direction','rootTaskId',...keys].includes(key))
    && (row.direction === 'request' || row.direction === 'response')
    && /^[a-f0-9]{64}$/.test(String(row.scopeDigest))
    && (row.rootTaskId === undefined || identityString(row.rootTaskId))
    && !/[\\/]/.test(String(row.uid)) && row.uid !== '.' && row.uid !== '..';
}

function serviceBindingMatchesWire(binding: P3394ServiceExecutionBinding, envelope: P3394Envelope): boolean {
  if (!validateServiceExecutionBinding(binding) || !serviceWire(envelope) || !envelope.task_id) return false;
  if (binding.direction === 'request') return envelope.kind === 'task' && envelope.performative === 'request' && !envelope.reply_to
    && !envelope.extensions?.service_result && envelope.extensions?.service_grant_id === binding.grantId
    && envelope.extensions?.service_scope_digest === binding.scopeDigest;
  const result = envelope.extensions?.service_result as { status?: unknown; grant_id?: unknown; scope_digest?: unknown } | undefined;
  return envelope.kind === 'message' && !!envelope.reply_to && !!result
    && (result.status === 'completed' && ['inform', 'response'].includes(envelope.performative)
      || result.status === 'failed' && envelope.performative === 'error')
    && result.grant_id === binding.grantId && result.scope_digest === binding.scopeDigest;
}

export interface P3394OutboxRecord {
  message_id: string;
  session_id: string;
  peer: string;
  envelope: P3394Envelope;
  status: P3394OutboxStatus;
  created_at: string;
  updated_at: string;
  error?: string;
  hostBinding?: P3394HostExecutionBinding;
  replyConversation?: P3394ReplyConversation;
  delegationBinding?: P3394DelegationDeliveryBinding;
  serviceBinding?: P3394ServiceExecutionBinding;
  /** Present only on the host-generated cancellation snapshot. */
  cancelFor?: string;
  /** LOCAL live-waiter match, persisted before resolving the bound call. */
  foreground?: P3394ForegroundTerminal;
  serviceTerminal?: P3394ForegroundTerminal;
}

export interface P3394ForegroundTerminal { version: 1; envelope: P3394Envelope; text: string }

interface P3394OutboxEvent {
  at: string;
  message_id: string;
  status: P3394OutboxStatus;
  error?: string;
  foreground?: P3394ForegroundTerminal;
  serviceTerminal?: P3394ForegroundTerminal;
}

export function outboxFilePath(): string {
  return p3394StateFile('p3394-outbox.jsonl');
}

/** L-01：outbox 是追加式事件溯源，长运行后无限增长。超过此阈值时折叠
 *  为"仅 active（submitted/sent）重放集"，丢弃已 terminal 的历史记录。
 *  outbox 是运行机制而非审计归档，重放集完整保留即不破坏 at-least-once。 */
const OUTBOX_COMPACT_BYTES = 5 * 1024 * 1024;
let outboxCompactCounter = 0;

/**
 * 折叠给定 outbox 文件为「仅 active（submitted/sent）重放集」，并做原子
 * 替换：先写同目录唯一临时文件（同文件系统），完整写出成功后 rename 覆盖。
 *
 * P1-4：旧的实现直接 `writeFileSync(file, …)` 覆盖原文件——非原子，进程在
 * 写入中途崩溃会截断整个 outbox（丢失所有未折叠的重放记录）。rename 在
 * POSIX 上原子：要么得到完整新文件、要么原文件原样保留，绝不截断。
 * 替换失败时抛出，由调用方决定（maybeCompactOutbox → warn 并继续追加写入）。
 */
export function compactOutboxFile(file: string): { before: number; after: number } {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const envelopes = new Map<string, { peer: string; envelope: P3394Envelope; at: string; hostBinding?: unknown; replyConversation?: unknown; delegationBinding?: unknown; serviceBinding?: unknown; cancelFor?: string }>();
  const statuses = new Map<string, P3394OutboxEvent>();
  // Background-result rows are a parallel, job_id-keyed ledger. They have no
  // envelope snapshot and no terminal compaction state we can fold to, so they
  // must be carried over verbatim — dropping them would re-deliver a finished
  // background job after the next compaction.
  const backgroundResults: string[] = [];
  let terminalConflict: unknown;
  for (const line of lines) {
    try {
      const event = JSON.parse(line) as P3394OutboxEvent & { kind?: string; peer?: string; envelope?: P3394Envelope; hostBinding?: unknown; replyConversation?: unknown; delegationBinding?: unknown; serviceBinding?: unknown; cancelFor?: string };
      if (event.kind === 'background_result') {
        backgroundResults.push(line);
      } else if (event.kind === 'envelope' && event.message_id && event.envelope) {
        envelopes.set(event.message_id, { peer: event.peer || '', envelope: event.envelope, at: event.at, ...(event.hostBinding !== undefined ? { hostBinding: event.hostBinding } : {}), ...(event.replyConversation !== undefined ? { replyConversation: event.replyConversation } : {}), ...(event.delegationBinding !== undefined ? { delegationBinding: event.delegationBinding } : {}), ...(event.serviceBinding !== undefined ? { serviceBinding: event.serviceBinding } : {}), ...(event.cancelFor ? { cancelFor: event.cancelFor } : {}) });
      } else if (event.message_id && event.status) {
        statuses.set(event.message_id, mergeOutboxStatus(statuses.get(event.message_id), { at: event.at, message_id: event.message_id, status: event.status, ...(event.error ? { error: event.error } : {}), ...(event.foreground !== undefined ? { foreground: event.foreground } : {}), ...(event.serviceTerminal !== undefined ? { serviceTerminal: event.serviceTerminal } : {}) }));
      }
    } catch (error) { if ((error as Error)?.message === 'p3394_service_terminal_conflict') terminalConflict = error; }
  }
  if (terminalConflict) throw terminalConflict;
  const keep: string[] = [...backgroundResults];
  for (const [messageId, snapshot] of envelopes) {
    const status = statuses.get(messageId)?.status;
    // `isolated` keeps its envelope on purpose: it is out of the replay set but
    // must stay recoverable (never drop a record because delivery failed).
    if (snapshot.hostBinding !== undefined || snapshot.replyConversation !== undefined || snapshot.delegationBinding !== undefined || snapshot.serviceBinding !== undefined || snapshot.cancelFor || serviceWire(snapshot.envelope) || !status || status === 'submitted' || status === 'sent' || status === 'isolated') {
      keep.push(JSON.stringify({ message_id: messageId, kind: 'envelope', ...snapshot }));
      if (status) keep.push(JSON.stringify(statuses.get(messageId)));
    }
  }
  // 唯一 tmp 名：避免并发 compact / 其它写者撞同一个 .tmp 文件。
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.compact.tmp`;
  try {
    fs.writeFileSync(tmp, keep.join('\n') + '\n', { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
  } catch (error) {
    // 临时文件写出/rename 失败：清理残留 tmp，原文件保持原样（原子性保证）。
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return { before: lines.length, after: keep.length };
}

function maybeCompactOutbox(): void {
  // 概率摊薄 stat 成本，但仍保证最终触发。
  outboxCompactCounter = (outboxCompactCounter + 1) % 256;
  if (outboxCompactCounter !== 0) return;
  const file = outboxFilePath();
  try { if (fs.statSync(file).size < OUTBOX_COMPACT_BYTES) return; } catch { return; }
  try {
    const outcome = compactOutboxFile(file);
    log.info('P3394 outbox compacted', { before: outcome.before, after: outcome.after });
  } catch (error) {
    // compact 失败不阻塞追加写入继续（原子替换已保证原文件未被破坏）。
    log.warn('P3394 outbox compact failed (append-only continues)', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Transport ACK/status events cannot erase an already verified result. */
function mergeOutboxStatus(previous: P3394OutboxEvent | undefined, next: P3394OutboxEvent): P3394OutboxEvent {
  if (previous?.serviceTerminal !== undefined && next.serviceTerminal !== undefined
    && !isDeepStrictEqual(previous.serviceTerminal,next.serviceTerminal)) throw new Error('p3394_service_terminal_conflict');
  return {...next,...(next.serviceTerminal === undefined && previous?.serviceTerminal !== undefined ? {serviceTerminal:previous.serviceTerminal} : {})};
}

function appendEvent(event: P3394OutboxEvent): void {
  appendSecure(outboxFilePath(), redactP3394Secrets(JSON.stringify(event)) + '\n');
  maybeCompactOutbox();
}

/** 落盘提交：submitted 事件 + 信封快照（同一文件内嵌信封，便于重放）。
 *  依赖 0600 文件权限保护 token 扩展字段；追加一行正则兜底防 token 串进
 *  事件字段。 */
export function outboxRecordSubmitted(envelope: P3394Envelope, peer: string, hostBinding?: P3394HostExecutionBinding, cancelFor?: string, delegationBinding?: P3394DelegationDeliveryBinding, serviceBinding?: P3394ServiceExecutionBinding, replyConversation?: P3394ReplyConversation): void {
  if (replyConversation !== undefined && (!isReplyConversation(replyConversation) || hostBinding || cancelFor || delegationBinding || serviceBinding
    || !envelope.task_id || envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== peer)) throw new Error('p3394_reply_conversation_invalid');
  if (hostBinding !== undefined && (!validateHostExecutionBinding(hostBinding) || !envelope.task_id
    || envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== peer)) throw new Error('p3394_host_binding_invalid');
  if (delegationBinding !== undefined && (!validateDelegationDeliveryBinding(delegationBinding) || hostBinding || cancelFor
    || !envelope.task_id || envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== peer)) throw new Error('p3394_delegation_binding_invalid');
  if (serviceBinding !== undefined && !serviceBindingMatchesWire(serviceBinding, envelope))
    throw new Error('p3394_service_binding_invalid');
  const now = new Date().toISOString();
  appendEvent({ at: now, message_id: envelope.message_id, status: 'submitted' });
  // 信封快照只随 submitted 事件存储一次（信封不可变）。
  appendSecure(outboxFilePath(), JSON.stringify({ at: now, message_id: envelope.message_id, kind: 'envelope', peer, envelope, ...(hostBinding ? { hostBinding } : {}), ...(replyConversation ? { replyConversation } : {}), ...(delegationBinding ? { delegationBinding } : {}), ...(serviceBinding ? { serviceBinding } : {}), ...(cancelFor ? { cancelFor } : {}) }) + '\n');
}

/** Write-ahead barrier BEFORE invoking channel.send. A crash from this point
 * cannot prove non-execution, even when no delivery receipt reached the host. */
export function outboxMarkUncertain(messageId: string): void {
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'uncertain' });
}

export function outboxMarkCancelled(messageId: string, preSend = false): void {
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'cancelled',
    ...(preSend ? { error: 'p3394_aborted_before_send' } : {}) });
}

export function outboxMarkSent(messageId: string): void {
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'sent' });
}

export function outboxMarkCompleted(messageId: string): void {
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'completed' });
}

export function outboxMarkFailed(messageId: string, error: string): void {
  // 错误串可能携带 Bearer/key=value 等位置化 secret，落盘前统一脱敏。
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'failed', error: sanitizeLogTextForUpload(String(error)).slice(0, 300) });
}

/** 隔离：信封永久留在文件里（压缩保留），但移出重放集。用于**配置级**
 *  不可达（peer 未注册 / 无 endpoint）——重放再多次也不会成功，隔离后仍可
 *  人工/后续重新入队，不做删除。 */
export function outboxMarkIsolated(messageId: string, error: string): void {
  appendEvent({ at: new Date().toISOString(), message_id: messageId, status: 'isolated', error: sanitizeLogTextForUpload(String(error)).slice(0, 300) });
}

/** 记录一次配置级重放失败并返回累计次数（追加式，不改写历史事件）。 */
export function outboxRecordReplayFailure(messageId: string, error: string): number {
  const file = outboxFilePath();
  appendSecure(file, redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), message_id: messageId, kind: 'replay_failure',
    error: sanitizeLogTextForUpload(String(error)).slice(0, 300),
  })) + '\n');
  let count = 0;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { message_id?: string; kind?: string };
      if (event.message_id !== messageId) continue;
      // A requeue is a fresh start: failures before it must not count again,
      // otherwise an operator-requeued record would re-isolate on the next boot.
      if (event.kind === 'requeued') count = 0;
      else if (event.kind === 'replay_failure') count += 1;
    }
  } catch { /* unreadable file → keep the conservative retry behavior */ }
  return count;
}

/** 解除隔离：把记录放回重放集，并**重置失败计数**（requeue 之后重新计时）。
 *  隔离是可逆的运维动作，不需要手改 JSONL；信封本身一直在文件里。 */
export function outboxRequeueIsolated(messageId: string): boolean {
  const current = outboxListForReplay();
  if (current.some((record) => record.message_id === messageId)) return false; // 已在重放集
  const file = outboxFilePath();
  if (!fs.existsSync(file)) return false;
  let isolated = false;
  let hasEnvelope = false;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { message_id?: string; status?: string; kind?: string };
      if (event.message_id !== messageId) continue;
      if (event.kind === 'envelope') hasEnvelope = true;
      if (event.status === 'isolated') isolated = true;
    }
  } catch { return false; }
  // 只对真正被隔离、且信封还在的记录生效。
  if (!isolated || !hasEnvelope) return false;
  const at = new Date().toISOString();
  appendSecure(file, JSON.stringify({ at, message_id: messageId, kind: 'requeued' }) + '\n');
  appendEvent({ at, message_id: messageId, status: 'submitted' });
  log.info('P3394 outbox record requeued', { message_id: messageId });
  return true;
}

/** 重放失败后的动作。只有**配置级**不可达才可能隔离；阈值 1 = 首次即隔离，
 *  更大的阈值让"网关晚启动"这类情况有缓冲。瞬时错误永远重试。 */
export function outboxReplayDecision(error: string, attempts: number, isolateAfterAttempts: number): 'retry' | 'isolate' {
  const configLevel = error === 'p3394_peer_not_registered' || error === 'p3394_peer_has_no_endpoint';
  return configLevel && attempts >= Math.max(1, Math.floor(isolateAfterAttempts)) ? 'isolate' : 'retry';
}

// ── background_result（决策 2 · 两段式第二段）─────────────────────────────
//
// Phase 2 is not a request/response envelope: it is a terminal notification
// keyed by `job_id`, delivered to the initiator's conversation. It needs the
// same durability as an outbound envelope (a crash before delivery must not
// lose the result) but not the reply-waiter/replay-by-message_id machinery.
// These records share the immutable outbox JSONL and the same 0600/redaction
// discipline; `job_id` is the idempotency key.

export type P3394BackgroundResultStatus = 'submitted' | 'delivered' | 'failed' | 'isolated';

export interface P3394BackgroundResultEvent {
  at: string;
  kind: 'background_result';
  job_id: string;
  peer?: string;
  status: P3394BackgroundResultStatus;
  error?: string;
  /** A requeue resets the failure budget (operator-requeued isolated result). */
  requeued?: boolean;
}

/** Latest recorded status for a background result, or null when never seen. */
export function outboxBackgroundResultStatus(jobId: string): P3394BackgroundResultStatus | null {
  const file = outboxFilePath();
  if (!fs.existsSync(file)) return null;
  let latest: P3394BackgroundResultStatus | null = null;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as Partial<P3394BackgroundResultEvent>;
      if (event.kind !== 'background_result' || event.job_id !== jobId || !event.status) continue;
      latest = event.status;
    }
  } catch { return latest; }
  return latest;
}

export function outboxBackgroundResultDelivered(jobId: string): boolean {
  return outboxBackgroundResultStatus(jobId) === 'delivered';
}

/** Mark a delivery attempt before the side effect. Returns false when the
 *  result is already terminal (delivered/isolated): the caller must not
 *  deliver it a second time. */
export function outboxRecordBackgroundResult(jobId: string, peer: string): boolean {
  const current = outboxBackgroundResultStatus(jobId);
  if (current === 'delivered' || current === 'isolated') return false;
  appendSecure(outboxFilePath(), redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), kind: 'background_result', job_id: jobId, peer, status: 'submitted',
  })) + '\n');
  maybeCompactOutbox();
  return true;
}

export function outboxMarkBackgroundResultDelivered(jobId: string): void {
  appendSecure(outboxFilePath(), redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), kind: 'background_result', job_id: jobId, status: 'delivered',
  })) + '\n');
  maybeCompactOutbox();
}

/** Record one failed delivery and return the attempts since the last requeue
 *  (same reset semantics as `outboxRecordReplayFailure`). */
export function outboxRecordBackgroundResultFailure(jobId: string, error: string): number {
  const file = outboxFilePath();
  appendSecure(file, redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), kind: 'background_result', job_id: jobId, status: 'failed',
    error: sanitizeLogTextForUpload(String(error)).slice(0, 300),
  })) + '\n');
  maybeCompactOutbox();
  let attempts = 0;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { kind?: string; job_id?: string; status?: string; requeued?: boolean };
      if (event.kind !== 'background_result' || event.job_id !== jobId) continue;
      // A requeue starts a fresh budget (mirrors outboxRecordReplayFailure);
      // ordinary `submitted` attempt markers must NOT reset it, otherwise a
      // result that fails on every boot would never reach isolation.
      if (event.requeued === true) attempts = 0;
      else if (event.status === 'failed') attempts += 1;
    }
  } catch { /* unreadable file → keep the conservative behavior */ }
  return attempts;
}

export function outboxMarkBackgroundResultIsolated(jobId: string, error: string): void {
  appendSecure(outboxFilePath(), redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), kind: 'background_result', job_id: jobId, status: 'isolated',
    error: sanitizeLogTextForUpload(String(error)).slice(0, 300),
  })) + '\n');
  maybeCompactOutbox();
}

/** Put an isolated background result back into the deliverable set. */
export function outboxRequeueBackgroundResult(jobId: string): boolean {
  if (outboxBackgroundResultStatus(jobId) !== 'isolated') return false;
  appendSecure(outboxFilePath(), redactP3394Secrets(JSON.stringify({
    at: new Date().toISOString(), kind: 'background_result', job_id: jobId, status: 'submitted', requeued: true,
  })) + '\n');
  maybeCompactOutbox();
  return true;
}

/** 重放集：submitted / sent 状态的记录（按 message_id 折叠最新状态），
 *  重启后桥据此把未确认的出站信封重发。 */
export function outboxListRecords(): P3394OutboxRecord[] {
  const file = outboxFilePath();
  if (!fs.existsSync(file)) return [];
  const envelopes = new Map<string, { peer: string; envelope: P3394Envelope; at: string; hostBinding?: unknown; replyConversation?: unknown; delegationBinding?: unknown; serviceBinding?: unknown; cancelFor?: string }>();
  const statuses = new Map<string, P3394OutboxEvent>();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as P3394OutboxEvent & { kind?: string; peer?: string; envelope?: P3394Envelope; hostBinding?: unknown; replyConversation?: unknown; delegationBinding?: unknown; serviceBinding?: unknown; cancelFor?: string };
      if (event.kind === 'envelope') {
        envelopes.set(event.message_id, { peer: event.peer || '', envelope: event.envelope as P3394Envelope, at: event.at, ...(event.hostBinding !== undefined ? { hostBinding: event.hostBinding } : {}), ...(event.replyConversation !== undefined ? { replyConversation: event.replyConversation } : {}), ...(event.delegationBinding !== undefined ? { delegationBinding: event.delegationBinding } : {}), ...(event.serviceBinding !== undefined ? { serviceBinding: event.serviceBinding } : {}), ...(event.cancelFor ? { cancelFor: event.cancelFor } : {}) });
        continue;
      }
      if (event.message_id && event.status) statuses.set(event.message_id, mergeOutboxStatus(statuses.get(event.message_id),event));
    }
  } catch (error) {
    log.warn('P3394 outbox read failed', { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  const out: P3394OutboxRecord[] = [];
  for (const [messageId, snapshot] of envelopes) {
    const status = statuses.get(messageId);
    // A present owner snapshot is evidence even when its status line is lost.
    // Never silently drop it and let a known result become legacy/unowned.
    if (snapshot.hostBinding !== undefined && !validateHostExecutionBinding(snapshot.hostBinding)) throw new Error('p3394_host_binding_invalid');
    if (snapshot.replyConversation !== undefined && !isReplyConversation(snapshot.replyConversation)) throw new Error('p3394_reply_conversation_invalid');
    if (snapshot.delegationBinding !== undefined && !validateDelegationDeliveryBinding(snapshot.delegationBinding)) throw new Error('p3394_delegation_binding_invalid');
    if (snapshot.serviceBinding !== undefined && !serviceBindingMatchesWire(snapshot.serviceBinding as P3394ServiceExecutionBinding, snapshot.envelope)) throw new Error('p3394_service_binding_invalid');
    if (!status) {
      if (snapshot.hostBinding !== undefined || snapshot.replyConversation !== undefined || snapshot.delegationBinding !== undefined || snapshot.serviceBinding !== undefined || serviceWire(snapshot.envelope)) throw new Error('p3394_binding_status_incomplete');
      continue;
    }
    out.push({
      message_id: messageId,
      session_id: snapshot.envelope.session_id,
      peer: snapshot.peer,
      envelope: snapshot.envelope,
      status: status.status,
      created_at: snapshot.at,
      updated_at: status.at,
      ...(status.error ? { error: status.error } : {}),
      ...(status.foreground !== undefined ? { foreground: checkedForeground(status.foreground,snapshot.envelope,snapshot.peer,snapshot.hostBinding) } : {}),
      ...(status.serviceTerminal !== undefined ? { serviceTerminal: checkedServiceTerminal(status.serviceTerminal,snapshot.envelope,snapshot.peer,snapshot.serviceBinding) } : {}),
      ...(snapshot.hostBinding ? { hostBinding: snapshot.hostBinding as P3394HostExecutionBinding } : {}),
      ...(snapshot.replyConversation ? { replyConversation: snapshot.replyConversation as P3394ReplyConversation } : {}),
      ...(snapshot.delegationBinding ? { delegationBinding: snapshot.delegationBinding as P3394DelegationDeliveryBinding } : {}),
      ...(snapshot.serviceBinding ? { serviceBinding: snapshot.serviceBinding as P3394ServiceExecutionBinding } : {}),
      ...(snapshot.cancelFor ? { cancelFor: snapshot.cancelFor } : {}),
    });
  }
  return out;
}

/** Unbound legacy callers keep their replay policy. Bound turns require manual
 * reconciliation: the gateway dedupe cache is memory-only, NOT exactly-once. */
export function outboxListForReplay(): P3394OutboxRecord[] {
  try {
    return outboxListRecords().filter(record => !record.hostBinding && !record.replyConversation && !record.delegationBinding && !record.serviceBinding && !record.cancelFor && !serviceWire(record.envelope)
      && (record.status === 'submitted' || record.status === 'sent'));
  } catch { return []; } // Corrupt/present-but-invalid bindings quarantine the ledger; never generic replay.
}

/** Restart lookup seam for F3b. Only the local caller supplies the account and
 * attempt; no remote metadata participates in authorization. */
export function outboxFindHostExecution(binding: P3394HostExecutionBinding): P3394OutboxRecord | undefined {
  if (!validateHostExecutionBinding(binding)) throw new Error('p3394_host_binding_invalid');
  const records = outboxListRecords().filter(record => {
    const b = record.hostBinding;
    return b && ['uid', 'cid', 'actorId', 'turnId', 'executionId'].every(key =>
      b[key as keyof P3394HostExecutionBinding] === binding[key as keyof P3394HostExecutionBinding]);
  });
  if (records.length > 1) throw new Error('p3394_host_binding_conflict');
  const record = records[0];
  if (record && !isDeepStrictEqual(record.hostBinding, binding)) {
    throw new Error('p3394_host_binding_conflict');
  }
  return record;
}

/** Exact origin lookup for background delivery. The outbox is variant-wide:
 * inspect LOCAL account binding BEFORE any missing-job legacy adoption. Unlike
 * replay's whole-ledger validation, unrelated invalid bindings confer neither
 * authority nor a legacy downgrade. Unparseable JSON remains a read barrier.
 * expectedMessageId comes only from the per-user bound job, never remote proof.
 */
export function outboxFindBackgroundOrigin(envelope: P3394Envelope, expectedMessageId?: string): P3394OutboxRecord | undefined {
  const file = outboxFilePath();
  if (!fs.existsSync(file)) return undefined;
  let snapshot: { peer: string; envelope: P3394Envelope; hostBinding?: P3394HostExecutionBinding; replyConversation?: P3394ReplyConversation; at: string } | undefined;
  const statuses = new Map<string, P3394OutboxEvent>();
  const messageId = expectedMessageId ?? envelope.reply_to;
  // Use the same canonical identity the Hub accepts (including trim/limits).
  // Persisted replay supplies a trusted message id, not a remote envelope.
  const claimedJobId = !expectedMessageId ? parseBackgroundPhase(envelope.extensions?.background)?.job_id : undefined;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.kind !== 'envelope') {
      if (event.message_id && event.status) statuses.set(event.message_id, event);
      continue;
    }
    const delegationDeclared = Object.prototype.hasOwnProperty.call(event, 'delegationBinding');
    const serviceDeclared = serviceWire(event.envelope) || Object.prototype.hasOwnProperty.call(event, 'serviceBinding');
    const hostDeclared = Object.prototype.hasOwnProperty.call(event, 'hostBinding');
    const conversationDeclared = Object.prototype.hasOwnProperty.call(event, 'replyConversation');
    const declared = hostDeclared || conversationDeclared || delegationDeclared || serviceDeclared;
    if (event.message_id !== messageId) {
      if (!expectedMessageId && declared) {
        const related = event.envelope?.session_id === envelope.session_id && event.envelope?.task_id === envelope.task_id;
        const originalTask = event.envelope?.task_id;
        const knownPeerTask = typeof event.peer === 'string' && !!event.peer
          && typeof originalTask === 'string' && !!originalTask;
        const samePeerTask = knownPeerTask && event.peer === envelope.sender.agent_id && originalTask === envelope.task_id;
        const sameJob = knownPeerTask && typeof claimedJobId === 'string'
          && claimedJobId === backgroundJobId(event.peer, originalTask);
        // Simultaneously changing reply_to and session cannot shed known bound
        // ownership. Peer/task and canonical job-id correlation only BLOCK
        // legacy downgrade; neither can select a snapshot or authorize delivery.
        if (related || samePeerTask || sameJob) throw new Error('p3394_background_origin_conflict');
      }
      continue;
    }
    // Delegations have their own original-account consumer. Even malformed
    // declared bindings may not fall through as an unowned legacy result.
    if (serviceDeclared) throw new Error('p3394_service_origin_requires_consumer');
    if (delegationDeclared) throw new Error('p3394_delegation_origin_requires_consumer');
    if (conversationDeclared && (hostDeclared || !isReplyConversation(event.replyConversation))) throw new Error('p3394_reply_conversation_invalid');
    if (hostDeclared && !validateHostExecutionBinding(event.hostBinding)) throw new Error('p3394_host_binding_invalid');
    const checked = validateP3394Envelope(event.envelope);
    if (!checked.ok || checked.envelope.message_id !== event.message_id || typeof event.peer !== 'string'
      || event.cancelFor || (declared && (!checked.envelope.task_id || checked.envelope.recipients.length !== 1
        || checked.envelope.recipients[0].agent_id !== event.peer))) throw new Error('p3394_background_origin_invalid');
    const next = { peer: event.peer, envelope: checked.envelope, ...(hostDeclared ? { hostBinding: event.hostBinding } : {}),
      ...(conversationDeclared ? { replyConversation: event.replyConversation } : {}), at: event.at };
    if (snapshot && (!isDeepStrictEqual(snapshot.envelope, next.envelope)
      || !isDeepStrictEqual(snapshot.hostBinding, next.hostBinding)
      || !isDeepStrictEqual(snapshot.replyConversation, next.replyConversation) || snapshot.peer !== next.peer)) throw new Error('p3394_background_origin_conflict');
    snapshot = next;
  }
  if (!snapshot) return undefined;
  const status = statuses.get(snapshot.envelope.message_id);
  if (!status) throw new Error('p3394_background_origin_incomplete');
  return { ...snapshot, message_id: snapshot.envelope.message_id, session_id: snapshot.envelope.session_id,
    status: status.status, created_at: snapshot.at, updated_at: status.at, ...(status.error ? { error: status.error } : {}),
    ...(status.foreground !== undefined ? { foreground: checkedForeground(status.foreground,snapshot.envelope,snapshot.peer,snapshot.hostBinding) } : {}) };
}

/** Strict durable decode. Absence never implies foreground terminality. Remote
 * extensions cannot manufacture this LOCAL status field. */
function checkedForeground(value: unknown, original: P3394Envelope, peer: string, binding: unknown): P3394ForegroundTerminal {
  const v=value as P3394ForegroundTerminal;
  if (!v || Object.keys(v).some(k=>!['version','envelope','text'].includes(k)) || v.version!==1
    || typeof v.text!=='string' || v.text!==v.envelope?.payload?.parts?.filter(p=>p.type==='text'&&typeof p.text==='string'&&p.text.trim()).map(p=>p.text).join('\n').trim() || !validateHostExecutionBinding(binding)
    || !validateP3394Envelope(v.envelope).ok || !foregroundReplyMatches(v.envelope,original,peer)) throw new Error('p3394_foreground_invalid');
  return v;
}
export function foregroundReplyMatches(reply: P3394Envelope, original: P3394Envelope, peer: string): boolean {
  return validateP3394Envelope(reply).ok && reply.kind==='message' && ['inform','response'].includes(reply.performative)
    && reply.sender.agent_id===peer && reply.session_id===original.session_id && reply.task_id===original.task_id
    && reply.reply_to===original.message_id && reply.recipients.length===1
    && reply.recipients[0].agent_id===original.sender.agent_id
    && !reply.extensions?.background && !reply.extensions?.stream && reply.payload.metadata?.stream_event===undefined
    && validPeerReplyParts(reply.payload.parts);
}
/** Verified service lane terminal contract. This is correlation, not signature
 * verification; app ingress verifies the peer before invoking the hub. */
export function serviceReplyMatches(reply: P3394Envelope, original: P3394Envelope, peer: string): boolean {
  const result = reply.extensions?.service_result as {status?:unknown;grant_id?:unknown;scope_digest?:unknown} | undefined;
  return !!result && (result.status === 'completed' || result.status === 'failed')
    && typeof original.extensions?.service_grant_id === 'string' && !!original.extensions.service_grant_id
    && typeof original.extensions.service_scope_digest === 'string' && /^[a-f0-9]{64}$/.test(original.extensions.service_scope_digest)
    && result.grant_id === original.extensions.service_grant_id && result.scope_digest === original.extensions.service_scope_digest
    && (result.status === 'failed') === (reply.performative === 'error')
    && ['inform','response','error'].includes(reply.performative)
    && reply.payload.parts.every(part => part.type === 'text')
    && foregroundReplyMatches(reply.performative === 'error' ? {...reply,performative:'response'} : reply,original,peer);
}
function checkedServiceTerminal(value: unknown, original: P3394Envelope, peer: string, binding: unknown): P3394ForegroundTerminal {
  const v = value as P3394ForegroundTerminal;
  if (!validateServiceExecutionBinding(binding) || binding.direction !== 'request' || !serviceBindingMatchesWire(binding,original)
    || !v || Object.keys(v).some(k=>!['version','envelope','text'].includes(k)) || v.version !== 1 || typeof v.text !== 'string'
    || !serviceReplyMatches(v.envelope,original,peer)
    || v.text !== v.envelope.payload.parts.map(part=>part.text).join('\n').trim()) throw new Error('p3394_service_terminal_invalid');
  return v;
}
/** A signature-authenticated exact receipt may arrive after the live waiter or
 * process ends. Retain original native ownership, never create another task. */
export function outboxRecordServiceTerminal(binding:P3394ServiceExecutionBinding,original:P3394Envelope,peer:string,reply:P3394Envelope):void {
  const current=outboxListRecords().find(row=>row.message_id===original.message_id);
  if (!current || current.peer!==peer || !isDeepStrictEqual(current.envelope,original) || !isDeepStrictEqual(current.serviceBinding,binding)
    || current.cancelFor || !['submitted','sent','uncertain','completed','cancelled'].includes(current.status)) throw new Error('p3394_service_terminal_origin');
  const terminal=checkedServiceTerminal({version:1,envelope:reply,text:reply.payload.parts.map(part=>part.text).join('\n').trim()},original,peer,binding);
  if (current.serviceTerminal) {
    if (!isDeepStrictEqual(current.serviceTerminal,terminal)) throw new Error('p3394_service_terminal_conflict');
    return;
  }
  appendSecure(outboxFilePath(),JSON.stringify({at:new Date().toISOString(),message_id:original.message_id,
    status:current.status==='cancelled'?'cancelled':'completed',serviceTerminal:terminal})+'\n');
  maybeCompactOutbox();
}

/** Called only after the Hub matched its actual owned live waiter. Exact
 * independent outbox association is checked again before the single append. */
export function outboxRecordForegroundTerminal(binding: P3394HostExecutionBinding, original: P3394Envelope, peer: string, reply: P3394Envelope, text: string): void {
  // Live waiter already owns its submitted snapshot. Locate that exact row,
  // without making unrelated ledger corruption kill a matched live reply.
  // Full replay/passive reads keep their existing whole-ledger quarantine.
  const lines=fs.readFileSync(outboxFilePath(),'utf8').split('\n').filter(Boolean);
  const snapshots=lines.flatMap(line=>{try {const v=JSON.parse(line);return v.kind==='envelope' && v.message_id===original.message_id?[v]:[];}catch{return [];}});
  // A known pre-send failure can submit the SAME immutable wire again. Every
  // historical snapshot must agree; count is neither identity nor authority.
  if (!snapshots.length || snapshots.some(snapshot=>!isDeepStrictEqual(snapshot.hostBinding,binding)
    || !isDeepStrictEqual(snapshot.envelope,original) || snapshot.peer!==peer
    || Object.prototype.hasOwnProperty.call(snapshot,'cancelFor'))) throw new Error('p3394_foreground_origin_conflict');
  const foreground=checkedForeground({version:1,envelope:reply,text},original,peer,binding);
  const event={at:new Date().toISOString(),message_id:original.message_id,status:'completed' as const,foreground};
  // Like submitted envelope snapshots: exact local identity cannot pass
  // through the diagnostic masker (which intentionally masks session_id).
  appendSecure(outboxFilePath(),JSON.stringify(event)+'\n');
  maybeCompactOutbox();
  const finals=fs.readFileSync(outboxFilePath(),'utf8').split('\n').flatMap(line=>{try{const row=JSON.parse(line);return row.message_id===original.message_id&&row.status?[row]:[];}catch{return [];}});
  if (!isDeepStrictEqual(finals.at(-1),event)) throw new Error('p3394_foreground_readback_conflict');
}
