/** Native service execution provenance, not a grant store. Each verified call
 * owns a separate guest conversation and immutable reference. Only the owning
 * authorization reader can grant scope; all request/model fields are data. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';
import { readJson, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { createReadInputProof } from '../../util/read-input-proof';
import { conversationLayout } from '../../util/project-layout';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { captureServiceExecutionGrant, SERVICE_EXECUTION_CAPABILITY, SERVICE_EXECUTION_TOOL_POLICY,
  type ServiceExecutionGrantReference } from '../p3394_bridge/service-execution-grants';
import { isPublicServiceAgentId, publicServiceAgentId, serviceDigest } from '../p3394_bridge/service-identity';
import { getConversation, createConversation, updateConversationAtomic, getMessages } from '../chats';
import { getAgentForChatDispatch } from '../agents';
import { readCogSeedTask, readCogSeedTaskByRequestIdStrict } from '../cogseed_backend/task-store';
import { readCogSeedSession } from '../cogseed_backend/session-store';
import { cogseedTaskFile, cogseedSessionFile } from '../cogseed_backend/paths';
import type { CogSeedTaskRecord } from '../cogseed_backend/types';
import type { CogSeedGroupChatProjectionInput } from '../cogseed_backend/group-chat-projection';

export type { ServiceExecutionGrantReference };
export interface ServiceExecutionCallIdentity {
  peerPublicAgentId: string; localPublicAgentId: string;
  protocolSessionId: string; protocolTaskId: string; protocolMessageId: string;
  idempotencyKey: string; semanticDigest: string;
  sourceMessageId: string; dispatchTurnId: string;
}
export interface ServiceExecutionAdmission {
  readonly reference: string; readonly conversationId: string; readonly targetBotId: string;
  readonly sourceActorId: string; readonly sourceMessageId: string;
  readonly dispatchTurnId: string; readonly requestId: string;
}
interface ExecutionContextRecord extends ServiceExecutionAdmission {
  version: 1; ownerId: string; grantReference: ServiceExecutionGrantReference;
  call: ServiceExecutionCallIdentity;
}
const admissions = new WeakMap<object, { uid: string; hostGuard: () => void }>();
type ServiceExecutionLease = { tuple: string; released: false; assertCurrent: () => void }
  | { tuple: string; released: true };
const executionLeases = new Map<string, ServiceExecutionLease>();
const leaseKey = (uid: string, task: Pick<CogSeedTaskRecord, 'requestId'>) => JSON.stringify([uid, task.requestId]);
const leaseTuple = (uid: string, task: CogSeedTaskRecord) => JSON.stringify([
  uid, task.taskId, task.sessionId, task.runtimeSessionId, task.requestId, task.executionId,
]);

/** Main-only launch lease. A durable reference cannot recreate this original
 * account/admission generation. Released entries stay tombstones in-process. */
