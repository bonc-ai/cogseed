/**
 * SKILL observation window (BOT-envelope single rail): promoted KSTAR/BOT
 * skills are watched for a bounded period. Dual signals decide between
 * automatic rollback and healthy close-out (Bayesian SPRT by default):
 *   1. Subjective user confirmation (`met` / `missed`)
 *   2. Objective script execution telemetry (`evidence.scriptExecutions` crashes / clean runs)
 */
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';
import { listSkillEvolutionProposals, markSkillObservationHealthy, rollbackSkillEvolutionForKstar } from '../skill_evolution/service';
import { recordSkillRepairCooldown } from '../skill_evolution/script-gates';
import { evaluateBayesianObservation, type BayesianObservationConfig } from './bayesian-observation';
import { listBotKstarEnvelopes } from './envelope-store';
import type { BotTaskKstarEnvelopeRecord } from './envelope-types';
import { ensureKstarLegacyCutoverMigrated } from './kstar-legacy-cutover-migrate';
import { shouldCloseObservationHealthy, shouldRollbackObservation } from './evolution-ontology-observation';
import { readKstarJsonRecord, replaceKstarJsonRecord } from './record-store';

const log = createLogger('kstar.skill-observation');
const BLOCKED_COLLECTION = 'skill-observation-blocks';

export interface SweepSkillObservationsOptions {
  p3Flags?: Partial<P3FeatureFlags>;
  bayesian?: BayesianObservationConfig;
}

export async function sweepSkillObservations(
  userId: string,
  now = Date.now(),
  options: SweepSkillObservationsOptions = {},
): Promise<{ rolledBack: number; healthy: number; blocked: number }> {
  const proposals = listSkillEvolutionProposals(userId, { limit: 200 })
    .filter((proposal) => proposal.regression === 'watching'
      && (proposal.promotionMode === 'kstar' || Boolean(proposal.sourceEnvelopeId))
      && typeof proposal.promotedVersion === 'string');
  if (!proposals.length) return { rolledBack: 0, healthy: 0, blocked: 0 };

  await ensureKstarLegacyCutoverMigrated(userId).catch(() => undefined);
  const useBayesian = isP3FeatureEnabled('bayesianObservation', options.p3Flags, { userId });
  const envelopes = await listBotKstarEnvelopes(userId, { phase: 'closed', limit: 500 })
    .catch(() => [] as BotTaskKstarEnvelopeRecord[]);
  let rolledBack = 0;
  let healthy = 0;
  let blocked = 0;

  for (const proposal of proposals) {
    if (safeId(proposal.id)) {
      const existingBlock = await readKstarJsonRecord(userId, BLOCKED_COLLECTION, proposal.id).catch(() => null);
      if (existingBlock && existingBlock.status === 'rollback_blocked') continue;
    }
    const sinceRaw = Date.parse(proposal.promotedAt || proposal.updatedAt);
    if (!Number.isFinite(sinceRaw)) continue;
    // `nowIso()` in envelope records truncates sub-second milliseconds while `record.at`
    // uses `toISOString()`; floor `since` to 1-second granularity so tasks launched within
    // the same second after promotion are not skipped.
    const since = Math.floor(sinceRaw / 1_000) * 1_000;
    let worse = 0;
    let better = 0;
    let uses = 0;
    let objectiveScriptFailures = 0;

    for (const env of envelopes) {
      if (env.learningPolicy === 'denied') continue;
      const startedAt = Date.parse(env.createdAt || '');
      const closedAt = Date.parse(env.userConfirmation?.decidedAt || env.closedAt || env.updatedAt || '');
      if (!Number.isFinite(startedAt) || startedAt < since || !Number.isFinite(closedAt) || closedAt < since) continue;
      const invokedMatch = env.knowledge.invokedSkills.find(
        (inv) => inv.skillId === proposal.skillId && inv.version === proposal.promotedVersion,
      );
      if (!invokedMatch) continue;

      const scriptRuns = (env.evidence.scriptExecutions || []).filter((run) => run.skillId === proposal.skillId);
      const hasScriptCrash = scriptRuns.some((run) => run.status === 'error' || run.status === 'timed_out')
        || invokedMatch.status === 'error';
      const hasCleanScriptRun = scriptRuns.length > 0 && !hasScriptCrash && env.terminalVerdict?.verdict === 'met';
      const confirmStatus = env.userConfirmation?.status;

      if (confirmStatus === 'missed') {
        uses += 1;
        worse += 1;
        if (hasScriptCrash) objectiveScriptFailures += 1;
      } else if (hasScriptCrash) {
        // Objective script crash counts as a hard regression even before manual user confirmation.
        uses += 1;
        worse += 1;
        objectiveScriptFailures += 1;
      } else if (confirmStatus === 'met') {
        uses += 1;
        better += 1;
      } else if (hasCleanScriptRun) {
        uses += 1;
        better += 1;
      }
    }

    let triggerRollback = false;
    let triggerHealthy = false;
    if (useBayesian) {
      const verdict = evaluateBayesianObservation({ worse, better, uses }, options.bayesian);
      triggerRollback = verdict.decision === 'rollback';
      triggerHealthy = verdict.decision === 'healthy';
    } else {
      triggerRollback = shouldRollbackObservation({ worse, better });
      triggerHealthy = shouldCloseObservationHealthy({ worse, uses });
    }

    if (triggerRollback) {
      const reason = objectiveScriptFailures > 0
        ? `observation regression (${objectiveScriptFailures} script failure(s))`
        : 'observation regression';
      const result = await rollbackSkillEvolutionForKstar(
        userId, proposal.skillId, proposal.id, reason,
      );
      if (result.rolledBack) {
        rolledBack += 1;
        recordSkillRepairCooldown(userId, {
          skillId: proposal.skillId,
          fingerprint: '*',
          reason: 'auto_rollback',
        });
      } else {
        const failReason = String(result.reason || '');
        if (failReason.includes('session account') || failReason.includes('no active user')) {
          log.warn('aborting skill observation sweep due to inactive or switched session account', {
            userId,
            skillId: proposal.skillId,
            proposalId: proposal.id,
          });
          break;
        }
        blocked += 1;
        if (safeId(proposal.id)) {
          const nowIso = new Date(now).toISOString();
          await replaceKstarJsonRecord(userId, BLOCKED_COLLECTION, {
            schemaVersion: 1,
            ownerId: userId,
            id: proposal.id,
            skillId: proposal.skillId,
            status: 'rollback_blocked',
            reason: failReason || 'rollback_failed',
            blockedAt: nowIso,
            updatedAt: nowIso,
          }).catch((error) => {
            log.warn('failed to persist skill observation rollback_blocked record', {
              userId,
              skillId: proposal.skillId,
              proposalId: proposal.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
      continue;
    }
    const watchUntilMs = proposal.watchUntil ? Date.parse(proposal.watchUntil) : Number.NaN;
    if (triggerHealthy || (Number.isFinite(watchUntilMs) && now >= watchUntilMs)) {
      if (await markSkillObservationHealthy(userId, proposal.skillId, proposal.id)) healthy += 1;
    }
  }

  if (rolledBack || healthy || blocked) {
    log.info('kstar skill observation sweep', { userId, rolledBack, healthy, blocked });
  }
  return { rolledBack, healthy, blocked };
}
