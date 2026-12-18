import { isTaskReviewReason } from '../../../shared/task-review';
import { fileEditLock } from '../../util/locks';
import { kstarRecordPath } from './paths';
import { readKstarEpisode } from './episode-store';
import { genId12, nowIso, safeId, writeJson } from '../../storage';
import {
  listKstarJsonRecords,
  readKstarJsonRecord,
  replaceKstarJsonRecord,
  writeKstarJsonRecord,
} from './episode-store';
import type { KstarEpisodeRecord } from './types';
import type {
  KstarConversationTaskStateRecord,
  KstarExpectedResult,
  KstarRequirementRecord,
  KstarRequirementStatus,
  KstarTaskPhase,
  KstarTaskRecord,
} from './requirement-types';
import type { KstarControlErrorCode, KstarControlOperation, KstarControlReceipt, KstarControlResult } from './control-types';
import type { KstarProjectionDecisionMarker, KstarRoutingDecision } from './requirement-types';
import { KSTAR_ROUTING_KINDS } from './requirement-types';

const MAX_TITLE = 200;
const MAX_GOAL = 4_000;
const MAX_CONTROL_RECEIPTS = 100;
const CONTROL_OPERATIONS = new Set<KstarControlOperation>([
  'upsert_state',
  'request_projection',
  'commit_forecast',
  'finish',
  'abandon',
]);
const CONTROL_IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,160}$/;
const CONTROL_INPUT_HASH = /^[a-f0-9]{64}$/;
const MAX_PROJECTION_DECISIONS = 100;
const MAX_ROUTING_DECISIONS = 100;
const CONTROL_ERROR_CODES = new Set<KstarControlErrorCode>([
  'kstar_control_invalid_input',
  'kstar_projection_not_confirmed',
  'kstar_invalid_candidate',
  'kstar_unavailable_tool',
  'kstar_invalid_rule_ref',
  'kstar_persistence_failed',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validControlResult(value: unknown): value is KstarControlResult {
  if (!isPlainRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.ok === false) {
    return typeof value.code === 'string'
      && CONTROL_ERROR_CODES.has(value.code as KstarControlErrorCode)
      && typeof value.message === 'string';
  }
  if (typeof value.status !== 'string' || typeof value.taskId !== 'string' || !safeId(value.taskId)) return false;
  if (value.requirementId !== undefined && (typeof value.requirementId !== 'string' || !safeId(value.requirementId))) return false;
  if (value.projectionId !== undefined && (typeof value.projectionId !== 'string' || !safeId(value.projectionId))) return false;
  if (value.forecastId !== undefined && (typeof value.forecastId !== 'string' || !safeId(value.forecastId))) return false;
  if (value.selectedCandidateId !== undefined && typeof value.selectedCandidateId !== 'string') return false;
  return [
    'state_committed',
    'projection_confirmed',
    'confirmation_required',
    'forecast_committed',
    'finished',
    'abandoned',
  ].includes(value.status);
}

function normalizeControlReceipt(value: unknown, conversationId: string): KstarControlReceipt | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value.idempotencyKey !== 'string'
    || !CONTROL_IDEMPOTENCY_KEY.test(value.idempotencyKey)
    || typeof value.inputHash !== 'string'
    || !CONTROL_INPUT_HASH.test(value.inputHash)
    || typeof value.operation !== 'string'
    || !CONTROL_OPERATIONS.has(value.operation as KstarControlOperation)
    || value.actor !== 'commander'
    || value.conversationId !== conversationId
    || !safeId(conversationId)
    || !['ok', 'rejected', 'failed'].includes(String(value.status))
    || typeof value.createdAt !== 'string'
    || !validControlResult(value.result)
  ) return null;
  for (const field of ['taskId', 'requirementId', 'projectionId', 'forecastId'] as const) {
    const id = value[field];
    if (id !== undefined && (typeof id !== 'string' || !safeId(id))) return null;
  }
  return value as unknown as KstarControlReceipt;
}

function normalizeProjectionDecision(value: unknown, conversationId: string): KstarProjectionDecisionMarker | null {
  if (!isPlainRecord(value)) return null;
  const { projectionId, decision, key, resumed, createdAt } = value as Record<string, unknown>;
  if (
    typeof projectionId !== 'string'
    || !safeId(projectionId)
    || (decision !== 'approved' && decision !== 'rejected')
    || typeof key !== 'string'
    || key !== `${projectionId}:${decision}`
    || typeof resumed !== 'boolean'
    || typeof createdAt !== 'string'
    || !createdAt
  ) return null;
  return { key, projectionId, decision, resumed, createdAt };
}