export function bindServiceExecutionRunLease(uid: string, task: CogSeedTaskRecord, hostGuard: () => void): () => void {
  if (typeof hostGuard !== 'function' || !isServiceGuestConversationId(task.conversationId)) throw new Error('service_execution_original_lease_required');
  const key = leaseKey(uid, task), tuple = leaseTuple(uid, task);
  if (executionLeases.has(key)) throw new Error('service_execution_lease_already_bound');
  const account = captureSessionAccountGuard(uid);
  const entry: ServiceExecutionLease = { tuple, released: false, assertCurrent: () => { account(); hostGuard(); } };
  entry.assertCurrent(); executionLeases.set(key, entry);
  // Retain monotonic ownership without retaining the guard/controller/input
  // closure graph after this execution has ended. Only its owner may release.
  return () => { if (executionLeases.get(key) === entry) executionLeases.set(key, { tuple, released: true }); };
}
export function assertServiceExecutionRunLease(uid: string, task: CogSeedTaskRecord): void {
  const lease = executionLeases.get(leaseKey(uid, task));
  if (!lease || lease.released !== false || lease.tuple !== leaseTuple(uid, task)) throw new Error('service_execution_original_lease_unavailable');
  lease.assertCurrent();
}
export const SERVICE_EXECUTION_READ_TOOLS = ['stat_file', 'read_file', 'search_files', 'grep_files'] as const;
export function isServiceGuestConversationId(cid: unknown): cid is string {
  return typeof cid === 'string' && /^a2a-svc-[a-f0-9]{40}$/.test(cid);
}
function cidOf(reference: string): string {
  if (!/^service-execution-[a-f0-9]{40}$/.test(reference)) throw new Error('service_execution_reference_invalid');
  return 'a2a-svc-' + reference.slice('service-execution-'.length);
}
function contextFile(uid: string, cid: string): string {
  if (!safeId(uid) || !isServiceGuestConversationId(cid)) throw new Error('service_execution_context_invalid');
  return path.join(userLocalRoot(uid), 'p3394', 'service-execution-contexts', cid + '.json');
}
function validateCall(call: ServiceExecutionCallIdentity): void {
  if (!call || !isPublicServiceAgentId(call.peerPublicAgentId) || !isPublicServiceAgentId(call.localPublicAgentId)
    || !safeId(call.sourceMessageId) || !safeId(call.dispatchTurnId) || !/^[a-f0-9]{64}$/.test(call.semanticDigest)
    || ['protocolSessionId', 'protocolTaskId', 'protocolMessageId', 'idempotencyKey'].some(k => {
      const value = call[k as keyof ServiceExecutionCallIdentity];
      return typeof value !== 'string' || !value.trim() || value.length > 512;
    })) throw new Error('service_execution_call_invalid');
}
function contextIdentity(call: ServiceExecutionCallIdentity) {
  // A reused original call must collide and be compared, not acquire another
  // executor by changing its scope, semantic digest or local source/turn ids.
  const hash = serviceDigest([call.peerPublicAgentId, call.localPublicAgentId, call.protocolSessionId,
    call.protocolTaskId, call.protocolMessageId, call.idempotencyKey]).slice(0, 40);
  return { reference: 'service-execution-' + hash, conversationId: 'a2a-svc-' + hash };
}
function validateRecord(uid: string, cid: string, value: unknown): ExecutionContextRecord {
  const row = value as ExecutionContextRecord;
  if (!row || row.version !== 1 || row.ownerId !== uid || row.conversationId !== cid || !safeId(row.targetBotId))
    throw new Error('service_execution_context_invalid');
  validateCall(row.call);
  const identity = contextIdentity(row.call);
  if (identity.reference !== row.reference || identity.conversationId !== cid
    || row.sourceActorId !== row.call.peerPublicAgentId || row.sourceMessageId !== row.call.sourceMessageId
    || row.dispatchTurnId !== row.call.dispatchTurnId || row.requestId !== `req-groupchat-turn-${row.dispatchTurnId}`)
    throw new Error('service_execution_context_mismatch');
  return row;
}

/** Caller has already authenticated the original signed inbound call. This
 * API independently resolves owner scope and freezes the call's native tuple. */
