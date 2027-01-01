import { durableRunOutcome, taskStatusFromTurn } from './turn-terminal';
import { decodeDirectSteps, type PlannedDependencyStep } from './dependency-plan';
import {
  canonicalDependencyConsumption,
  isDependencyVersionLedger,
  sameDependencyDeliveryVersion,
  type DependencyDeliveryVersion,
  type DependencyVersionLedger,
} from './dependency-version';
import { taskLearningMetadata, type TaskLearningMetadata } from '../cogseed_backend/types';
import type { TaskLearningDenyRef } from '../cognition/task-learning-boundary';
/**
 * 多 Agent 协作运行记录（PRD FR-016/017 的耐久载体）。
 *
 * 一次用户提交 = 一个 run：成员 / 点名 / 按来源配置在提交时冻结，actor 的派发与
 * 终态挂在它上面。文件落在会话的 group 目录 `runs/<runId>.json`，按目录扫描读取
 * （不做聚合索引，遵守 Data Domains 约定）。
 *
 * 本模块只负责「建的准、读得回、写得安全」；状态推进（终态、汇总）在 bus 的回合
 * 生命周期里调用 `updateRunActor` / `finalizeRun`。
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { userChatsDir, userProjectsDir, userSpacesDir } from '../../paths';
import { createReadInputProof } from '../../util/read-input-proof';
import type { AssistantDeleteImpact } from '../assistant_lifecycle/types';

import { conversationLayout } from '../../util/project-layout';
import { fileEditLock } from '../../util/locks';
import { createLogger } from '../../logger';
import {
  genId12, nowIso, readJson, writeJson, safeId,
} from '../../storage';
import { maskId } from '../../util/log-redact';

import { validExecutionLedger, type RunExecutionLedger, type RunPolicyBatch, type RunContinuationClaim } from './execution-receipts';
import { decideDirectDeliverySettlement, inspectDirectDeliveries } from './direct-delivery';
import { COMMANDER_ID } from './state';

const log = createLogger('group_chat.run_store');

type RunRecordLock = ReturnType<typeof fileEditLock>;

// Vitest can reconstruct this module (and util/locks) while retaining callers
// from an earlier loader. Pin the first mutex created for each absolute run
// file on globalThis so every in-process loader serializes the same record.
const RUN_RECORD_LOCKS_KEY = Symbol.for('cogseed.group_chat.run_store.locks');
const runRecordLocks: Map<string, RunRecordLock> = ((globalThis as any)[RUN_RECORD_LOCKS_KEY] ??=
  new Map<string, RunRecordLock>());

function runRecordLock(file: string): RunRecordLock {
  let lock = runRecordLocks.get(file);
  if (!lock) {
    lock = fileEditLock(file);
    runRecordLocks.set(file, lock);
  }
  return lock;
}

export type RunActorTerminal =
  | 'pending'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'stopped'
  | 'removed';

export interface RunActorRecord {
  agent_id: string;
  /** 本 run 内派发给该 actor 的回合 id，按发生顺序。 */
  dispatched: string[];
  attempts: number;
  terminal: RunActorTerminal;
  /** Durable retry owner; retained by local stop/finalization to fence older receipts. */
  retry_operation_id?: string;
  /** 终态原因（failure_kind / member_removed / sequential_not_established …）。 */
  reason?: string;
  /** 该 actor 在本 run 中真正落盘的产出；调用成功不等于有贡献。 */
  produced?: {
    messages: number;
    artifacts: string[];
  };
}

export interface RunSummary {
  contributed: Array<{ agent_id: string; messages: number; artifacts: string[] }>;
  missing: Array<{ agent_id: string; reason: string; terminal?: RunActorTerminal }>;
}

export interface RunSummaryPublication {
  status: 'pending' | 'published';
  /** Stable across retries so reconciliation can de-duplicate the JSONL append. */
  message_id: string;
  /** Identifies this exact finalization; changes when retry/stop reopens the run. */
  publication_id: string;
}

export type RunExecutionConfig = {
  provider?: string;
  model?: string;
  effort?: 'off' | 'low' | 'high';
};

export interface RunAttachmentDescriptor {
  /** Current attachment storage uses the conversation-relative filename as its stable id. */
  id: string;
  name: string;
  kind?: 'text' | 'pdf' | 'docx' | 'spreadsheet' | 'presentation' | 'image' | 'video' | 'audio' | 'archive' | 'folder';
  bytes?: number;
  mtime?: number;
}

export interface RunReferenceDescriptor {
  source_cid: string;
  source_title: string;
  source_msg_id: string;
  from_actor: string;
  from_name?: string;
  source_ts: string;
  text: string;
  attachments?: Array<{ name: string; kind?: string }>;
  produced?: string[];
}

/** Frozen host source; no function, config blob or permission grant. */
export interface RoutineSubmissionOrigin {
  routineId: string; runKey: string; generation: number; configFingerprint: string;
  agentId: string; spaceId?: string; projectId?: string;
}
function decodeRoutineOrigin(value: unknown): RoutineSubmissionOrigin | null {
  if (!plainObject(value) || typeof value.routineId!=='string' || !safeId(value.routineId)
    || typeof value.agentId!=='string' || !safeId(value.agentId)
    || typeof value.runKey !== 'string' || !Number.isSafeInteger(value.generation) || Number(value.generation)<1
    || typeof value.configFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.configFingerprint)
    || ['spaceId','projectId'].some(k=>value[k]!==undefined&&(typeof value[k]!=='string'||!safeId(value[k])))
    || Object.keys(value).some(k=>!['routineId','runKey','generation','configFingerprint','agentId','spaceId','projectId'].includes(k))) return null;
  try { const key:unknown=JSON.parse(value.runKey);if(!Array.isArray(key)||!['time','trial'].includes(key[0])||key.length!==2||typeof key[1]!=='string'||!key[1])return null; }catch{return null;}
  return {routineId:value.routineId,runKey:value.runKey,generation:Number(value.generation),configFingerprint:value.configFingerprint,agentId:value.agentId,
    ...(typeof value.spaceId==='string'?{spaceId:value.spaceId}:{}),...(typeof value.projectId==='string'?{projectId:value.projectId}:{})};
}

export interface RunInputSnapshot extends TaskLearningMetadata {
  /** Links a host-only wait and its separately frozen, single-target reply. */
  collaboration_invite?: CollaborationInviteOrigin;
  dependency_steps?: PlannedDependencyStep[];
  routine_submission?: RoutineSubmissionOrigin;
  personal_bot_owner_id?: string;
  /** New bound-agent root; absent means historical Commander orchestration. */
  personal_bot_root?: true;
  /** Only the frozen recipients deliver. Ownership remains independent. */
  direct_delivery?: true;
  submitted_text: string;
  member_agent_ids: string[];
  mention_agent_ids: string[];
  mention_order: string[];
  external_agent_ids: string[];
  source_configs?: Record<string, RunExecutionConfig>;
  attachment_ids: string[];
  attachments: RunAttachmentDescriptor[];
  references: RunReferenceDescriptor[];
  requires_sequential: boolean;
}

/** Host execution facts for one original personal-root source. Missing legacy
 * metadata is unverifiable, never an ordinary-none default. KSTAR IDs are not
 * backend execution task IDs. */
interface SinglePersonalRootResolutionIdentity {
  readonly run_id: string;
  readonly conversation_id: string;
  readonly source_message_id: string;
  readonly actor_id: string;
  readonly turn_id: string;
  readonly owner_final_delivery_step_id: string;
}

export type RunKstarProvenanceResolutionV1 =
  | Readonly<SinglePersonalRootResolutionIdentity & {
      version: 1; resolution: 'none'; raw_state_read: 'succeeded'; control_binding_attempted: false;
    }>
  | Readonly<SinglePersonalRootResolutionIdentity & {
      version: 1; resolution: 'bound'; raw_state_read: 'succeeded'; control_binding_attempted: boolean;
      task_id: string; requirement_id: string; projection_id?: string; forecast_id?: string; wake_request_id?: string;
    }>
  | Readonly<{
      version: 1; resolution: 'unverifiable'; run_id: string; conversation_id: string;
      source_message_id?: string; actor_id?: string; turn_id?: string; owner_final_delivery_step_id?: string;
      raw_state_read: 'succeeded' | 'failed' | 'not_observed'; control_binding_attempted?: boolean;
      reason: 'partial_binding' | 'read_failed' | 'control_failed' | 'ambiguous_source' | 'legacy_unverified';
      raw_task_id?: string; raw_requirement_id?: string; raw_projection_id?: string; raw_forecast_id?: string; raw_wake_request_id?: string;
    }>;

export interface RunRecord {
  /** Optional dependency-version ledger. Absent on legacy records: readable,
   * but never fresh evidence (see dependency-version.ts). */
  dependency_versions?: DependencyVersionLedger;
  kstar_provenance_resolution?: RunKstarProvenanceResolutionV1;
  execution_ledger?: RunExecutionLedger;
  version: 1;
  run_id: string;
  cid: string;
  created_at: string;
  updated_at: string;
  /** Authoritative immutable submission snapshot. Runtime state must never rewrite it. */
  input_snapshot: RunInputSnapshot;
  /** 提交原文（含点名标记）——运行审计用，不参与 prompt 拼装。 */
  submitted_text: string;
  member_agent_ids: string[];
  mention_agent_ids: string[];
  /** 点名在正文出现的顺序：顺序依赖的方向依据（设计 §4.4）。 */
  mention_order: string[];
  /** 外接实例（cli / p3394-gateway）：不可见其他成员，配置各自独立。 */
  external_agent_ids: string[];
  source_configs?: Record<string, RunExecutionConfig>;
  /** 顺序意图（确定性检测）：本条是否必须形成依赖链。 */
  requires_sequential: boolean;
  /** 已发生的纠正轮数（上限 1，设计 §4.4）。 */
  corrections: number;
  actors: RunActorRecord[];
  status: 'running' | 'completed' | 'failed' | 'blocked' | 'stopped';
  interruption_reason?: 'application_interrupted';
  /**
   * Set once the "all actors finished → ask the commander to report" round has
   * been enqueued. Required by the R-11 decision (2026-10-13): the commander must
   * not hand in a final answer while its dispatched actors are still running, and
   * the reporting round must happen **once per dispatch batch** so a
   * report→dispatch→report cycle cannot flap.
   */
  actor_report_enqueued?: boolean;
  /** An asynchronous Commander dispatch explicitly owes a reporting round.
   * Direct user → Agent runs and legacy unknown ownership must stay silent. */
  actor_report_requested?: boolean;
  summary?: RunSummary;
  summary_publication?: RunSummaryPublication;
  /** Host-only receipt of the final owner handoff, not an earlier process turn. */
  owner_final_delivery_step_id?: string;
  invite_consumption?: InviteConsumption;
}

export type CollaborationInviteOrigin = Pick<import('./state').PendingCollaborationInvite,
  'inviteId' | 'sourceRunId' | 'sourceMessageId' | 'spaceId' | 'createdAt' | 'expiresAt' | 'resourceFingerprint'>
  & { selectedName?: string; submitRequestId?: string };

export interface InviteConsumption { submitRequestId: string; deliveryRunId: string }