function normalizeProjectionDecisions(value: unknown, conversationId: string): KstarProjectionDecisionMarker[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: KstarProjectionDecisionMarker[] = [];
  for (const raw of value) {
    const marker = normalizeProjectionDecision(raw, conversationId);
    if (!marker || seen.has(marker.key)) continue;
    seen.add(marker.key);
    out.push(marker);
  }
  return out.slice(-MAX_PROJECTION_DECISIONS);
}

/** Membership test for the one kind list, so this file cannot drift from the type. */
const ROUTING_KIND_SET: ReadonlySet<string> = new Set(KSTAR_ROUTING_KINDS);

function normalizeRoutingDecisions(value: unknown): KstarRoutingDecision[] {
  if (!Array.isArray(value)) return [];
  return value.filter((raw): raw is KstarRoutingDecision => {
    if (!isPlainRecord(raw) || typeof raw.at !== 'string' || typeof raw.kind !== 'string' || typeof raw.isTask !== 'boolean') return false;
    // This filter runs on both write and read: a kind absent from
    // KSTAR_ROUTING_KINDS is dropped on the way to disk and never reaches the
    // trace. Deriving the check from that array keeps the two in step.
    return ROUTING_KIND_SET.has(raw.kind)
      && (raw.continuation === undefined || typeof raw.continuation === 'boolean')
      && (raw.reason === undefined || typeof raw.reason === 'string')
      && (raw.sourceMessageId === undefined || (typeof raw.sourceMessageId === 'string' && safeId(raw.sourceMessageId)));
  }).slice(-MAX_ROUTING_DECISIONS);
}

function normalizeControlReceipts(value: unknown, conversationId: string): KstarControlReceipt[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((receipt) => normalizeControlReceipt(receipt, conversationId))
    .filter((receipt): receipt is KstarControlReceipt => Boolean(receipt))
    .slice(-MAX_CONTROL_RECEIPTS);
}

function normalizedText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new Error(`invalid ${field}`);
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error(`missing ${field}`);
  if (text.length > max) throw new Error(`${field} is too long`);
  return text;
}

function validRecordBase(userId: string, record: Record<string, unknown>, recordId: string, kind: string): void {
  if (record.ownerId !== userId || record.id !== recordId || !safeId(recordId)) {
    throw new Error(`malformed kstar ${kind}`);
  }
  if (record.schemaVersion !== 1) throw new Error(`malformed kstar ${kind}`);
}

function validateExpectedResult(value: unknown): asserts value is KstarExpectedResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed kstar expected result');
  const record = value as Record<string, unknown>;
  if (
    typeof record.summary !== 'string' || record.summary.length > MAX_GOAL ||
    !Array.isArray(record.acceptanceSignals) || record.acceptanceSignals.some((item) => typeof item !== 'string') ||
    !['user_message', 'router', 'model', 'unknown'].includes(String(record.source)) ||
    typeof record.confidence !== 'number' || !Number.isFinite(record.confidence) || record.confidence < 0 || record.confidence > 1
  ) throw new Error('malformed kstar expected result');
}

function validateTask(userId: string, raw: Record<string, unknown>): KstarTaskRecord {
  const id = String(raw.id || '');
  validRecordBase(userId, raw, id, 'task');
  if (
    typeof raw.conversationId !== 'string' || !safeId(raw.conversationId) ||
    typeof raw.title !== 'string' || raw.title.length > MAX_TITLE ||
    !['open', 'closing', 'closed', 'abandoned'].includes(String(raw.status)) ||
    !Array.isArray(raw.requirementIds) || raw.requirementIds.some((item) => typeof item !== 'string' || !safeId(item)) ||
    (raw.workspaceId !== undefined && (typeof raw.workspaceId !== 'string' || !safeId(raw.workspaceId))) ||
    (raw.currentRequirementId !== undefined && (typeof raw.currentRequirementId !== 'string' || !safeId(raw.currentRequirementId))) ||
    (raw.closeReason !== undefined && !['user_complete', 'topic_switch', 'aborted', 'auto_close', 'model_finish'].includes(String(raw.closeReason))) ||
    (raw.aggregateReviewId !== undefined && typeof raw.aggregateReviewId !== 'string') ||
    (raw.candidateRunId !== undefined && typeof raw.candidateRunId !== 'string') ||
    (raw.cogseedTaskId !== undefined && (typeof raw.cogseedTaskId !== 'string' || !safeId(raw.cogseedTaskId))) ||
    typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) throw new Error('malformed kstar task');
  return raw as KstarTaskRecord;
}