export async function prepareServiceExecutionContext(uid: string, reference: ServiceExecutionGrantReference,
  call: ServiceExecutionCallIdentity, hostGuard: () => void): Promise<ServiceExecutionAdmission> {
  if (typeof hostGuard !== 'function') throw new Error('service_host_guard_required');
  validateCall(call);
  const account = captureSessionAccountGuard(uid);
  const current = () => { account(); hostGuard(); };
  current();
  const captured = await captureServiceExecutionGrant(uid, reference, current);
  if (!captured) throw new Error('service_execution_grant_unavailable');
  captured.assertCurrent(); current();
  const { grant } = captured;
  if (grant.execution.capability !== SERVICE_EXECUTION_CAPABILITY
    || call.peerPublicAgentId !== publicServiceAgentId(grant.pin)) throw new Error('service_execution_caller_mismatch');
  const identity = contextIdentity(call);
  const record: ExecutionContextRecord = { version: 1, ownerId: uid, grantReference: { ...reference }, call: { ...call },
    ...identity, targetBotId: grant.execution.targetBotId, sourceActorId: call.peerPublicAgentId,
    sourceMessageId: call.sourceMessageId, dispatchTurnId: call.dispatchTurnId,
    requestId: `req-groupchat-turn-${call.dispatchTurnId}` };
  const fence = () => { current(); captured.assertCurrent(); return true; };
  const file = contextFile(uid, record.conversationId);
  await fileEditLock(file).runExclusive(async () => {
    fence();
    if (fs.existsSync(file)) {
      const old = validateRecord(uid, record.conversationId, await readJson(file, { strict: true }));
      if (serviceDigest(old) !== serviceDigest(record)) throw new Error('service_execution_call_conflict');
    } else {
      if (await getConversation(uid, record.conversationId)) throw new Error('service_execution_guest_collision');
      fence(); await writeJson(file, record, fence);
    }
    fence();
    let conversation = await getConversation(uid, record.conversationId);
    if (!conversation) conversation = await createConversation(uid, { conversationId: record.conversationId,
      kind: 'service_guest', title: 'Service execution', isCurrent: fence });
    fence();
    if (conversation.kind !== 'service_guest' || conversation.personal_bot_agent_id || conversation.project_id || conversation.space_id)
      throw new Error('service_execution_guest_mismatch');
    if (!conversation.a2a) await updateConversationAtomic(uid, record.conversationId, () => ({ a2a: {
      inbound: true, peer_user_id: grant.pin.accountId, assistant_agent_id: record.targetBotId,
      workspace: grant.execution.workspaceRoot, state: 'active', exchange_id: record.conversationId,
    } }), undefined, fence);
    fence();
  });
  const admission = Object.freeze({ reference: record.reference, conversationId: record.conversationId,
    targetBotId: record.targetBotId, sourceActorId: record.sourceActorId, sourceMessageId: record.sourceMessageId,
    dispatchTurnId: record.dispatchTurnId, requestId: record.requestId });
  admissions.set(admission, { uid, hostGuard: current });
  return admission;
}

export async function resolveServiceExecutionContext(uid: string, cid: string | undefined | null, hostGuard?: () => void) {
  if (!isServiceGuestConversationId(cid)) return null;
  const account = captureSessionAccountGuard(uid);
  const current = () => { account(); hostGuard?.(); };
  const proof = createReadInputProof(); proof.file(contextFile(uid, cid));
  const record = validateRecord(uid, cid, await readJson(contextFile(uid, cid), { strict: true }));
  current(); proof.assertCurrent();
  const captured = await captureServiceExecutionGrant(uid, record.grantReference, current);
  if (!captured) throw new Error('service_execution_grant_unavailable');
  const conversation = await getConversation(uid, cid);
  const { execution } = captured.grant;
  if (record.targetBotId !== execution.targetBotId || execution.capability !== SERVICE_EXECUTION_CAPABILITY
    || publicServiceAgentId(captured.grant.pin) !== record.sourceActorId
    || !conversation || conversation.deleted_at || conversation.kind !== 'service_guest'
    || conversation.personal_bot_agent_id || conversation.project_id || conversation.space_id
    || conversation.a2a?.assistant_agent_id !== record.targetBotId || conversation.a2a?.workspace !== execution.workspaceRoot
    || conversation.a2a?.peer_user_id !== captured.grant.pin.accountId || conversation.a2a?.state !== 'active')
    throw new Error('service_execution_guest_mismatch');
  const layout = conversationLayout(uid, cid);
  const readConversationScope = () => {
    const read = (file: string) => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    };
    const meta = read(layout.metaFile), index = read(layout.indexFile);
    const rows = index === null ? [] : Array.isArray(index) ? index : index.items;
    if (!Array.isArray(rows)) throw new Error('service_execution_guest_index_invalid');
    const selected = rows.filter((row: any) => row?.conversation_id === cid);
    if (selected.length > 1 || !meta && !selected.length) throw new Error('service_execution_guest_missing');
    const scopes = [meta, ...selected].filter(Boolean).map((row: any) => {
      if (row.kind !== 'service_guest' || row.deleted_at || row.personal_bot_agent_id || row.project_id || row.space_id
        || row.a2a?.assistant_agent_id !== record.targetBotId || row.a2a?.workspace !== execution.workspaceRoot
        || row.a2a?.peer_user_id !== captured.grant.pin.accountId || row.a2a?.state !== 'active')
        throw new Error('service_execution_guest_mismatch');
      return serviceDigest([row.kind, row.a2a]);
    });
    // Main may materialize meta.json on the first message. A duplicate copy
    // of unchanged scope is not an authorization change.
    return JSON.stringify([...new Set(scopes)].sort());
  };
  const conversationSnapshot = readConversationScope();
  const assertCurrent = () => {
    current(); captured.assertCurrent(); proof.assertCurrent();
    if (readConversationScope() !== conversationSnapshot) throw new Error('service_execution_guest_changed');
  };
  assertCurrent();
  return { record, grant: captured.grant, assertCurrent };
}

