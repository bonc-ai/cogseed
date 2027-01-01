/**
 * Read-only archive validators for legacy KSTAR 4-table JSON files imported
 * during cross-account migration (`account-migration-files.ts`).
 *
 * Self-contained: zero runtime writers, zero imports from retired KSTAR
 * 4-table stores. Preserves strict structural validation of historical
 * `episodes/`, `reviews/`, `tasks/`, `requirements/`, and `task-states/` files.
 */
import { isTaskReviewReason } from '../../../shared/task-review';
import { safeId } from '../../storage';
import {
  cognitionSourceRefKey,
  normalizeCognitionSourceRefs,
  normalizeCognitionSourceRefsForWrite,
} from '../cognition/source-service';
import { SKILL_SYSTEMS, type SkillSystem } from '../expert_signals/types';
import { assertPlainObject, validateBaseRecord } from '../kstar/record-store';
import {
  KSTAR_SCHEMA_VERSION,
  type KstarAttributionDetail,
  type KstarEpisodeRecord,
  type KstarReviewRecord,
  type KstarSecondaryAttribution,
} from '../kstar/types';

const MAX_REUSE_TURN_IDS = 100;
const MAX_REUSE_TURN_ID_LENGTH = 160;
const MAX_TITLE = 200;
const MAX_GOAL = 4_000;
const MAX_CONTROL_RECEIPTS = 100;
const MAX_PROJECTION_DECISIONS = 100;
const MAX_ROUTING_DECISIONS = 100;

