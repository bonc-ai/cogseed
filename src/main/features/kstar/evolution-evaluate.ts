/**
 * KSTAR evolution orchestrator：读 card → 选复盘 → 产出本体/SKILL target。
 *
 * 评估通过既有 boot 资源队列在收口后运行，不阻塞回复。默认缺少独立费用授权，
 * 因此只恢复现有回执并保存 held 检查点；所有 card 评估在同一 requirement 锁内。
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { backgroundModelHeldReason } from './review-inference';
import { readRecallCandidate } from '../recall/candidate-service';
import { kstarRecordPath } from './paths';
import { readKstarEpisode } from './episode-store';
import { reserveDraft } from './evolution-draft-ledger';
import { reviewEvolutionTarget } from './review-target';
import { formatKstarAssetEffectEvidence, readKstarAssetEffect } from './asset-effect';
import { episodeReceiptRunIds } from './reuse-turn-ids';
import { isKstarReviewDraftEligible, isKstarReviewEvolutionReady, readKstarReview } from './review-service';
import {
  evolutionCardId,
  notifyRequirementSettled,
  readEvolutionCard,
  replaceEvolutionCard,
  type KstarEvolutionAttempt,
  type KstarEvolutionCardRecord,
  type KstarEvolutionOntologyTarget,
  type KstarEvolutionTarget,
  type KstarEvolutionTrigger,
} from './evolution-card';
import { evolveOntologyFromReview, type OntologyEvolutionResult } from './evolution-ontology';
import { reconcileSkillsFromReview, evolveSkillsFromReview } from './evolution-skill';
import { evolutionApprovalMode, isAutoEvolutionTrigger } from './evolution-approval';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

const log = createLogger('kstar.evolution-evaluate');
// Nightly candidate drafts keep their own cap; kstarDraftDailyLimit only
// governs the legacy native formation drafts.
const NIGHTLY_DRAFT_DAILY_LIMIT = 20;

export interface RunKstarEvolutionOptions {
  trigger?: KstarEvolutionTrigger;
  signal?: AbortSignal;
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  evalModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  invokedSkillIds?: string[];
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
  /** 夜间控制台的模型顺序；空/缺省跟随系统默认组。 */
  modelCandidates?: readonly { provider: string; model: string }[];
  /** Per-pass ceiling for newly authored drafts; the daily ledger still caps. */
  draftAllowance?: { remaining: number };
}

const ONTOLOGY_OBSERVATION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

