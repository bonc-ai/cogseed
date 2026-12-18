/**
 * Evidence tiering & cross-task recurrence metadata for KSTAR evolution.
 *
 * Background auto-evolution is retired: retrospective improvements ALWAYS
 * stage for manual confirmation (`effectiveApprovalMode: 'manual'`,
 * `autoApplyAllowed: false`), while still computing hard-evidence tiering,
 * signals, and cross-task recurrence counts as advisory approval metadata.
 */
import { createHash } from 'node:crypto';
import {
  calibrateConfidence,
  type CalibrationMethod,
  type CalibrationSample,
  type ConfidenceCalibrationResult,
} from './confidence-calibration';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';
import { listEvolutionCards, type KstarEvolutionCardRecord } from './evolution-card';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

export const EVOLUTION_AUTO_APPLY_MIN_TASKS = 2;

export type EvolutionEvidenceTier = 'hard_evidence' | 'model_self_eval';
export type EvolutionHardEvidenceSignal =
  | 'user_correction'
  | 'tool_failure'
  | 'host_assertion_failure';

export type EvolutionEvidenceGateReason =
  | 'auto_evolution_retired_manual_only'
  | 'hard_evidence_recurrence_met'
  | 'model_self_eval_manual_only'
  | 'below_frequency_threshold'
  | 'trigger_manual_only'
  | 'calibration_below_threshold';

export interface EvolutionEvidenceClassification {
  tier: EvolutionEvidenceTier;
  signals: EvolutionHardEvidenceSignal[];
}

export interface EvolutionEvidenceGateResult {
  tier: EvolutionEvidenceTier;
  signals: EvolutionHardEvidenceSignal[];
  recurrenceKey: string;
  distinctTaskCount: number;
  minDistinctTasks: number;
  autoApplyAllowed: boolean;
  effectiveApprovalMode: 'auto' | 'manual';
  gateReason: EvolutionEvidenceGateReason;
  calibration?: ConfidenceCalibrationResult;
}

function hasUserCorrectionSignal(
  review: KstarReviewRecord,
  episode: KstarEpisodeRecord,
): boolean {
  if (review.inferenceMethod === 'user') return true;
  if (review.attributionDetails?.some((detail) => detail.source === 'user')) return true;
  const feedback = episode.r?.userFeedback;
  if (typeof feedback === 'string') return Boolean(feedback.trim());
  if (feedback && typeof feedback === 'object' && !Array.isArray(feedback)) {
    const row = feedback as Record<string, unknown>;
    const verdict = typeof row.verdict === 'string' ? row.verdict.trim() : '';
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (verdict && verdict !== 'skip') return true;
    if (text) return true;
  }
  return false;
}

function hasToolFailureSignal(episode: KstarEpisodeRecord): boolean {
  if ((episode.r?.failedToolCount ?? 0) > 0) return true;
  if (episode.a?.toolCalls?.some((call) => call.status === 'error')) return true;
  if (episode.r?.status === 'failed' || episode.r?.status === 'timed_out') return true;
  if (Boolean(episode.r?.failureKind || episode.r?.failureCode)) return true;
  return false;
}

function hasHostAssertionFailureSignal(
  review: KstarReviewRecord,
  episode: KstarEpisodeRecord,
): boolean {
  if (review.inferenceMethod === 'deterministic' && review.outcome === 'worse_than_expected') return true;
  if (review.attributionDetails?.some((detail) => detail.source === 'deterministic')) return true;
  const verification = episode.r?.verification;
  if (verification && typeof verification === 'object' && !Array.isArray(verification)) {
    const v = verification as Record<string, unknown>;
    if (v.passed === false || v.accepted === false || v.ok === false) return true;
  }
  return false;
}

/** Classifies whether a retrospective carries external hard evidence or is pure AI self-evaluation. */
export function classifyEvolutionEvidence(input: {
  review: KstarReviewRecord;
  episode: KstarEpisodeRecord;
}): EvolutionEvidenceClassification {
  const signals: EvolutionHardEvidenceSignal[] = [];
  if (hasUserCorrectionSignal(input.review, input.episode)) signals.push('user_correction');
  if (hasToolFailureSignal(input.episode)) signals.push('tool_failure');
  if (hasHostAssertionFailureSignal(input.review, input.episode)) signals.push('host_assertion_failure');
  return {
    tier: signals.length > 0 ? 'hard_evidence' : 'model_self_eval',
    signals,
  };
}