export interface CreateRunInput {
  collaborationInvite?: CollaborationInviteOrigin;
  inviteUnavailable?: boolean;
  taskLearningDenyRefs?: TaskLearningDenyRef[];
  routineSubmission?: RoutineSubmissionOrigin;
  personalBotOwnerId?: string;
  personalBotRoot?: boolean;
  directDelivery?: boolean;
  uid: string;
  cid: string;
  runId?: string;
  submittedText: string;
  memberAgentIds: string[];
  mentionAgentIds: string[];
  externalAgentIds?: string[];
  sourceConfigs?: Record<string, RunExecutionConfig>;
  attachmentIds?: string[];
  attachmentDescriptors?: RunAttachmentDescriptor[];
  references?: RunReferenceDescriptor[];
  requiresSequential?: boolean;
  dependencySteps?: PlannedDependencyStep[];
  projectHint?: string | null;
}

export function runIdOf(): string {
  return `run_${genId12()}`;
}

export function runSummaryMessageId(runId: string): string {
  if (!safeId(runId)) throw new Error('invalid run id');
  return `run-summary-${runId}`;
}

function legacyRunSummaryPublicationId(runId: string): string {
  return `legacy-${runId}`;
}

export function runsDirOf(uid: string, cid: string, projectHint?: string | null): string {
  return path.join(conversationLayout(uid, cid, projectHint).groupDir, 'runs');
}

export function runFileOf(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): string {
  if (!safeId(runId)) throw new Error('invalid run id');
  return path.join(runsDirOf(uid, cid, projectHint), `${runId}.json`);
}

/** 规范化：去重、剔除保留 id（协调者/用户不是 agent 成员）、保持输入顺序。 */
function normalizeIds(ids: unknown): string[] {
  const out: string[] = [];
  for (const raw of Array.isArray(ids) ? ids : []) {
    if (typeof raw !== 'string' || !safeId(raw)) continue;
    if (raw === 'commander' || raw === 'user' || raw === 'cogseed') continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

const RUN_TERMINALS = new Set<RunActorTerminal>([
  'pending', 'done', 'failed', 'blocked', 'stopped', 'removed',
]);
const RUN_STATUSES = new Set<RunRecord['status']>([
  'running', 'completed', 'failed', 'blocked', 'stopped',
]);
const ATTACHMENT_KINDS = new Set<NonNullable<RunAttachmentDescriptor['kind']>>([
  'text', 'pdf', 'docx', 'spreadsheet', 'presentation', 'image', 'video', 'audio', 'archive', 'folder',
]);

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validAttachmentLocator(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.startsWith('folder:')) {
    return /^folder:folder-[A-Za-z0-9_-]{8,80}:[^/\\\x00]{1,200}$/.test(value);
  }
  return value
    && value.length > 0
    && value.length <= 200
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0');
}

function decodeIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || !safeId(id)) return null;
    if (id === 'commander' || id === 'user' || id === 'cogseed') return null;
    if (out.includes(id)) return null;
    out.push(id);
  }
  return out;
}

function decodeNonEmptyStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || out.includes(item)) return null;
    out.push(item);
  }
  return out;
}

function decodeSourceConfigs(value: unknown): Record<string, RunExecutionConfig> | null {
  if (!plainObject(value)) return null;
  const out: Record<string, RunExecutionConfig> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key !== 'internal' && !safeId(key)) return null;
    if (!plainObject(raw)) return null;
    const provider = raw.provider;
    const model = raw.model;
    const effort = raw.effort;
    if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) return null;
    if (model !== undefined && (typeof model !== 'string' || !model.trim())) return null;
    if (effort !== undefined && effort !== 'off' && effort !== 'low' && effort !== 'high') return null;
    if (model === undefined && effort === undefined) return null;
    out[key] = {
      ...(typeof provider === 'string' ? { provider } : {}),
      ...(typeof model === 'string' ? { model } : {}),
      ...(effort === 'off' || effort === 'low' || effort === 'high' ? { effort } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

function decodeAttachment(value: unknown): RunAttachmentDescriptor | null {
  if (!plainObject(value) || !validAttachmentLocator(value.id) || !validAttachmentLocator(value.name)) return null;
  if (value.kind !== undefined && !ATTACHMENT_KINDS.has(value.kind as RunAttachmentDescriptor['kind'])) return null;
  if (value.bytes !== undefined && (!Number.isSafeInteger(value.bytes) || Number(value.bytes) < 0)) return null;
  if (value.mtime !== undefined && (!Number.isSafeInteger(value.mtime) || Number(value.mtime) < 0)) return null;
  return {
    id: value.id,
    name: value.name,
    ...(value.kind ? { kind: value.kind as RunAttachmentDescriptor['kind'] } : {}),
    ...(value.bytes !== undefined ? { bytes: Number(value.bytes) } : {}),
    ...(value.mtime !== undefined ? { mtime: Number(value.mtime) } : {}),
  };
}

function decodeReference(value: unknown): RunReferenceDescriptor | null {
  if (!plainObject(value)
    || !safeId(value.source_cid)
    || !safeId(value.source_msg_id)
    || !safeId(value.from_actor)
    || typeof value.source_title !== 'string'
    || !validIso(value.source_ts)
    || typeof value.text !== 'string') return null;
  if (value.from_name !== undefined && typeof value.from_name !== 'string') return null;
  let attachments: RunReferenceDescriptor['attachments'];
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments)) return null;
    attachments = [];
    for (const raw of value.attachments) {
      if (!plainObject(raw) || !validAttachmentLocator(raw.name)) return null;
      if (raw.kind !== undefined && !ATTACHMENT_KINDS.has(raw.kind as RunAttachmentDescriptor['kind'])) return null;
      attachments.push({
        name: raw.name,
        ...(raw.kind ? { kind: raw.kind as RunAttachmentDescriptor['kind'] } : {}),
      });
    }
  }
  let produced: string[] | undefined;
  if (value.produced !== undefined) {
    const decoded = decodeNonEmptyStrings(value.produced);
    if (!decoded) return null;
    produced = decoded;
  }
  return {
    source_cid: value.source_cid as string,
    source_title: value.source_title,
    source_msg_id: value.source_msg_id as string,
    from_actor: value.from_actor as string,
    ...(typeof value.from_name === 'string' ? { from_name: value.from_name } : {}),
    source_ts: value.source_ts,
    text: value.text,
    ...(attachments?.length ? { attachments } : {}),
    ...(produced?.length ? { produced } : {}),
  };
}

function decodeInputSnapshot(value: unknown, runId: string): RunInputSnapshot | null {
  if (!plainObject(value) || typeof value.submitted_text !== 'string' || typeof value.requires_sequential !== 'boolean') return null;
  const routine = value.routine_submission === undefined ? undefined : decodeRoutineOrigin(value.routine_submission);
  if (routine === null) return null;
  const memberIds = decodeIds(value.member_agent_ids);
  const mentionIds = decodeIds(value.mention_agent_ids);
  const mentionOrder = decodeIds(value.mention_order);
  const externalIds = decodeIds(value.external_agent_ids);
  if (!memberIds || !mentionIds || !mentionOrder || !externalIds) return null;
  const ownerId = value.personal_bot_owner_id;
  let invite: CollaborationInviteOrigin | undefined;
  if (value.collaboration_invite !== undefined) {
    const origin = value.collaboration_invite;
    if (!plainObject(origin) || !safeId(origin.sourceRunId) || origin.inviteId !== 'invite_' + origin.sourceMessageId
      || !validIso(origin.createdAt) || !validIso(origin.expiresAt) || Date.parse(origin.createdAt) >= Date.parse(origin.expiresAt)
      || origin.resourceFingerprint !== undefined && (typeof origin.resourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(origin.resourceFingerprint))
      || origin.submitRequestId !== undefined && (!value.direct_delivery || !safeId(origin.submitRequestId))
      || origin.selectedName !== undefined && (typeof origin.selectedName !== 'string' || !origin.selectedName.trim())
      || !safeId(origin.sourceMessageId) || origin.spaceId !== null && !safeId(origin.spaceId)
      || !value.personal_bot_root || !ownerId || memberIds.length !== 1 || !isDeepStrictEqual(memberIds, mentionIds)
      || externalIds.some(id => !memberIds.includes(id))
      || (value.direct_delivery ? origin.sourceRunId === runId || memberIds[0] === ownerId
        : origin.sourceRunId !== runId || memberIds[0] !== ownerId)) return null;
    invite = { inviteId: origin.inviteId as string, sourceRunId: origin.sourceRunId as string,
      sourceMessageId: origin.sourceMessageId as string, spaceId: origin.spaceId as string | null,
      createdAt: origin.createdAt, expiresAt: origin.expiresAt,
      ...(typeof origin.resourceFingerprint === 'string' ? { resourceFingerprint: origin.resourceFingerprint } : {}),
      ...(typeof origin.submitRequestId === 'string' ? { submitRequestId: origin.submitRequestId } : {}),
      ...(typeof origin.selectedName === 'string' ? { selectedName: origin.selectedName } : {}) };
  }
  if (ownerId !== undefined && (typeof ownerId !== 'string' || !safeId(ownerId)
    || !invite && !memberIds.includes(ownerId) || (!value.direct_delivery && !mentionIds.includes(ownerId)) || externalIds.includes(ownerId))) return null;
  if (value.direct_delivery !== undefined && (value.direct_delivery !== true || !mentionIds.length
    || ownerId && !value.personal_bot_root || mentionIds.some(id => !memberIds.includes(id) || id === 'commander' || id === 'user'))) return null;
  if (value.personal_bot_root !== undefined && (value.personal_bot_root !== true || !ownerId)) return null;
  if (mentionOrder.some((id) => !mentionIds.includes(id))) return null;
  const steps = value.dependency_steps === undefined ? undefined : decodeDirectSteps(value.dependency_steps, runId, mentionIds);
  if (steps === null || steps && (!value.direct_delivery || !isDeepStrictEqual(mentionOrder, mentionIds)
    || steps.some(step => step.depends_on.length > 0) !== value.requires_sequential)) return null;
  let sourceConfigs: Record<string, RunExecutionConfig> | undefined;
  if (value.source_configs !== undefined) {
    const decoded = decodeSourceConfigs(value.source_configs);
    if (!decoded) return null;
    sourceConfigs = decoded;
  }
  if (!Array.isArray(value.attachment_ids) || !Array.isArray(value.attachments) || !Array.isArray(value.references)) return null;
  const attachmentIds: string[] = [];
  for (const id of value.attachment_ids) {
    if (!validAttachmentLocator(id) || attachmentIds.includes(id)) return null;
    attachmentIds.push(id);
  }
  const attachments: RunAttachmentDescriptor[] = [];
  for (const raw of value.attachments) {
    const decoded = decodeAttachment(raw);
    if (!decoded || attachments.some((item) => item.id === decoded.id)) return null;
    attachments.push(decoded);
  }
  if (attachmentIds.some((id) => !attachments.some((item) => item.id === id))) return null;
  const references: RunReferenceDescriptor[] = [];
  for (const raw of value.references) {
    const decoded = decodeReference(raw);
    if (!decoded) return null;
    references.push(decoded);
  }
  return {
    ...(invite ? { collaboration_invite: invite } : {}),
    ...(routine ? {routine_submission:routine} : {}),
    ...taskLearningMetadata(value),
    submitted_text: value.submitted_text,
    ...(typeof ownerId === 'string' ? { personal_bot_owner_id: ownerId } : {}),
    ...(value.direct_delivery === true ? { direct_delivery: true as const } : {}),
    ...(value.personal_bot_root === true ? { personal_bot_root: true as const } : {}),
    member_agent_ids: memberIds,
    mention_agent_ids: mentionIds,
    mention_order: mentionOrder,
    ...(steps ? { dependency_steps: steps } : {}),
    external_agent_ids: externalIds,
    ...(sourceConfigs ? { source_configs: sourceConfigs } : {}),
    attachment_ids: attachmentIds,
    attachments,
    references,
    requires_sequential: value.requires_sequential,
  };
}

