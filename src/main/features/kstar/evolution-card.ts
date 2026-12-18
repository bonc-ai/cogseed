/**
 * KSTAR evolution card：一个 requirement 一张，记录复盘后对本体/SKILL 的演进决定。
 *
 * 卡片在 review 落盘后的收口接缝创建，而不是在 finish() 创建；这样本轮
 * review 一定已经存在，避免 finish 时拿不到 episode/review 的竞态。
 */
import { createHash } from 'node:crypto';

import { createLogger } from '../../logger';
import { nowIso, safeId, writeJson } from '../../storage';
import { createReadInputProof } from '../../util/read-input-proof';
import { fileEditLock } from '../../util/locks';
import { kstarRecordPath } from './paths';
import {
  listKstarJsonRecords,
  readKstarJsonRecord,
  replaceKstarJsonRecord,
  readKstarEpisode,
} from './episode-store';
import { readKstarRequirement } from './requirement-store';
import { readKstarReview } from './review-service';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.evolution-card');

export type KstarEvolutionTrigger =
  | 'requirement_closed'
  | 'requirement_abandoned'
  | 'review_confirmed'
  | 'nightly_catchup'
  | 'manual';

export type KstarEvolutionCardStatus =
  | 'collecting'
  | 'evaluating'
  | 'awaiting_confirmation'
  | 'applied'
  | 'no_change'
  | 'blocked'
  | 'failed'
  | 'superseded';

export type KstarEvolutionRiskClass = 'none' | 'content' | 'structural' | 'skill' | 'mixed';

export type KstarEvolutionTargetStatus =
  | 'applied'
  | 'awaiting_confirmation'
  | 'rejected'
  | 'skipped'
  | 'failed'
  | 'rolled_back';

export type KstarOntologyObservationStatus = 'watching' | 'healthy' | 'rolled_back' | 'rollback_blocked';

/** Applied-change watch record: the system verifies effects and undoes the
 *  original forward command when confirmed outcomes turn worse. */
export interface KstarEvolutionOntologyObservation {
  status: KstarOntologyObservationStatus;
  since: string;
  until: string;
  commandId: string;
  recordIds: string[];
  recordVersions: Record<string, number>;
  /** ONTOLOGY.md records: per-record content fingerprint at apply time. Document versions move on
   *  unrelated edits, so later receipts still count when the record content is unchanged. */
  recordFingerprints?: Record<string, string>;
  baselineRevision: number;
  appliedRevision?: number;
  checkedAt?: string;
  failureCode?: string;
}

export interface KstarEvolutionOntologyTarget {
  kind: 'ontology';
  candidateId: string;
  commandId: string;
  baselineRevision: number;
  appliedRevision?: number;
  recordIds: string[];
  box: 'content' | 'structural';
  autoApply: boolean;
  status: KstarEvolutionTargetStatus;
  failureCode?: string;
  /** 校验失败的具体字段/原因；旧卡片缺省。 */
  failureDetails?: Array<{ code: string; message?: string }>;
  observation?: KstarEvolutionOntologyObservation;
}

export interface KstarEvolutionSkillTarget {
  kind: 'skill';
  skillId: string;
  proposalId: string;
  mode?: 'patch' | 'create';
  skillTitle?: string;
  baseRevisionId?: string;
  baseManifestHash?: string;
  promotedVersion?: string;
  promotedRevisionId?: string;
  status: KstarEvolutionTargetStatus;
  failureCode?: string;
  watchUntil?: string;
  regression?: 'watching' | 'healthy' | 'rolled_back';
}

export type KstarEvolutionTarget = KstarEvolutionOntologyTarget | KstarEvolutionSkillTarget;

export interface KstarEvolutionAttempt {
  attempt: number;
  trigger: KstarEvolutionTrigger;
  at: string;
  fingerprint: string;
  reviewIds: string[];
  episodeIds: string[];
  outcome: 'applied' | 'awaiting_confirmation' | 'no_change' | 'blocked' | 'failed' | 'cancelled';
  reasons: string[];
  targets: KstarEvolutionTarget[];
}