export async function admitServiceExecutionEnqueue(uid: string, input: {
  cid: string; fromActorId: string; forceTo?: string[]; messageId?: string; dispatchTurnId?: string;
  externalInbound?: boolean; serviceExecutionAdmission?: ServiceExecutionAdmission;
}) {
  const admission = input.serviceExecutionAdmission;
  const native = admission && admissions.get(admission);
  if (!native || native.uid !== uid) throw new Error('service_execution_host_admission_required');
  const scope = await resolveServiceExecutionContext(uid, input.cid, native.hostGuard);
  if (!scope || admission.reference !== scope.record.reference || input.fromActorId !== scope.record.sourceActorId
    || input.messageId !== scope.record.sourceMessageId || input.dispatchTurnId !== scope.record.dispatchTurnId
    || input.externalInbound !== true || input.forceTo?.length !== 1 || input.forceTo[0] !== scope.record.targetBotId)
    throw new Error('service_execution_enqueue_mismatch');
  scope.assertCurrent(); return scope;
}

export async function resolveServiceExecutionTask(uid: string, task: CogSeedTaskRecord, hostGuard?: () => void) {
  const session = await readCogSeedSession(uid, task.sessionId);
  const scope = await resolveServiceExecutionContext(uid, task.conversationId, hostGuard);
  if (!scope) {
    if (isServiceGuestConversationId(session?.conversationId)) throw new Error('service_execution_task_mismatch');
    return null;
  }
  const { record, grant } = scope;
  if (task.ownerId !== uid || task.executionKind !== 'cogseed-native' || task.agentId !== record.targetBotId
    || task.requestId !== record.requestId || task.groupChatSourceMessageId !== record.sourceMessageId
    || task.groupChatTurnId !== record.dispatchTurnId || task.groupChatActorKind !== 'agent'
    || task.parentTaskId || (task.coordinationDepth ?? 0) !== 0 || task.workingDir !== grant.execution.workspaceRoot
    || task.allowedSkillIds?.length || task.abilityAssetIds?.length || task.executionRoute === 'joint-v1'
    || !session || session.ownerId !== uid || session.conversationId !== record.conversationId
    || session.agentId !== record.targetBotId || session.actorId !== record.targetBotId
    || session.sessionKind !== 'member' || session.actorRole !== 'member'
    || session.runtimeSessionId !== task.runtimeSessionId || session.lifecycleState !== 'active')
    throw new Error('service_execution_task_mismatch');
  const sources = (await getMessages(uid, record.conversationId, 100_000)).filter(row => row.id === record.sourceMessageId);
  if (sources.length !== 1 || sources[0].from !== record.sourceActorId || sources[0].text !== task.task
    || sources[0].to.length !== 1 || sources[0].to[0] !== record.targetBotId || sources[0].deleted_at)
    throw new Error('service_execution_source_mismatch');
  scope.assertCurrent(); return scope;
}