function decodeActor(value: unknown): RunActorRecord | null {
  if (!plainObject(value) || !safeId(value.agent_id)) return null;
  const dispatched = decodeIds(value.dispatched);
  if (!dispatched || !Number.isSafeInteger(value.attempts) || Number(value.attempts) < 0 || !RUN_TERMINALS.has(value.terminal as RunActorTerminal)) return null;
  if (value.reason !== undefined && typeof value.reason !== 'string') return null;
  if (value.retry_operation_id !== undefined || value.terminal === 'pending') {
    if (value.retry_operation_id !== undefined && !safeId(value.retry_operation_id)) return null;
    if (value.retry_operation_id !== undefined && value.terminal !== 'pending'
      && value.terminal !== 'blocked' && value.terminal !== 'stopped' && value.terminal !== 'removed') return null;
  }
  let produced: RunActorRecord['produced'];
  if (value.produced !== undefined) {
    if (!plainObject(value.produced)
      || !Number.isSafeInteger(value.produced.messages)
      || Number(value.produced.messages) < 0) return null;
    const artifacts = decodeNonEmptyStrings(value.produced.artifacts);
    if (!artifacts) return null;
    produced = { messages: Number(value.produced.messages), artifacts };
  }
  return {
    agent_id: value.agent_id as string,
    dispatched,
    attempts: Number(value.attempts),
    terminal: value.terminal as RunActorTerminal,
    ...(typeof value.retry_operation_id === 'string'
      ? { retry_operation_id: value.retry_operation_id }
      : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(produced ? { produced } : {}),
  };
}

function decodeKstarProvenanceResolution(
  raw: unknown,
  record: Pick<RunRecord, 'cid' | 'run_id' | 'input_snapshot' | 'actors' | 'owner_final_delivery_step_id'>,
): RunKstarProvenanceResolutionV1 | null {
  if (!plainObject(raw) || raw.version !== 1 || raw.run_id !== record.run_id || raw.conversation_id !== record.cid) return null;
  const common = ['version','resolution','run_id','conversation_id','source_message_id','actor_id','turn_id','owner_final_delivery_step_id','raw_state_read','control_binding_attempted'];
  const bound = ['task_id','requirement_id','projection_id','forecast_id','wake_request_id'];
  const uncertain = ['reason','raw_task_id','raw_requirement_id','raw_projection_id','raw_forecast_id','raw_wake_request_id'];
  const extra = raw.resolution === 'bound' ? bound : raw.resolution === 'unverifiable' ? uncertain : [];
  if (Object.keys(raw).some(key => !common.includes(key) && !extra.includes(key))) return null;
  for (const key of ['run_id','conversation_id','source_message_id','actor_id','turn_id','owner_final_delivery_step_id',...bound,...uncertain.slice(1)]) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !safeId(raw[key]))) return null;
  }
  if (raw.control_binding_attempted !== undefined && typeof raw.control_binding_attempted !== 'boolean') return null;
  if (raw.actor_id !== undefined && raw.actor_id !== record.input_snapshot.personal_bot_owner_id) return null;
  if (raw.owner_final_delivery_step_id !== undefined && raw.owner_final_delivery_step_id !== record.owner_final_delivery_step_id) return null;
  if (raw.resolution === 'none' || raw.resolution === 'bound') {
    const actor = record.actors.find(candidate => candidate.agent_id === raw.actor_id);
    if (!record.input_snapshot.personal_bot_root || !raw.source_message_id || !raw.actor_id || !raw.turn_id
      || !raw.owner_final_delivery_step_id || !actor
      || actor.dispatched.length !== 1 || actor.dispatched[0] !== raw.turn_id
      || raw.raw_state_read !== 'succeeded' || typeof raw.control_binding_attempted !== 'boolean') return null;
    if (raw.resolution === 'none' && raw.control_binding_attempted !== false) return null;
    if (raw.resolution === 'bound' && (!raw.task_id || !raw.requirement_id)) return null;
  } else if (raw.resolution === 'unverifiable') {
    if (!['succeeded','failed','not_observed'].includes(String(raw.raw_state_read))
      || !['partial_binding','read_failed','control_failed','ambiguous_source','legacy_unverified'].includes(String(raw.reason))) return null;
  } else return null;
  return Object.freeze({ ...raw }) as unknown as RunKstarProvenanceResolutionV1;
}

function normalizeRecord(raw: unknown, expected?: { cid: string; runId: string }): RunRecord | null {
  if (!plainObject(raw) || raw.version !== 1 || !safeId(raw.run_id) || !safeId(raw.cid)) return null;
  if (expected && (raw.cid !== expected.cid || raw.run_id !== expected.runId)) return null;
  if (!validIso(raw.created_at) || !validIso(raw.updated_at)) return null;
  const inputSnapshot = decodeInputSnapshot(raw.input_snapshot, String(raw.run_id));
  if (!inputSnapshot) return null;
  if (raw.owner_final_delivery_step_id !== undefined
    && (!inputSnapshot.personal_bot_owner_id || !safeId(raw.owner_final_delivery_step_id))) return null;
  if (raw.submitted_text !== inputSnapshot.submitted_text
    || JSON.stringify(raw.member_agent_ids) !== JSON.stringify(inputSnapshot.member_agent_ids)
    || JSON.stringify(raw.mention_agent_ids) !== JSON.stringify(inputSnapshot.mention_agent_ids)
    || JSON.stringify(raw.mention_order) !== JSON.stringify(inputSnapshot.mention_order)
    || JSON.stringify(raw.external_agent_ids) !== JSON.stringify(inputSnapshot.external_agent_ids)
    || JSON.stringify(raw.source_configs) !== JSON.stringify(inputSnapshot.source_configs)
    || raw.requires_sequential !== inputSnapshot.requires_sequential) return null;
  if (!Number.isSafeInteger(raw.corrections) || Number(raw.corrections) < 0) return null;
  if (!Array.isArray(raw.actors) || !RUN_STATUSES.has(raw.status as RunRecord['status'])) return null;
  const actors: RunActorRecord[] = [];
  for (const value of raw.actors) {
    const actor = decodeActor(value);
    if (!actor || actors.some((item) => item.agent_id === actor.agent_id)) return null;
    actors.push(actor);
  }
  if (inputSnapshot.direct_delivery && (raw.owner_final_delivery_step_id !== undefined
    || actors.length !== inputSnapshot.mention_agent_ids.length
    || actors.some(actor => !inputSnapshot.mention_agent_ids.includes(actor.agent_id)))) return null;
  const consumption = raw.invite_consumption;
  if (consumption !== undefined && (!plainObject(consumption) || !safeId(consumption.submitRequestId)
    || !safeId(consumption.deliveryRunId) || !inputSnapshot.collaboration_invite || inputSnapshot.direct_delivery
    || raw.status !== 'stopped' || actors[0]?.reason !== 'invite_confirmed')) return null;
  const provenance = raw.kstar_provenance_resolution === undefined ? undefined : decodeKstarProvenanceResolution(raw.kstar_provenance_resolution, {
    cid: raw.cid as string, run_id: raw.run_id as string, input_snapshot: inputSnapshot, actors,
    ...(typeof raw.owner_final_delivery_step_id === 'string' ? { owner_final_delivery_step_id: raw.owner_final_delivery_step_id } : {}),
  });
  if (raw.kstar_provenance_resolution !== undefined && !provenance) return null;
  let executionLedger: RunExecutionLedger | undefined;
  if (raw.execution_ledger !== undefined) {
    const candidate = raw.execution_ledger;
    if (!validExecutionLedger(candidate)) return null;
    executionLedger = candidate;
  }
  let dependencyVersions: DependencyVersionLedger | undefined;
  if (raw.dependency_versions !== undefined) {
    if (!isDependencyVersionLedger(raw.dependency_versions)) return null;
    dependencyVersions = structuredClone(raw.dependency_versions);
  }
  if (raw.actor_report_enqueued !== undefined && typeof raw.actor_report_enqueued !== 'boolean') return null;
  if (raw.actor_report_requested !== undefined && typeof raw.actor_report_requested !== 'boolean') return null;
  let summary: RunSummary | undefined;
  if (raw.summary !== undefined) {
    const decoded = normalizeSummary(raw.summary);
    if (!decoded) return null;
    summary = decoded;
  }
  let summaryPublication: RunSummaryPublication | undefined;
  if (raw.summary_publication !== undefined) {
    if (!summary || !plainObject(raw.summary_publication)) return null;
    const publicationStatus = raw.summary_publication.status;
    const messageId = raw.summary_publication.message_id;
    const rawPublicationId = raw.summary_publication.publication_id;
    const publicationId = rawPublicationId === undefined
      ? legacyRunSummaryPublicationId(raw.run_id as string)
      : rawPublicationId;
    if ((publicationStatus !== 'pending' && publicationStatus !== 'published')
      || messageId !== runSummaryMessageId(raw.run_id as string)
      || !safeId(publicationId)) return null;
    summaryPublication = {
      status: publicationStatus,
      message_id: messageId,
      publication_id: publicationId as string,
    };
  }
  return {
    version: 1,
    run_id: raw.run_id as string,
    cid: raw.cid as string,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    input_snapshot: inputSnapshot,
    submitted_text: inputSnapshot.submitted_text,
    member_agent_ids: inputSnapshot.member_agent_ids,
    mention_agent_ids: inputSnapshot.mention_agent_ids,
    mention_order: inputSnapshot.mention_order,
    external_agent_ids: inputSnapshot.external_agent_ids,
    ...(inputSnapshot.source_configs ? { source_configs: inputSnapshot.source_configs } : {}),
    requires_sequential: inputSnapshot.requires_sequential,
    corrections: Number(raw.corrections),
    actors,
    ...(dependencyVersions ? { dependency_versions: dependencyVersions } : {}),
    ...(provenance ? { kstar_provenance_resolution: provenance } : {}),
    ...(executionLedger !== undefined ? { execution_ledger: structuredClone(executionLedger) } : {}),
    ...(consumption ? { invite_consumption: consumption as unknown as InviteConsumption } : {}),
    status: raw.status as RunRecord['status'],
    ...(raw.interruption_reason === 'application_interrupted' ? { interruption_reason: 'application_interrupted' as const } : {}),
    ...(raw.actor_report_enqueued === true ? { actor_report_enqueued: true } : {}),
    ...(raw.actor_report_requested === true ? { actor_report_requested: true } : {}),
    ...(summary ? { summary } : {}),
    ...(summaryPublication ? { summary_publication: summaryPublication } : {}),
    ...(typeof raw.owner_final_delivery_step_id === 'string' ? { owner_final_delivery_step_id: raw.owner_final_delivery_step_id } : {}),
  };
}

