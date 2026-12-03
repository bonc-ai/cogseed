/**
 * One-shot retry reset for evolution cards exhausted by a procedural bug.
 *
 * The pre-fix ontology prompt requested an envelope the strict parser rejects,
 * so those attempts failed before any judgment. Attempts stay in the card for
 * audit; a retry baseline excludes them from the retry cap so the fixed prompt
 * can run once more.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger';
import { userLocalRoot } from '../paths';
import { listEvolutionCards, replaceEvolutionCard, isEvolutionRetryExhausted } from '../features/kstar/evolution-card';

const log = createLogger('migrate');
const MARKER = 'kstar-procedural-retry.json';
const CARD_LIMIT = 500;

export interface KstarProceduralRetryStats {
  skipped: boolean;
  scanned: number;
  reset: number;
  failed: number;
}

function markerFile(uid: string): string {
  return path.join(userLocalRoot(uid), MARKER);
}

function isProceduralInvalid(card: Awaited<ReturnType<typeof listEvolutionCards>>[number]): boolean {
  return card.attempts.some((attempt) =>
    (attempt.reasons || []).some((reason) => String(reason).includes('invalid_ontology_proposal'))
    || (attempt.targets || []).some((target) =>
      target.failureCode === 'invalid_ontology_proposal'
      || (target.kind === 'ontology' && (target.failureDetails || [])
        .some((detail) => detail.code === 'invalid_ontology_proposal'))));
}

export async function migrateKstarProceduralRetry(
  uid: string,
  nowMs = Date.now(),
): Promise<KstarProceduralRetryStats> {
  const stats: KstarProceduralRetryStats = { skipped: false, scanned: 0, reset: 0, failed: 0 };
  const marker = markerFile(uid);
  if (fs.existsSync(marker)) {
    stats.skipped = true;
    return stats;
  }
  const cards = (await listEvolutionCards(uid)).slice(0, CARD_LIMIT);
  for (const card of cards) {
    stats.scanned += 1;
    if (!isProceduralInvalid(card) || !isEvolutionRetryExhausted({ ...card, status: 'blocked' as const })) continue;
    try {
      await replaceEvolutionCard(uid, {
        ...card,
        status: 'collecting',
        evaluatedFingerprint: undefined,
        retryBaselineAt: new Date(nowMs).toISOString(),
      });
      stats.reset += 1;
    } catch {
      stats.failed += 1;
    }
  }
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({
      version: 1,
      ranAt: new Date(nowMs).toISOString(),
      ...stats,
    }), 'utf8');
  } catch (error) {
    log.warn('kstar procedural retry marker write failed', { uid, error: (error as Error).message });
  }
  if (stats.reset || stats.failed) {
    log.info('kstar procedural retry migration', {
      uid, scanned: stats.scanned, reset: stats.reset, failed: stats.failed,
    });
  }
  return stats;
}