export async function captureServiceExecutionRequest(uid: string, requestId: string, runtimeSessionId: string) {
  const task = await readCogSeedTaskByRequestIdStrict(uid, requestId);
  if (!task) return null;
  const scope = await resolveServiceExecutionTask(uid, task, () => assertServiceExecutionRunLease(uid, task));
  if (!scope) return null;
  if (task.runtimeSessionId !== runtimeSessionId || task.status !== 'running') throw new Error('service_execution_task_inactive');
  const proof = createReadInputProof();
  proof.file(cogseedTaskFile(uid, task.taskId)); proof.file(cogseedSessionFile(uid, task.sessionId));
  const session = await readCogSeedSession(uid, task.sessionId);
  if (session?.activeTaskId !== task.taskId) throw new Error('service_execution_task_inactive');
  const latest = await readCogSeedTask(uid, task.taskId);
  if (serviceDigest(latest) !== serviceDigest(task)) throw new Error('service_execution_task_changed');
  const assertCurrent = () => { scope.assertCurrent(); proof.assertCurrent(); };
  assertCurrent(); return { ...scope, assertCurrent };
}

/** Only raw, current-request read receipts may enter the next service model
 * attempt. Worker sends coordinates/digests, never asserted tool authority. */
export async function authorizeServiceExecutionHistory(uid: string, requestId: string, runtimeSessionId: string,
  sources: readonly import('../cogseed_runtime/kernel/prompt-transcript').RuntimeHistorySourceCoordinate[]) {
  const scope = await captureServiceExecutionRequest(uid, requestId, runtimeSessionId);
  if (!scope) throw new Error('service_execution_original_lease_unavailable');
  if (!Array.isArray(sources) || sources.length > 512 || sources.some(s => !s || !Number.isSafeInteger(s.rawIndex) || s.rawIndex < 0
    || typeof s.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(s.sourceDigest)
    || Object.keys(s).some(key => key !== 'rawIndex' && key !== 'sourceDigest'))
    || new Set(sources.map(s => s.rawIndex)).size !== sources.length) throw new Error('service_execution_history_invalid');
  const { readNativeRuntimeSession } = await import('../cogseed_runtime/kernel/session-store');
  const { promptRecordDigest } = await import('../cogseed_runtime/kernel/prompt-transcript');
  const raw = sources.length ? await readNativeRuntimeSession(uid, runtimeSessionId) : null;
  const rows = raw?.records.filter((r): r is import('../cogseed_runtime/kernel/session-store').NativeRuntimeTurnRecord => r.type === 'turn') ?? [];
  scope.assertCurrent();
  const result: import('../cogseed_runtime/kernel/prompt-transcript').RuntimeHistoryAuthorization = { allowed: [], denied: [] };
  for (const source of sources) {
    const row = rows[source.rawIndex];
    if (!row || promptRecordDigest(row) !== source.sourceDigest) {
      result.denied.push({ rawIndex: source.rawIndex, reason: 'record_changed' }); continue;
    }
    if (row.request_id !== requestId || row.role !== 'tool' || !row.tool) {
      result.denied.push({ rawIndex: source.rawIndex, reason: 'source_unavailable' }); continue;
    }
    try {
      authorizeServiceExecutionRead(scope, row.tool.name, row.tool.input);
      result.allowed.push(source.rawIndex);
    } catch {
      scope.assertCurrent();
      result.denied.push({ rawIndex: source.rawIndex, reason: 'source_unavailable' });
    }
  }
  scope.assertCurrent(); return result;
}