const MD_VERSION_KEY = /^md:[A-Za-z0-9_-]{1,120}$|^md-(?:rule|entity|concept):[A-Za-z0-9_-]{1,120}:[^\u0000-\u001f\u007f]{1,200}$/;
const CONTROL_IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,160}$/;
const CONTROL_INPUT_HASH = /^[a-f0-9]{64}$/;
const CONTROL_OPERATIONS = new Set(['upsert_state', 'request_projection', 'commit_forecast', 'finish', 'abandon']);
const CONTROL_ERROR_CODES = new Set([
  'kstar_control_invalid_input',
  'kstar_projection_not_confirmed',
  'kstar_invalid_candidate',
  'kstar_unavailable_tool',
  'kstar_invalid_rule_ref',
  'kstar_persistence_failed',
]);
const ROUTING_KINDS = new Set([
  'llm_router', 'model_tool_open', 'model_tool_finish', 'model_tool_abandon',
  'continuation', 'answer_like', 'heuristic_fallback', 'host_auto_escalated',
]);
const SECONDARY_ATTRIBUTIONS = new Set<string>([
  'task_interpretation_error', 'recall_miss', 'projection_omission', 'injection_failure',
  'asset_not_applied', 'asset_not_applicable', 'asset_conflict', 'asset_outdated',
  'execution_error', 'environment_failure', 'forecast_error', 'permission_blocked',
  'user_goal_changed', 'insufficient_evidence',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isAbilityAssetVersionKey(key: string): boolean {
  return safeId(key) || (MD_VERSION_KEY.test(key) && !key.includes('..') && !key.includes('\\'));
}

function isCanonicalReuseTurnIds(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length <= MAX_REUSE_TURN_IDS
    && value.every((item) => typeof item === 'string' && item.length <= MAX_REUSE_TURN_ID_LENGTH && safeId(item))
    && new Set(value).size === value.length;
}

export function validateKstarEpisodeRecord(userId: string, episodeId: string, value: unknown): KstarEpisodeRecord {
  const record = validateBaseRecord(userId, episodeId, value, 'kstar episode');
  assertPlainObject(record.k, 'kstar episode K');
  assertPlainObject(record.s, 'kstar episode S');
  assertPlainObject(record.t, 'kstar episode T');
  assertPlainObject(record.a, 'kstar episode A');
  assertPlainObject(record.r, 'kstar episode R');
  if (
    typeof record.sessionId !== 'string' || !record.sessionId
    || (record.reuseTurnIds !== undefined && !isCanonicalReuseTurnIds(record.reuseTurnIds))
    || (record.reuseTurnIdsTruncated !== undefined && record.reuseTurnIdsTruncated !== true)
    || (record.taskId !== undefined && (typeof record.taskId !== 'string' || !safeId(record.taskId)))
    || (record.requirementId !== undefined && (typeof record.requirementId !== 'string' || !safeId(record.requirementId)))
    || (record.forecastId !== undefined && (typeof record.forecastId !== 'string' || !safeId(record.forecastId)))
    || (record.runtimeSessionId !== undefined && (typeof record.runtimeSessionId !== 'string' || !safeId(record.runtimeSessionId)))
    || typeof record.t.userGoal !== 'string' || !record.t.userGoal
    || !Array.isArray(record.k.memoryRefs)
    || !Array.isArray(record.k.contextRefs)
    || !Array.isArray(record.k.abilityAssetRefs)
    || (record.k.abilityAssetVersions !== undefined
      && (!record.k.abilityAssetVersions || typeof record.k.abilityAssetVersions !== 'object'
        || Array.isArray(record.k.abilityAssetVersions)
        || Object.entries(record.k.abilityAssetVersions).some(([key, val]) => !isAbilityAssetVersionKey(key) || typeof val !== 'string' || !val)))
    || !Array.isArray(record.t.constraints)
    || !Array.isArray(record.a.toolCalls)
    || !Array.isArray(record.a.agentActions)
    || !Array.isArray(record.r.producedFiles)
    || !Array.isArray(record.evidenceRefs)
    || typeof record.createdAt !== 'string'
    || typeof record.updatedAt !== 'string'
    || !['completed', 'failed', 'cancelled', 'timed_out', 'waiting_input'].includes(String(record.r.status))
  ) {
    throw new Error('malformed kstar episode');
  }
  return record as KstarEpisodeRecord;
}

function isKnowledgeAudit(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (value.schemaVersion !== 1 || !['none', 'complete', 'partial'].includes(String(value.status))) return false;
  if (!['read', 'checked_empty', 'not_applicable'].includes(String(value.basis))) return false;
  if (!isPlainRecord(value.declared)) return false;
  if (!Array.isArray(value.ontologyRead) || !value.ontologyRead.every((id) => typeof id === 'string')) return false;
  if (!Array.isArray(value.ontologyMissing)) return false;
  if (!value.ontologyMissing.every((row) => isPlainRecord(row)
    && typeof row.id === 'string'
    && (row.version === undefined || typeof row.version === 'string'))) return false;
  for (const key of ['skillRead', 'skillsMissing', 'skillsUnverified', 'noneDeclaredWithCandidates'] as const) {
    if (!Array.isArray(value[key]) || !(value[key] as unknown[]).every((id) => typeof id === 'string')) return false;
  }
  if (value.checkedEmptyVerified !== undefined && typeof value.checkedEmptyVerified !== 'boolean') return false;
  if (value.skillsVersionMismatch !== undefined && (!Array.isArray(value.skillsVersionMismatch)
    || !value.skillsVersionMismatch.every((row) => isPlainRecord(row)
      && typeof row.id === 'string' && typeof row.version === 'string'
      && Array.isArray(row.sourceHashes) && row.sourceHashes.every((hash) => typeof hash === 'string')))) return false;
  if (value.skillCoverage !== undefined && (!isPlainRecord(value.skillCoverage)
    || typeof value.skillCoverage.membershipComplete !== 'boolean'
    || typeof value.skillCoverage.queryComplete !== 'boolean')) return false;
  return true;
}

function isSnapshotKnowledgeAudits(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((row) => isPlainRecord(row)
    && typeof row.contextVerified === 'boolean'
    && isPlainRecord(row.declaration)
    && typeof row.declaration.snapshotId === 'string'
    && typeof row.declaration.seq === 'number'
    && typeof row.declaration.frozenAt === 'string'
    && (row.audit === undefined || isKnowledgeAudit(row.audit)));
}

function isSkillVersionPins(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 50
    && entries.every(([skillId, version]) => skillId.length > 0 && typeof version === 'string' && version.trim().length > 0);
}

function isSkillUsage(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 50
    && entries.every(([key, raw]) => {
      if (!key || !isPlainRecord(raw)) return false;
      return typeof raw.skillId === 'string' && raw.skillId.length > 0
        && typeof raw.version === 'string' && raw.version.length > 0
        && SKILL_SYSTEMS.includes(String(raw.system) as SkillSystem)
        && typeof raw.invokedTurns === 'number' && Number.isFinite(raw.invokedTurns) && raw.invokedTurns >= 0
        && typeof raw.lastInvokedAt === 'string'
        && ['signal', 'session_path', 'pin_fallback'].includes(String(raw.source));
    });
}

function isSkillTarget(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (!['existing', 'new', 'none'].includes(String(value.mode))) return false;
  return (value.skillId === undefined || (typeof value.skillId === 'string' && value.skillId.length > 0))
    && (value.version === undefined || typeof value.version === 'string')
    && (value.suggestedSkillId === undefined || (typeof value.suggestedSkillId === 'string' && value.suggestedSkillId.length > 0))
    && (value.reason === undefined || (typeof value.reason === 'string' && value.reason.length <= 2_000));
}

function normalizeAttributionDetails(value: unknown, allowedEvidenceRefs?: unknown[]): KstarAttributionDetail[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error('invalid attribution details');
  const allowed = allowedEvidenceRefs !== undefined
    ? new Set(normalizeCognitionSourceRefs(allowedEvidenceRefs).map(cognitionSourceRefKey))
    : null;
  return value.map((item) => {
    if (!isPlainRecord(item)) throw new Error('invalid attribution detail');
    if (typeof item.category !== 'string' || !SECONDARY_ATTRIBUTIONS.has(item.category)) {
      throw new Error('invalid attribution detail category');
    }
    if (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
      throw new Error('invalid attribution detail confidence');
    }
    if (item.source !== 'deterministic' && item.source !== 'model' && item.source !== 'user') {
      throw new Error('invalid attribution detail source');
    }
    if (!Array.isArray(item.evidenceRefs)) throw new Error('attribution detail evidence is required');
    const evidenceRefs = normalizeCognitionSourceRefsForWrite(item.evidenceRefs);
    if (!evidenceRefs.length) throw new Error('attribution detail evidence is required');
    if (allowed && evidenceRefs.some((ref) => !allowed.has(cognitionSourceRefKey(ref)))) {
      throw new Error('attribution detail evidence is not bound to the episode');
    }
    return {
      category: item.category as KstarSecondaryAttribution,
      confidence: item.confidence,
      evidenceRefs,
      source: item.source,
    };
  });
}

export function validateKstarReviewRecord(
  userId: string,
  episodeId: string,
  raw: Record<string, unknown>,
  episodeEvidenceRefs?: unknown[],
): KstarReviewRecord {
  if (
    raw.schemaVersion !== KSTAR_SCHEMA_VERSION || raw.ownerId !== userId || raw.id !== `ksr-${episodeId}` || raw.episodeId !== episodeId
    || (raw.expectedResult !== undefined && typeof raw.expectedResult !== 'string')
    || (raw.actualResult !== undefined && typeof raw.actualResult !== 'string')
    || (raw.deltaR !== 'unknown' && (typeof raw.deltaR !== 'number' || !Number.isFinite(raw.deltaR)))
    || (raw.deltaA !== 'unknown' && (typeof raw.deltaA !== 'number' || !Number.isFinite(raw.deltaA)))
    || !['better_than_expected', 'met_expected', 'worse_than_expected', 'unclear'].includes(String(raw.outcome))
    || !['knowledge_gap', 'rule_gap', 'template_gap', 'skill_gap', 'execution_gap', 'unclear'].includes(String(raw.attribution))
    || typeof raw.reason !== 'string' || typeof raw.confidence !== 'number'
    || (raw.actionDelta !== undefined && !isPlainRecord(raw.actionDelta))
    || (raw.resultDelta !== undefined && !isPlainRecord(raw.resultDelta))
    || (raw.reviewState !== undefined && !['inferred', 'needs_confirmation', 'confirmed', 'unknown'].includes(String(raw.reviewState)))
    || (raw.inferenceMethod !== undefined && !['deterministic', 'model', 'commander', 'user', 'auto', 'unknown'].includes(String(raw.inferenceMethod)))
    || (raw.needsConfirmation !== undefined && typeof raw.needsConfirmation !== 'boolean')
    || (raw.evidenceLayer !== undefined && !['fact', 'inference', 'experience'].includes(String(raw.evidenceLayer)))
    || (raw.reviewStatus !== undefined && !['pending', 'confirmed', 'rejected', 'skipped'].includes(String(raw.reviewStatus)))
    || (raw.confirmedAt !== undefined && typeof raw.confirmedAt !== 'string')
    || (raw.lesson !== undefined && typeof raw.lesson !== 'string')
    || (raw.knowledgeAudit !== undefined && !isKnowledgeAudit(raw.knowledgeAudit))
    || (raw.skillVersionPins !== undefined && !isSkillVersionPins(raw.skillVersionPins))
    || (raw.skillUsage !== undefined && !isSkillUsage(raw.skillUsage))
    || (raw.skillTarget !== undefined && !isSkillTarget(raw.skillTarget))
    || (raw.knowledgeAudits !== undefined && !isSnapshotKnowledgeAudits(raw.knowledgeAudits))
    || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1
    || !Array.isArray(raw.evidenceRefs) || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('malformed kstar review');
  }
  const attributionDetails = raw.attributionDetails === undefined
    ? undefined
    : normalizeAttributionDetails(raw.attributionDetails, episodeEvidenceRefs || raw.evidenceRefs);
  const skillVersionPins = raw.skillVersionPins === undefined
    ? undefined
    : Object.fromEntries(Object.entries(raw.skillVersionPins as Record<string, string>).map(([k, v]) => [k, v.trim()]));
  return {
    ...raw,
    ...(attributionDetails !== undefined ? { attributionDetails } : {}),
    ...(skillVersionPins && Object.keys(skillVersionPins).length ? { skillVersionPins } : {}),
  } as KstarReviewRecord;
}

function validRecordBase(userId: string, record: Record<string, unknown>, recordId: string, kind: string): void {
  if (record.ownerId !== userId || record.id !== recordId || !safeId(recordId) || record.schemaVersion !== 1) {
    throw new Error(`malformed kstar ${kind}`);
  }
}

function validateExpectedResult(value: unknown): void {
  if (!isPlainRecord(value)) throw new Error('malformed kstar expected result');
  if (
    typeof value.summary !== 'string' || value.summary.length > MAX_GOAL
    || !Array.isArray(value.acceptanceSignals) || value.acceptanceSignals.some((item) => typeof item !== 'string')
    || !['user_message', 'router', 'model', 'unknown'].includes(String(value.source))
    || typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1
  ) throw new Error('malformed kstar expected result');
}

function validCompletionEvidence(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (
    (value.finalStatus !== undefined && !['completed', 'failed', 'cancelled', 'timed_out', 'waiting_confirmation'].includes(String(value.finalStatus)))
    || (value.reviewReason !== undefined && !isTaskReviewReason(value.reviewReason))
    || (value.finalText !== undefined && (typeof value.finalText !== 'string' || value.finalText.length > MAX_GOAL))
    || (value.closeReason !== undefined && (typeof value.closeReason !== 'string' || value.closeReason.length > 1_000))
  ) return false;
  for (const field of ['producedFiles', 'acceptanceEvidence'] as const) {
    const list = value[field];
    if (!Array.isArray(list) || list.length > 50 || list.some((item) => typeof item !== 'string' || !item.trim() || item.length > 1_000)) return false;
  }
  if (value.evidenceItems !== undefined) {
    const items = value.evidenceItems;
    if (!Array.isArray(items) || items.length > 24 || items.some((item) => !isPlainRecord(item)
      || !['artifact', 'reply_excerpt', 'check', 'general'].includes(String(item.kind))
      || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1_000)) return false;
  }
  if (value.forecastCheck !== undefined) {
    const check = value.forecastCheck;
    if (!isPlainRecord(check)) return false;
    if (!['met', 'not_met', 'unknown', 'partial'].includes(String(check.verdict))) return false;
    if (!Array.isArray(check.items) || !check.items.length || check.items.length > 24) return false;
    if (check.items.some((item) => !isPlainRecord(item)
      || typeof item.signal !== 'string' || !item.signal.trim() || item.signal.length > 300
      || !['met', 'not_met', 'unknown'].includes(String(item.verdict))
      || (item.evidence !== undefined && (typeof item.evidence !== 'string' || !item.evidence.trim() || item.evidence.length > 1_000)))) return false;
  }
  return true;
}

function validControlResult(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.ok === false) {
    return typeof value.code === 'string' && CONTROL_ERROR_CODES.has(value.code) && typeof value.message === 'string';
  }
  if (typeof value.status !== 'string' || typeof value.taskId !== 'string' || !safeId(value.taskId)) return false;
  for (const field of ['requirementId', 'projectionId', 'forecastId'] as const) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || !safeId(value[field]))) return false;
  }
  if (value.selectedCandidateId !== undefined && typeof value.selectedCandidateId !== 'string') return false;
  return ['state_committed', 'projection_confirmed', 'confirmation_required', 'forecast_committed', 'finished', 'abandoned'].includes(value.status);
}

