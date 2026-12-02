/**
 * KSTAR review → 本体演进：一次有界模型起草 + 现有 ontology formation 管线。
 *
 * 夜间只形成待确认草稿；任务内即时模式在证据、来源与结构校验通过后自动提交并写入。
 * 调用方负责外部模型授权；本单元无默认模型 dispatch。
 */
import { isDeepStrictEqual } from 'node:util';

import { createLogger } from '../../logger';
import { submitCognitionCandidate } from '../cognition/candidate-submission';
import { confirmRecallOntologyCandidate } from '../recall/candidate-service';
import { readOntologyDocument } from '../cognition/ontology/service';
import { candidateIdForCaptureKey, findCaptureCandidateReceipt } from '../recall/candidate-service';
import { captureKstarFormationSource, kstarFormationCaptureKey } from '../recall/kstar-formation-provenance';
import {
  bindOntologyFormationPlan,
  buildOntologyFormationContext,
  ontologyFormationFlatGrammar,
  parseOntologyFormationProposal,
  validateOntologyFormationScope,
} from '../recall/ontology-formation';
import type { KstarEvolutionCardRecord } from './evolution-card';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

const log = createLogger('kstar.evolution-ontology');

export interface OntologyEvolutionResult {
  status: 'applied' | 'awaiting_confirmation' | 'blocked' | 'failed' | 'skipped';
  candidateId?: string;
  commandId?: string;
  baselineRevision?: number;
  recordIds?: string[];
  appliedRevision?: number;
  reason?: string;
  /** 提案校验失败的具体字段/原因，供卡片与日志定位；不含用户正文。 */
  blockedDetails?: Array<{ code: string; message?: string }>;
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

/** The parser accepts the flat proposal object, never the proposalVersion
 *  envelope. Keep this prompt and the schema single-sourced so the model is
 *  not asked for keys the strict parser will reject. */
export function buildOntologyEvolutionSystemPrompt(): string {
  return [
    'You draft one bounded ontology formation proposal from a KSTAR retrospective.',
    'This is an ontology-only proposal, not a cognition body: the cognition/judgment requirements below do not apply.',
    'Return ONLY the proposal object itself as strict JSON: {"reason":"...","evidence":["..."],"actions":[...],"refs":[...],"identityEvidence":[]}.',
    'Use only supplied evidence labels. Do not invent IDs, sources, facts or people. If the lesson does not justify an ontology change, return {"skip":true}.',
    'Never use sharedBody or requirementSource:"cognition_body" in an ontology-only proposal.',
    ontologyFormationFlatGrammar,
  ].join('\n\n');
}

function parseJson(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  return JSON.parse(text) as unknown;
}

export async function evolveOntologyFromReview(
  userId: string,
  input: OntologyEvolutionInput,
  options: OntologyEvolutionOptions = {},
): Promise<OntologyEvolutionResult> {
  const assertActive = () => { if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError'); };
  const capture = () => captureKstarFormationSource(userId, {
    cardId: input.card.id, episodeId: input.episode.id, reviewId: input.review.id, target: 'ontology',
    expectedAttempt: input.attempt, expectedFingerprint: input.expectedFingerprint ?? input.card.fingerprint,
  }, {
    ...(input.draftPendingReviewConfirmation === true ? { draftPendingReviewConfirmation: true as const } : {}),
    ...(options.approvalMode === 'auto' ? { approvalMode: 'auto' as const } : {}),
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
  const projectionId = source.episode.projectionId!;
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
  if (!options.runModel) return { status: 'blocked', reason: 'externally_authorized_model_dispatch_required' };
  const runModel = options.runModel;
  const doc = readOntologyDocument(userId);
  const context = buildOntologyFormationContext(userId, doc, {
    queryText: lesson, maxChars: 60_000, scopeBound: true,
    ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
    ...(source.projectId ? { projectId: source.projectId } : {}),
  });
  const candidateId = candidateIdForCaptureKey(captureKey);
  const labels = evidenceLabels(source.review, source.episode);
  let raw: unknown;
  try {
    assertActive();
    raw = parseJson(await runModel({
      systemPrompt: buildOntologyEvolutionSystemPrompt(),
      message: JSON.stringify({
        taskGoal: source.episode.t.userGoal,
        review: {
          outcome: source.review.outcome,
          attribution: source.review.attribution,
          reason: source.review.reason,
          lesson,
          confidence: source.review.confidence,
          deltaR: source.review.deltaR,
          deltaA: source.review.deltaA,
        },
        evidence: labels,
        ontology: context,
        ...(options.effectEvidence ? { effectEvidence: options.effectEvidence } : {}),
      }),
    }));
  } catch (error) {
    log.warn('kstar ontology draft failed', { userId, cardId: input.card.id, error: (error as Error).message });
    return { status: 'failed', reason: options.signal?.aborted ? 'cancelled' : 'model_unavailable' };
  }
  try {
    const current = await capture();
    assertActive();
    if (current.provenance.sourceRevision !== source.provenance.sourceRevision
      || current.provenance.grantEpoch !== source.provenance.grantEpoch)
      throw new Error('KSTAR source revision or draft grant changed during model work');
  } catch (error) { return { status: 'blocked', reason: (error as Error).message }; }
  if (raw && typeof raw === 'object' && (raw as { skip?: unknown }).skip === true) {
    return { status: 'skipped', reason: 'model_declined' };
  }
  let plan = parseOntologyFormationProposal(doc, candidateId, raw, lesson, new Date().toISOString(), 'ontology');
  if (!plan) return { status: 'skipped', reason: 'no_plan' };
  plan = validateOntologyFormationScope(userId, doc, plan, source.scopePolicy);
  if (plan.blockedReasons.length) {
    return {
      status: 'blocked',
      candidateId,
      commandId: plan.commandId,
      baselineRevision: plan.baselineRevision,
      requiresTReview: plan.requiresTReview,
      reason: plan.blockedReasons.join(','),
      ...(plan.blockedDetails?.length ? { blockedDetails: plan.blockedDetails.slice(0, 8) } : {}),
    };
  }
  if (!plan.actions.length) return { status: 'skipped', reason: 'no_actions' };
  plan = bindOntologyFormationPlan(candidateId, plan);

  const summary = lesson.split('\n')[0].trim().slice(0, 120) || 'KSTAR 复盘经验';
  const sourceRefs = source.sourceRefs;
  let candidate;
  try {
    assertActive();
    candidate = await submitCognitionCandidate(userId, {
      rawStatement: true,
      proposalTarget: 'ontology',
      judgment: lesson,
      value: lesson,
      summary,
      suggestedType: source.review.attribution === 'rule_gap' ? 'rule' : 'fact',
      suggestedScope: source.workspaceId ? `space:${source.workspaceId}` : 'report',
      ...(source.workspaceId ? { spaceId: source.workspaceId } : {}),
      ...(source.scopePolicy ? { scopePolicy: source.scopePolicy } : {}),
      captureKey,
      suggestedAction: 'create',
      risk: plan.requiresTReview ? 'medium' : 'low',
      sourceRefs,
      evidenceRefs: sourceRefs,
      learningSignal: {
        expectedResult: source.review.expectedResult,
        actualResult: source.review.actualResult,
        deltaR: source.review.deltaR,
        deltaA: source.review.deltaA,
        outcome: source.review.outcome,
        confidence: source.review.confidence,
        source: 'review',
      },
      learningProvenance: {
        projectionId,
        ...(source.episode.forecastId || input.card.evidence.forecastId
          ? { forecastId: source.episode.forecastId || input.card.evidence.forecastId } : {}),
        episodeId: source.episode.id,
        ruleRefs: [],
        attribution: source.review.attribution,
      },
      kstarProvenance: source.provenance,
      ontologyFormation: plan,
    }, { signal: options.signal });
  } catch (error) {
    log.warn('kstar ontology candidate rejected', { userId, cardId: input.card.id, error: (error as Error).message });
    return { status: 'failed', candidateId, commandId: plan.commandId, baselineRevision: plan.baselineRevision, reason: options.signal?.aborted ? 'cancelled' : 'candidate_rejected' };
  }

  if (!['pending_review', 'weak_observation'].includes(candidate.status))
    return { status: 'blocked', candidateId: candidate.id, reason: `candidate_${candidate.status}` };
  const boundPlan = candidate.ontologyFormation || plan;
  if (options.approvalMode === 'auto') {
    try {
      const applied = await confirmRecallOntologyCandidate(userId, candidate.id, {
        actor: 'system',
        allowStructural: true,
        kstar: { cardId: input.card.id, requirementId: input.card.requirementId, attempt: input.attempt, commandId: boundPlan.commandId },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        status: 'applied', candidateId: applied.candidate.id, commandId: boundPlan.commandId,
        baselineRevision: boundPlan.baselineRevision,
        recordIds: applied.candidate.ontologyHandoff?.recordIds || [],
        appliedRevision: applied.candidate.ontologyHandoff?.ontologyRevision,
        requiresTReview: boundPlan.requiresTReview,
      };
    } catch (error) {
      log.warn('kstar ontology auto apply deferred', { userId, cardId: input.card.id, error: (error as Error).message });
      return {
        status: 'awaiting_confirmation', candidateId: candidate.id, commandId: boundPlan.commandId,
        baselineRevision: boundPlan.baselineRevision, requiresTReview: boundPlan.requiresTReview,
        reason: `auto_apply_failed:${(error as Error).message}`,
      };
    }
  }
  return {
    status: 'awaiting_confirmation', candidateId: candidate.id, commandId: boundPlan.commandId,
    baselineRevision: boundPlan.baselineRevision, requiresTReview: boundPlan.requiresTReview,
    reason: 'KSTAR draft requires user confirmation',
  };
}