export function authorizeServiceExecutionRead(scope: NonNullable<Awaited<ReturnType<typeof resolveServiceExecutionContext>>>,
  tool: string, input: Record<string, unknown>): void {
  scope.assertCurrent();
  if (!(SERVICE_EXECUTION_READ_TOOLS as readonly string[]).includes(tool)) throw new Error('service_execution_tool_denied');
  if (tool === 'read_file' || tool === 'stat_file') {
    if (typeof input.path !== 'string' || !input.path) throw new Error('service_execution_path_required');
    const root = scope.grant.execution.workspaceRoot;
    const real = fs.realpathSync(path.resolve(root, input.path));
    const relative = path.relative(root, real);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('service_execution_path_denied');
  }
  scope.assertCurrent();
}

export async function serviceExecutionRuntimeContext(scope: NonNullable<Awaited<ReturnType<typeof resolveServiceExecutionContext>>>, uid: string) {
  scope.assertCurrent();
  const agent = await getAgentForChatDispatch(uid, scope.record.targetBotId);
  scope.assertCurrent();
  if (!agent || agent.agent_id !== scope.record.targetBotId || agent.runtime && agent.runtime.kind !== 'in_process')
    throw new Error('service_execution_target_unavailable');
  return [{ type: 'text', label: 'Service execution contract', content:
    `Agent identity: ${String(agent.name || agent.agent_id)} (${agent.agent_id})\nWorkflow instructions:\n${String(agent.workflow || '')}\n` +
    'This guest execution answers the confirmed read-only workspace summary contract. Return text only. Do not delegate, use private history/memory/knowledge assets, change files, execute scripts, contact services or claim unobserved work. If more input is needed, report waiting_input rather than completion.' }];
}

export interface ServiceExecutionTerminalProof {
  reference: string; taskId: string; requestId: string; runtimeSessionId: string; executionId?: string;
  conversationId: string; sourceMessageId: string; dispatchTurnId: string; targetBotId: string;
  messageId: string; text: string; scopeDigest: string;
}
export interface ServiceExecutionFailureProof extends Omit<ServiceExecutionTerminalProof, 'messageId' | 'text'> {
  errorCode: string; terminalEventId: string; messageId?: string; text?: string;
}
export type ServiceExecutionReceipt = { state: 'unknown' | 'waiting' | 'stopped' }
  | { state: 'completed'; proof: ServiceExecutionTerminalProof }
  | { state: 'failed'; proof: ServiceExecutionFailureProof };

async function nativeTerminalText(uid: string, task: CogSeedTaskRecord): Promise<string> {
  if (!task.runtimeRunId || !task.executionId || task.status !== 'completed') throw new Error('service_execution_native_receipt_missing');
  const store = await import('../cogseed_runtime/store');
  const meta = await store.readRuntimeRunMeta(uid, task.runtimeRunId);
  const events = await store.readRuntimeRunEvents(uid, task.runtimeRunId);
  const requestId = task.lastResumeRequestId || task.requestId;
  if (!meta || meta.run_id !== task.runtimeRunId || meta.request_id !== requestId || meta.runtime_session_id !== task.runtimeSessionId
    || meta.status === 'failed' || meta.status === 'cancelled'
    || events.some(event => event.request_id !== requestId || event.runtime_session_id !== task.runtimeSessionId))
    throw new Error('service_execution_native_receipt_mismatch');
  const terminal = events.filter(event => event.type === 'result' || event.type === 'error');
  if (terminal.length !== 1 || terminal[0].type !== 'result' || terminal[0].status !== 'completed')
    throw new Error('service_execution_native_receipt_mismatch');
  const router = await import('../group_chat/router');
  return router.extractPlanInteractionFromFinal(router.extractActorResultFromFinal(String(terminal[0].text || '')).cleanText).cleanText;
}

