import { nowIso } from '../../storage';
import { createLogger } from '../../logger';
import { normalizeCognitionSourceRefs } from '../recall/source-service';
import { SKILL_SYSTEMS, type SkillSystem } from '../expert_signals/types';
import type { ActionDeltaDetail, ResultDeltaDetail } from '../recall/world-model-types';
import {
  listKstarJsonRecords,
  readKstarEpisode,
  readKstarJsonRecord,
  replaceKstarJsonRecord,
  writeKstarJsonRecord,
} from './episode-store';
import { normalizeKstarAttributionDetails } from './secondary-attribution';
import { isSnapshotKnowledgeAudits } from './snapshot-knowledge';
import { isKstarKnowledgeAudit } from './knowledge-audit';
import { KSTAR_SCHEMA_VERSION } from './types';
import type {
  KstarAttribution,
  KstarEpisodeRecord,
  KstarOutcome,
  KstarReviewRecord,
} from './types';

const log = createLogger('kstar.review');

export interface SaveKstarReviewInput {
  expectedResult?: string;
  actualResult?: string;
  deltaR: number | 'unknown';
  deltaA: number | 'unknown';
  outcome: KstarOutcome;
  attribution: KstarAttribution;
  reason: string;
  confidence: number;
  actionDelta?: ActionDeltaDetail;
  resultDelta?: ResultDeltaDetail;
  reviewState?: KstarReviewRecord['reviewState'];
  inferenceMethod?: KstarReviewRecord['inferenceMethod'];
  needsConfirmation?: boolean;
  evidenceLayer?: KstarReviewRecord['evidenceLayer'];
  reviewStatus?: KstarReviewRecord['reviewStatus'];
  confirmedAt?: string;
  /** Model-reasoned reusable lesson; persisted and used as the precipitation
   *  judgment instead of a fixed template sentence. */
  lesson?: string;
  /** 预测知识声明与读取回执的核对结果；留档供审计与后续归因。 */
  knowledgeAudit?: import('./knowledge-audit').KstarKnowledgeAudit;
  knowledgeAudits?: import('./snapshot-knowledge').KstarSnapshotKnowledgeAudit[];
  attributionDetails?: unknown;
  /** 这次任务实际用过的认知技能与版本；旧调用可省略。 */
  skillVersionPins?: unknown;
  /** 实际 skill_invoked 回执聚合；旧调用可省略。 */
  skillUsage?: unknown;
  /** 复盘指名的技能目标；旧调用可省略。 */
  skillTarget?: unknown;
  evidenceRefs: unknown[];
}

function optionalReviewText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`invalid ${field}`);
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (text.length > 4_000) throw new Error(`${field} is too long`);
  return text;
}

function boundedReason(value: unknown): string {
  if (typeof value !== 'string') throw new Error('missing kstar review reason');
  const reason = value.replace(/\s+/g, ' ').trim();
  if (!reason) throw new Error('missing kstar review reason');
  if (reason.length > 2_000) throw new Error('kstar review reason is too long');
  return reason;
}

function reviewNumber(value: number | 'unknown', field: string): number | 'unknown' {
  if (value === 'unknown') return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`invalid ${field}`);
  return value;
}

function validateConfidence(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('invalid kstar review confidence');
  }
  return value;
}

function isSkillVersionPins(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length <= 50
    && entries.every(([skillId, version]) => skillId.length > 0
      && typeof version === 'string' && version.trim().length > 0);
}