export function validateKstarRequirementHistory(
  userId: string,
  collection: 'tasks' | 'requirements' | 'task-states',
  id: string,
  value: unknown,
): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('malformed kstar history');
  const raw = value;
  validRecordBase(userId, raw, id, collection);

  if (collection === 'tasks') {
    if (
      typeof raw.conversationId !== 'string' || !safeId(raw.conversationId)
      || typeof raw.title !== 'string' || raw.title.length > MAX_TITLE
      || !['open', 'closing', 'closed', 'abandoned'].includes(String(raw.status))
      || !Array.isArray(raw.requirementIds) || raw.requirementIds.some((item) => typeof item !== 'string' || !safeId(item))
      || (raw.workspaceId !== undefined && (typeof raw.workspaceId !== 'string' || !safeId(raw.workspaceId)))
      || (raw.currentRequirementId !== undefined && (typeof raw.currentRequirementId !== 'string' || !safeId(raw.currentRequirementId)))
      || (raw.closeReason !== undefined && !['user_complete', 'topic_switch', 'aborted', 'auto_close', 'model_finish'].includes(String(raw.closeReason)))
      || (raw.aggregateReviewId !== undefined && typeof raw.aggregateReviewId !== 'string')
      || (raw.candidateRunId !== undefined && typeof raw.candidateRunId !== 'string')
      || (raw.cogseedTaskId !== undefined && (typeof raw.cogseedTaskId !== 'string' || !safeId(raw.cogseedTaskId)))
      || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
    ) throw new Error('malformed kstar task');
    return raw;
  }

  if (collection === 'requirements') {
    const normalized = Array.isArray(raw.projectionIds)
      ? raw
      : Object.prototype.hasOwnProperty.call(raw, 'projectionIds')
        ? raw
        : Object.prototype.hasOwnProperty.call(raw, 'projectionId')
          ? { ...raw, projectionIds: [raw.projectionId] }
          : { ...raw, projectionIds: [] };
    if (
      typeof normalized.taskId !== 'string' || !safeId(normalized.taskId)
      || typeof normalized.conversationId !== 'string' || !safeId(normalized.conversationId)
      || !Array.isArray(normalized.userMessageIds) || normalized.userMessageIds.some((item) => typeof item !== 'string' || !safeId(item))
      || !Array.isArray(normalized.episodeIds) || normalized.episodeIds.some((item) => typeof item !== 'string' || !safeId(item))
      || !['open', 'waiting_review', 'closed', 'abandoned'].includes(String(normalized.status))
      || typeof normalized.title !== 'string' || normalized.title.length > MAX_TITLE
      || typeof normalized.goalText !== 'string' || normalized.goalText.length > MAX_GOAL
      || (normalized.workspaceId !== undefined && (typeof normalized.workspaceId !== 'string' || !safeId(normalized.workspaceId)))
      || (normalized.rHat !== undefined && (() => { validateExpectedResult(normalized.rHat); return false; })())
      || (normalized.projectionId !== undefined && (typeof normalized.projectionId !== 'string' || !safeId(normalized.projectionId)))
      || (normalized.forecastId !== undefined && (typeof normalized.forecastId !== 'string' || !safeId(normalized.forecastId)))
      || (normalized.forecastStatus !== undefined && !['pending', 'committed', 'failed', 'skipped'].includes(String(normalized.forecastStatus)))
      || (normalized.forecastError !== undefined && (typeof normalized.forecastError !== 'string' || normalized.forecastError.length > 2_000))
      || !Array.isArray(normalized.projectionIds) || normalized.projectionIds.some((item: unknown) => typeof item !== 'string' || !safeId(item))
      || (normalized.wakeRequestId !== undefined && (typeof normalized.wakeRequestId !== 'string' || !safeId(normalized.wakeRequestId)))
      || (normalized.completionEvidence !== undefined && !validCompletionEvidence(normalized.completionEvidence))
      || (normalized.prmReview !== undefined && !isPlainRecord(normalized.prmReview))
      || (normalized.aar !== undefined && !isPlainRecord(normalized.aar))
      || (normalized.closedAt !== undefined && typeof normalized.closedAt !== 'string')
      || typeof normalized.createdAt !== 'string' || typeof normalized.updatedAt !== 'string'
    ) throw new Error('malformed kstar requirement');
    return normalized;
  }

  // task-states
  if (
    raw.conversationId !== id || typeof raw.conversationId !== 'string' || !safeId(id)
    || typeof raw.taskComplete !== 'boolean'
    || (raw.currentTaskId !== undefined && (typeof raw.currentTaskId !== 'string' || !safeId(raw.currentTaskId)))
    || (raw.currentRequirementId !== undefined && (typeof raw.currentRequirementId !== 'string' || !safeId(raw.currentRequirementId)))
    || (raw.requirementJustClosed !== undefined && (typeof raw.requirementJustClosed !== 'string' || !safeId(raw.requirementJustClosed)))
    || (raw.pendingAutoCloseAt !== undefined && (typeof raw.pendingAutoCloseAt !== 'string' || !Number.isFinite(Date.parse(raw.pendingAutoCloseAt))))
    || (raw.executionRoute !== undefined && raw.executionRoute !== 'legacy' && raw.executionRoute !== 'joint-v1')
    || (raw.lastRoutedUserMessageId !== undefined && (typeof raw.lastRoutedUserMessageId !== 'string' || !safeId(raw.lastRoutedUserMessageId)))
    || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) throw new Error('malformed kstar conversation task state');

  const controlReceipts = Array.isArray(raw.controlReceipts)
    ? raw.controlReceipts.filter((receipt) => isPlainRecord(receipt)
      && typeof receipt.idempotencyKey === 'string' && CONTROL_IDEMPOTENCY_KEY.test(receipt.idempotencyKey)
      && typeof receipt.inputHash === 'string' && CONTROL_INPUT_HASH.test(receipt.inputHash)
      && typeof receipt.operation === 'string' && CONTROL_OPERATIONS.has(receipt.operation)
      && receipt.actor === 'commander' && receipt.conversationId === id
      && ['ok', 'rejected', 'failed'].includes(String(receipt.status))
      && typeof receipt.createdAt === 'string' && validControlResult(receipt.result)).slice(-MAX_CONTROL_RECEIPTS)
    : undefined;
  const projectionDecisions = Array.isArray(raw.projectionDecisions)
    ? raw.projectionDecisions.filter((m) => isPlainRecord(m)
      && typeof m.projectionId === 'string' && safeId(m.projectionId)
      && (m.decision === 'approved' || m.decision === 'rejected')
      && m.key === `${m.projectionId}:${m.decision}`
      && typeof m.resumed === 'boolean' && typeof m.createdAt === 'string' && Boolean(m.createdAt)).slice(-MAX_PROJECTION_DECISIONS)
    : undefined;
  const routingDecisions = Array.isArray(raw.routingDecisions)
    ? raw.routingDecisions.filter((r) => isPlainRecord(r)
      && typeof r.at === 'string' && typeof r.kind === 'string' && ROUTING_KINDS.has(r.kind)
      && typeof r.isTask === 'boolean').slice(-MAX_ROUTING_DECISIONS)
    : undefined;
  return {
    ...raw,
    ...(raw.controlReceipts !== undefined ? { controlReceipts } : {}),
    ...(raw.projectionDecisions !== undefined ? { projectionDecisions } : {}),
    ...(raw.routingDecisions !== undefined ? { routingDecisions } : {}),
  };
}
