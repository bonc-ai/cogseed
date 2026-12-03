/**
 * SKILL observation window: promoted KSTAR skills are watched for a bounded
 * period. Confirmed reviews that used the promoted version decide between
 * rollback (repeated worse, no better) and healthy close-out.
 */
import { createLogger } from '../../logger';
import { listSkillEvolutionProposals, markSkillObservationHealthy, rollbackSkillEvolutionForKstar } from '../skill_evolution/service';
import { listKstarJsonRecords } from './episode-store';
import { shouldCloseObservationHealthy, shouldRollbackObservation } from './evolution-ontology-observation';

const log = createLogger('kstar.skill-observation');

export async function sweepSkillObservations(
  userId: string,
  now = Date.now(),
): Promise<{ rolledBack: number; healthy: number; blocked: number }> {
  const proposals = listSkillEvolutionProposals(userId, { limit: 200 })
    .filter((proposal) => proposal.regression === 'watching'
      && proposal.promotionMode === 'kstar'
      && typeof proposal.promotedVersion === 'string');
  if (!proposals.length) return { rolledBack: 0, healthy: 0, blocked: 0 };

  const reviews = await listKstarJsonRecords(userId, 'reviews');
  let rolledBack = 0;
  let healthy = 0;
  let blocked = 0;

  for (const proposal of proposals) {
    const since = Date.parse(proposal.promotedAt || proposal.updatedAt);
    let worse = 0;
    let better = 0;
    let uses = 0;
    for (const raw of reviews) {
      if (!raw || typeof raw !== 'object') continue;
      const review = raw as Record<string, unknown>;
      if (review.reviewStatus !== 'confirmed' || review.reviewState !== 'confirmed'
        || review.needsConfirmation === true) continue;
      const createdAt = typeof review.createdAt === 'string' ? Date.parse(review.createdAt) : Number.NaN;
      if (!Number.isFinite(createdAt) || createdAt < since) continue;
      const usage = review.skillUsage && typeof review.skillUsage === 'object'
        ? (review.skillUsage as Record<string, unknown>)[proposal.skillId] : undefined;
      if (!usage || typeof usage !== 'object' || (usage as Record<string, unknown>).version !== proposal.promotedVersion) continue;
      uses += 1;
      if (review.outcome === 'worse_than_expected') worse += 1;
      else if (review.outcome === 'better_than_expected' || review.outcome === 'met_expected') better += 1;
    }

    if (shouldRollbackObservation({ worse, better })) {
      const result = await rollbackSkillEvolutionForKstar(
        userId, proposal.skillId, proposal.id, 'observation regression',
      );
      if (result.rolledBack) rolledBack += 1;
      else blocked += 1;
      continue;
    }
    if (shouldCloseObservationHealthy({ worse, uses })
      || proposal.watchUntil && now >= Date.parse(proposal.watchUntil)) {
      if (await markSkillObservationHealthy(userId, proposal.skillId, proposal.id)) healthy += 1;
    }
  }

  if (rolledBack || healthy || blocked) {
    log.info('kstar skill observation sweep', { userId, rolledBack, healthy, blocked });
  }
  return { rolledBack, healthy, blocked };
}