/** Actual persisted task/terminal message, never completion inferred from prose. */
export async function readServiceExecutionReceipt(uid: string, reference: string, hostGuard: () => void): Promise<ServiceExecutionReceipt> {
  const scope = await resolveServiceExecutionContext(uid, cidOf(reference), hostGuard);
  if (!scope || scope.record.reference !== reference) throw new Error('service_execution_reference_mismatch');
  const task = await readCogSeedTaskByRequestIdStrict(uid, scope.record.requestId);
  if (!task) return { state: 'unknown' };
  await resolveServiceExecutionTask(uid, task, hostGuard); scope.assertCurrent();
  if (task.status === 'waiting_user') return { state: 'waiting' };
  if (task.status === 'cancelled') return { state: 'stopped' };
  if (task.status === 'failed') {
    if (!task.runtimeRunId || !task.executionId || !task.errorCode) return { state: 'unknown' };
    const { readRuntimeRunMeta, readRuntimeRunEvents } = await import('../cogseed_runtime/store');
    const [meta, events] = await Promise.all([readRuntimeRunMeta(uid, task.runtimeRunId), readRuntimeRunEvents(uid, task.runtimeRunId)]);
    const requestId = task.lastResumeRequestId || task.requestId;
    const terminals = events.filter(event => event.type === 'result' || event.type === 'error');
    if (!meta || meta.request_id !== requestId || meta.runtime_session_id !== task.runtimeSessionId
      || meta.run_id !== task.runtimeRunId || !['failed', 'running'].includes(meta.status)
      || events.some(event => event.request_id !== requestId || event.runtime_session_id !== task.runtimeSessionId)
      || terminals.length !== 1 || terminals[0].type !== 'error' || terminals[0].status !== 'failed'
      || terminals[0].metadata?.code !== task.errorCode) return { state: 'unknown' };
    const { findCogSeedTaskEvent } = await import('../cogseed_backend/event-store');
    const failed = await findCogSeedTaskEvent(uid, task.taskId, event => event.type === 'task.failed'
      && event.taskId === task.taskId && event.sessionId === task.sessionId
      && event.conversationId === task.conversationId && event.payload?.errorCode === task.errorCode);
    if (!failed) return { state: 'unknown' };
    const rows = await getMessages(uid, scope.record.conversationId, 100_000);
    const messages = rows.filter(row => row.from === scope.record.targetBotId && row.turn_id === scope.record.dispatchTurnId
      && row.turn_end === true && row.terminal_status === 'failed' && row.failure_code === task.errorCode && !row.deleted_at);
    if (messages.length > 1) return { state: 'unknown' };
    const after = await readCogSeedTask(uid, task.taskId);
    scope.assertCurrent();
    if (serviceDigest(after) !== serviceDigest(task)) throw new Error('service_execution_task_changed');
    return { state: 'failed', proof: { reference, taskId: task.taskId, requestId: task.requestId,
      runtimeSessionId: task.runtimeSessionId, executionId: task.executionId, conversationId: scope.record.conversationId,
      sourceMessageId: scope.record.sourceMessageId, dispatchTurnId: scope.record.dispatchTurnId, targetBotId: scope.record.targetBotId,
      scopeDigest: scope.record.grantReference.scopeDigest, errorCode: task.errorCode, terminalEventId: failed.eventId,
      ...(messages[0] ? { messageId: messages[0].id, text: messages[0].text } : {}) } };
  }
  if (task.status !== 'completed') return { state: 'unknown' };
  const nativeText = await nativeTerminalText(uid, task);
  const rows = await getMessages(uid, scope.record.conversationId, 100_000);
  const matches = rows.filter(row => row.from === scope.record.targetBotId && row.turn_id === scope.record.dispatchTurnId
    && row.turn_end === true && row.terminal_status === 'completed' && !row.deleted_at && !row.failure_kind);
  scope.assertCurrent();
  if (matches.length !== 1 || !matches[0].text?.trim() || matches[0].text !== nativeText) return { state: 'unknown' };
  const after = await readCogSeedTask(uid, task.taskId);
  scope.assertCurrent();
  if (serviceDigest(after) !== serviceDigest(task)) throw new Error('service_execution_task_changed');
  return { state: 'completed', proof: { reference, taskId: task.taskId, requestId: task.requestId,
    runtimeSessionId: task.runtimeSessionId, ...(task.executionId ? { executionId: task.executionId } : {}),
    conversationId: scope.record.conversationId, sourceMessageId: scope.record.sourceMessageId,
    dispatchTurnId: scope.record.dispatchTurnId, targetBotId: scope.record.targetBotId,
    messageId: matches[0].id, text: matches[0].text, scopeDigest: scope.record.grantReference.scopeDigest } };
}
export async function authorizeServiceExecutionReceipt(uid: string, reference: string,
  expected: { taskId: string; messageId?: string; state?: 'failed'; errorCode?: string; terminalEventId?: string }, hostGuard: () => void): Promise<void> {
  const receipt = await readServiceExecutionReceipt(uid, reference, hostGuard);
  if (expected.state === 'failed') {
    if (receipt.state !== 'failed' || receipt.proof.taskId !== expected.taskId || receipt.proof.messageId !== expected.messageId
      || receipt.proof.errorCode !== expected.errorCode || receipt.proof.terminalEventId !== expected.terminalEventId)
      throw new Error('service_execution_failed_proof_required');
    hostGuard(); return;
  }
  if (receipt.state !== 'completed' || receipt.proof.taskId !== expected.taskId || receipt.proof.messageId !== expected.messageId)
    throw new Error('service_execution_terminal_proof_required');
  hostGuard();
}

