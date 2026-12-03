/**
 * KSTAR review → SKILL 演进：复用已有 patch 起草与三道门，晋升走版本化事务。
 *
 * 差于预期的复盘优先做回归回滚：如果同一 skill 上一次 KSTAR 晋升仍在观察期，
 * 先恢复到晋升前版本；否则再起草新的有界补丁。
 */
import { isDeepStrictEqual } from 'node:util';
import { submitCognitionCandidate } from '../cognition/candidate-submission';
import { findCaptureCandidateReceipt, readRecallAssetHandoffReceipt } from '../recall/candidate-service';
import { listSkillVersions } from '../skills/version-store';
import { listReviewDecisions } from '../cognition/review-decision';
import { skillIdForCandidate } from '../cognition/skill-formation';
import { captureKstarFormationSource, kstarFormationCaptureKey } from '../recall/kstar-formation-provenance';
import { createLogger } from '../../logger';
import {
  confirmSkillEvolutionForKstarAuto,
  listSkillEvolutionProposals,
  promoteSkillEvolutionForKstar,
  readSkillEvolutionProposal,
  reconcileSkillEvolutionForKstar,
  rollbackSkillEvolutionForKstar,
  reconcileSkillEvolutionRollbackForKstar,
} from '../skill_evolution/service';
import type { SkillEvalRunModel } from '../skill_evolution/eval-runner';
import { invokedSelfBuiltSkills, proposeSkillEvolutionFromRetrospective, skillEvolutionInputId } from './skill-evolution-signal';
import { readKstarRequirement } from './requirement-store';
import { readEvolutionCard, type KstarEvolutionCardRecord, type KstarEvolutionSkillTarget } from './evolution-card';
import { fileEditLock } from '../../util/locks';
import { kstarRecordPath } from './paths';
import { readKstarEpisode, readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { readKstarReview } from './review-service';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

const log = createLogger('kstar.evolution-skill');

async function confirmReviewAfterAutoSkill(userId: string, episodeId: string): Promise<void> {
  try {
    const { confirmKstarReviewForAutoEvolution } = await import('./task-closure');
    await confirmKstarReviewForAutoEvolution(userId, episodeId);
  } catch (error) {
    log.warn('kstar skill review auto-confirm degraded', { userId, episodeId, error: (error as Error).message });
  }
}

export interface SkillEvolutionResult {
  status: 'applied' | 'awaiting_confirmation' | 'no_change' | 'rejected' | 'skipped' | 'failed';
  targets: KstarEvolutionSkillTarget[];
  reasons: string[];
}

export interface SkillEvolutionInput {
  card: KstarEvolutionCardRecord;
  review: KstarReviewRecord;
  episode: KstarEpisodeRecord;
}

export interface SkillEvolutionOptions {
  signal?: AbortSignal;
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  evalModel?: SkillEvalRunModel;
  invokedSkillIds?: string[];
  /** Existing receipts only; no proposal selection or mutation admission. */
  receiptsOnly?: boolean;
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
  modelCandidates?: readonly { provider: string; model: string }[];
  /** Task-time evolution commits immediately; nightly drafts stay manual. */
  approvalMode?: 'auto' | 'manual';
  /** 只读效果证据（资产版本使用与结果计数），只作模型输入与卡片留痕。 */
  effectEvidence?: string;
}

interface RegressionBinding {
  cardId: string;
  requirementId: string;
  episodeId: string;
  reviewId: string;
  fingerprint: string;
  proposalId: string;
  promotedRevisionId: string;
}

async function rollbackRegression(userId: string, skillId: string, input: SkillEvolutionInput,
  options: SkillEvolutionOptions): Promise<KstarEvolutionSkillTarget | null> {
  const { card, review, episode } = input;
  if (review.outcome !== 'worse_than_expected' || review.attribution !== 'skill_gap' || review.confidence < 0.7) return null;
  const id = skillEvolutionInputId(card, skillId);
  return fileEditLock(kstarRecordPath(userId, 'evolution-skill-inputs', id) + '.work').runExclusive(async () => {
    let receipt = await readKstarJsonRecord(userId, 'evolution-skill-inputs', id);
    let binding = receipt?.rollback as RegressionBinding | undefined;
    if (binding && (binding.cardId !== card.id || binding.requirementId !== card.requirementId
      || binding.episodeId !== episode.id || binding.reviewId !== review.id || binding.fingerprint !== card.fingerprint
      || typeof binding.proposalId !== 'string' || typeof binding.promotedRevisionId !== 'string')) throw new Error('rollback_source_binding_changed');
    // Scan/pre-cap never discovers a new regression target. A prior patch decision also remains a patch.
    if (!binding && (options.receiptsOnly || receipt?.preparedId)) return null;
    const usedVersion = review.skillUsage?.[skillId]?.version;
    if (!binding && !usedVersion?.trim()) return null;
    if (!binding && usedVersion?.includes(',')) throw new Error('ambiguous_used_skill_version');
    const matching = binding ? [] : listSkillEvolutionProposals(userId, { skillId, limit: 50 }).filter(row => row.status === 'promoted'
      && row.promotedVersion === usedVersion
      && row.promotionMode === 'kstar' && row.regression === 'watching' && row.cardId !== card.id && !row.reviewIds?.includes(review.id));
    if (matching.length > 1) throw new Error('ambiguous_promotion');
    const proposal = binding ? readSkillEvolutionProposal(userId, skillId, binding.proposalId)
      : matching[0];
    if (!proposal) {
      if (binding) throw new Error('rollback_proposal_unavailable');
      return null;
    }
    if (binding && proposal.promotedRevisionId !== binding.promotedRevisionId) throw new Error('rollback_proposal_binding_changed');
    const target = (result: { rolledBack: boolean; reason?: string }): KstarEvolutionSkillTarget => ({
      kind: 'skill', skillId, proposalId: proposal.id,
      baseRevisionId: proposal.baseRevisionId, baseManifestHash: proposal.baseManifestHash,
      promotedVersion: proposal.promotedVersion, promotedRevisionId: proposal.promotedRevisionId,
      status: result.rolledBack ? 'rolled_back' : 'failed',
      ...(result.rolledBack ? {} : { failureCode: result.reason || 'rollback_failed' }),
    });
    const reason = `KSTAR review ${review.id} regressed skill ${skillId}`;
    if (binding) {
      const actual = await reconcileSkillEvolutionRollbackForKstar(userId, skillId, binding.proposalId,
        { promotedRevisionId: binding.promotedRevisionId, reason });
      if (actual) return target(actual);
    }
    if (options.receiptsOnly) return target({ rolledBack: false, reason: 'rollback_receipt_unavailable' });
    const attempts = typeof receipt?.attempts === 'number' ? receipt.attempts : 0;
    if (attempts >= 3) return target({ rolledBack: false, reason: 'retry_exhausted' });
    const current = await readEvolutionCard(userId, card.id);
    if (current?.checkpoint?.state !== 'started' || current.checkpoint.fingerprint !== card.fingerprint
      || current.attempts.filter(a => a.fingerprint === card.fingerprint).length >= 3)
      return target({ rolledBack: false, reason: 'rollback_started_checkpoint_required' });
    if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    if (!proposal.promotedRevisionId || !card.fingerprint) throw new Error('rollback_promotion_binding_unavailable');
    binding ??= { cardId: card.id, requirementId: card.requirementId, episodeId: episode.id, reviewId: review.id,
      fingerprint: card.fingerprint, proposalId: proposal.id, promotedRevisionId: proposal.promotedRevisionId };
    // Exact Q/R/fingerprint -> P is durable BEFORE the existing Task4A writer can commit.
    receipt = await replaceKstarJsonRecord(userId, 'evolution-skill-inputs', { schemaVersion: 1, ownerId: userId,
      id, ...receipt, skillId, fingerprint: card.fingerprint, state: 'started', attempts: attempts + 1, rollback: binding });
    const result = await rollbackSkillEvolutionForKstar(userId, skillId, binding.proposalId, reason);
    log.info('kstar skill regression evaluated', { userId, skillId, proposalId: proposal.id, rolledBack: result.rolledBack });
    return target(result);
  });
}

/** A reusable new method enters the SAME candidate owner as other KSTAR drafts.
 * No independent skill-creation pool, model dispatch or live publication. */
async function draftNewSkill(userId: string, input: SkillEvolutionInput,
  options: SkillEvolutionOptions): Promise<SkillEvolutionResult> {
  let autoFailure: string | undefined;
  try {
    const source = await captureKstarFormationSource(userId, { cardId: input.card.id, episodeId: input.episode.id,
      reviewId: input.review.id, target: 'skill', expectedAttempt: input.card.attempts.length + 1,
      expectedFingerprint: input.card.fingerprint },
    { ...(options.approvalMode === 'auto' ? { approvalMode: 'auto' as const } : {}) });
    const captureKey = kstarFormationCaptureKey(source.provenance);
    let candidate = await findCaptureCandidateReceipt(userId, captureKey);
    if (!candidate && options.receiptsOnly) return { status: 'failed', targets: [], reasons: ['skill_creation_receipt_unavailable'] };
    if (candidate && (candidate.contentPurgedAt || candidate.captureReceiptBindings?.[captureKey]?.sourceRevision !== source.provenance.sourceRevision))
      return { status: 'failed', targets: [], reasons: ['skill_creation_source_receipt_unavailable'] };
    if (!candidate) {
      const lesson = String(source.review.lesson || '').trim();
      if (!lesson) return { status: 'no_change', targets: [], reasons: ['no_reusable_lesson'] };
      if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
      candidate = await submitCognitionCandidate(userId, {
        rawStatement: true, proposalTarget: 'skill', judgment: lesson, value: lesson,
        summary: source.review.skillTarget?.reason?.slice(0, 120) || lesson.split('\n')[0].slice(0, 120),
        suggestedType: 'skill_method', suggestedAction: 'create', risk: 'medium',
        suggestedScope: source.workspaceId ? `space:${source.workspaceId}` : 'report',
        ...(source.workspaceId ? { spaceId: source.workspaceId } : {}),
        ...(source.scopePolicy ? { scopePolicy: source.scopePolicy } : {}),
        captureKey, sourceRefs: source.sourceRefs, evidenceRefs: source.sourceRefs,
        kstarProvenance: source.provenance,
        learningSignal: { expectedResult: source.review.expectedResult, actualResult: source.review.actualResult,
          deltaR: source.review.deltaR, deltaA: source.review.deltaA, outcome: source.review.outcome,
          confidence: source.review.confidence, source: 'review' },
        learningProvenance: { projectionId: source.episode.projectionId!,
          ...(source.episode.forecastId ? { forecastId: source.episode.forecastId } : {}),
          episodeId: source.episode.id, ruleRefs: [], attribution: source.review.attribution },
      });
    }
    if (options.approvalMode === 'auto'
      && ['pending_review', 'weak_observation'].includes(candidate.status)) {
      try {
        const { writeSkillFromCandidate } = await import('../cognition/skill-formation');
        const formed = await writeSkillFromCandidate(userId, candidate, { actor: 'system' });
        // `publishedCandidate` keeps the pre-publication snapshot; the updated
        // `candidate` carries the confirmed status and publication receipt.
        candidate = formed.candidate;
      } catch (error) {
        autoFailure = (error as Error).message;
      }
    }
    let publishedVersion: Awaited<ReturnType<typeof listSkillVersions>>[number] | undefined;
    if (candidate.status === 'confirmed' && candidate.promotedAssetId && candidate.reviewDecisionId) {
      const receipt = await readRecallAssetHandoffReceipt(userId, candidate.id, candidate.reviewDecisionId, { recovery: 'none' });
      const decision = (await listReviewDecisions(userId, `recall_candidate:${candidate.id}`))
        .find(row => row.decision_id === candidate!.reviewDecisionId && (row.actor === 'user' || row.actor === 'system') && row.decision_type === 'accept'
          && row.decision === 'confirm_skill_formation' && row.antecedent_ref === candidate!.id && row.asset_id === candidate!.promotedAssetId);
      if (receipt?.assetId === candidate.promotedAssetId && decision?.idempotency_key) {
        publishedVersion = (await listSkillVersions(userId, candidate.promotedAssetId)).find(version => version.version === receipt.version
          && version.source.kind === 'skill_evolution' && version.source.proposalId === candidate!.id
          && version.source.runId === decision.decision_id && version.source.draftHash === decision.idempotency_key);
      }
      if (!publishedVersion) return { status: 'failed', targets: [], reasons: ['skill_publication_receipt_unavailable'] };
    }
    const published = Boolean(publishedVersion);
    if (published) await confirmReviewAfterAutoSkill(userId, input.episode.id);
    const waiting = ['pending_review', 'weak_observation'].includes(candidate.status);
    const target: KstarEvolutionSkillTarget & { candidateId: string } = { kind: 'skill', mode: 'create',
      skillId: candidate.promotedAssetId || skillIdForCandidate(candidate),
      proposalId: candidate.id, candidateId: candidate.id, skillTitle: candidate.summary,
      status: published ? 'applied' : waiting ? 'awaiting_confirmation' : 'rejected',
      ...(publishedVersion ? { promotedVersion: publishedVersion.version, promotedRevisionId: publishedVersion.revisionId } : {}),
      ...(!published && autoFailure ? { failureCode: autoFailure } : {}),
      ...(!published && !waiting && !autoFailure ? { failureCode: `candidate_${candidate.status}` } : {}) };
    return { status: published ? 'applied' : waiting ? 'awaiting_confirmation' : 'rejected', targets: [target],
      reasons: [published ? 'automatic_task_time_publication' : waiting
        ? autoFailure ? `auto_publish_failed:${autoFailure}` : 'explicit_user_confirmation_required'
        : `candidate_${candidate.status}`] };
  } catch (error) {
    return { status: 'failed', targets: [], reasons: [(error as Error).name === 'AbortError' ? 'cancelled' : (error as Error).message] };
  }
}

export async function evolveSkillsFromReview(
  userId: string,
  input: SkillEvolutionInput,
  options: SkillEvolutionOptions = {},
): Promise<SkillEvolutionResult> {
  const requirement = await readKstarRequirement(userId, input.card.requirementId);
  if (!requirement) return { status: 'skipped', targets: [], reasons: ['requirement_unavailable'] };
  const episode = await readKstarEpisode(userId, input.episode.id);
  const review = episode && await readKstarReview(userId, episode.id);
  if (!episode || episode.requirementId !== requirement.id || episode.taskId !== requirement.taskId
    || !requirement.episodeIds.includes(episode.id) || !input.card.evidence.episodeIds.includes(episode.id)
    || !review || review.id !== input.review.id || !input.card.reviewIds.includes(review.id)
    || review.reviewStatus === 'rejected' || review.reviewState === 'unknown')
    return { status: 'failed', targets: [], reasons: ['selected_source_unavailable'] };
  if (!isDeepStrictEqual(input.episode, episode) || !isDeepStrictEqual(input.review, review))
    return { status: 'failed', targets: [], reasons: ['caller_source_differs_from_persisted_source'] };
  if (review.needsConfirmation && review.reviewState !== 'confirmed')
    return { status: 'skipped', targets: [], reasons: ['review_confirmation_pending'] };
  input = { ...input, episode, review };
  if (review.skillTarget?.mode === 'new') return draftNewSkill(userId, input, options);
  const owned = await invokedSelfBuiltSkills(userId, input.card.requirementId, episode.id);
  const used = Object.values(review.skillUsage || {}).filter(entry => entry.source === 'signal' || entry.source === 'session_path').map(entry => entry.skillId);
  const targetId = review.skillTarget?.mode === 'existing' ? review.skillTarget.skillId : undefined;
  if (!targetId && used.length > 1 && !options.invokedSkillIds)
    return { status: 'no_change', targets: [], reasons: ['ambiguous_skill'] };
  const skillIds = owned.filter(id => (!options.invokedSkillIds || options.invokedSkillIds.includes(id))
    && (!targetId || id === targetId) && (!review.skillUsage || used.includes(id)));
  if (!skillIds.length) {
    if (options.receiptsOnly && review.attribution !== 'template_gap')
      return { status: 'failed', targets: [], reasons: ['target_receipt_unavailable'] };
    if (!targetId && review.attribution === 'template_gap') return draftNewSkill(userId, input, options);
    return { status: 'no_change', targets: [], reasons: ['no_self_built_skill_invoked'] };
  }
  const targets: KstarEvolutionSkillTarget[] = [];
  const reasons: string[] = [];
  for (const skillId of skillIds) {
    if (options.signal?.aborted) {
      targets.push({ kind: 'skill', skillId, proposalId: '', status: 'failed', failureCode: 'cancelled' }); reasons.push('cancelled'); continue;
    }
    try {
      const regression = await rollbackRegression(userId, skillId, input, options);
      if (regression) { targets.push(regression); continue; }
      const signal = await proposeSkillEvolutionFromRetrospective(userId, requirement, { ...options, invokedSkillIds: [skillId], selectedSource: { episodeId: input.episode.id, reviewId: input.review.id } });
      const staged = signal.staged[0];
      if (!staged) {
        const failure = signal.rejected[0]?.reasons[0] || signal.skipped[0] || 'target_unavailable';
        const declined = failure === `model_declined:${skillId}`;
        targets.push({ kind: 'skill', skillId, proposalId: '', status: declined ? 'skipped' : 'failed', failureCode: failure });
        reasons.push(failure); continue;
      }
      // Task-time evolution commits automatically; nightly only stages for review.
      let autoFailure: string | undefined;
      if (options.approvalMode === 'auto') {
        const confirmed = await confirmSkillEvolutionForKstarAuto(userId, skillId, staged.proposalId);
        if (!confirmed.confirmed) autoFailure = confirmed.reason || 'auto_confirmation_failed';
        else {
          const promotion = await promoteSkillEvolutionForKstar(userId, skillId, staged.proposalId, {
            cardId: input.card.id, reviewIds: [input.review.id],
            acknowledgement: { acknowledgedAt: new Date().toISOString() },
          }, {
            ...(options.evalModel ? { evalModel: options.evalModel } : {}),
            ...(options.scan ? { scan: options.scan } : {}),
            ...(options.modelCandidates?.length ? { modelCandidates: options.modelCandidates } : {}),
          });
          if (!promotion.promoted) autoFailure = promotion.reason || 'auto_promotion_failed';
        }
      }
      // Task4A validates actual mutation/source receipts before a card can say applied.
      const actual = await reconcileSkillEvolutionForKstar(userId, skillId, staged.proposalId, { cardId: input.card.id, reviewIds: [input.review.id] });
      const proposal = readSkillEvolutionProposal(userId, skillId, staged.proposalId)!;
      if (actual?.promoted) await confirmReviewAfterAutoSkill(userId, input.episode.id);
      targets.push({ kind: 'skill', skillId, proposalId: staged.proposalId,
        baseRevisionId: proposal.baseRevisionId, baseManifestHash: proposal.baseManifestHash,
        ...(actual?.promoted ? { promotedVersion: actual.version, promotedRevisionId: actual.revisionId } : {}),
        status: proposal.status === 'rolled_back' ? 'rolled_back' : actual?.promoted ? 'applied' : 'awaiting_confirmation',
        ...(autoFailure && !actual?.promoted ? { failureCode: autoFailure } : {}),
        ...(proposal.watchUntil ? { watchUntil: proposal.watchUntil } : {}),
        ...(proposal.regression ? { regression: proposal.regression } : {}),
      });
      if (!actual?.promoted) reasons.push(autoFailure || 'explicit_user_confirmation_required');
    } catch (error) {
      targets.push({ kind: 'skill', skillId, proposalId: '', status: 'failed', failureCode: (error as Error).message });
      reasons.push((error as Error).message);
    }
  }
  const failed = targets.some(t => t.status === 'failed' || t.status === 'rejected');
  return { status: failed ? 'failed' : targets.some(t => t.status === 'awaiting_confirmation') ? 'awaiting_confirmation'
    : targets.every(t => t.status === 'skipped') ? 'no_change' : 'applied', targets, reasons };
}

/** Pre-batch/pre-cap path. Can only resolve already saved proposal/rollback identities. */
export function reconcileSkillsFromReview(userId: string, input: SkillEvolutionInput,
  options: SkillEvolutionOptions = {}): Promise<SkillEvolutionResult> {
  return evolveSkillsFromReview(userId, input, { ...options, runModel: undefined, receiptsOnly: true });
}