function normalizeRecurrenceSignature(text: string): string {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
    .slice(0, 160);
  if (!clean) return 'empty';
  return createHash('sha256').update(clean).digest('hex').slice(0, 12);
}

/** Stable grouping key used to count repeated gaps across distinct tasks. */
export function buildEvolutionRecurrenceKey(input: {
  target: 'ontology' | 'skill';
  review: KstarReviewRecord;
  episode: KstarEpisodeRecord;
}): string {
  const attribution = input.review.attribution || 'unclear';
  if (input.target === 'skill') {
    const directSkill = input.review.skillTarget?.skillId?.trim();
    const usedIds = Object.keys(input.review.skillUsage || {});
    const pinnedIds = Object.keys(input.review.skillVersionPins || {});
    const resolvedSkill = directSkill
      || (usedIds.length === 1 ? usedIds[0] : '')
      || (pinnedIds.length === 1 ? pinnedIds[0] : '');
    if (resolvedSkill) return `skill:${attribution}:${resolvedSkill}`;
  }
  const lessonOrReason = input.review.lesson || input.review.reason || input.episode.t?.userGoal || '';
  return `${input.target}:${attribution}:${normalizeRecurrenceSignature(lessonOrReason)}`;
}

/** Counts distinct non-superseded tasks carrying hard evidence for the same recurrence key. */
export async function countHardEvidenceRecurrence(
  userId: string,
  currentCard: KstarEvolutionCardRecord,
  recurrenceKey: string,
  includeCurrentAsHardEvidence: boolean,
): Promise<number> {
  const distinctTasks = new Set<string>();
  const currentTaskKey = currentCard.requirementId || currentCard.id;
  if (includeCurrentAsHardEvidence && currentTaskKey) {
    distinctTasks.add(currentTaskKey);
  }
  const cards = await listEvolutionCards(userId).catch(() => []);
  for (const card of cards.slice(0, 150)) {
    if (card.status === 'superseded') continue;
    const gate = card.evidenceGate;
    if (!gate || gate.tier !== 'hard_evidence' || gate.recurrenceKey !== recurrenceKey) continue;
    const taskKey = card.requirementId || card.id;
    if (taskKey) distinctTasks.add(taskKey);
  }
  return distinctTasks.size;
}

/**
 * Computes advisory evidence metadata (`tier`, `signals`, `recurrenceKey`,
 * `distinctTaskCount`) and enforces retirement of background auto-evolution:
 * always returns `autoApplyAllowed: false`, `effectiveApprovalMode: 'manual'`,
 * and `gateReason: 'auto_evolution_retired_manual_only'`.
 */
export async function evaluateEvolutionAutoApplyGate(
  userId: string,
  input: {
    card: KstarEvolutionCardRecord;
    target: 'ontology' | 'skill';
    review: KstarReviewRecord;
    episode: KstarEpisodeRecord;
    requestedApprovalMode: 'auto' | 'manual';
    minDistinctTasks?: number;
    p3Flags?: Partial<P3FeatureFlags>;
    calibrationSamples?: readonly CalibrationSample[];
    minAutoApplyConfidence?: number;
    calibrationMethod?: CalibrationMethod;
  },
): Promise<EvolutionEvidenceGateResult> {
  const minDistinctTasks = Math.max(1, Math.trunc(input.minDistinctTasks ?? EVOLUTION_AUTO_APPLY_MIN_TASKS));
  const { tier, signals } = classifyEvolutionEvidence({ review: input.review, episode: input.episode });
  const recurrenceKey = buildEvolutionRecurrenceKey({
    target: input.target,
    review: input.review,
    episode: input.episode,
  });
  const distinctTaskCount = tier === 'hard_evidence'
    ? await countHardEvidenceRecurrence(userId, input.card, recurrenceKey, true)
    : 0;
  const calibration = isP3FeatureEnabled('confidenceCalibration', input.p3Flags, { userId })
    ? calibrateConfidence(input.review.confidence, input.calibrationSamples ?? [], {
        method: input.calibrationMethod,
      })
    : undefined;

  return {
    tier,
    signals,
    recurrenceKey,
    distinctTaskCount,
    minDistinctTasks,
    autoApplyAllowed: false,
    effectiveApprovalMode: 'manual',
    gateReason: 'auto_evolution_retired_manual_only',
    ...(calibration ? { calibration } : {}),
  };
}