/** Keep native terminal projection in the existing Runtime delivery chain,
 * but publish the original service call turn instead of a generic task alias. */
export async function projectServiceExecutionEvent(input: CogSeedGroupChatProjectionInput): Promise<'projected'> {
  const task = await readCogSeedTask(input.userId, input.taskId);
  if (!task) throw new Error('service_execution_task_missing');
  const scope = await resolveServiceExecutionTask(input.userId, task, () => assertServiceExecutionRunLease(input.userId, task));
  if (!scope || task.conversationId !== input.conversationId || task.agentId !== input.agentId || task.sessionId !== input.sessionId)
    throw new Error('service_execution_projection_mismatch');
  if (!['task.completed', 'task.failed', 'task.waiting_user'].includes(input.event.type)) return 'projected';
  if (input.event.type === 'task.completed' && task.status !== 'completed') throw new Error('service_execution_terminal_mismatch');
  if (input.event.type === 'task.completed' && String(input.event.payload.text || '') !== await nativeTerminalText(input.userId, task))
    throw new Error('service_execution_native_receipt_mismatch');
  const { appendProjectedAgentMessage } = await import('../group_chat/bus');
  scope.assertCurrent();
  await appendProjectedAgentMessage({ uid: input.userId, cid: scope.record.conversationId,
    agentId: scope.record.targetBotId, turnId: scope.record.dispatchTurnId, sourceMessageId: scope.record.sourceMessageId,
    text: String(input.event.payload.text || ''), terminalStatus: input.event.type === 'task.completed' ? 'completed'
      : input.event.type === 'task.waiting_user' ? 'waiting_input' : 'failed',
    ...(input.event.type === 'task.failed' ? { failureKind: 'runtime' as const, failureCode: String(input.event.payload.code || 'service_execution_failed') } : {}),
    authorize: async () => { const current = await resolveServiceExecutionTask(input.userId, (await readCogSeedTask(input.userId, task.taskId))!,
      () => assertServiceExecutionRunLease(input.userId, task));
      if (!current) throw new Error('service_execution_context_missing'); current.assertCurrent(); return current.assertCurrent; },
  });
  return 'projected';
}

export { SERVICE_EXECUTION_TOOL_POLICY };