/**
 * Read-time compatibility for schemaVersion 1 requirements written before
 * projection history was introduced. The persisted record is never mutated or
 * rewritten here; the normalized copy only gives the current validator and
 * callers the field shape they expect.
 */
function normalizeRequirementForRead(raw: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(raw.projectionIds)) return raw;
  // A present-but-malformed array must still fail validation; only a genuinely
  // missing field is eligible for legacy compatibility.
  if (Object.prototype.hasOwnProperty.call(raw, 'projectionIds')) return raw;
  if (Object.prototype.hasOwnProperty.call(raw, 'projectionId')) {
    return { ...raw, projectionIds: [raw.projectionId] };
  }
  return { ...raw, projectionIds: [] };
}

function validCompletionEvidence(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    (record.finalStatus !== undefined && !['completed', 'failed', 'cancelled', 'timed_out', 'waiting_confirmation'].includes(String(record.finalStatus)))
    || (record.reviewReason !== undefined && !isTaskReviewReason(record.reviewReason))
    || (record.finalText !== undefined && (typeof record.finalText !== 'string' || record.finalText.length > MAX_GOAL))
    || (record.closeReason !== undefined && (typeof record.closeReason !== 'string' || record.closeReason.length > 1_000))
  ) return false;
  for (const field of ['producedFiles', 'acceptanceEvidence'] as const) {
    const list = record[field];
    if (!Array.isArray(list) || list.length > 50 || list.some((item) => typeof item !== 'string' || !item.trim() || item.length > 1_000)) return false;
  }
  if (record.evidenceItems !== undefined) {
    const items = record.evidenceItems;
    if (!Array.isArray(items) || items.length > 24 || items.some((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const row = item as Record<string, unknown>;
      return !['artifact', 'reply_excerpt', 'check', 'general'].includes(String(row.kind))
        || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 1_000;
    })) return false;
  }
  if (record.forecastCheck !== undefined) {
    const check = record.forecastCheck;
    if (!check || typeof check !== 'object' || Array.isArray(check)) return false;
    const row = check as Record<string, unknown>;
    if (!['met', 'not_met', 'unknown', 'partial'].includes(String(row.verdict))) return false;
    if (!Array.isArray(row.items) || !row.items.length || row.items.length > 24) return false;
    if (row.items.some((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const entry = item as Record<string, unknown>;
      return typeof entry.signal !== 'string' || !entry.signal.trim() || entry.signal.length > 300
        || !['met', 'not_met', 'unknown'].includes(String(entry.verdict))
        || (entry.evidence !== undefined && (typeof entry.evidence !== 'string' || !entry.evidence.trim() || entry.evidence.length > 1_000));
    })) return false;
  }
  return true;
}