export interface KstarEvolutionCardRecord extends KstarJsonRecord {
  schemaVersion: 1;
  requirementId: string;
  taskId?: string;
  conversationId?: string;
  status: KstarEvolutionCardStatus;
  riskClass: KstarEvolutionRiskClass;
  /** Task-time cards auto-approve; nightly cards wait for the user. */
  approvalMode?: 'auto' | 'manual';
  /** Evidence tiering and cross-task recurrence verdict recorded during evaluation. */
  evidenceGate?: {
    tier: 'hard_evidence' | 'model_self_eval';
    signals: string[];
    recurrenceKey: string;
    distinctTaskCount: number;
    minDistinctTasks: number;
    gateReason: string;
  };
  reviewIds: string[];
  evidence: {
    episodeIds: string[];
    anchorEpisodeId?: string;
    projectionId?: string;
    forecastId?: string;
  };
  targets: KstarEvolutionTarget[];
  attempts: KstarEvolutionAttempt[];
  fingerprint?: string;
  evaluatedFingerprint?: string;
  /** 程序性失败修复后的重试基线：此前的尝试保留审计，但不再计入重试上限。 */
  retryBaselineAt?: string;
  /** Exact dispatched prompt identity; separate from the current source invalidation key. */
  currentInputFingerprint?: string;
  evaluatedInputFingerprint?: string;
  checkpoint?: { state: 'started' | 'retryable' | 'cancelled' | 'retry_exhausted' | 'complete';
    fingerprint: string; attempt: number; at: string; reason?: string; inputFingerprint?: string };
  createdAt: string;
  updatedAt: string;
}

export function evolutionCardId(requirementId: string): string {
  if (!safeId(requirementId)) throw new Error('invalid kstar requirement id');
  return `kev-${requirementId}`;
}

/** 同一张卡累计失败/阻塞达到上限后停止自动重试，避免每天重复同一失败。 */
export const MAX_EVOLUTION_ATTEMPTS = 3;

export function isEvolutionRetryExhausted(card: KstarEvolutionCardRecord): boolean {
  if (card.status !== 'blocked' && card.status !== 'failed') return false;
  const baseline = card.retryBaselineAt ? Date.parse(card.retryBaselineAt) : 0;
  const failedAttempts = card.attempts
    .filter((attempt) => attempt.outcome === 'blocked' || attempt.outcome === 'failed')
    .filter((attempt) => {
      const at = Date.parse(attempt.at);
      return !Number.isFinite(at) || at > baseline;
    }).length;
  return failedAttempts >= MAX_EVOLUTION_ATTEMPTS;
}

function cardPath(userId: string, cardId: string): string {
  return kstarRecordPath(userId, 'evolution-cards', cardId);
}

function isCardRecord(value: unknown): value is KstarEvolutionCardRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const card = value as Record<string, unknown>;
  return card.schemaVersion === 1
    && typeof card.requirementId === 'string'
    && typeof card.status === 'string'
    && Array.isArray(card.reviewIds)
    && Array.isArray(card.targets)
    && Array.isArray(card.attempts)
    && !!card.evidence && typeof card.evidence === 'object'
    && Array.isArray((card.evidence as Record<string, unknown>).episodeIds)
    && typeof card.createdAt === 'string'
    && typeof card.updatedAt === 'string';
}

export async function readEvolutionCard(userId: string, cardId: string): Promise<KstarEvolutionCardRecord | null> {
  const record = await readKstarJsonRecord(userId, 'evolution-cards', cardId);
  if (!record) return null;
  if (!isCardRecord(record)) throw new Error('malformed kstar evolution card');
  return record;
}