function normalizeSkillVersionPins(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isSkillVersionPins(value)) throw new Error('invalid kstar skill version pins');
  const entries = Object.entries(value).map(([skillId, version]) => [skillId, version.trim()] as const);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function isSkillUsage(value: unknown): value is import('./types').KstarSkillUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).length <= 50
    && Object.entries(value as Record<string, unknown>).every(([key, raw]) => {
      if (!key || !raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const row = raw as Record<string, unknown>;
      return typeof row.skillId === 'string' && row.skillId.length > 0
        && typeof row.version === 'string' && row.version.length > 0
        && SKILL_SYSTEMS.includes(String(row.system) as SkillSystem)
        && typeof row.invokedTurns === 'number' && Number.isFinite(row.invokedTurns) && row.invokedTurns >= 0
        && typeof row.lastInvokedAt === 'string'
        && ['signal', 'session_path', 'pin_fallback'].includes(String(row.source));
    });
}

function normalizeSkillUsage(value: unknown): import('./types').KstarSkillUsage | undefined {
  if (value === undefined) return undefined;
  if (!isSkillUsage(value)) throw new Error('invalid kstar skill usage');
  return value;
}

function isSkillTarget(value: unknown): value is import('./types').KstarSkillTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (!['existing', 'new', 'none'].includes(String(row.mode))) return false;
  return (row.skillId === undefined || (typeof row.skillId === 'string' && row.skillId.length > 0))
    && (row.version === undefined || typeof row.version === 'string')
    && (row.suggestedSkillId === undefined || (typeof row.suggestedSkillId === 'string' && row.suggestedSkillId.length > 0))
    && (row.reason === undefined || (typeof row.reason === 'string' && row.reason.length <= 2_000));
}

function normalizeSkillTarget(value: unknown): import('./types').KstarSkillTarget | undefined {
  if (value === undefined) return undefined;
  if (!isSkillTarget(value)) throw new Error('invalid kstar skill target');
  return value;
}

export function createInitialKstarReview(episode: KstarEpisodeRecord): KstarReviewRecord {
  const reason = episode.r.status === 'completed'
    ? 'No explicit expectation or verification evidence was recorded.'
    : `Task ended with status ${episode.r.status}; an expected-result comparison was not recorded.`;
  const now = episode.updatedAt || nowIso();
  return {
    schemaVersion: 1,
    ownerId: episode.ownerId,
    id: `ksr-${episode.id}`,
    episodeId: episode.id,
    ...(episode.sessionId ? { conversationId: episode.sessionId } : {}),
    deltaR: 'unknown',
    deltaA: 'unknown',
    outcome: 'unclear',
    attribution: 'unclear',
    reason,
    confidence: 0,
    evidenceRefs: episode.evidenceRefs,
    createdAt: now,
    updatedAt: now,
  };
}

export async function saveKstarReviewRecord(
  userId: string,
  record: KstarReviewRecord,
  episodeEvidenceRefs?: unknown[],
  options?: { expectedReview: KstarReviewRecord | null; isCurrent?: () => boolean },
): Promise<KstarReviewRecord> {
  const boundEvidenceRefs = record.attributionDetails === undefined
    ? undefined
    : episodeEvidenceRefs || (await readKstarEpisode(userId, record.episodeId))?.evidenceRefs;
  if (record.attributionDetails !== undefined && !boundEvidenceRefs) {
    throw new Error('kstar episode not found for attribution evidence');
  }
  validateKstarReviewRecord(userId, record.episodeId, record, boundEvidenceRefs);
  return replaceKstarJsonRecord(userId, 'reviews', record, options ? { expectedRecord: options.expectedReview, isCurrent: options.isCurrent } : undefined);
}