async function targetFromResult(userId: string, result: OntologyEvolutionResult): Promise<KstarEvolutionOntologyTarget> {
  const status: KstarEvolutionOntologyTarget['status'] = result.status === 'applied' ? 'applied'
    : result.status === 'awaiting_confirmation' ? 'awaiting_confirmation'
      : result.status === 'blocked' ? 'rejected'
        : 'failed';
  const recordIds = result.recordIds || [];
  let recordVersions: Record<string, number> = {};
  if (status === 'applied' && recordIds.length) {
    try {
      const { readOntologyDocument } = await import('../cognition/ontology/service');
      const doc = readOntologyDocument(userId);
      recordVersions = Object.fromEntries(recordIds
        .map((id) => [id, doc.records[id]?.version] as const)
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
    } catch {
      recordVersions = {};
    }
  }
  const now = Date.now();
  return {
    kind: 'ontology',
    candidateId: result.candidateId || '',
    commandId: result.commandId || '',
    baselineRevision: result.baselineRevision || 0,
    ...(result.appliedRevision !== undefined ? { appliedRevision: result.appliedRevision } : {}),
    recordIds,
    box: result.requiresTReview ? 'structural' : 'content',
    autoApply: result.status === 'applied',
    status,
    ...(['blocked', 'failed'].includes(result.status) && result.reason ? { failureCode: result.reason } : {}),
    ...(result.blockedDetails?.length ? { failureDetails: result.blockedDetails } : {}),
    ...(status === 'applied' && result.commandId && recordIds.length ? {
      observation: {
        status: 'watching' as const,
        since: new Date(now).toISOString(),
        until: new Date(now + ONTOLOGY_OBSERVATION_DAYS * DAY_MS).toISOString(),
        commandId: result.commandId,
        recordIds: [...recordIds],
        recordVersions,
        baselineRevision: result.baselineRevision || 0,
        ...(result.appliedRevision !== undefined ? { appliedRevision: result.appliedRevision } : {}),
      },
    } : {}),
  };
}

function cardStatus(result: OntologyEvolutionResult): KstarEvolutionCardRecord['status'] {
  if (result.status === 'applied') return 'applied';
  if (result.status === 'awaiting_confirmation') return 'awaiting_confirmation';
  if (result.status === 'blocked') return 'blocked';
  if (result.status === 'failed') return 'failed';
  return 'no_change';
}

function attemptOutcome(result: OntologyEvolutionResult): KstarEvolutionAttempt['outcome'] {
  if (result.status === 'applied') return 'applied';
  if (result.status === 'awaiting_confirmation') return 'awaiting_confirmation';
  if (result.status === 'blocked') return 'blocked';
  if (result.status === 'failed') return 'failed';
  return 'no_change';
}

async function pickReview(
  userId: string,
  card: KstarEvolutionCardRecord,
): Promise<{
  pair: { review: KstarReviewRecord; episode: KstarEpisodeRecord } | null;
  awaitingConfirmation: boolean;
  drafting: boolean;
  settled: boolean;
}> {
  const pairs: Array<{ review: KstarReviewRecord; episode: KstarEpisodeRecord; drafting: boolean }> = [];
  let awaitingConfirmation = false;
  let sawSettledReview = false;
  for (const episodeId of card.evidence.episodeIds) {
    const episode = await readKstarEpisode(userId, episodeId).catch(() => null);
    if (!episode) continue;
    const review = await readKstarReview(userId, episodeId).catch(() => null);
    if (!review || !card.reviewIds.includes(review.id)) continue;
    if (review.reviewStatus === 'rejected' || review.reviewStatus === 'skipped' || review.reviewState === 'unknown') {
      sawSettledReview = true;
      continue;
    }
    const target = reviewEvolutionTarget(review);
    if (!isKstarReviewEvolutionReady(review) && target === 'ontology') {
      // A draft-only review is evidence for a concrete candidate; the user
      // judges the candidate, not the review text. Model fee authorization
      // stays owned by the nightly dispatch.
      if (isKstarReviewDraftEligible(review)) {
        pairs.push({ review, episode, drafting: true });
      } else {
        awaitingConfirmation = true;
      }
      continue;
    }
    // 等用户确认的复盘先不参与演进：结果卡还没回答，不能拿系统的猜测去改技能。
    if (review.needsConfirmation === true && review.reviewState !== 'confirmed') {
      awaitingConfirmation = true;
      continue;
    }
    pairs.push({ review, episode, drafting: false });
  }
  pairs.sort((a, b) => Number(a.drafting) - Number(b.drafting) || b.review.confidence - a.review.confidence);
  const selected = pairs[0] || null;
  return {
    pair: selected ? { review: selected.review, episode: selected.episode } : null,
    awaitingConfirmation,
    drafting: selected?.drafting === true,
    settled: !selected && !awaitingConfirmation && sawSettledReview,
  };
}

/** Same eligibility as evaluation; a confirmation-only source consumes no batch slot. */
export async function isEvolutionAwaitingReviewConfirmation(
  userId: string,
  card: KstarEvolutionCardRecord,
): Promise<boolean> {
  const selected = await pickReview(userId, card);
  return !selected.pair && selected.awaitingConfirmation;
}

async function reconcileAwaitingCard(
  userId: string,
  card: KstarEvolutionCardRecord,
): Promise<KstarEvolutionCardRecord | null> {
  const target = card.targets.find((row) => row.kind === 'ontology' && row.status === 'awaiting_confirmation');
  if (!target || target.kind !== 'ontology' || !target.candidateId) return null;
  const candidate = await readRecallCandidate(userId, target.candidateId).catch(() => null);
  if (!candidate) return null;
  if (candidate.status === 'integrated') {
    const nextTarget: KstarEvolutionOntologyTarget = {
      ...target,
      status: 'applied',
      ...(candidate.ontologyHandoff?.ontologyRevision !== undefined
        ? { appliedRevision: candidate.ontologyHandoff.ontologyRevision } : {}),
      recordIds: candidate.ontologyHandoff?.recordIds || target.recordIds,
    };
    return replaceEvolutionCard(userId, {
      ...card,
      status: 'applied',
      targets: card.targets.map((row) => row === target ? nextTarget : row),
    });
  }
  if (['rejected', 'ignored', 'expired', 'superseded', 'failed'].includes(candidate.status)) {
    const nextTarget: KstarEvolutionOntologyTarget = {
      ...target,
      status: 'rejected',
      failureCode: `candidate_${candidate.status}`,
    };
    return replaceEvolutionCard(userId, {
      ...card,
      status: 'no_change',
      targets: card.targets.map((row) => row === target ? nextTarget : row),
    });
  }
  return null;
}

/** Resolve durable source/target receipts before retry/done decisions. Never dispatch a model. */
export async function reconcileEvolutionReceipts(userId: string, card: KstarEvolutionCardRecord,
  options: Pick<RunKstarEvolutionOptions, 'invokedSkillIds' | 'signal'> = {}): Promise<KstarEvolutionCardRecord> {
  if (!card.attempts.length && !card.checkpoint) return card;
  if (await backgroundModelHeldReason(userId) === 'background_learning_disabled') return card;
  if (card.status === 'awaiting_confirmation' && card.targets.some(t => t.kind === 'ontology')) {
    const reconciled = await reconcileAwaitingCard(userId, card);
    if (reconciled) return reconciled;
  }
  const { pair } = await pickReview(userId, card);
  if (!pair) return card;
  const kind = reviewEvolutionTarget(pair.review);
  let targets: KstarEvolutionTarget[], status: KstarEvolutionCardRecord['status'];
  if (kind === 'ontology') {
    const receipt = await evolveOntologyFromReview(userId, { card, ...pair, attempt: card.attempts.length + 1 });
    if (!['applied', 'awaiting_confirmation'].includes(receipt.status)) return card;
    targets = [...card.targets.filter(t => t.kind !== 'ontology'), await targetFromResult(userId, receipt)]; status = cardStatus(receipt);
  } else if (kind === 'skill') {
    const known = card.targets.filter((t): t is import('./evolution-card').KstarEvolutionSkillTarget => t.kind === 'skill').map(t => t.skillId);
    const receipt = await reconcileSkillsFromReview(userId, { card, ...pair }, { ...options,
      ...(known.length ? { invokedSkillIds: known } : {}) });
    // A conservative no-change result without an actual target is no receipt.
    // In particular multi-skill ambiguity must not stamp pending work evaluated.
    if (receipt.status === 'no_change' && !receipt.targets.length) return card;
    if (!['applied', 'awaiting_confirmation', 'no_change'].includes(receipt.status)) {
      // A failed aggregate cannot discard another target's verified receipt.
      // Unavailable/failed placeholders are not receipts; retain their existing state.
      const recovered = receipt.targets.filter(target => ['applied', 'rolled_back', 'awaiting_confirmation', 'skipped'].includes(target.status));
      if (!recovered.length) return card;
      const merged = card.targets.map(target => {
        if (target.kind !== 'skill') return target;
        const actual = recovered.find(row => row.skillId === target.skillId);
        return actual ? { ...target, ...actual } : target;
      });
      for (const actual of recovered) {
        if (!merged.some(target => target.kind === 'skill' && target.skillId === actual.skillId)) merged.push(actual);
      }
      if (JSON.stringify(merged) === JSON.stringify(card.targets)) return card;
      // Same source identity, attempts and unfinished checkpoint; no whole-card completion.
      return replaceEvolutionCard(userId, { ...card, status: 'failed', targets: merged });
    }
    targets = [...card.targets.filter(t => t.kind !== 'skill'), ...receipt.targets]; status = receipt.status as KstarEvolutionCardRecord['status'];
  } else return card;
  if (card.status === status && JSON.stringify(card.targets) === JSON.stringify(targets) && card.evaluatedFingerprint === card.fingerprint) return card;
  return replaceEvolutionCard(userId, { ...card, status, targets, evaluatedFingerprint: card.fingerprint,
    ...(card.checkpoint ? { checkpoint: { ...card.checkpoint, state: 'complete', reason: 'target_receipt_reconciled' } } : {}) });
}

export function isEvolutionPending(card: KstarEvolutionCardRecord): boolean {
  if (card.evaluatedFingerprint === card.fingerprint && ['applied', 'no_change', 'awaiting_confirmation'].includes(card.status)) return false;
  const baseline = card.retryBaselineAt ? Date.parse(card.retryBaselineAt) : 0;
  return card.attempts.filter((attempt) => attempt.fingerprint === card.fingerprint)
    .filter((attempt) => {
      const at = Date.parse(attempt.at);
      return !Number.isFinite(at) || at > baseline;
    }).length < 3;
}

/** Abort a non-cooperative provider without letting its late response cross a write checkpoint. */
export async function runEvolutionModel<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(new DOMException('cancelled', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true }); });
  try { return await Promise.race([work(), aborted]); }
  finally { signal?.removeEventListener('abort', onAbort); }
}

