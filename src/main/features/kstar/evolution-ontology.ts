/**
 * KSTAR review → 本体演进：保留来源防篡改与回执幂等守门链，
 * 统一委托 Markdown-first `ONTOLOGY.md` 演进管线（仅生成待人工确认提案）。
 *
 * 调用方负责外部模型授权；本单元无默认模型 dispatch。
 */
import { isDeepStrictEqual } from 'node:util';

import { buildOntologyMdEvolutionPrompt, evolveOntologyMdFromReview } from './evolution-ontology-md';
import { findCaptureCandidateReceipt } from '../recall/candidate-service';
import { captureKstarFormationSource, kstarFormationCaptureKey } from '../recall/kstar-formation-provenance';
import type { KstarEvolutionCardRecord } from './evolution-card';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

export interface OntologyEvolutionResult {
  status: 'applied' | 'awaiting_confirmation' | 'blocked' | 'failed' | 'skipped';
  candidateId?: string;
  commandId?: string;
  baselineRevision?: number;
  recordIds?: string[];
  appliedRevision?: number;
  reason?: string;
  /** 提案校验失败的具体字段/原因，供卡片与日志定位；不含用户正文。 */
  blockedDetails?: Array<{ code: string; message?: string; issues?: Array<{ path: string; message: string }> }>;
  /** 携带精确字段报错原地自纠一次后仍命中同一失败码，提示调度层立即停止原样重试。 */
  selfCorrectionExhausted?: boolean;
  requiresTReview?: boolean;
}

export interface OntologyEvolutionInput {
  card: KstarEvolutionCardRecord;
  attempt: number;
  /** Explicit expected binding for Task4 started attempts; persisted card remains authoritative. */
  expectedFingerprint?: string;
  review: KstarReviewRecord;
  episode: KstarEpisodeRecord;
  /** Evidence-only draft: the review is pending and promotion must confirm it. */
  draftPendingReviewConfirmation?: true;
}

export interface OntologyEvolutionOptions {
  signal?: AbortSignal;
  /** Supplied only by an externally authorized dispatch; no source grant implies cost authorization. */
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  modelCandidates?: readonly { provider: string; model: string }[];
  /** Task-time evolution commits immediately; nightly drafts stay manual. */
  approvalMode?: 'auto' | 'manual';
  /** Bounded automatic terminal-task draft, retaining human publication. */
  taskOwnedDraft?: true;
  /** 只读效果证据（资产版本使用与结果计数），只作模型输入与卡片留痕。 */
  effectEvidence?: string;
}

function reviewLesson(review: KstarReviewRecord): string {
  return String(review.lesson || (review.outcome === 'worse_than_expected' ? review.reason : '')).trim().slice(0, 4_000);
}

function evidenceLabels(review: KstarReviewRecord, episode: KstarEpisodeRecord): string[] {
  return [...new Set([
    `kstar-review:${review.id}`,
    `kstar-episode:${episode.id}`,
    ...review.evidenceRefs.map((ref) => `${ref.kind}:${ref.id}`),
    ...episode.evidenceRefs.map((ref) => `${ref.kind}:${ref.id}`),
  ])];
}

/** Delegates to the Markdown-first ONTOLOGY.md evolution system prompt. */
export function buildOntologyEvolutionSystemPrompt(): string {
  return buildOntologyMdEvolutionPrompt();
}

export async function evolveOntologyFromReview(
  userId: string,
  input: OntologyEvolutionInput,
  options: OntologyEvolutionOptions = {},
): Promise<OntologyEvolutionResult> {
  const assertActive = () => { if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError'); };
  // Background auto-evolution is retired; all ontology improvements stage as manual proposals.
  const effectiveOptions: OntologyEvolutionOptions = { ...options, approvalMode: 'manual' };
  const capture = () => captureKstarFormationSource(userId, {
    cardId: input.card.id, episodeId: input.episode.id, reviewId: input.review.id, target: 'ontology',
    expectedAttempt: input.attempt, expectedFingerprint: input.expectedFingerprint ?? input.card.fingerprint,
  }, {
    ...(input.draftPendingReviewConfirmation === true ? { draftPendingReviewConfirmation: true as const } : {}),
    ...(options.taskOwnedDraft === true ? { taskOwnedDraft: true as const } : {}),
  });
  let source: Awaited<ReturnType<typeof capture>>;
  try {
    assertActive();
    source = await capture();
    assertActive();
    if (!isDeepStrictEqual(input.card, source.card) || !isDeepStrictEqual(input.episode, source.episode)
      || !isDeepStrictEqual(input.review, source.review)) throw new Error('caller source differs from persisted KSTAR source');
  } catch (error) { return { status: 'blocked', reason: (error as Error).message }; }
  const lesson = reviewLesson(source.review);
  if (!lesson) return { status: 'skipped', reason: 'no_reusable_lesson' };
  const captureKey = kstarFormationCaptureKey(source.provenance);
  const recovered = await findCaptureCandidateReceipt(userId, captureKey);
  if (recovered?.contentPurgedAt) return { status: 'blocked', candidateId: recovered.id, reason: 'candidate_content_purged' };
  if (recovered && recovered.captureReceiptBindings?.[captureKey]?.sourceRevision !== source.provenance.sourceRevision) {
    return { status: 'blocked', reason: 'KSTAR receipt source binding unavailable' };
  }
  if (recovered && !['pending_review', 'weak_observation', 'integrated'].includes(recovered.status))
    return { status: 'blocked', candidateId: recovered.id, reason: `candidate_${recovered.status}` };
  if (recovered) return {
    status: recovered.status === 'integrated' ? 'applied' : 'awaiting_confirmation', candidateId: recovered.id,
    commandId: recovered.ontologyFormation?.commandId, baselineRevision: recovered.ontologyFormation?.baselineRevision,
    requiresTReview: recovered.ontologyFormation?.requiresTReview,
  };
  const labels = evidenceLabels(source.review, source.episode);
  return evolveOntologyMdFromReview(userId, {
    ...input,
    card: source.card,
    episode: source.episode,
    review: source.review,
  }, effectiveOptions, {
    lesson,
    labels,
    proof: source.provenance,
    ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
    ...(source.projectId ? { projectId: source.projectId } : {}),
  });
}