export async function listEvolutionCards(userId: string): Promise<KstarEvolutionCardRecord[]> {
  const records = await listKstarJsonRecords(userId, 'evolution-cards');
  const cards: KstarEvolutionCardRecord[] = [];
  for (const record of records) {
    if (!isCardRecord(record)) {
      log.warn('skipping malformed kstar evolution card', { cardId: record.id });
      continue;
    }
    cards.push(record);
  }
  return cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function writeCard(userId: string, card: KstarEvolutionCardRecord,
  options?: { isCurrent?: () => boolean }): Promise<KstarEvolutionCardRecord> {
  return replaceKstarJsonRecord(userId, 'evolution-cards', card, options);
}

function cardFingerprint(input: {
  requirementId: string;
  status: string;
  closedAt?: string;
  episodeIds: string[];
  reviewIds: string[];
  reviewStamp: string;
}): string {
  return createHash('sha256').update(JSON.stringify({
    requirementId: input.requirementId,
    status: input.status,
    closedAt: input.closedAt || '',
    episodeIds: [...input.episodeIds].sort(),
    reviewIds: [...input.reviewIds].sort(),
    reviewStamp: input.reviewStamp,
  })).digest('hex');
}

/**
 * 收口通知：只建/更新卡片，不做模型调用和写入。真正的演进评估在
 * evolution-evaluate 里异步执行。重复触发按 fingerprint 幂等。
 */
/** Only an empty legacy input hold is retireable. Existing targets, even
 * when partially recorded, remain real decisions/faults and are never erased. */
export function isNoInputBlockedEvolutionCard(card: KstarEvolutionCardRecord): boolean {
  if (card.targets.length || card.reviewIds.length || card.evidence.episodeIds.length) return false;
  const reasons = card.attempts.at(-1)?.reasons ?? [];
  return reasons.length > 0 && reasons.every(reason => reason === 'no_review' || reason === 'no_episode');
}

/** Strict membership repair completes before empty input can be concluded.
 * Lifecycle lock + fresh record lock/re-read protect newer real decisions;
 * account and requirement proofs cross the actual atomic write commit. */
export async function retireNoInputEvolutionCards(
  userId: string, options: { signal?: AbortSignal; assertCurrent?: () => void } = {},
): Promise<number> {
  options.assertCurrent?.();
  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const account = captureSessionAccountGuard(userId);
  const assertCurrent = () => {
    account(); options.assertCurrent?.();
    if (options.signal?.aborted) throw new Error('kstar_noinput_reconcile_aborted');
  };
  assertCurrent();
  const { reconcileKstarEpisodeMembership } = await import('./task-closure');
  await reconcileKstarEpisodeMembership(userId, { ...options, assertCurrent });
  assertCurrent();
  const records = await listKstarJsonRecords(userId, 'evolution-cards', { strict: true });
  assertCurrent();
  let retired = 0;
  for (const listed of records) {
    assertCurrent();
    if (!isCardRecord(listed)) throw new Error('malformed kstar evolution card');
    const file = cardPath(userId, listed.id);
    await fileEditLock(`${file}.evolution`).runExclusive(() => fileEditLock(file).runExclusive(async () => {
      assertCurrent();
      const card = await readEvolutionCard(userId, listed.id);
      assertCurrent();
      if (!card || card.status !== 'blocked' || !isNoInputBlockedEvolutionCard(card)) return;
      const proof = createReadInputProof();
      proof.file(kstarRecordPath(userId, 'requirements', card.requirementId));
      const requirement = await readKstarRequirement(userId, card.requirementId);
      assertCurrent(); proof.assertCurrent();
      if (!requirement || !['closed', 'abandoned'].includes(requirement.status) || requirement.episodeIds.length) return;
      const next: KstarEvolutionCardRecord = { ...card, status: 'no_change',
        evaluatedFingerprint: card.fingerprint ?? card.evaluatedFingerprint,
        evaluatedInputFingerprint: card.currentInputFingerprint,
        ...(card.checkpoint ? { checkpoint: { ...card.checkpoint, state: 'complete', reason: 'no_input' } } : {}),
        updatedAt: nowIso() };
      await writeJson(file, next, () => { assertCurrent(); proof.assertCurrent(); return true; });
      assertCurrent(); retired += 1;
    }));
  }
  return retired;
}

async function settledCardSnapshot(userId: string, requirementId: string): Promise<{
  requirement: NonNullable<Awaited<ReturnType<typeof readKstarRequirement>>>;
  episodeIds: string[];
  reviewIds: string[];
  fingerprint: string;
} | null> {
  const requirement = await readKstarRequirement(userId, requirementId);
  if (!requirement) return null;
  const episodeIds = [...new Set(requirement.episodeIds || [])];
  const reviews: Array<{ id: string; updatedAt: string; episodeId: string }> = [];
  const actualInputs: unknown[] = [];
  for (const episodeId of episodeIds) {
    const episode = await readKstarEpisode(userId, episodeId).catch(() => null);
    if (episode?.requirementId && episode.requirementId !== requirementId) continue;
    const review = await readKstarReview(userId, episodeId).catch(() => null);
    actualInputs.push({ episode, review });
    if (review) reviews.push({ id: review.id, updatedAt: review.updatedAt, episodeId });
  }
  const reviewIds = [...new Set(reviews.map((review) => review.id))].sort();
  const reviewStamp = JSON.stringify({ requirement, actualInputs });
  const fingerprint = cardFingerprint({
    requirementId,
    status: requirement.status,
    closedAt: requirement.closedAt,
    episodeIds,
    reviewIds,
    reviewStamp,
  });
  return { requirement, episodeIds, reviewIds, fingerprint };
}

/**
 * 收口通知：只建/更新卡片，不做模型调用和写入。真正的演进评估在
 * evolution-evaluate 里异步执行。重复触发按 fingerprint 幂等。
 */
export async function notifyRequirementSettled(
  userId: string,
  requirementId: string,
  trigger: KstarEvolutionTrigger,
): Promise<KstarEvolutionCardRecord | null> {
  const snapshot = await settledCardSnapshot(userId, requirementId);
  if (!snapshot) return null;
  const { requirement, episodeIds, reviewIds, fingerprint } = snapshot;
  const cardId = evolutionCardId(requirementId);
  const lock = fileEditLock(`${cardPath(userId, cardId)}.evolution`);
  return lock.runExclusive(async () => {
    const existing = await readEvolutionCard(userId, cardId);
    // No fabricated empty-input card. Preserve existing target decisions/faults
    // so a missing membership record cannot silently hide a real failure.
    if (!episodeIds.length) return existing?.targets.length ? existing : null;
    if (existing && existing.fingerprint === fingerprint) {
      return existing;
    }
    const now = nowIso();
    const next: KstarEvolutionCardRecord = {
      schemaVersion: 1,
      ownerId: userId,
      id: cardId,
      requirementId,
      ...(requirement.taskId ? { taskId: requirement.taskId } : {}),
      ...(requirement.conversationId ? { conversationId: requirement.conversationId } : {}),
      status: 'collecting',
      ...(existing?.evaluatedFingerprint ? { evaluatedFingerprint: existing.evaluatedFingerprint } : {}),
      ...(existing?.evaluatedInputFingerprint ? { evaluatedInputFingerprint: existing.evaluatedInputFingerprint } : {}),
      riskClass: existing?.riskClass || 'none',
      reviewIds,
      evidence: {
        episodeIds,
        ...(requirement.projectionId ? { projectionId: requirement.projectionId } : {}),
        ...(requirement.forecastId ? { forecastId: requirement.forecastId } : {}),
        ...(episodeIds[0] ? { anchorEpisodeId: episodeIds[0] } : {}),
      },
      targets: [],
      attempts: existing?.attempts || [],
      fingerprint,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    const saved = await writeCard(userId, next);
    log.info('kstar evolution card settled', { requirementId, trigger, status: saved.status });
    return saved;
  }).then(async saved => {
    if (!saved) return null;
    await import('./formation-consumer').then(m => m.reconcileAcceptedFormationReferences(userId, requirementId)).catch(() => {
      log.warn('formation card consumer deferred', { requirementId });
    });
    return saved;
  });
}

/** Close a draft candidate's card at the same fingerprint that includes the
 * review transition, so the nightly pass does not re-evaluate or re-draft it. */
export async function stampDraftResolution(
  userId: string,
  requirementId: string,
  input: { status: 'applied' | 'no_change'; candidateId?: string; failureCode?: string; appliedRevision?: number },
): Promise<KstarEvolutionCardRecord | null> {
  const cardId = evolutionCardId(requirementId);
  const lock = fileEditLock(`${cardPath(userId, cardId)}.evolution`);
  return lock.runExclusive(async () => {
    const snapshot = await settledCardSnapshot(userId, requirementId);
    if (!snapshot) return null;
    const card = await readEvolutionCard(userId, cardId);
    if (!card) return null;
    const targets = card.targets.map((target) => {
      if (target.kind !== 'ontology') return target;
      if (input.candidateId && target.candidateId && target.candidateId !== input.candidateId) return target;
      return input.status === 'applied'
        ? { ...target, status: 'applied' as const,
          ...(input.appliedRevision !== undefined ? { appliedRevision: input.appliedRevision } : {}) }
        : { ...target, status: 'rejected' as const, failureCode: input.failureCode || 'candidate_rejected' };
    });
    return replaceEvolutionCard(userId, {
      ...card,
      status: input.status,
      targets,
      fingerprint: snapshot.fingerprint,
      evaluatedFingerprint: snapshot.fingerprint,
      evaluatedInputFingerprint: card.currentInputFingerprint,
      ...(card.checkpoint ? { checkpoint: { ...card.checkpoint, state: 'complete' as const, reason: 'draft_resolved' } } : {}),
    });
  });
}

export async function replaceEvolutionCard(
  userId: string,
  card: KstarEvolutionCardRecord,
  options?: { isCurrent?: () => boolean },
): Promise<KstarEvolutionCardRecord> {
  const next: KstarEvolutionCardRecord = { ...card, updatedAt: nowIso() };
  return writeCard(userId, next, options);
}