export async function saveKstarReview(
  userId: string,
  episode: KstarEpisodeRecord,
  input: SaveKstarReviewInput,
  options?: { expectedReview: KstarReviewRecord | null; isCurrent?: () => boolean },
): Promise<KstarReviewRecord> {
  if (episode.ownerId !== userId) throw new Error('kstar episode owner mismatch');
  const now = nowIso();
  const record: KstarReviewRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id: `ksr-${episode.id}`,
    episodeId: episode.id,
    ...(episode.sessionId ? { conversationId: episode.sessionId } : {}),
    ...(optionalReviewText(input.expectedResult, 'expected result') ? { expectedResult: optionalReviewText(input.expectedResult, 'expected result') } : {}),
    ...(optionalReviewText(input.actualResult, 'actual result') ? { actualResult: optionalReviewText(input.actualResult, 'actual result') } : {}),
    deltaR: reviewNumber(input.deltaR, 'deltaR'),
    deltaA: reviewNumber(input.deltaA, 'deltaA'),
    outcome: input.outcome,
    attribution: input.attribution,
    reason: boundedReason(input.reason),
    confidence: validateConfidence(input.confidence),
    ...(input.actionDelta ? { actionDelta: input.actionDelta } : {}),
    ...(input.resultDelta ? { resultDelta: input.resultDelta } : {}),
    ...(input.reviewState ? { reviewState: input.reviewState } : {}),
    ...(input.inferenceMethod ? { inferenceMethod: input.inferenceMethod } : {}),
    ...(input.needsConfirmation !== undefined ? { needsConfirmation: input.needsConfirmation } : {}),
    evidenceLayer: input.evidenceLayer || (input.inferenceMethod === 'user' ? 'experience' : 'inference'),
    reviewStatus: input.reviewStatus || (input.reviewState === 'confirmed' ? 'confirmed' : input.reviewState === 'unknown' ? 'skipped' : 'pending'),
    ...(input.confirmedAt ? { confirmedAt: input.confirmedAt } : {}),
    ...(input.lesson?.trim() ? { lesson: boundedReason(input.lesson) } : {}),
    ...(input.knowledgeAudit !== undefined
      ? { knowledgeAudit: validateKnowledgeAudit(input.knowledgeAudit) }
      : {}),
    ...(() => {
      const skillVersionPins = normalizeSkillVersionPins(input.skillVersionPins);
      return skillVersionPins ? { skillVersionPins } : {};
    })(),
    ...(() => {
      const skillUsage = normalizeSkillUsage(input.skillUsage);
      return skillUsage ? { skillUsage } : {};
    })(),
    ...(() => {
      const skillTarget = normalizeSkillTarget(input.skillTarget);
      return skillTarget ? { skillTarget } : {};
    })(),
    ...(input.knowledgeAudits !== undefined ? { knowledgeAudits: validateSnapshotAudits(input.knowledgeAudits) } : {}),
    evidenceRefs: normalizeCognitionSourceRefs(input.evidenceRefs),
    ...(input.attributionDetails !== undefined
      ? { attributionDetails: normalizeKstarAttributionDetails(input.attributionDetails, episode.evidenceRefs) }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
  if (!record.evidenceRefs.length) throw new Error('kstar review evidence is required');
  return saveKstarReviewRecord(userId, record, episode.evidenceRefs, options);
}

function validateSnapshotAudits(value: unknown): import('./snapshot-knowledge').KstarSnapshotKnowledgeAudit[] {
  if (!isSnapshotKnowledgeAudits(value)) throw new Error('malformed kstar snapshot knowledge audits');
  return value;
}

function validateKnowledgeAudit(value: unknown): import('./knowledge-audit').KstarKnowledgeAudit {
  if (!isKstarKnowledgeAudit(value)) throw new Error('malformed kstar knowledge audit');
  return value;
}

export function validateKstarReviewRecord(
  userId: string,
  episodeId: string,
  raw: Record<string, unknown>,
  episodeEvidenceRefs?: unknown[],
): KstarReviewRecord {
  if (
    raw.schemaVersion !== KSTAR_SCHEMA_VERSION || raw.ownerId !== userId || raw.id !== `ksr-${episodeId}` || raw.episodeId !== episodeId ||
    (raw.expectedResult !== undefined && typeof raw.expectedResult !== 'string') ||
    (raw.actualResult !== undefined && typeof raw.actualResult !== 'string') ||
    (raw.deltaR !== 'unknown' && (typeof raw.deltaR !== 'number' || !Number.isFinite(raw.deltaR))) ||
    (raw.deltaA !== 'unknown' && (typeof raw.deltaA !== 'number' || !Number.isFinite(raw.deltaA))) ||
    !['better_than_expected', 'met_expected', 'worse_than_expected', 'unclear'].includes(String(raw.outcome)) ||
    !['knowledge_gap', 'rule_gap', 'template_gap', 'skill_gap', 'execution_gap', 'unclear'].includes(String(raw.attribution)) ||
    typeof raw.reason !== 'string' || typeof raw.confidence !== 'number' ||
    (raw.actionDelta !== undefined && (typeof raw.actionDelta !== 'object' || raw.actionDelta === null || Array.isArray(raw.actionDelta))) ||
    (raw.resultDelta !== undefined && (typeof raw.resultDelta !== 'object' || raw.resultDelta === null || Array.isArray(raw.resultDelta))) ||
    (raw.reviewState !== undefined && !['inferred', 'needs_confirmation', 'confirmed', 'unknown'].includes(String(raw.reviewState))) ||
    (raw.inferenceMethod !== undefined && !['deterministic', 'model', 'commander', 'user', 'auto', 'unknown'].includes(String(raw.inferenceMethod))) ||
    (raw.needsConfirmation !== undefined && typeof raw.needsConfirmation !== 'boolean') ||
    (raw.evidenceLayer !== undefined && !['fact', 'inference', 'experience'].includes(String(raw.evidenceLayer))) ||
    (raw.reviewStatus !== undefined && !['pending', 'confirmed', 'rejected', 'skipped'].includes(String(raw.reviewStatus))) ||
    (raw.confirmedAt !== undefined && typeof raw.confirmedAt !== 'string') ||
    (raw.lesson !== undefined && typeof raw.lesson !== 'string') ||
    (raw.knowledgeAudit !== undefined && !isKstarKnowledgeAudit(raw.knowledgeAudit)) ||
    (raw.skillVersionPins !== undefined && !isSkillVersionPins(raw.skillVersionPins)) ||
    (raw.skillUsage !== undefined && !isSkillUsage(raw.skillUsage)) ||
    (raw.skillTarget !== undefined && !isSkillTarget(raw.skillTarget)) ||
    (raw.knowledgeAudits !== undefined && !isSnapshotKnowledgeAudits(raw.knowledgeAudits)) ||
    !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1 ||
    !Array.isArray(raw.evidenceRefs) || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
  ) throw new Error('malformed kstar review');
  const attributionDetails = raw.attributionDetails === undefined
    ? undefined
    : normalizeKstarAttributionDetails(raw.attributionDetails, episodeEvidenceRefs || raw.evidenceRefs);
  const skillVersionPins = normalizeSkillVersionPins(raw.skillVersionPins);
  return {
    ...raw,
    ...(attributionDetails !== undefined ? { attributionDetails } : {}),
    ...(skillVersionPins ? { skillVersionPins } : {}),
  } as KstarReviewRecord;
}

/** A review may steer ontology writes only after the user confirms the result card. */
export function isKstarReviewEvolutionReady(review: KstarReviewRecord): boolean {
  return review.reviewStatus === 'confirmed' && review.reviewState === 'confirmed'
    && review.needsConfirmation !== true;
}

/** Unconfirmed reviews may be drafted into a change candidate. The draft is
 * evidence-bound but cannot be promoted until the review is confirmed. */
export function isKstarReviewDraftEligible(review: KstarReviewRecord): boolean {
  return review.reviewStatus === 'pending'
    && review.reviewState === 'inferred'
    && review.needsConfirmation !== true
    && typeof review.lesson === 'string' && review.lesson.trim().length > 0;
}

export type KstarReviewSettlementAction = 'pending' | 'confirm' | 'skip';

export interface KstarReviewSettlement {
  action: KstarReviewSettlementAction;
  fields?: Pick<KstarReviewRecord, 'reviewState' | 'reviewStatus' | 'needsConfirmation' | 'inferenceMethod'>
    & Partial<Pick<KstarReviewRecord, 'confirmedAt' | 'deltaR' | 'deltaA' | 'outcome' | 'attribution' | 'confidence'>>;
}

function skippedReviewFields(): NonNullable<KstarReviewSettlement['fields']> {
  return {
    reviewState: 'unknown',
    reviewStatus: 'skipped',
    needsConfirmation: false,
    inferenceMethod: 'auto',
  };
}

/** 系统结案策略：只有「明确要求用户裁定」的复盘才留在 pending。
 *  有可用证据的自动确认，判不出的自动跳过；两者都不阻塞下游。 */
export function decideReviewSettlement(
  review: Pick<KstarReviewRecord, 'needsConfirmation' | 'outcome' | 'deltaR' | 'deltaA' | 'confidence'>,
): KstarReviewSettlement {
  if (review.needsConfirmation === true) return { action: 'pending' };
  const usable = review.outcome !== 'unclear'
    && review.confidence >= 0.5
    && (review.deltaR !== 'unknown' || review.deltaA !== 'unknown');
  if (usable) {
    return {
      action: 'confirm',
      fields: {
        reviewState: 'confirmed',
        reviewStatus: 'confirmed',
        needsConfirmation: false,
        inferenceMethod: 'auto',
        confirmedAt: nowIso(),
      },
    };
  }
  return { action: 'skip', fields: skippedReviewFields() };
}

/** 落系统终态；pending 原样返回，不产生第二次写入。 */
export async function settleKstarReviewForSystem(
  userId: string,
  review: KstarReviewRecord,
): Promise<{ review: KstarReviewRecord; action: KstarReviewSettlementAction }> {
  const settlement = decideReviewSettlement(review);
  if (settlement.action === 'pending' || !settlement.fields) return { review, action: 'pending' };
  const settled = await saveKstarReviewRecord(userId, { ...review, ...settlement.fields });
  return { review: settled, action: settlement.action };
}

/** 结果卡长期无人回答时自动作废，避免整条演进链被一张卡永久阻塞。 */
export async function expireStaleReviewConfirmations(
  userId: string,
  cutoffIso: string,
  limit = 100,
): Promise<number> {
  const cutoff = Date.parse(cutoffIso);
  const records = await listKstarJsonRecords(userId, 'reviews');
  let expired = 0;
  for (const raw of records) {
    if (expired >= limit) break;
    const episodeId = typeof raw.episodeId === 'string'
      ? raw.episodeId
      : typeof raw.id === 'string' && raw.id.startsWith('ksr-') ? raw.id.slice(4) : '';
    if (!episodeId) continue;
    let review: KstarReviewRecord | null = null;
    try {
      review = await readKstarReview(userId, episodeId);
    } catch {
      continue;
    }
    if (!review || review.needsConfirmation !== true) continue;
    if (Date.parse(review.updatedAt || review.createdAt) >= cutoff) continue;
    try {
      await saveKstarReviewRecord(userId, { ...review, ...skippedReviewFields() });
      expired += 1;
    } catch (error) {
      log.warn('kstar stale review confirmation expiry failed', {
        userId, episodeId, error: (error as Error).message,
      });
    }
  }
  return expired;
}

export async function readKstarReview(userId: string, episodeId: string): Promise<KstarReviewRecord | null> {
  const raw = await readKstarJsonRecord(userId, 'reviews', `ksr-${episodeId}`);
  if (!raw) return null;
  const episodeEvidenceRefs = raw.attributionDetails === undefined
    ? undefined
    : (await readKstarEpisode(userId, episodeId))?.evidenceRefs;
  if (raw.attributionDetails !== undefined && !episodeEvidenceRefs) {
    throw new Error('kstar episode not found for attribution evidence');
  }
  return validateKstarReviewRecord(userId, episodeId, raw, episodeEvidenceRefs);
}
