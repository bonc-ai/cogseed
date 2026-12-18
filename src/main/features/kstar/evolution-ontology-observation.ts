/**
 * Applied-change observation: watch the record versions an automatic ontology
 * change wrote, verify effects from confirmed reviews that actually used them,
 * and undo the original forward command when outcomes turn worse. Read-only
 * until a rollback is justified; rollback failures are recorded, not retried.
 */
import { createLogger } from '../../logger';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';
import { createOntologyQueryReceiptReader } from '../cognition/ontology-shared/query-receipt';
import { listOntologyUsageReceipts } from '../cognition/ontology-shared/usage-receipt';
import { readOntologyMd, readOntologyMdVersion, rollbackOntologyMd } from '../cognition/ontology-md/store';
import { mdRecordFingerprintInRaw, parseMdRecordRef } from '../cognition/ontology-md/ref-id';
import {
  computeIncrementalAssetAttribution,
  evaluateBayesianObservation,
  type BayesianObservationConfig,
  type ObservationTaskEvidence,
} from './bayesian-observation';
import { listEvolutionCards, replaceEvolutionCard, type KstarEvolutionCardRecord, type KstarEvolutionOntologyObservation } from './evolution-card';
import { listKstarEpisodes } from './episode-store';
import { episodeReceiptRunIds } from './reuse-turn-ids';
import { isKstarReviewEvolutionReady, readKstarReview } from './review-service';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';
import { parseMdEvolutionCommandId } from './evolution-ontology-md';

const log = createLogger('kstar.ontology-observation');

export const OBSERVATION_ROLLBACK_WORSE_THRESHOLD = 2;
export const OBSERVATION_MIN_CONFIRMED_USES = 3;

export function shouldRollbackObservation(counts: { worse: number; better: number }): boolean {
  return counts.worse >= OBSERVATION_ROLLBACK_WORSE_THRESHOLD && counts.better === 0;
}

/** 用够次数且没有变差时提前结束观察，不必等满 7 天。 */
export function shouldCloseObservationHealthy(counts: { worse: number; uses: number }): boolean {
  return counts.worse === 0 && counts.uses >= OBSERVATION_MIN_CONFIRMED_USES;
}

async function revertObservation(userId: string, card: KstarEvolutionCardRecord, observation: KstarEvolutionOntologyObservation) {
  const md = parseMdEvolutionCommandId(observation.commandId);
  if (!md) {
    return {
      rolledBack: [],
      blocked: [{
        recordId: observation.recordIds[0] || observation.commandId,
        code: 'legacy_ontology_retired',
        message: 'Legacy 6-table ontology rollback is retired.',
      }],
    };
  }
  const blocked = (code: string) => ({ rolledBack: [], blocked: [{ recordId: observation.recordIds[0] || md.ontologyId, code }] });
  try {
    const assertAccount = captureSessionAccountGuard(userId);
    const doc = readOntologyMd(userId, md.ontologyId);
    const version = md.prevVersion + 1;
    const commit = doc?.versions.find(item => item.version === version);
    // Only the original task-time automatic version is a rollback target. A
    // later save or external same-version edit can never be overwritten.
    if (md.cardId !== card.id || observation.baselineRevision !== md.prevVersion || observation.appliedRevision !== version
      || !doc || doc.parsed.meta.version !== version || doc.raw !== readOntologyMdVersion(userId, md.ontologyId, version)
      || (commit?.commandId !== undefined && commit.commandId !== observation.commandId)
      || commit?.actor !== 'system' || !commit.sourceRef || !card.reviewIds.includes(commit.sourceRef)) {
      return blocked('baseline_changed');
    }
    await rollbackOntologyMd(userId, md.ontologyId, md.prevVersion, {
      expectedRaw: doc.raw, expectedVersion: version, preserveAuthority: true, assertCurrent: assertAccount,
      actor: 'system', summary: '回退 KSTAR 演进版本', sourceRef: observation.commandId,
    });
    return { rolledBack: observation.recordIds, blocked: [] };
  } catch (error) {
    return blocked((error as { code?: string })?.code === 'version_conflict' ? 'baseline_changed' : 'ontology_md_rollback_failed');
  }
}

