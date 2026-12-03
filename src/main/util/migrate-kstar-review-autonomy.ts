/**
 * One-shot review settlement for the pre-autonomy contract.
 *
 * Earlier builds stored every inferred review as `pending`, while evolution
 * required `confirmed`; nothing auto-confirmed, so the whole learning loop
 * stalled behind an unanswered queue. This migration applies the current
 * system-settlement policy once to existing pending/inferred reviews:
 * usable outcomes confirm, undecidable ones skip, and stale explicit
 * confirmation cards expire. Idempotent through a per-user marker.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger';
import { userLocalRoot } from '../paths';
import { listKstarJsonRecords } from '../features/kstar/episode-store';
import {
  decideReviewSettlement,
  expireStaleReviewConfirmations,
  readKstarReview,
  saveKstarReviewRecord,
} from '../features/kstar/review-service';
import { notifyCognitionWrite } from '../features/recall/store-events';

const log = createLogger('migrate');
const MARKER = 'kstar-review-autonomy.json';
const CONFIRMATION_GRACE_MS = 24 * 60 * 60 * 1000;
const REVIEW_LIMIT = 2_000;

export interface KstarReviewAutonomyStats {
  skipped: boolean;
  scanned: number;
  confirmed: number;
  declined: number;
  pending: number;
  failed: number;
}

function markerFile(uid: string): string {
  // `.migrations` is the shared tag FILE used by synchronous boot migrations;
  // keep this marker as a sibling JSON so async work never competes with it.
  return path.join(userLocalRoot(uid), MARKER);
}

function episodeIdOf(raw: Record<string, unknown>): string {
  if (typeof raw.episodeId === 'string') return raw.episodeId;
  return typeof raw.id === 'string' && raw.id.startsWith('ksr-') ? raw.id.slice(4) : '';
}

export async function migrateKstarReviewAutonomy(
  uid: string,
  nowMs = Date.now(),
): Promise<KstarReviewAutonomyStats> {
  const stats: KstarReviewAutonomyStats = {
    skipped: false, scanned: 0, confirmed: 0, declined: 0, pending: 0, failed: 0,
  };
  const marker = markerFile(uid);
  if (fs.existsSync(marker)) {
    stats.skipped = true;
    return stats;
  }

  stats.declined += await expireStaleReviewConfirmations(
    uid,
    new Date(nowMs - CONFIRMATION_GRACE_MS).toISOString(),
    REVIEW_LIMIT,
  );

  const records = (await listKstarJsonRecords(uid, 'reviews')).slice(0, REVIEW_LIMIT);
  for (const raw of records) {
    stats.scanned += 1;
    const episodeId = episodeIdOf(raw);
    if (!episodeId) continue;
    let review;
    try {
      review = await readKstarReview(uid, episodeId);
    } catch {
      stats.failed += 1;
      continue;
    }
    if (!review) continue;
    if (review.reviewStatus === 'confirmed' || review.reviewStatus === 'skipped') continue;
    if (review.needsConfirmation === true) {
      stats.pending += 1;
      continue;
    }
    const settlement = decideReviewSettlement(review);
    if (settlement.action === 'pending' || !settlement.fields) {
      stats.pending += 1;
      continue;
    }
    try {
      const saved = await saveKstarReviewRecord(uid, { ...review, ...settlement.fields });
      notifyCognitionWrite(uid, 'kstar-reviews', 'update', saved.id);
      if (settlement.action === 'confirm') stats.confirmed += 1;
      else stats.declined += 1;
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
    log.warn('kstar review autonomy marker write failed', { uid, error: (error as Error).message });
  }
  log.info('kstar review autonomy migration', {
    uid,
    scanned: stats.scanned,
    confirmed: stats.confirmed,
    declined: stats.declined,
    pending: stats.pending,
    failed: stats.failed,
  });
  return stats;
}