function validateRequirement(userId: string, raw: Record<string, unknown>): KstarRequirementRecord {
  const id = String(raw.id || '');
  validRecordBase(userId, raw, id, 'requirement');
  if (
    typeof raw.taskId !== 'string' || !safeId(raw.taskId) ||
    typeof raw.conversationId !== 'string' || !safeId(raw.conversationId) ||
    !Array.isArray(raw.userMessageIds) || raw.userMessageIds.some((item) => typeof item !== 'string' || !safeId(item)) ||
    !Array.isArray(raw.episodeIds) || raw.episodeIds.some((item) => typeof item !== 'string' || !safeId(item)) ||
    !['open', 'waiting_review', 'closed', 'abandoned'].includes(String(raw.status)) ||
    typeof raw.title !== 'string' || raw.title.length > MAX_TITLE ||
    typeof raw.goalText !== 'string' || raw.goalText.length > MAX_GOAL ||
    (raw.workspaceId !== undefined && (typeof raw.workspaceId !== 'string' || !safeId(raw.workspaceId))) ||
    (raw.rHat !== undefined && (() => { validateExpectedResult(raw.rHat); return false; })()) ||
    (raw.projectionId !== undefined && (typeof raw.projectionId !== 'string' || !safeId(raw.projectionId))) ||
    (raw.forecastId !== undefined && (typeof raw.forecastId !== 'string' || !safeId(raw.forecastId))) ||
    (raw.forecastStatus !== undefined && !['pending', 'committed', 'failed', 'skipped'].includes(String(raw.forecastStatus))) ||
    (raw.forecastError !== undefined && (typeof raw.forecastError !== 'string' || raw.forecastError.length > 2_000)) ||
    !Array.isArray(raw.projectionIds) || raw.projectionIds.some((item: unknown) => typeof item !== 'string' || !safeId(item)) ||
    (raw.wakeRequestId !== undefined && (typeof raw.wakeRequestId !== 'string' || !safeId(raw.wakeRequestId))) ||
    (raw.completionEvidence !== undefined && !validCompletionEvidence(raw.completionEvidence)) ||
    (raw.prmReview !== undefined && (typeof raw.prmReview !== 'object' || raw.prmReview === null)) ||
    (raw.aar !== undefined && (typeof raw.aar !== 'object' || raw.aar === null)) ||
    (raw.closedAt !== undefined && typeof raw.closedAt !== 'string') ||
    typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) throw new Error('malformed kstar requirement');
  return raw as KstarRequirementRecord;
}

function validateState(userId: string, raw: Record<string, unknown>, conversationId: string): KstarConversationTaskStateRecord {
  validRecordBase(userId, raw, conversationId, 'conversation task state');
  if (
    raw.conversationId !== conversationId || typeof raw.conversationId !== 'string' || !safeId(conversationId) ||
    typeof raw.taskComplete !== 'boolean' ||
    (raw.currentTaskId !== undefined && (typeof raw.currentTaskId !== 'string' || !safeId(raw.currentTaskId))) ||
    (raw.currentRequirementId !== undefined && (typeof raw.currentRequirementId !== 'string' || !safeId(raw.currentRequirementId))) ||
    (raw.requirementJustClosed !== undefined && (typeof raw.requirementJustClosed !== 'string' || !safeId(raw.requirementJustClosed))) ||
    (raw.pendingAutoCloseAt !== undefined && (typeof raw.pendingAutoCloseAt !== 'string' || !Number.isFinite(Date.parse(raw.pendingAutoCloseAt)))) ||
    (raw.executionRoute !== undefined && raw.executionRoute !== 'legacy' && raw.executionRoute !== 'joint-v1') ||
    (raw.lastRoutedUserMessageId !== undefined && (typeof raw.lastRoutedUserMessageId !== 'string' || !safeId(raw.lastRoutedUserMessageId))) ||
    typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) throw new Error('malformed kstar conversation task state');
  const projectionDecisions = raw.projectionDecisions === undefined
    ? undefined
    : normalizeProjectionDecisions(raw.projectionDecisions, conversationId);
  const routingDecisions = raw.routingDecisions === undefined ? undefined : normalizeRoutingDecisions(raw.routingDecisions);
  if (raw.controlReceipts === undefined && projectionDecisions === undefined && routingDecisions === undefined) {
    return raw as KstarConversationTaskStateRecord;
  }
  return {
    ...raw,
    ...(raw.controlReceipts === undefined ? {} : { controlReceipts: normalizeControlReceipts(raw.controlReceipts, conversationId) }),
    ...(projectionDecisions === undefined ? {} : { projectionDecisions }),
    ...(routingDecisions === undefined ? {} : { routingDecisions }),
  } as KstarConversationTaskStateRecord;
}

/** File migration uses the same compatibility checks as the live readers. */
export function validateKstarRequirementHistory(
  userId: string, collection: 'tasks' | 'requirements' | 'task-states', id: string, value: unknown,
): KstarTaskRecord | KstarRequirementRecord | KstarConversationTaskStateRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed kstar history');
  const raw = value as Record<string, unknown>;
  validRecordBase(userId, raw, id, collection);
  if (collection === 'tasks') return validateTask(userId, raw);
  if (collection === 'requirements') return validateRequirement(userId, normalizeRequirementForRead(raw));
  return validateState(userId, raw, id);
}