function mdFingerprintAt(
  userId: string,
  recordId: string,
  version: number,
  cache: Map<string, string | undefined>,
): string | undefined {
  const ref = parseMdRecordRef(recordId);
  if (!ref) return undefined;
  const key = JSON.stringify([version, recordId]);
  if (cache.has(key)) return cache.get(key);
  let fingerprint: string | undefined;
  try {
    const raw = readOntologyMdVersion(userId, ref.docId, version);
    if (raw !== null) fingerprint = mdRecordFingerprintInRaw(raw, ref.docId, recordId);
  } catch {
    // With no version snapshot the receipt cannot verify unchanged content.
  }
  cache.set(key, fingerprint);
  return fingerprint;
}

export interface SweepOntologyObservationsOptions {
  p3Flags?: Partial<P3FeatureFlags>;
  bayesian?: BayesianObservationConfig;
  useIncrementalAttribution?: boolean;
}

function mapReviewOutcome(outcome: KstarReviewRecord['outcome']): ObservationTaskEvidence['outcome'] {
  if (outcome === 'worse_than_expected') return 'worse';
  if (outcome === 'better_than_expected') return 'better';
  if (outcome === 'met_expected') return 'neutral';
  return 'unclear';
}

function isExternalToolFailure(review: KstarReviewRecord, episode: KstarEpisodeRecord): boolean {
  if (review.attributionDetails?.some((d) => d.category === 'environment_failure')) return true;
  if (episode.r?.status === 'timed_out') return true;
  if (episode.r?.failureKind === 'environment' || episode.r?.failureKind === 'external_tool' || episode.r?.failureKind === 'network') {
    return true;
  }
  return false;
}