function normalizeArtifactIds(value: unknown): string[] {
  const out: string[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

function normalizeSummary(value: unknown): RunSummary | null {
  if (!plainObject(value) || !Array.isArray(value.contributed) || !Array.isArray(value.missing)) return null;
  const contributed: RunSummary['contributed'] = [];
  for (const item of value.contributed) {
    if (!plainObject(item) || !safeId(item.agent_id)
      || !Number.isSafeInteger(item.messages) || Number(item.messages) < 0) return null;
    const artifacts = decodeNonEmptyStrings(item.artifacts);
    if (!artifacts) return null;
    contributed.push({ agent_id: item.agent_id as string, messages: Number(item.messages), artifacts });
  }
  const missing: RunSummary['missing'] = [];
  for (const item of value.missing) {
    if (!plainObject(item) || !safeId(item.agent_id) || typeof item.reason !== 'string' || !item.reason) return null;
    if (item.terminal !== undefined && !RUN_TERMINALS.has(item.terminal as RunActorTerminal)) return null;
    missing.push({
      agent_id: item.agent_id as string,
      reason: item.reason,
      ...(item.terminal !== undefined ? { terminal: item.terminal as RunActorTerminal } : {}),
    });
  }
  return { contributed, missing };
}

/** 提交被接受时建立 run；成员/点名/配置在这里冻结（FR-014/016）。 */
export async function createRun(input: CreateRunInput): Promise<RunRecord | null> {
  if (!safeId(input.uid) || !safeId(input.cid)) return null;
  const memberAgentIds = normalizeIds(input.memberAgentIds);
  const mentionAgentIds = normalizeIds(input.mentionAgentIds);
  const externalAgentIds = normalizeIds(input.externalAgentIds);
  if (input.directDelivery && (!mentionAgentIds.length || input.personalBotOwnerId && !input.personalBotRoot
    || mentionAgentIds.some(id => !memberAgentIds.includes(id) || id === 'commander' || id === 'user'))) return null;
  if (input.personalBotOwnerId !== undefined && (!safeId(input.personalBotOwnerId)
    || !input.collaborationInvite && !memberAgentIds.includes(input.personalBotOwnerId)
    || (!input.directDelivery && !mentionAgentIds.includes(input.personalBotOwnerId))
    || externalAgentIds.includes(input.personalBotOwnerId))) return null;
  const attachmentIds = Array.from(new Set(
    (input.attachmentIds || []).filter(validAttachmentLocator),
  ));
  const attachmentDescriptors: RunAttachmentDescriptor[] = [];
  for (const raw of input.attachmentDescriptors || []) {
    const decoded = decodeAttachment(raw);
    if (!decoded || attachmentDescriptors.some((item) => item.id === decoded.id)) return null;
    attachmentDescriptors.push(decoded);
  }
  for (const id of attachmentIds) {
    if (!attachmentDescriptors.some((item) => item.id === id)) {
      attachmentDescriptors.push({ id, name: id });
    }
  }
  const references: RunReferenceDescriptor[] = [];
  for (const raw of input.references || []) {
    const decoded = decodeReference(raw);
    if (!decoded) return null;
    references.push(decoded);
  }
  let sourceConfigs: Record<string, RunExecutionConfig> | undefined;
  if (input.sourceConfigs) {
    const decoded = decodeSourceConfigs(input.sourceConfigs);
    if (!decoded) return null;
    sourceConfigs = decoded;
  }
  const runId = input.runId || runIdOf();
  if (!safeId(runId)) return null;
  const now = nowIso();
  const actors: RunActorRecord[] = [];
  // 派发对象先按「点名」登记；无点名时成员就是候选范围，实际派发由 bus 决定。
  for (const id of (mentionAgentIds.length ? mentionAgentIds : [])) {
    actors.push({ agent_id: id, dispatched: [], attempts: 0, terminal: 'pending' });
  }
  const routine = input.routineSubmission === undefined ? undefined : decodeRoutineOrigin(input.routineSubmission);
  if (routine === null) return null;
  const inputSnapshot: RunInputSnapshot = {
    ...(input.collaborationInvite ? { collaboration_invite: input.collaborationInvite } : {}),
    ...taskLearningMetadata({task_learning_deny_refs:input.taskLearningDenyRefs}),
    ...(routine ? {routine_submission:routine} : {}),
    ...(input.personalBotOwnerId ? { personal_bot_owner_id: input.personalBotOwnerId } : {}),
    ...(input.directDelivery ? { direct_delivery: true as const } : {}),
    ...(input.personalBotRoot && input.personalBotOwnerId ? { personal_bot_root: true as const } : {}),
    submitted_text: String(input.submittedText || ''),
    member_agent_ids: memberAgentIds,
    mention_agent_ids: mentionAgentIds,
    mention_order: mentionAgentIds.length ? mentionAgentIds : [],
    ...(input.dependencySteps ? { dependency_steps: input.dependencySteps } : {}),
    external_agent_ids: externalAgentIds,
    ...(sourceConfigs ? { source_configs: sourceConfigs } : {}),
    attachment_ids: attachmentIds,
    attachments: attachmentDescriptors,
    references,
    requires_sequential: input.requiresSequential === true,
  };
  if (input.collaborationInvite && !decodeInputSnapshot(inputSnapshot, runId)) return null;
  const record: RunRecord = {
    version: 1,
    run_id: runId,
    cid: input.cid,
    created_at: now,
    updated_at: now,
    input_snapshot: inputSnapshot,
    submitted_text: inputSnapshot.submitted_text,
    member_agent_ids: inputSnapshot.member_agent_ids,
    mention_agent_ids: inputSnapshot.mention_agent_ids,
    mention_order: inputSnapshot.mention_order,
    external_agent_ids: inputSnapshot.external_agent_ids,
    ...(inputSnapshot.source_configs ? { source_configs: inputSnapshot.source_configs } : {}),
    requires_sequential: inputSnapshot.requires_sequential,
    corrections: 0,
    actors,
    status: 'running',
  };
  if (input.collaborationInvite && !input.directDelivery) {
    setInviteOutcome(record, input.inviteUnavailable ? 'invite_unavailable' : 'waiting_user');
  }
  const file = runFileOf(input.uid, input.cid, runId, input.projectHint);
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await runRecordLock(file).runExclusive(async () => writeJson(file, record));
  } catch (err) {
    // run 记录是审计与协作范围的载体，但写失败不能阻断用户提交本身。
    log.warn(`create run failed cid=${maskId(input.cid)}: ${(err as Error).message}`);
    return null;
  }
  log.info('run created', {
    cid: maskId(input.cid),
    run_id: maskId(runId),
    members: memberAgentIds.length,
    mentions: mentionAgentIds.length,
    external: externalAgentIds.length,
    sequential: record.input_snapshot.requires_sequential,
  });
  await recoverAbandonedCommanderRuns(input.uid, input.cid, Date.now() - process.uptime() * 1000, runId, input.projectHint);
  return record;
}

function setInviteOutcome(record: RunRecord, reason: string): void {
  const actor = record.actors[0];
  record.status = reason === 'waiting_user' || reason === 'invite_unavailable' ? 'blocked' : 'stopped';
  actor.terminal = record.status;
  actor.reason = reason;
  record.summary = { contributed: [], missing: [{ agent_id: actor.agent_id, reason }] };
}

/** Both history and the strict assistant lifecycle reader must see expiry
 * even when the app was closed for the whole TTL. Neither reader owns writes. */
function projectInviteExpiry(record: RunRecord): void {
  const invite = record.input_snapshot.collaboration_invite;
  if (invite && !record.input_snapshot.direct_delivery && record.status === 'blocked'
    && record.actors[0]?.reason === 'waiting_user' && Date.parse(invite.expiresAt) <= Date.now()) {
    setInviteOutcome(record, 'invite_expired');
  }
}

/** Host waits never run a worker. A confirmation closes the wait as
 * superseded; only the linked delivery Run can earn a completed outcome. */
export async function settleCollaborationInvite(
  uid: string, cid: string, invite: CollaborationInviteOrigin, reason: string,
  consumption?: InviteConsumption, isCurrent?: () => boolean,
): Promise<void> {
  const matches = (record: RunRecord | null) => {
    const origin = record?.input_snapshot.collaboration_invite;
    return !!origin && !record.input_snapshot.direct_delivery && origin.inviteId === invite.inviteId
      && origin.sourceMessageId === invite.sourceMessageId && origin.spaceId === invite.spaceId
      && origin.expiresAt === invite.expiresAt && origin.createdAt === invite.createdAt
      && origin.resourceFingerprint === invite.resourceFingerprint;
  };
  const settled = (record: RunRecord | null) => matches(record)
    && record!.actors[0]?.reason === reason && isDeepStrictEqual(record!.invite_consumption, consumption);
  if ((reason === 'invite_confirmed') !== !!consumption) throw new Error('invalid invitation consumption');
  const saved = await updateRun(uid, cid, invite.sourceRunId, record => {
    if (!matches(record) || record.status !== 'blocked' || record.actors[0]?.reason !== 'waiting_user') return null;
    if (consumption) {
      if (Date.parse(invite.expiresAt) <= Date.now()) return null;
      record.invite_consumption = consumption;
    }
    setInviteOutcome(record, reason);
    return record;
  }, undefined, (_, persisted) => {
    if (!settled(persisted) && !(persisted?.status === 'stopped' && !consumption && matches(persisted)
      && reason !== 'invite_cancelled' && reason !== 'invite_unavailable')) throw new Error('invitation settlement conflict');
  }, isCurrent);
  if (!saved) throw new Error('invitation settlement failed');
}

/**
 * Whether the commander still owes a reporting round for this run (R-11).
 *
 * Rule chosen by the requirement owner on 2026-10-13: the commander waits for the
 * actors **it dispatched**, and reports once they are finished — the mechanism
 * this agent uses for its own sub-agents (dispatch returns a handle; completion
 * wakes the parent; the parent reports). Therefore:
 *
 *   - no explicit asynchronous parent report request → do not wake Commander;
 *   - any actor still `pending`  → not yet: keep waiting (the run is not owed a
 *     report while a worker can still deliver);
 *   - all actors terminal, but nothing contributed → nothing to report;
 *   - all actors terminal and at least one contributed → report exactly once
 *     (`actor_report_enqueued` is the anti-flap latch).
 *
 * Pure: takes the record, returns a decision. No clocks, so the caller stays free
 * to apply the existing idle/turn budgets rather than a wall-clock timeout.
 */
export function shouldEnqueueActorReport(record: RunRecord | null | undefined): boolean {
  if (!record || record.input_snapshot.direct_delivery || record.actor_report_requested !== true || record.actor_report_enqueued) return false;
  const actors = Array.isArray(record.actors) ? record.actors : [];
  if (actors.length === 0) return false;
  if (actors.some((actor) => actor.terminal === 'pending')) return false;
  // A user decision is a suspended workflow, not a completed contribution.
  // The Agent already surfaced the question; waking the commander here causes
  // premature synthesis and a second deliverable before the decision arrives.
  if (actors.some((actor) => actor.terminal === 'blocked' && actor.reason === 'waiting_user')) return false;
  return actors.some((actor) => (
    (actor.produced?.messages ?? 0) > 0 || (actor.produced?.artifacts?.length ?? 0) > 0
  ));
}

/** Persist report ownership before an asynchronous Commander dispatch starts. */
export async function requestActorReport(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  return updateRun(uid, cid, runId, (record) => {
    if (record.status !== 'running') return record;
    return { ...record, actor_report_requested: true };
  }, projectHint);
}

/** Latch the reporting round so one dispatch batch reports once (R-11). */
export async function markActorReportEnqueued(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  return updateRun(uid, cid, runId, (record) => ({ ...record, actor_report_enqueued: true }), projectHint);
}

export async function readRun(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  if (!safeId(uid) || !safeId(cid) || !safeId(runId)) return null;
  try {
    const raw = await readJson(runFileOf(uid, cid, runId, projectHint));
    const record = normalizeRecord(raw, { cid, runId });
    if (record) projectInviteExpiry(record);
    return record;
  } catch {
    return null;
  }
}

export interface RecordDependencyVersionConsumptionInput {
  /** Downstream step in this root run. */
  step_id: string;
  agent_id: string;
  /** Downstream turn that received the inputs. */
  turn_id: string;
  inputs: readonly DependencyDeliveryVersion[];
}

/**
 * A consumption is evidence only while both its downstream turn and every
 * source turn are still the latest dispatched turn of their actor. A newer
 * dispatch means the old read is late: it must not be recorded and must not
 * attach to the newer turn. Checked again under the Run lock before writing.
 */
function consumptionUsesLatestDispatches(
  record: RunRecord,
  consumption: { agent_id: string; turn_id: string; inputs: readonly DependencyDeliveryVersion[] },
): boolean {
  const consumer = record.actors.find(actor => actor.agent_id === consumption.agent_id);
  if (!consumer || consumer.dispatched.at(-1) !== consumption.turn_id) return false;
  return consumption.inputs.every(input => (
    record.actors.find(actor => actor.agent_id === input.agent_id)?.dispatched.at(-1) === input.turn_id
  ));
}

function sameDependencyConsumptionInputs(
  existing: { inputs: readonly DependencyDeliveryVersion[] },
  consumption: { inputs: readonly DependencyDeliveryVersion[] },
): boolean {
  return existing.inputs.length === consumption.inputs.length
    && existing.inputs.every((value, index) => (
      sameDependencyDeliveryVersion(value, consumption.inputs[index]!)
    ));
}

/**
 * Freeze the verified upstream witnesses one dependent turn received.
 *
 * The first write for a (step, agent, turn) is the consumption: a replay with
 * the same inputs is an idempotent no-op, while a conflicting set of inputs is
 * rejected. The caller may not overwrite a frozen witness when a later version
 * of an upstream appears; that difference is what identifies a stale delivery.
 * A repeated read returns the stored record without rewriting it.
 */
export async function recordDependencyVersionConsumption(
  uid: string,
  cid: string,
  runId: string,
  input: RecordDependencyVersionConsumptionInput,
): Promise<RunRecord | null> {
  if (!safeId(uid) || !safeId(cid) || !safeId(runId) || !input || typeof input !== 'object') return null;
  const consumption = canonicalDependencyConsumption({
    step_id: input.step_id,
    agent_id: input.agent_id,
    turn_id: input.turn_id,
    inputs: input.inputs,
    recorded_at: nowIso(),
  });
  if (!consumption) return null;
  // Fast path: a replayed read changes nothing on disk (no updated_at churn).
  const current = await readRun(uid, cid, runId);
  if (!current || !consumptionUsesLatestDispatches(current, consumption)) return null;
  const existing = current.dependency_versions?.consumptions.find(entry => (
    entry.step_id === consumption.step_id
    && entry.agent_id === consumption.agent_id
    && entry.turn_id === consumption.turn_id
  ));
  if (existing) {
    return sameDependencyConsumptionInputs(existing, consumption) ? current : null;
  }
  let rejected = false;
  const result = await updateRun(uid, cid, runId, (record) => {
    // Recheck under the Run lock: a newer dispatch may have landed between the
    // relay read and this write. Never record a late turn against a newer one.
    if (!consumptionUsesLatestDispatches(record, consumption)) {
      rejected = true;
      return null;
    }
    const ledger = record.dependency_versions ?? {
      version: 1 as const,
      consumptions: [],
      supersessions: [],
    };
    const existingLocked = ledger.consumptions.find((entry) => (
      entry.step_id === consumption.step_id
      && entry.agent_id === consumption.agent_id
      && entry.turn_id === consumption.turn_id
    ));
    if (existingLocked) {
      if (!sameDependencyConsumptionInputs(existingLocked, consumption)) {
        rejected = true;
        return null;
      }
      return null; // an exactly-equal concurrent writer won; rewrite nothing
    }
    record.dependency_versions = {
      version: 1,
      consumptions: [...ledger.consumptions, consumption],
      supersessions: ledger.supersessions,
    };
    return record;
  });
  return result && !rejected ? result : null;
}

/** 只读最近一次运行的 id（历史回读/调试用，不做聚合索引）。 */
export async function listRunIds(
  uid: string,
  cid: string,
  projectHint?: string | null,
): Promise<string[]> {
  try {
    const dir = runsDirOf(uid, cid, projectHint);
    const entries = await fsp.readdir(dir);
    return entries
      .filter((name) => name.endsWith('.json') && safeId(name.slice(0, -5)))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
}

/** 读改写一个 run：并发安全（同一 run 的回合终态可能同时到达）。 */
export async function updateRun(
  uid: string,
  cid: string,
  runId: string,
  mutate: (record: RunRecord) => RunRecord | null | Promise<RunRecord | null>,
  projectHint?: string | null,
  // Optional authoritative receipt verification stays under this same lock,
  // including no-op replay. The callback must not reacquire the run lock.
  verifyPersisted?: (expected: RunRecord, persisted: RunRecord | null) => void | Promise<void>,
  isCurrent?: () => boolean,
): Promise<RunRecord | null> {
  if (!safeId(uid) || !safeId(cid) || !safeId(runId)) return null;
  const file = runFileOf(uid, cid, runId, projectHint);
  try {
    return await runRecordLock(file).runExclusive(async () => {
      const current = normalizeRecord(await readJson(file), { cid, runId });
      if (!current) return null;
      const frozenInput = JSON.stringify(current.input_snapshot);
      const next = await mutate(current);
      if (!next) {
        if (verifyPersisted) await verifyPersisted(current, normalizeRecord(await readJson(file), { cid, runId }));
        return current;
      }
      if (JSON.stringify(next.input_snapshot) !== frozenInput) {
        throw new Error('run input snapshot is immutable');
      }
      next.updated_at = nowIso();
      const decoded = normalizeRecord(next, { cid, runId });
      if (!decoded) throw new Error('invalid run record mutation');
      await writeJson(file, decoded, isCurrent);
      if (verifyPersisted) await verifyPersisted(decoded, normalizeRecord(await readJson(file), { cid, runId }));
      return decoded;
    });
  } catch (err) {
    log.warn(`update run failed run=${maskId(runId)}: ${(err as Error).message}`);
    return null;
  }
}

/** A submission-wide barrier, derived from existing durable actor evidence.
 * Only the explicit host retry path clears that actor's reason. No new run or
 * workflow step/anonymous target can erase the original unknown execution. */
export function hasRunExecutionUncertainty(record: RunRecord | null | undefined): boolean {
  return !!record?.actors.some(actor => actor.reason === 'p3394_execution_uncertain');
}

/** 记录一次派发：actor 不存在则补建（协调者也可能被点名派发）。 */
export async function recordRunDispatch(
  uid: string,
  cid: string,
  runId: string,
  agentId: string,
  turnId: string,
  projectHint?: string | null,
  options: { ownerFinalDelivery?: boolean; isCurrent?: () => boolean } = {},
): Promise<RunRecord | null> {
  if (!safeId(agentId) || !turnId) return null;
  return updateRun(uid, cid, runId, (record) => {
    let actor = record.actors.find((a) => a.agent_id === agentId);
    if (record.input_snapshot.direct_delivery && !actor) return null;
    if (hasRunExecutionUncertainty(record)) return record;
    // Stop/removal is a durable dispatch guard, not merely a UI state. A
    // delayed Wake approval or post-turn callback may arrive after abort;
    // recording that late dispatch would make the stopped actor look revived
    // and undermine restart recovery. Only prepareRunRetry may reopen it.
    const ownerFinal = !record.input_snapshot.direct_delivery && options.ownerFinalDelivery === true
      && record.input_snapshot.personal_bot_owner_id === agentId && actor?.terminal === 'done';
    if (record.status !== 'running' || (actor && actor.terminal !== 'pending' && !ownerFinal)) return record;
    if (ownerFinal && actor) actor.terminal = 'pending';
    if (!actor) {
      actor = { agent_id: agentId, dispatched: [], attempts: 0, terminal: 'pending' };
      record.actors.push(actor);
    }
    if (!actor.dispatched.includes(turnId)) {
      delete record.owner_final_delivery_step_id;
      delete record.kstar_provenance_resolution;
      actor.dispatched.push(turnId);
      actor.attempts += 1;
    }
    return record;
  }, projectHint, undefined, options.isCurrent);
}

/** Only the host's successful final handoff path calls this. Earlier owner
 * participation does not authorize a completed business delivery. */
export async function recordPersonalBotFinalDelivery(
  uid: string, cid: string, runId: string, ownerId: string, stepId: string,
  provenance?: RunKstarProvenanceResolutionV1,
): Promise<void> {
  if (!safeId(stepId)) throw new Error('invalid owner delivery step');
  if (!(await readRun(uid, cid, runId))?.input_snapshot.personal_bot_owner_id) return;
  const updated = await updateRun(uid, cid, runId, record => {
    if (!record.input_snapshot.personal_bot_owner_id) return record;
    if (record.status !== 'running' || record.input_snapshot.personal_bot_owner_id !== ownerId
      || record.actors.find(actor => actor.agent_id === ownerId)?.terminal !== 'done') {
      throw new Error('personal bot final delivery is not settled');
    }
    record.owner_final_delivery_step_id = stepId;
    // The original formal delivery owner settles this metadata in the SAME
    // short Run write. No later lifecycle read may relabel this source.
    if (provenance) {
      const decoded = decodeKstarProvenanceResolution(provenance, record);
      if (!decoded) throw new Error('personal bot provenance resolution is invalid');
      if (record.kstar_provenance_resolution && !isDeepStrictEqual(record.kstar_provenance_resolution, decoded)) {
        throw new Error('personal bot provenance resolution already frozen');
      }
      record.kstar_provenance_resolution = decoded;
    } else delete record.kstar_provenance_resolution;
    return record;
  });
  if (!updated || (updated.input_snapshot.personal_bot_owner_id && updated.owner_final_delivery_step_id !== stepId)) {
    throw new Error('personal bot final delivery receipt unavailable');
  }
}

export interface RecordRunActorTerminalInput {
  terminal: Exclude<RunActorTerminal, 'pending'>;
  reason?: string;
  messages?: number;
  artifacts?: string[];
  /** A projected cancellation may only settle an existing, pending member.
   * Explicit stop and retry remain owned by their original dispatch paths. */
  projectedCancellation?: true;
  /** Trusted local dispatch ownership, not persisted as new actor fields. */
  executionTurnId?: string;
  executionRetryOperationId?: string;
}

function applyActorTerminal(actor: RunActorRecord, input: RecordRunActorTerminalInput): void {
  actor.terminal = input.terminal;
  delete actor.retry_operation_id;
  if (input.reason) actor.reason = String(input.reason);
  else delete actor.reason;
  actor.produced = {
    messages: Math.max(0, Number.isFinite(input.messages) ? Number(input.messages) : 0),
    artifacts: normalizeArtifactIds([...(input.artifacts || [])]),
  };
}

/** The activity and form probes are asynchronous. Compare ownership under the
 * run lock, without treating our own closure of a sibling as a new attempt. */
export async function closePendingRunActorAtBoot(
  uid: string, snapshot: RunRecord, agentId: string, reason: string,
): Promise<boolean> {
  const observed = snapshot.actors.find(actor => actor.agent_id === agentId);
  if (observed?.terminal !== 'pending' || !safeId(agentId)) return false;
  let changed = false;
  const saved = await updateRun(uid, snapshot.cid, snapshot.run_id, record => {
    const actor = record.actors.find(candidate => candidate.agent_id === agentId);
    if (record.status !== snapshot.status || (record.status !== 'running' && record.status !== 'blocked')
      || actor?.terminal !== 'pending' || actor.reason === 'p3394_execution_uncertain'
      || !isDeepStrictEqual(actor, observed)
      || !isDeepStrictEqual(record.execution_ledger, snapshot.execution_ledger)) return null;
    applyActorTerminal(actor, { terminal: 'blocked', reason });
    changed = true;
    return record;
  });
  // updateRun returns the current record on a no-op, and null on a failed write.
  return changed && saved !== null;
}

/** 记录 actor 的权威终态与实际产出。已停止的 actor 不会被迟到回调覆盖。 */
export async function recordRunActorTerminal(
  uid: string,
  cid: string,
  runId: string,
  agentId: string,
  input: RecordRunActorTerminalInput,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  if (!safeId(agentId)) return null;
  const updated = await updateRun(uid, cid, runId, (record) => {
    let actor = record.actors.find((candidate) => candidate.agent_id === agentId);
    if (input.projectedCancellation && (input.terminal !== 'stopped' || record.status !== 'running'
      || actor?.terminal !== 'pending' || actor.retry_operation_id || actor.dispatched.length)) return null;
    if (input.reason === 'p3394_execution_uncertain' && input.executionTurnId !== undefined) {
      const locallyStopped = actor?.terminal === 'stopped' || actor?.terminal === 'removed';
      const ownsRetry = actor?.retry_operation_id === input.executionRetryOperationId;
      if (!actor || !input.executionTurnId || actor.dispatched[actor.dispatched.length - 1] !== input.executionTurnId
        || !ownsRetry || actor.terminal === 'done') return record;
      if (locallyStopped) {
        // The owned late receipt adds diagnosis only. Local terminal, run state,
        // contribution, dispatch count and retry state remain authoritative.
        actor.reason = 'p3394_execution_uncertain';
        return record;
      }
    }
    if (record.input_snapshot.direct_delivery && (!actor || record.status !== 'running' || actor.terminal !== 'pending')) return null;
    if (!actor) {
      actor = { agent_id: agentId, dispatched: [], attempts: 0, terminal: 'pending' };
      record.actors.push(actor);
    }
    if (input.executionTurnId !== undefined && (actor.dispatched.at(-1) !== input.executionTurnId
      || actor.retry_operation_id !== input.executionRetryOperationId)) return record;
    if (actor.reason === 'p3394_execution_uncertain') return record;
    if (actor.terminal === 'stopped' || actor.terminal === 'removed') return record;
    if (actor.terminal === 'done') return null;
    applyActorTerminal(actor, input);
    return record;
  }, projectHint);
  // A settled terminal may be the first moment a new upstream version exists.
  // Reconcile only when this run already has a consumption ledger; a legacy
  // run stays untouched, and a failed evidence read leaves the ledger as it
  // was (never inventing freshness). This writes only version history.
  if (updated?.dependency_versions?.consumptions.length) {
    try {
      const { reconcileRunDependencyVersions } = await import('./group-relay');
      await reconcileRunDependencyVersions(uid, cid, runId);
      return (await readRun(uid, cid, runId, projectHint)) ?? updated;
    } catch {
      // Reconciliation is additive evidence; the terminal write already won.
    }
  }
  return updated;
}

/** 按真实终态收口 run，生成可持久化的贡献/缺失清单。 */
/**
 * Finalize a run and make its group-chat task follow the run's derived terminal,
 * so a finished run never leaves a task reported as executing. Kept as a thin
 * wrapper around `finalizeRunRecord` because run finalization has several
 * callers and the convergence must apply to every one of them.
 */
export async function finalizeRun(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  const finalized = await finalizeRunRecord(uid, cid, runId, projectHint);
  if(finalized?.status==='running')return finalized;
  if (finalized) {
    const turn = durableRunOutcome(finalized);
    if (finalized.input_snapshot.personal_bot_owner_id || finalized.input_snapshot.direct_delivery) {
      // Each durable personal run owns its own observed root, even if several
      // submissions share the transient conversation execution window.
      const { listCogSeedTasks } = await import('../cogseed_backend/task-store');
      const { groupChatTaskBridge } = await import('../cogseed_backend/group-chat-task-bridge');
      const roots = (await listCogSeedTasks(uid)).filter(task => task.ownerId === uid
        && task.conversationId === cid && task.executionKind === 'group-chat' && task.groupChatRunId === runId
        && !task.parentTaskId && !task.archivedAt && !['completed', 'cancelled'].includes(task.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.taskId.localeCompare(a.taskId));
      if (roots[0]) await groupChatTaskBridge.finishTask({ userId: uid, taskId: roots[0].taskId,
        status: turn });
      return finalized;
    }
    const outcome = taskStatusFromTurn(turn);
    // Dynamic import: group_chat must not gain a static dependency on the
    // cogseed backend at module load (the backend already imports this layer).
    const { convergeCogSeedTaskForRun } = await import('../cogseed_backend/task-store');
    await convergeCogSeedTaskForRun(uid, {
      runId: (finalized as { run_id?: string }).run_id || runId,
      outcome,
      conversationId: cid,
      errorCode: `run_${finalized.status}`,
    }).catch(() => null);
  }
  return finalized;
}

async function finalizeRunRecord(
  uid: string,
  cid: string,
  runId: string,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  return updateRun(uid, cid, runId, async (record) => {
    if (record.input_snapshot.collaboration_invite && !record.input_snapshot.direct_delivery) return null;
    // Recheck under the Run owner: a delayed UI projection is not proof that
    // an exact direct Runtime task finished. Never reopen a terminal Run.
    if(record.status==='running' && await (await import('../cogseed_backend/direct-native-form')).hasDirectNativeRunProtection(uid,cid,runId))return null;
    const authoritativeStatus = record.status === 'running' ? null : record.status;
    // Direct replies can finish independently. A counter, a process event or
    // a previous attempt is never evidence of delivery to the user.
    if (record.input_snapshot.direct_delivery && !authoritativeStatus) {
      const completed = record.actors.filter(actor => actor.terminal === 'done');
      if (completed.length) {
        const file = conversationLayout(uid, cid, projectHint).messageFile;
        const inspection = await inspectDirectDeliveries({
          messageFile: file,
          runId: record.run_id,
          snapshot: record.input_snapshot,
          actors: completed,
        });
        // The delivery decision lives with the evidence reader in
        // direct-delivery. All reads above and all writes below stay inside
        // this Run lock so a concurrent retry cannot split the judgement.
        for (const decision of decideDirectDeliverySettlement(completed, inspection)) {
          const actor = record.actors.find(candidate => candidate.agent_id === decision.agent_id);
          if (!actor) continue;
          if (decision.reason === 'allowed_silence') {
            // Only an allowed optional discussion reaches here, and only with
            // another actor's real delivery. The ack is not a contribution.
            actor.produced = { messages: 0, artifacts: [] };
            actor.reason = 'allowed_silence';
            continue;
          }
          if (decision.outcome === 'delivered') {
            // The durable final message is authoritative. A legacy/crashed
            // terminal receipt may have missed the message counter.
            if (decision.produced) actor.produced = decision.produced;
            continue;
          }
          actor.terminal = 'blocked';
          actor.reason = decision.reason;
        }
      }
    }
    const contributed: RunSummary['contributed'] = [];
    const missing: RunSummary['missing'] = [];
    const supersededTurns = new Map<string, Set<string>>();
    for (const entry of record.dependency_versions?.supersessions ?? []) {
      let turns = supersededTurns.get(entry.agent_id);
      if (!turns) {
        turns = new Set<string>();
        supersededTurns.set(entry.agent_id, turns);
      }
      turns.add(entry.turn_id);
    }
    for (const actor of record.actors) {
      if (actor.terminal === 'done' && actor.reason === 'allowed_silence') continue;
      const latestDispatchedTurn = actor.dispatched.at(-1);
      if (
        actor.terminal === 'done'
        && latestDispatchedTurn !== undefined
        && supersededTurns.get(actor.agent_id)?.has(latestDispatchedTurn)
      ) {
        // The delivery is durable evidence, not a current contribution. Keep
        // the done terminal and produced counts for tracing; a done actor is
        // not retryable, and the existing status derivation must not report a
        // running run as a success. Terminal run status stays authoritative.
        missing.push({ agent_id: actor.agent_id, reason: 'dependency_superseded' });
        continue;
      }
      const produced = actor.produced || { messages: 0, artifacts: [] };
      if (
        actor.terminal === 'done'
        && (produced.messages > 0 || produced.artifacts.length > 0)
      ) {
        contributed.push({
          agent_id: actor.agent_id,
          messages: produced.messages,
          artifacts: produced.artifacts.slice(),
        });
        continue;
      }
      if (actor.terminal === 'done') {
        missing.push({ agent_id: actor.agent_id, reason: 'no_contribution' });
        continue;
      }
      if (actor.terminal === 'pending') {
        missing.push({ agent_id: actor.agent_id, reason: 'no_terminal' });
        continue;
      }
      missing.push({
        agent_id: actor.agent_id,
        reason: actor.reason || actor.terminal,
      });
    }
    const ownerDeliveryMissing = !!record.input_snapshot.personal_bot_owner_id && !record.input_snapshot.direct_delivery
      && !record.owner_final_delivery_step_id && missing.length === 0;
    if (ownerDeliveryMissing) {
      const ownerId = record.input_snapshot.personal_bot_owner_id!;
      missing.push({ agent_id: ownerId, reason: 'owner_final_delivery_missing' });
      // The process contribution remains durable, but the owner's delivery
      // stage must be selectable by the existing retry machinery.
      const owner = record.actors.find(actor => actor.agent_id === ownerId);
      if (owner && !authoritativeStatus) {
        owner.terminal = 'blocked';
        owner.reason = 'owner_final_delivery_missing';
      }
    }
    record.summary = { contributed, missing };
    if (authoritativeStatus) {
      record.status = authoritativeStatus;
    } else if (record.actors.length > 0 && missing.length === 0) {
      record.status = 'completed';
    } else if (ownerDeliveryMissing || record.actors.some((actor) => actor.terminal === 'blocked')) {
      record.status = 'blocked';
    } else if (
      record.actors.length > 0
      && record.actors.every((actor) => (
        actor.terminal === 'done'
        || actor.terminal === 'stopped'
        || actor.terminal === 'removed'
      ))
      && record.actors.some((actor) => actor.terminal === 'stopped' || actor.terminal === 'removed')
    ) {
      record.status = 'stopped';
    } else if (record.actors.length === 0) {
      // 普通单接收者提交不产生 actor（协调者没被表示为 actor 时）：既没有贡献、
      // 也没有缺失，不能落到最后的 failed —— 否则每条普通消息都会在 runs/ 里
      // 留下一条假失败，后续 Run Center / 支持工具会把它当成失败的协作 run。
      record.status = 'completed';
    } else {
      record.status = 'failed';
    }
    // 状态推导完成后才落定 pending actor：它们仍然是「未完成」，但 run 的
    // 失败/停止判定沿用既有口径（被点名但没跑到的成员不改变 run 状态）。
    // 落成 blocked(no_terminal) 是为了进入可重试终态集合——RETRYABLE_TERMINALS
    // 只含 failed/blocked/stopped/removed，不含 pending，否则会出现
    // 「汇总说它缺失、重试却不带上它」的自相矛盾。
    // 这里包含两种 pending：从未派发的，以及已派发但永远拿不到终态的
    //（例如会话级 abort 清空了队列）。收口本身是静默门槛——没有 in-flight、
    // 队列为空、且没有待审批/已批准的 Wake——所以此刻的 pending 一定是被搁置的，
    // 不是在飞的任务。
    for (const actor of record.actors) {
      if (actor.terminal === 'pending') {
        actor.terminal = 'blocked';
        actor.reason = 'no_terminal';
      }
    }
    if (!record.summary_publication) {
      record.summary_publication = {
        status: 'pending',
        message_id: runSummaryMessageId(record.run_id),
        publication_id: genId12(),
      };
    }
    return record;
  }, projectHint);
}

/**
 * Publish one exact outbox generation while holding the run lock. Stop/retry
 * mutations therefore happen wholly before or wholly after the durable JSONL
 * write, never between snapshot validation and publication acknowledgement.
 */
export async function publishPendingRunSummary(
  uid: string,
  cid: string,
  runId: string,
  publicationId: string,
  publish: (record: RunRecord) => Promise<void>,
  projectHint?: string | null,
): Promise<RunRecord | null> {
  if (!safeId(uid) || !safeId(cid) || !safeId(runId) || !safeId(publicationId)) return null;
  const file = runFileOf(uid, cid, runId, projectHint);
  try {
    return await runRecordLock(file).runExclusive(async () => {
      const current = normalizeRecord(await readJson(file), { cid, runId });
      const publication = current?.summary_publication;
      if (!current
        || !current.summary
        || current.status === 'running'
        || !publication
        || publication.status !== 'pending'
        || publication.publication_id !== publicationId) return current;

      await publish(structuredClone(current));
      publication.status = 'published';
      current.updated_at = nowIso();
      const decoded = normalizeRecord(current, { cid, runId });
      if (!decoded) throw new Error('invalid published run record');
      await writeJson(file, decoded);
      return decoded;
    });
  } catch (err) {
    log.warn(`publish run summary failed run=${maskId(runId)}: ${(err as Error).message}`);
    return null;
  }
}

export interface StopRunInput {
  agentIds?: string[];
  reason?: string;
  terminal?: 'stopped' | 'removed';
  /** The bus still owns the unpublished terminal handoff for this run. */
  finishInProgress?: boolean;
}

export function canStopRun(record: RunRecord, fullRun: boolean, finishInProgress = false): boolean {
  return record.status === 'running' || (fullRun && (
    record.status === 'blocked'
    || (finishInProgress && record.status === 'completed' && record.summary_publication?.status === 'pending')
  ));
}

/** 停止整个 run 或其中指定 actor；已完成的贡献永不回滚。 */
export async function stopRun(
  uid: string,
  cid: string,
  runId: string,
  input: StopRunInput = {},
  projectHint?: string | null,
): Promise<RunRecord | null> {
  const scopedIds = normalizeIds(input.agentIds);
  const fullRun = scopedIds.length === 0;
  const terminal = input.terminal || 'stopped';
  const reason = input.reason || (terminal === 'removed' ? 'member_removed' : 'user_stopped');
  return updateRun(uid, cid, runId, (record) => {
    if (!canStopRun(record, fullRun, input.finishInProgress)) return null;
    const targets = new Set(scopedIds);
    if (fullRun) record.status = 'stopped';
    else {
      // 已收口的 run 不接受按成员的移除墓碑：渲染层可能持有一个过期的「本会话
      // 活跃成员 run」指针，用户取消勾选成员时会发一次按成员的移除。若此时 run
      // 已经终态，那次调用会把一个从未参与该 run 的 agent 塞成 removed，并删掉
      // 已发布的权威汇总，最终在无关消息上冒出一条假「有未完成/被移除」卡片。
      for (const agentId of scopedIds) {
        if (record.actors.some((actor) => actor.agent_id === agentId)) continue;
        record.actors.push({
          agent_id: agentId,
          dispatched: [],
          attempts: 0,
          terminal,
          reason,
        });
      }
    }
    for (const actor of record.actors) {
      if (!fullRun && !targets.has(actor.agent_id)) continue;
      if (actor.terminal === 'done') continue;
      actor.terminal = terminal;
      // Retain the retry owner even before dispatch: a local Stop must not
      // make a newer retry indistinguishable from the original attempt.
      // Local stop/removal does not verify termination of the remote attempt.
      // Keep the submission barrier until that actor is explicitly retried.
      if (actor.reason !== 'p3394_execution_uncertain') actor.reason = reason;
    }
    delete record.summary;
    delete record.summary_publication;
    delete record.owner_final_delivery_step_id;
    delete record.kstar_provenance_resolution;
    return record;
  }, projectHint);
}

const RETRYABLE_TERMINALS = new Set<RunActorTerminal>([
  'failed', 'blocked', 'stopped', 'removed',
]);

/** Pure retry-scope selector shared by the claim writer and state mutation. */
export function retryableRunActorIds(
  record: RunRecord,
  requestedAgentIds?: string[],
): string[] {
  if (record.input_snapshot.collaboration_invite && !record.input_snapshot.direct_delivery) return [];
  const requested = normalizeIds(requestedAgentIds);
  const filter = requested.length ? new Set(requested) : null;
  return record.actors
    .filter((actor) => RETRYABLE_TERMINALS.has(actor.terminal))
    .filter((actor) => !filter || filter.has(actor.agent_id))
    .map((actor) => actor.agent_id);
}

/** The exact actor set one explicit retry reopens and who receives its turn. */
export interface RunActorRetryScope {
  /** Actors whose terminal is reopened. A `done` actor is never included. */
  retry_agent_ids: string[];
  /** Recipients of the durable retry message. */
  recipient_ids: string[];
  /** The original primary assistant had to be reopened to finish delivery. */
  root_owner_resumed: boolean;
  root_owner_id?: string;
}

/**
 * Decide a retry scope from the frozen Run record alone.
 *
 * - Only failed/blocked/stopped/removed actors of the requested set reopen;
 *   completed work, independent branches and their contributions stay as-is.
 * - A personal-root retry always returns to the original primary assistant
 *   (never to the transient collaborator) and reopens that owner only when the
 *   owner itself still owes delivery or is waiting for the user.
 * - Legacy personal runs keep the original owner as the recipient; ordinary
 *   sequential runs without an owner return to the commander.
 *
 * The caller still owns the retry claim / operation locks and the authority
 * check; this is only the actor-selection decision.
 */
export function decideRunActorRetryScope(
  record: RunRecord,
  requestedAgentIds?: string[],
): RunActorRetryScope | null {
  const retryAgentIds = retryableRunActorIds(record, requestedAgentIds);
  if (!retryAgentIds.length) return null;
  const snapshot = record.input_snapshot;
  const rootOwner = !snapshot.direct_delivery && snapshot.personal_bot_root
    ? snapshot.personal_bot_owner_id : undefined;
  const rootOwnerResumed = !!rootOwner && !retryAgentIds.includes(rootOwner)
    && retryableRunActorIds(record, [rootOwner]).length > 0;
  if (rootOwner && rootOwnerResumed) retryAgentIds.push(rootOwner);
  const recipientIds = snapshot.direct_delivery
    ? retryAgentIds
    : snapshot.personal_bot_root
      ? [snapshot.personal_bot_owner_id!]
      : snapshot.personal_bot_owner_id || (snapshot.requires_sequential && retryAgentIds.length > 1)
        ? [COMMANDER_ID]
        : retryAgentIds;
  return {
    retry_agent_ids: retryAgentIds,
    recipient_ids: Array.from(new Set(recipientIds)),
    root_owner_resumed: rootOwnerResumed,
    ...(rootOwner ? { root_owner_id: rootOwner } : {}),
  };
}

/** 只重置未完成终态；已完成 actor 与其产出原样保留。 */
export async function prepareRunRetry(
  uid: string,
  cid: string,
  runId: string,
  requestedAgentIds?: string[],
  retryOperationId?: string,
  projectHint?: string | null,
  isCurrent?: () => boolean,
  options: { requireKnownOutcome?: boolean } = {},
): Promise<{ run: RunRecord; retry_agent_ids: string[] } | null> {
  if (retryOperationId !== undefined && !safeId(retryOperationId)) return null;
  let retryAgentIds: string[] = [];
  const run = await updateRun(uid, cid, runId, (record) => {
    if (options.requireKnownOutcome && hasRunExecutionUncertainty(record)) return null;
    retryAgentIds = retryableRunActorIds(record, requestedAgentIds);
    if (!retryAgentIds.length) return null;
    const targets = new Set(retryAgentIds);
    // Legacy callers may omit the operation id; every explicit reopening still
    // needs a fresh durable local owner to reject receipts from the old attempt.
    const owner = retryOperationId ?? `retry_${genId12()}`;
    for (const actor of record.actors) {
      if (!targets.has(actor.agent_id)) continue;
      // A personal owner waiting on a form is continuing the same work.
      // Its earlier messages still exist if Stop wins before the answer
      // enters the queue. A later terminal receipt replaces these counts.
      const continuingOwner = record.input_snapshot.personal_bot_root
        && actor.agent_id === record.input_snapshot.personal_bot_owner_id
        && actor.terminal === 'blocked' && actor.reason === 'waiting_user';
      actor.terminal = 'pending';
      actor.retry_operation_id = owner;
      delete actor.reason;
      if (!continuingOwner) delete actor.produced;
    }
    record.status = 'running';
    delete record.summary;
    delete record.summary_publication;
    delete record.owner_final_delivery_step_id;
    delete record.kstar_provenance_resolution;
    return record;
  }, projectHint, undefined, isCurrent);
  return run && retryAgentIds.length ? { run, retry_agent_ids: retryAgentIds } : null;
}

/** Close only pre-process ordinary commander runs; live/member runs and completed contributions are untouched. */
export async function recoverAbandonedCommanderRuns(uid: string, cid: string, cutoffMs: number, keepRunId?: string, projectHint?: string | null): Promise<number> {
  if (!Number.isFinite(cutoffMs)) return 0;
  let recovered = 0;
  for (const runId of await listRunIds(uid, cid, projectHint)) {
    if (runId === keepRunId) continue;
    const record = await readRun(uid, cid, runId, projectHint);
    if (!record || record.status !== 'running' || record.actors.length || Date.parse(record.updated_at) >= cutoffMs) continue;
    let changed = false;
    const settled = await updateRun(uid, cid, runId, current => {
      // Recheck under the record lock: a resumed or completed run always wins.
      if (current.status === 'running' && !current.actors.length && Date.parse(current.updated_at) < cutoffMs) {
        current.status = 'stopped'; current.interruption_reason = 'application_interrupted'; changed = true;
      }
      return current;
    }, projectHint);
    if (changed && settled?.status === 'stopped') recovered++;
  }
  return recovered;
}


/** Strict lifecycle observation. Read only run JSON, including legacy project
 * layouts; never use display lists or recovery/settlement readers here. */
export async function listAssistantRunActivityStrict(
  uid: string, agentId: string,
): Promise<AssistantDeleteImpact['activity']> {
  if (!safeId(uid) || !safeId(agentId)) throw new Error('invalid assistant run activity identity');
  const active = new Set<string>(), waiting = new Set<string>(), unknown = new Set<string>();
  const inputs = createReadInputProof();
  const failure = (file: string, cause: string): Error => Object.assign(
    new Error(`assistant run activity read failed: ${file}: ${cause}`),
    { code: 'E_ASSISTANT_LIFECYCLE_INVALID', path: file },
  );
  const directory = async (dir: string): Promise<import('node:fs').Dirent[]> => {
    try {
      const stat = await fsp.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure(dir, 'not a regular activity directory');
      inputs.directory(dir);
      return await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { inputs.directory(dir); return []; }
      if ((error as {code?: string}).code === 'E_ASSISTANT_LIFECYCLE_INVALID') throw error;
      throw failure(dir, error instanceof Error ? error.message : String(error));
    }
  };
  const observe = (record: RunRecord) => {
    const ledger = record.execution_ledger;
    const owners = ledger?.executions.map(e => e.owner) || [];
    for (const owner of [...owners, ...(ledger?.continuations.flatMap(c => c.owners) || [])]) {
      if (owner.uid !== uid || owner.cid !== record.cid || owner.runId !== record.run_id
        || owner.parentInvocation.runId !== record.run_id) throw new Error('conflicting run execution owner');
    }
    for (const c of ledger?.continuations || []) {
      if (c.parent.runId !== record.run_id) throw new Error('conflicting run continuation owner');
    }
    for (const b of ledger?.policyBatches || []) {
      if (b.context.cid !== record.cid || b.context.runId !== record.run_id) throw new Error('conflicting run policy owner');
    }
    const related = record.member_agent_ids.includes(agentId) || record.actors.some(a => a.agent_id === agentId)
      || record.input_snapshot.personal_bot_owner_id === agentId || owners.some(o => o.actorId === agentId || o.parentInvocation.actorId === agentId)
      || ledger?.continuations.some(c => c.parent.actorId === agentId || c.owners.some(o => o.actorId === agentId))
      || ledger?.policyBatches?.some(b => b.context.actorId === agentId || b.dispatchTargets.some(t => t.actorId === agentId));
    if (!related) return;
    const id = `run:${record.cid}:${record.run_id}`;
    const actor = record.actors.find(a => a.agent_id === agentId);
    if (record.status === 'running' || actor?.terminal === 'pending') active.add(id);
    if (actor?.reason === 'waiting_user') { active.add(id); waiting.add(id); }
    if (actor?.reason === 'p3394_execution_uncertain') { active.add(id); unknown.add(id); }
    if (record.summary_publication?.status === 'pending' || shouldEnqueueActorReport(record)) {
      active.add(id); unknown.add(id);
    }
    const rootOwner = record.input_snapshot.personal_bot_owner_id === agentId;
    for (const e of ledger?.executions || []) {
      if (e.owner.actorId !== agentId && e.owner.parentInvocation.actorId !== agentId && !rootOwner) continue;
      const taskId = e.owner.actorId === agentId ? e.owner.observedTaskId
        : e.owner.parentInvocation.actorId === agentId ? e.owner.parentInvocation.observedTaskId : e.owner.rootTaskId;
      const canonical = ledger!.parentResults.some(r => r.invocation.toolUseId === e.owner.parentInvocation.toolUseId
        && r.invocation.toolName === e.owner.parentInvocation.toolName && r.invocation.sessionId === e.owner.parentInvocation.sessionId
        && r.invocation.turnId === e.owner.parentInvocation.turnId);
      if ((!e.settlement && !e.nativeForm?.receipt) || !canonical) active.add(taskId);
      if (e.nativeForm && !e.nativeForm.receipt) { active.add(taskId); waiting.add(taskId); }
      if ((!e.settlement && e.kind === 'external') || e.retainedOutcome && !e.settlement) unknown.add(taskId);
    }
    const batches = ledger?.policyBatches || [];
    const sameInvocation = (a: { sessionId?: string; turnId?: number; toolUseId: string; toolName: string },
      b: { sessionId?: string; turnId?: number; toolUseId: string; toolName: string }) =>
      a.sessionId === b.sessionId && a.turnId === b.turnId && a.toolUseId === b.toolUseId && a.toolName === b.toolName;
    const parentMatches = (b: RunPolicyBatch, parent: RunContinuationClaim['parent']) =>
      b.plan.scope.accountId === uid && b.plan.scope.sessionId === b.context.sessionId
      && b.plan.cluster.turnId === parent.turnId && b.plan.workingDir === b.context.workingDir
      && isDeepStrictEqual(b.inputSnapshot, record.input_snapshot)
      && (['runId', 'sessionId', 'uiTurnId', 'sourceMessageId', 'actorId', 'rootTaskId', 'observedTaskId'] as const)
        .every(key => b.context[key] === parent[key]);
    const batchPending = (b: RunPolicyBatch): boolean => {
      if (b.plan.scope.accountId !== uid || !isDeepStrictEqual(b.inputSnapshot, record.input_snapshot)) return true;
      // A returned dispatch cannot hide a captured-but-unfinished ordinary
      // sibling. Compare the whole declared cluster, never just its targets.
      if (b.plan.cluster.calls.some(call => {
        const invocation = { sessionId: b.plan.scope.sessionId, turnId: b.plan.cluster.turnId,
          toolUseId: call.toolUseId, toolName: call.toolName };
        const captures = b.captures.filter(c => sameInvocation(c.invocation, invocation));
        const transitions = b.chain.filter(t => sameInvocation(t.invocation, invocation));
        return captures.length !== 1 || transitions.length !== 1 || transitions[0].stage !== 'returned'
          || transitions[0].canonical.execution !== undefined;
      })) return true;
      return b.dispatchTargets.some(target => {
        const call = b.plan.cluster.calls.find(call => call.toolUseId === target.toolUseId);
        if (!call) return true;
        return ledger!.executions.filter(e => e.policy?.planHash === b.plan.sha256
          && e.owner.actorId === target.actorId && parentMatches(b, e.owner.parentInvocation)
          && sameInvocation(e.owner.parentInvocation, { sessionId: b.plan.scope.sessionId,
            turnId: b.plan.cluster.turnId, toolUseId: call.toolUseId, toolName: call.toolName })).length !== 1;
      });
    };
    // Consumption alone is not delivery. Follow only the exact durable witness
    // to a unique settled claim; no task/message reads or history repair here.
    const consumedSettled = (claim: RunContinuationClaim): boolean => {
      const seen = new Set<string>();
      let current = claim;
      while (current.state === 'consumed') {
        if (seen.has(current.id) || !current.policy || !current.consumed
          || !isDeepStrictEqual(current.inputSnapshot, record.input_snapshot)) return false;
        seen.add(current.id);
        const policy = current.policy, witness = current.consumed;
        const originals = batches.filter(b => b.plan.sha256 === policy.planHash
          && b.plan.cluster.messageIndex === policy.messageIndex && b.plan.cluster.sha256 === policy.clusterHash
          && b.head.hash === policy.headHash && parentMatches(b, current.parent));
        if (originals.length !== 1 || batchPending(originals[0])) return false;
        const successors = batches.filter(b => b.plan.sha256 === witness.planHash
          && b.plan.cluster.messageIndex === witness.messageIndex && b.plan.cluster.sha256 === witness.clusterHash
          && b.plan.cluster.messageIndex > policy.messageIndex
          && b.plan.cluster.turnId === originals[0].plan.cluster.turnId
          && isDeepStrictEqual(b.context, originals[0].context));
        if (successors.length !== 1 || batchPending(successors[0])) return false;
        const successor = successors[0];
        const claims = ledger!.continuations.filter(c => c.policy?.planHash === successor.plan.sha256
          && c.policy.messageIndex === successor.plan.cluster.messageIndex
          && c.policy.clusterHash === successor.plan.cluster.sha256 && c.policy.headHash === successor.head.hash
          && parentMatches(successor, c.parent) && isDeepStrictEqual(c.inputSnapshot, record.input_snapshot));
        if (claims.length !== 1) return false;
        current = claims[0];
      }
      return current.state === 'settled' && !!current.receipt && current.owners.every(owner =>
        ledger!.executions.filter(e => isDeepStrictEqual(e.owner, owner)
          && (e.settlement !== undefined || e.nativeForm?.receipt !== undefined)).length === 1);
    };
    for (const c of ledger?.continuations || []) {
      if (c.state === 'settled' || c.state === 'consumed' && consumedSettled(c)) continue;
      if (rootOwner || c.parent.actorId === agentId || c.owners.some(o => o.actorId === agentId)) {
        const ids = c.owners.filter(o => o.actorId === agentId).map(o => o.observedTaskId);
        if (!ids.length) ids.push(rootOwner ? c.parent.rootTaskId : c.parent.observedTaskId);
        for (const taskId of ids) { active.add(taskId); unknown.add(taskId); }
      }
    }
    for (const b of batches) {
      if ((rootOwner || b.context.actorId === agentId || b.dispatchTargets.some(t => t.actorId === agentId))
        && batchPending(b)) {
        active.add(b.context.observedTaskId); unknown.add(b.context.observedTaskId);
      }
    }
  };
  const scanChats = async (root: string) => {
    for (const conversation of await directory(root)) {
      if (['agent', 'skill', 'subagents'].includes(conversation.name)) continue;
      if (conversation.isSymbolicLink()) throw failure(path.join(root, conversation.name), 'symbolic activity directory');
      if (!conversation.isDirectory() || !safeId(conversation.name)) continue;
      const runs = path.join(root, conversation.name, 'runs');
      for (const entry of await directory(runs)) {
        if (!entry.name.endsWith('.json')) continue;
        const file = path.join(runs, entry.name), runId = entry.name.slice(0, -5);
        if (!entry.isFile() || entry.isSymbolicLink()) throw failure(file, 'not a regular run file');
        if (!safeId(runId)) throw failure(file, 'invalid run filename');
        let raw: unknown;
        try {
          inputs.file(file);
          const text = await fsp.readFile(file, 'utf8');
          try { raw = JSON.parse(text); } catch { throw failure(file, 'malformed run JSON'); }
          const record = normalizeRecord(raw, { cid: conversation.name, runId });
          if (!record) throw failure(file, 'invalid run record');
          projectInviteExpiry(record);
          observe(record);
        } catch (error) {
          if ((error as {code?: string}).code === 'E_ASSISTANT_LIFECYCLE_INVALID') throw error;
          throw failure(file, error instanceof Error ? error.message : String(error));
        }
      }
    }
  };
  await scanChats(userChatsDir(uid));
  const projects = userProjectsDir(uid);
  for (const project of await directory(projects)) {
    if (project.isSymbolicLink()) throw failure(path.join(projects, project.name), 'symbolic project directory');
    if (project.isDirectory() && safeId(project.name)) await scanChats(path.join(projects, project.name, 'chats'));
  }
  // Existing space storage uses both legacy <sid> and display-name folders.
  // Scan physical roots only: no catalog, marker resolution or provisioning.
  const spaces = userSpacesDir(uid);
  for (const space of await directory(spaces)) {
    if (space.isSymbolicLink()) throw failure(path.join(spaces, space.name), 'symbolic space directory');
    if (space.isDirectory()) await scanChats(path.join(spaces, space.name, 'chats'));
  }
  try { inputs.assertCurrent(); } catch (error) { throw failure(userChatsDir(uid), error instanceof Error ? error.message : String(error)); }
  return { activeTaskIds: [...active].sort(), waitingTaskIds: [...waiting].sort(), recoverableTaskIds: [], unknownTaskIds: [...unknown].sort() };
}