export function createInitialConversationTaskState(userId: string, conversationId: string): KstarConversationTaskStateRecord {
  if (!safeId(userId) || !safeId(conversationId)) throw new Error('invalid kstar conversation state id');
  const now = nowIso();
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: conversationId,
    conversationId,
    taskComplete: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function createKstarTaskRecord(
  userId: string,
  input: { conversationId: string; title: string; workspaceId?: string },
): KstarTaskRecord {
  if (!safeId(userId) || !safeId(input.conversationId)) throw new Error('invalid kstar task conversation id');
  const now = nowIso();
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: `kst-${genId12()}`,
    conversationId: input.conversationId,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    title: normalizedText(input.title, 'task title', MAX_TITLE),
    status: 'open',
    requirementIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createKstarRequirementRecord(
  userId: string,
  input: { taskId: string; conversationId: string; userMessageIds: string[]; title: string; goalText: string; workspaceId?: string; rHat?: KstarExpectedResult },
): KstarRequirementRecord {
  if (!safeId(userId) || !safeId(input.taskId) || !safeId(input.conversationId)) throw new Error('invalid kstar requirement reference');
  if (input.userMessageIds.some((id) => !safeId(id))) throw new Error('invalid kstar requirement message id');
  if (input.workspaceId !== undefined && (typeof input.workspaceId !== 'string' || !safeId(input.workspaceId)))
    throw new Error('invalid kstar requirement workspace id');
  const now = nowIso();
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: `ksreq-${genId12()}`,
    taskId: input.taskId,
    conversationId: input.conversationId,
    userMessageIds: [...new Set(input.userMessageIds)],
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    episodeIds: [],
    projectionIds: [],
    status: 'open',
    title: normalizedText(input.title, 'requirement title', MAX_TITLE),
    goalText: normalizedText(input.goalText, 'requirement goal', MAX_GOAL),
    ...(input.rHat ? { rHat: input.rHat } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export async function readConversationTaskState(userId: string, conversationId: string): Promise<KstarConversationTaskStateRecord | null> {
  const raw = await readKstarJsonRecord(userId, 'task-states', conversationId);
  return raw ? validateState(userId, raw as Record<string, unknown>, conversationId) : null;
}

export async function writeConversationTaskState(userId: string, record: KstarConversationTaskStateRecord): Promise<KstarConversationTaskStateRecord> {
  return writeKstarJsonRecord(userId, 'task-states', validateState(userId, record as unknown as Record<string, unknown>, record.conversationId));
}

export async function replaceConversationTaskState(userId: string, record: KstarConversationTaskStateRecord): Promise<KstarConversationTaskStateRecord> {
  return replaceKstarJsonRecord(userId, 'task-states', validateState(userId, record as unknown as Record<string, unknown>, record.conversationId));
}

/**
 * Append a routing decision to the conversation's task state.
 *
 * `requireExistingState` is for decisions that are *about* a non-task message
 * (an answer-like confirmation). Those must never bring KStar state into
 * existence: for a conversation that never engaged KStar, "no tracked task" is
 * the absence of a record, not an empty one. When the conversation already has
 * state — the interesting case, a confirmation sent mid-task — the decision is
 * still appended, so the trace can label which gate decided.
 *
 * Returns null when the write was skipped.
 */
export async function recordKstarRoutingDecision(
  userId: string,
  conversationId: string,
  decision: KstarRoutingDecision,
  options: { requireExistingState?: boolean } = {},
): Promise<KstarConversationTaskStateRecord | null> {
  if (!safeId(userId) || !safeId(conversationId)) throw new Error('invalid kstar routing reference');
  const existing = await readConversationTaskState(userId, conversationId);
  if (!existing && options.requireExistingState) return null;
  const state = existing || createInitialConversationTaskState(userId, conversationId);
  const routingDecisions = [...(state.routingDecisions || []), decision].slice(-MAX_ROUTING_DECISIONS);
  return replaceConversationTaskState(userId, { ...state, routingDecisions, updatedAt: nowIso() });
}

export async function readKstarTask(userId: string, taskId: string): Promise<KstarTaskRecord | null> {
  const raw = await readKstarJsonRecord(userId, 'tasks', taskId);
  return raw ? validateTask(userId, raw as Record<string, unknown>) : null;
}

export async function listKstarTasksForConversation(userId: string, conversationId: string): Promise<KstarTaskRecord[]> {
  if (!safeId(conversationId)) throw new Error('invalid kstar conversation id');
  return (await listKstarJsonRecords(userId, 'tasks'))
    .map((record) => validateTask(userId, record as Record<string, unknown>))
    .filter((record) => record.conversationId === conversationId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function replaceKstarTask(userId: string, record: KstarTaskRecord): Promise<KstarTaskRecord> {
  return replaceKstarJsonRecord(userId, 'tasks', validateTask(userId, record as unknown as Record<string, unknown>));
}

export async function readKstarRequirement(userId: string, requirementId: string): Promise<KstarRequirementRecord | null> {
  const raw = await readKstarJsonRecord(userId, 'requirements', requirementId);
  return raw ? validateRequirement(userId, normalizeRequirementForRead(raw as Record<string, unknown>)) : null;
}

export async function replaceKstarRequirement(userId: string, record: KstarRequirementRecord): Promise<KstarRequirementRecord> {
  return replaceKstarJsonRecord(userId, 'requirements', validateRequirement(userId, record as unknown as Record<string, unknown>));
}

export async function listKstarRequirementsForTask(userId: string, taskId: string): Promise<KstarRequirementRecord[]> {
  if (!safeId(taskId)) throw new Error('invalid kstar task id');
  const records = await listKstarJsonRecords(userId, 'requirements');
  return records
    .map((record) => validateRequirement(userId, normalizeRequirementForRead(record as Record<string, unknown>)))
    .filter((record) => record.taskId === taskId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function listKstarRequirements(userId: string): Promise<KstarRequirementRecord[]> {
  const records = await listKstarJsonRecords(userId, 'requirements');
  return records
    .map((record) => validateRequirement(userId, normalizeRequirementForRead(record as Record<string, unknown>)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}


export async function findKstarRequirementByProjection(
  userId: string,
  conversationId: string,
  projectionId: string,
): Promise<KstarRequirementRecord> {
  if (!safeId(conversationId) || !safeId(projectionId)) throw new Error('invalid kstar projection lookup');
  const records = await listKstarJsonRecords(userId, 'requirements');
  const matches = records
    .map((record) => validateRequirement(userId, normalizeRequirementForRead(record as Record<string, unknown>)))
    .filter((record) => record.conversationId === conversationId && record.projectionId === projectionId);
  if (matches.length === 0) throw new Error('no kstar requirement matches conversation and projection');
  if (matches.length > 1) throw new Error('multiple kstar requirements match conversation and projection');
  return matches[0];
}

export async function bindKstarRequirementWakeRequestByProjection(
  userId: string,
  conversationId: string,
  projectionId: string,
  wakeRequestId: string,
): Promise<KstarRequirementRecord> {
  if (
    !safeId(conversationId) ||
    !safeId(projectionId) ||
    !safeId(wakeRequestId)
  ) throw new Error('invalid kstar projection wake binding id');
  const records = await listKstarJsonRecords(userId, 'requirements');
  const matches = records
    .map((record) => validateRequirement(userId, normalizeRequirementForRead(record as Record<string, unknown>)))
    .filter((record) => record.conversationId === conversationId && record.projectionId === projectionId);
  if (matches.length === 0) throw new Error('no kstar requirement matches conversation and projection');
  if (matches.length > 1) throw new Error('multiple kstar requirements match conversation and projection');
  const requirement = matches[0];
  if (requirement.wakeRequestId && requirement.wakeRequestId !== wakeRequestId) {
    throw new Error('kstar requirement is already bound to another wake request');
  }
  if (requirement.wakeRequestId === wakeRequestId) return requirement;
  return replaceKstarRequirement(userId, { ...requirement, wakeRequestId, updatedAt: nowIso() });
}

export type { KstarRequirementStatus, KstarTaskPhase };

/** Exact delivered-episode indexing, including a closed requirement. Native
 * calls retain exact optional-field equality; desktop calls need no requestId.
 * This updates membership only and grants no review/model/draft authority. */
export async function appendKstarEpisodeMembership(
  userId: string, episodeId: string, expected: KstarEpisodeRecord, hostAssertCurrent?: () => void,
): Promise<void> {
  return appendExactEpisodeMembership(userId, episodeId, expected, false, hostAssertCurrent);
}

/** Native callers still require the original request identity. */
export async function appendNativeKstarEpisodeMembership(
  userId: string, episodeId: string, expected: KstarEpisodeRecord,
): Promise<void> {
  return appendExactEpisodeMembership(userId, episodeId, expected, true);
}

async function appendExactEpisodeMembership(
  userId: string, episodeId: string, expected: KstarEpisodeRecord, native: boolean, hostAssertCurrent?: () => void,
): Promise<void> {
  hostAssertCurrent?.();
  const prefix = native ? 'native episode membership' : 'episode membership';
  if (expected.id !== episodeId || !expected.requirementId || !expected.taskId || !expected.projectionId
    || !expected.taskRunId || !expected.runtimeSessionId || (native && !expected.requestId))
    throw new Error(`${prefix} binding required`);
  const file = kstarRecordPath(userId, 'requirements', expected.requirementId);
  // Keep the sorted record-owner lock order. Re-read all associations under
  // those locks; absence of an optional identity is itself an exact fact.
  const files = [kstarRecordPath(userId, 'episodes', episodeId), file, kstarRecordPath(userId, 'tasks', expected.taskId)].sort();
  const append = async (): Promise<void> => {
    hostAssertCurrent?.();
    const episode = await readKstarEpisode(userId, episodeId);
    hostAssertCurrent?.();
    // The fresh record owns runtime kind even through the generic entry.
    // A caller cannot disguise native history as a request-less desktop DTO.
    if (episode?.sessionKind === 'cogseed_runtime' && !episode.requestId)
      throw new Error('native episode membership binding required');
    if (!episode || (['sessionKind', 'taskId', 'requirementId', 'projectionId', 'taskRunId', 'requestId', 'runtimeSessionId', 'forecastId'] as const)
      .some(key => episode[key] !== expected[key]) || episode.s.workspaceId !== expected.s.workspaceId)
      throw new Error(`${prefix} association changed`);
    const current = await readKstarRequirement(userId, expected.requirementId!);
    const task = await readKstarTask(userId, expected.taskId!);
    hostAssertCurrent?.();
    if (!current || !task || current.taskId !== episode.taskId || !task.requirementIds.includes(current.id)
      || current.conversationId !== task.conversationId || !current.projectionIds.includes(episode.projectionId!)
      || current.workspaceId !== episode.s.workspaceId) throw new Error(`${prefix} mismatch`);
    if (current.episodeIds.includes(episode.id)) return;
    const next = validateRequirement(userId, { ...current, episodeIds: [...current.episodeIds, episode.id], updatedAt: nowIso() });
    await writeJson(file, next, () => { hostAssertCurrent?.(); return true; });
    hostAssertCurrent?.();
  };
  const locked = (index: number): Promise<void> => {
    hostAssertCurrent?.();
    return index === files.length ? append() : fileEditLock(files[index]).runExclusive(() => locked(index + 1));
  };
  await locked(0);
}

/** Exact terminal association also covers early-closed group requirements. No
 * current-requirement fallback and no overwrite of review/user verdict fields. */
export async function appendTaskOwnedKstarEpisodeMembership(userId: string, episodeId: string, expected: KstarEpisodeRecord): Promise<void> {
  if (expected.id !== episodeId || !expected.requirementId || !expected.taskId || !expected.projectionId)
    throw new Error('task-owned episode binding required');
  const file = kstarRecordPath(userId, 'requirements', expected.requirementId);
  const files = [file, kstarRecordPath(userId, 'episodes', episodeId), kstarRecordPath(userId, 'tasks', expected.taskId)].sort();
  const append = async () => {
    const episode = await readKstarEpisode(userId, episodeId);
    const requirement = await readKstarRequirement(userId, expected.requirementId!);
    const task = await readKstarTask(userId, expected.taskId!);
    if (!episode || episode.r.status !== 'completed' || episode.taskId !== expected.taskId || episode.requirementId !== expected.requirementId
      || episode.projectionId !== expected.projectionId || episode.taskRunId !== expected.taskRunId
      || !requirement || !task || requirement.taskId !== task.id || !task.requirementIds.includes(requirement.id)
      || requirement.conversationId !== task.conversationId || !requirement.projectionIds.includes(episode.projectionId!)
      || requirement.status === 'abandoned' || task.status === 'abandoned') throw new Error('task-owned episode membership changed');
    if (requirement.episodeIds.includes(episodeId)) return;
    await writeJson(file, validateRequirement(userId, { ...requirement, episodeIds: [...requirement.episodeIds, episodeId], updatedAt: nowIso() }));
  };
  const locked = (i: number): Promise<void> => i === files.length ? append() : fileEditLock(files[i]).runExclusive(() => locked(i + 1));
  await locked(0);
}