export async function sweepOntologyObservations(
  userId: string,
  now = Date.now(),
  options: SweepOntologyObservationsOptions = {},
): Promise<{ rolledBack: number; healthy: number; blocked: number }> {
  const useBayesian = isP3FeatureEnabled('bayesianObservation', options.p3Flags, { userId });
  const cards = await listEvolutionCards(userId);
  const episodes = await listKstarEpisodes(userId);
  const episodeByRunId = new Map<string, KstarEpisodeRecord>();
  for (const episode of episodes) {
    for (const runId of episodeReceiptRunIds(episode)) {
      if (!episodeByRunId.has(runId)) episodeByRunId.set(runId, episode);
    }
  }
  const receipts = await listOntologyUsageReceipts(userId);
  const receiptReader = useBayesian ? createOntologyQueryReceiptReader(userId) : null;
  const reviewCache = new Map<string, KstarReviewRecord | null>();
  const fingerprintCache = new Map<string, string | undefined>();
  const loadReview = async (episodeId: string): Promise<KstarReviewRecord | null> => {
    const cached = reviewCache.get(episodeId);
    if (cached !== undefined) return cached;
    let review: KstarReviewRecord | null;
    try {
      review = await readKstarReview(userId, episodeId);
    } catch {
      review = null;
    }
    reviewCache.set(episodeId, review);
    return review;
  };
  let rolledBack = 0;
  let healthy = 0;
  let blocked = 0;

  for (const card of cards) {
    let changed = false;
    const targets = card.targets.map((target) => ({ ...target }));
    for (const target of targets) {
      if (target.kind !== 'ontology' || !target.observation || target.observation.status !== 'watching') continue;
      const observation = target.observation;
      const since = Date.parse(observation.since);
      const counts = { worse: 0, better: 0, uses: 0 };
      const seenRuns = new Set<string>();
      const bayesianTasks: ObservationTaskEvidence[] = [];
      const usedRefsByRun = new Map<string, Set<string>>();
      if (useBayesian) {
        for (const r of receipts) {
          let set = usedRefsByRun.get(r.taskRunId);
          if (!set) {
            set = new Set<string>();
            usedRefsByRun.set(r.taskRunId, set);
          }
          set.add(r.recordId);
        }
      }
      for (const receipt of receipts) {
        if (!observation.recordIds.includes(receipt.recordId)) continue;
        const version = observation.recordVersions[receipt.recordId];
        if (version !== undefined && receipt.recordVersion !== version) {
          // A document edit can advance the version without changing this record.
          const pinned = observation.recordFingerprints?.[receipt.recordId];
          if (!pinned || receipt.recordVersion < version
            || mdFingerprintAt(userId, receipt.recordId, receipt.recordVersion, fingerprintCache) !== pinned) continue;
        }
        if (seenRuns.has(receipt.taskRunId)) continue;
        const episode = episodeByRunId.get(receipt.taskRunId);
        if (!episode) continue;
        const review = await loadReview(episode.id);
        if (!review || !isKstarReviewEvolutionReady(review)) continue;
        if (Date.parse(review.createdAt) < since) continue;
        seenRuns.add(receipt.taskRunId);
        counts.uses += 1;
        if (review.outcome === 'worse_than_expected') counts.worse += 1;
        else if (review.outcome === 'better_than_expected' || review.outcome === 'met_expected') counts.better += 1;
        if (useBayesian) {
          const readReceipts = receiptReader
            ? await receiptReader.readReceipts(receipt.taskRunId).catch(() => [])
            : [];
          const readRefIds = [...new Set(readReceipts.flatMap((rr) => rr.recordRefs.map((ref) => ref.recordId)))];
          const usedSkillIds = [...new Set([
            ...Object.keys(review.skillUsage || {}),
            ...Object.keys(review.skillVersionPins || {}),
          ])];
          bayesianTasks.push({
            taskRunId: receipt.taskRunId,
            outcome: mapReviewOutcome(review.outcome),
            readRefIds,
            usedRefIds: [...(usedRefsByRun.get(receipt.taskRunId) ?? [receipt.recordId])],
            usedSkillIds,
            externalToolFailure: isExternalToolFailure(review, episode),
            targetUsed: true,
          });
        }
      }

      let triggerRollback = false;
      let triggerHealthy = false;
      if (useBayesian) {
        if (options.useIncrementalAttribution !== false) {
          for (const episode of episodes) {
            const runIds = episodeReceiptRunIds(episode);
            const runId = runIds[0];
            if (!runId || runIds.some((id) => seenRuns.has(id))) continue;
            const review = await loadReview(episode.id);
            if (!review || !isKstarReviewEvolutionReady(review)) continue;
            if (Date.parse(review.createdAt) < since) continue;
            const usedRefs = [...new Set(runIds.flatMap((id) => [...(usedRefsByRun.get(id) ?? [])]))];
            if (usedRefs.some((id) => observation.recordIds.includes(id))) continue;
            const readReceipts = receiptReader
              ? (await Promise.all(runIds.map((id) => receiptReader.readReceipts(id).catch(() => [])))).flat()
              : [];
            const readRefIds = [...new Set(readReceipts.flatMap((rr) => rr.recordRefs.map((ref) => ref.recordId)))];
            if (readRefIds.some((id) => observation.recordIds.includes(id))) continue;
            const usedSkillIds = [...new Set([
              ...Object.keys(review.skillUsage || {}),
              ...Object.keys(review.skillVersionPins || {}),
            ])];
            bayesianTasks.push({
              taskRunId: runId,
              outcome: mapReviewOutcome(review.outcome),
              readRefIds,
              usedRefIds: usedRefs,
              usedSkillIds,
              externalToolFailure: isExternalToolFailure(review, episode),
              targetUsed: false,
            });
          }
          const attributed = computeIncrementalAssetAttribution(observation.recordIds, bayesianTasks);
          const verdict = evaluateBayesianObservation(attributed.effectiveCounts, options.bayesian);
          triggerRollback = verdict.decision === 'rollback';
          triggerHealthy = verdict.decision === 'healthy';
        } else {
          const verdict = evaluateBayesianObservation(counts, options.bayesian);
          triggerRollback = verdict.decision === 'rollback';
          triggerHealthy = verdict.decision === 'healthy';
        }
      } else {
        triggerRollback = shouldRollbackObservation(counts);
        triggerHealthy = shouldCloseObservationHealthy(counts);
      }

      if (triggerRollback) {
        const reverted = await revertObservation(userId, card, observation);
        if (reverted.blocked.length) {
          blocked += 1;
          target.status = 'failed';
          target.failureCode = `rollback_blocked:${reverted.blocked[0].code}`;
          target.observation = {
            ...observation,
            status: 'rollback_blocked',
            checkedAt: new Date(now).toISOString(),
            failureCode: reverted.blocked[0].code,
          };
        } else if (reverted.rolledBack.length) {
          rolledBack += 1;
          target.status = 'rolled_back';
          target.observation = {
            ...observation,
            status: 'rolled_back',
            checkedAt: new Date(now).toISOString(),
          };
        }
        changed = true;
        continue;
      }

      if (triggerHealthy || now >= Date.parse(observation.until)) {
        healthy += 1;
        target.observation = {
          ...observation,
          status: 'healthy',
          checkedAt: new Date(now).toISOString(),
        };
        changed = true;
      }
    }
    if (changed) await replaceEvolutionCard(userId, { ...card, targets });
  }

  if (rolledBack || healthy || blocked) {
    log.info('kstar ontology observation sweep', { userId, rolledBack, healthy, blocked });
  }
  return { rolledBack, healthy, blocked };
}