/** 评估前只读一次效果表：把本任务真正采用过的资产历史摆给评估，不阻断、不猜。 */
async function effectEvidenceForPair(
  userId: string,
  requirementId: string,
  pair: { review: KstarReviewRecord; episode: KstarEpisodeRecord },
  target: 'skill' | 'ontology',
): Promise<string> {
  try {
    const runIds = episodeReceiptRunIds(pair.episode);
    const assetIds = target === 'skill'
      ? [...new Set([
        ...Object.keys(pair.review.skillUsage || {}),
        ...Object.keys(pair.review.skillVersionPins || {}),
      ])]
      : [];
    const snapshot = await readKstarAssetEffect(userId, {
      ...(runIds.length ? { taskRunIds: runIds } : {}),
      ...(assetIds.length ? { assetIds } : {}),
    });
    const evidence = formatKstarAssetEffectEvidence(snapshot, 300);
    if (evidence) {
      log.info('kstar asset effect evidence', {
        userId, requirementId, entries: snapshot.assets.length, chars: evidence.length,
      });
    }
    return evidence;
  } catch (error) {
    log.warn('kstar asset effect evidence unavailable', {
      userId, requirementId, error: (error as Error).message,
    });
    return '';
  }
}

/** Called only inside the existing boot executor; requirement lock owns durable checkpoints. */
export async function evaluateKstarEvolution(userId: string, requirementId: string,
  options: RunKstarEvolutionOptions = {}): Promise<KstarEvolutionCardRecord | null> {
  if (!safeId(userId) || !safeId(requirementId)) throw new Error('invalid kstar evolution reference');
  const trigger = options.trigger || 'manual';
  const approvalMode = evolutionApprovalMode(trigger);
  const cardId = evolutionCardId(requirementId);
  return fileEditLock(`${kstarRecordPath(userId, 'evolution-cards', cardId)}.evaluate`).runExclusive(async () => {
    let card = await notifyRequirementSettled(userId, requirementId, trigger);
    if (!card) return null;
    card = await reconcileEvolutionReceipts(userId, card, options);
    if (!isEvolutionPending(card)) return card;
    // A pending review is evidence-only: it either becomes a concrete draft
    // candidate or waits without consuming an attempt.
    const selected = await pickReview(userId, card);
    if (!selected.pair && selected.settled) {
      // Reviews already rejected/skipped are evidence-only; retire the card
      // without consuming an attempt or asking the user again.
      return replaceEvolutionCard(userId, {
        ...card,
        status: 'no_change',
        evaluatedFingerprint: card.fingerprint!,
        evaluatedInputFingerprint: card.currentInputFingerprint,
        ...(card.checkpoint ? { checkpoint: { ...card.checkpoint, state: 'complete', reason: 'review_settled' } } : {}),
      });
    }
    if (!selected.pair && selected.awaitingConfirmation) return card;
    // An unauthorized model run is not a failed attempt either: ontology drafting
    // waits for the nightly/manual dispatch instead of burning retries. Skill
    // targets keep their owning rollback/receipt checks and authorization rules.
    if (selected.pair && reviewEvolutionTarget(selected.pair.review) === 'ontology'
      && await backgroundModelHeldReason(userId, options.runModel)) return card;
    if (selected.drafting) {
      if (options.draftAllowance && options.draftAllowance.remaining <= 0) return card;
      const reserved = await reserveDraft(userId, {
        reviewId: selected.pair!.review.id,
        cardId: card.id,
        limit: NIGHTLY_DRAFT_DAILY_LIMIT,
      });
      if (!reserved) return card;
      if (options.draftAllowance) options.draftAllowance.remaining -= 1;
    }
    const fingerprint = card.fingerprint!;
    // A process death after STARTED is a consumed finite attempt, never a completed evaluation.
    if (card.checkpoint?.state === 'started' && card.checkpoint.fingerprint === fingerprint) {
      const checkpoint = card.checkpoint;
      card = await replaceEvolutionCard(userId, { ...card, status: 'failed',
        attempts: [...card.attempts, { attempt: checkpoint.attempt, at: checkpoint.at, fingerprint,
          trigger: options.trigger || 'manual', reviewIds: [], episodeIds: [], outcome: 'failed', reasons: ['interrupted'], targets: [] }],
        checkpoint: { ...checkpoint, state: 'retryable', reason: 'interrupted' } });
      if (!isEvolutionPending(card)) return replaceEvolutionCard(userId, { ...card, checkpoint: { ...checkpoint, state: 'retry_exhausted', reason: 'interrupted' } });
    }
    const attemptNumber = card.attempts.length + 1;
    const checkpoint = { state: 'started' as const, fingerprint, attempt: attemptNumber, at: new Date().toISOString() };
    card = await replaceEvolutionCard(userId, { ...card, status: 'evaluating', checkpoint });
    const finish = async (status: KstarEvolutionCardRecord['status'], outcome: KstarEvolutionAttempt['outcome'], reasons: string[],
      targets: KstarEvolutionTarget[] = card!.targets, evaluated = false, pair?: { review: KstarReviewRecord; episode: KstarEpisodeRecord }) => {
      const kinds = new Set(targets.map(t => t.kind));
      if (kinds.size === 1) targets = [...card!.targets.filter(t => !kinds.has(t.kind)), ...targets];
      const riskClass: KstarEvolutionCardRecord['riskClass'] = targets.some(t => t.kind === 'skill')
        ? targets.some(t => t.kind === 'ontology') ? 'mixed' : 'skill'
        : targets.some(t => t.kind === 'ontology' && t.box === 'structural') ? 'structural'
          : targets.some(t => t.kind === 'ontology') ? 'content' : card!.riskClass;
      const cancelled = options.signal?.aborted || reasons.includes('cancelled');
      const attempts: KstarEvolutionAttempt[] = [...card!.attempts, { attempt: attemptNumber, trigger,
        at: checkpoint.at, fingerprint, reviewIds: pair ? [pair.review.id] : [], episodeIds: pair ? [pair.episode.id] : [],
        outcome: cancelled ? 'cancelled' : outcome, reasons: cancelled ? ['cancelled'] : reasons, targets }];
      const exhausted = attempts.filter(a => a.fingerprint === fingerprint).length >= 3;
      return replaceEvolutionCard(userId, { ...card!, status: cancelled ? 'failed' : status, riskClass, targets, attempts, approvalMode,
        ...(evaluated && !cancelled ? { evaluatedFingerprint: fingerprint, evaluatedInputFingerprint: card!.currentInputFingerprint } : {}),
        checkpoint: { ...checkpoint, ...(card!.currentInputFingerprint ? { inputFingerprint: card!.currentInputFingerprint } : {}), state: evaluated && !cancelled ? 'complete' : exhausted ? 'retry_exhausted' : cancelled ? 'cancelled' : 'retryable', reason: reasons[0] } });
    };
    try {
      if (options.signal?.aborted) return finish('failed', 'cancelled', ['cancelled']);
      if (await backgroundModelHeldReason(userId) === 'background_learning_disabled') return finish('blocked', 'blocked', ['background_learning_disabled']);
      const pair = selected.pair;
      if (!pair) return finish('blocked', 'blocked', ['no_review']);
      const target = reviewEvolutionTarget(pair.review);
      if (target === 'skip') return finish('no_change', 'no_change', ['no_evolution_signal'], [], true, pair);
      const effectEvidence = await effectEvidenceForPair(userId, requirementId, pair, target);
      const held = await backgroundModelHeldReason(userId, options.runModel);
      // Receipt recovery is allowed while model work is held; low-level consumers must never default-dispatch.
      const runModel = !held && options.runModel ? async (input: { systemPrompt: string; message: string }) => {
          const currentHeld = await backgroundModelHeldReason(userId, options.runModel);
          if (currentHeld) throw new Error(currentHeld);
          // The source key is stable across triggers. The exact real prompt
          // (including prepared skill body / ontology context) is STARTED durably before dispatch.
          const inputFingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
          card = await replaceEvolutionCard(userId, { ...card!, currentInputFingerprint: inputFingerprint,
            checkpoint: { ...checkpoint, inputFingerprint } });
          if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
          return runEvolutionModel(options.signal, () => options.runModel!(input));
        } : undefined;
      if (target === 'skill') {
        const result = await evolveSkillsFromReview(userId, { card, ...pair }, { ...options, runModel, signal: options.signal, approvalMode,
          ...(effectEvidence ? { effectEvidence } : {}) });
        const allowanceHeld = result.reasons.includes('background_model_allowance_missing');
        const hasReceipts = result.targets.some(row => ['applied', 'rolled_back', 'awaiting_confirmation', 'skipped'].includes(row.status));
        // One target's fee hold does not pause another verified proposal's user action.
        // Disabled/source-blocked inputs still retain the existing publication guard.
        const status = result.status === 'rejected' || result.status === 'skipped'
          || allowanceHeld && !hasReceipts || result.reasons.includes('background_learning_disabled')
          ? 'blocked' : result.status;
        const reasons = allowanceHeld ? ['background_model_allowance_missing', ...result.reasons.filter(reason => reason !== 'background_model_allowance_missing')]
          : result.reasons.length ? result.reasons : [held || result.status];
        const evaluated = ['applied', 'awaiting_confirmation', 'no_change'].includes(status);
        if (evaluated && effectEvidence && !allowanceHeld) reasons.push(effectEvidence);
        return finish(status, status === 'blocked' ? 'blocked' : status === 'failed' ? 'failed' : status as KstarEvolutionAttempt['outcome'],
          reasons, result.targets, evaluated, pair);
      }
      const result = await evolveOntologyFromReview(userId, { card, attempt: attemptNumber, expectedFingerprint: fingerprint, ...pair,
        ...(selected.drafting ? { draftPendingReviewConfirmation: true as const } : {}) }, { runModel, signal: options.signal, approvalMode,
        ...(effectEvidence ? { effectEvidence } : {}) });
      const reason = result.reason === 'externally_authorized_model_dispatch_required' ? held || result.reason : result.reason || result.status;
      const targets: KstarEvolutionTarget[] = result.candidateId ? [await targetFromResult(userId, result)] : [];
      const evaluated = ['applied', 'awaiting_confirmation'].includes(result.status)
        || result.status === 'skipped' && !['model_unavailable'].includes(reason);
      return finish(cardStatus(result), attemptOutcome(result),
        evaluated && effectEvidence ? [reason, effectEvidence] : [reason], targets, evaluated, pair);
    } catch (error) {
      const reason = (error as Error).name === 'AbortError' ? 'cancelled' : (error as Error).message;
      log.warn('kstar evolution attempt deferred', { userId, requirementId });
      return finish('failed', reason === 'cancelled' ? 'cancelled' : 'failed', [reason]);
    }
  });
}

export async function runKstarEvolutionForRequirement(userId: string, requirementId: string,
  options: RunKstarEvolutionOptions = {}): Promise<KstarEvolutionCardRecord | null> {
  return (await import('./nightly-evolution')).enqueueKstarRequirement(userId, requirementId, options);
}

/** Terminal delivery stays detached; every background trigger uses the same admission/cancellation owner. */
export function scheduleKstarEvolution(userId: string, requirementId: string, trigger: KstarEvolutionTrigger): void {
  void (async () => {
    let options: RunKstarEvolutionOptions = { trigger };
    if (isAutoEvolutionTrigger(trigger)) {
      // Task-time evolution uses the configured background model grant; the
      // nightly draft toggle never gates it, and a missing model yields held.
      const { createNightlyRunOptions } = await import('./nightly-authorization');
      const granted = await createNightlyRunOptions(userId).catch(() => ({} as Awaited<ReturnType<typeof createNightlyRunOptions>>));
      if (granted.runModel) options = { ...options, runModel: granted.runModel, evalModel: granted.runModel };
    }
    return runKstarEvolutionForRequirement(userId, requirementId, options);
  })().catch(() => {
    log.warn('kstar evolution evaluation deferred', { userId, requirementId });
  });
}
