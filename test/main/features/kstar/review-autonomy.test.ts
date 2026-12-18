import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-review-autonomy-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function reviewRecord(userId: string, episodeId: string, input: {
  outcome?: 'met_expected' | 'worse_than_expected' | 'unclear';
  deltaR?: number | 'unknown';
  deltaA?: number | 'unknown';
  confidence?: number;
  reviewState?: 'inferred' | 'needs_confirmation';
  reviewStatus?: 'pending' | 'confirmed' | 'skipped';
  needsConfirmation?: boolean;
  updatedAt?: string;
} = {}) {
  const at = input.updatedAt || '2026-11-19T10:00:00.000Z';
  return {
    schemaVersion: 1 as const,
    ownerId: userId,
    id: `ksr-${episodeId}`,
    episodeId,
    deltaR: input.deltaR ?? 0,
    deltaA: input.deltaA ?? 1,
    outcome: input.outcome ?? 'met_expected',
    attribution: 'unclear' as const,
    reason: 'synthetic review',
    confidence: input.confidence ?? 0.9,
    reviewState: input.reviewState ?? 'inferred' as const,
    reviewStatus: input.reviewStatus ?? 'pending' as const,
    ...(input.needsConfirmation !== undefined ? { needsConfirmation: input.needsConfirmation } : {}),
    evidenceRefs: [],
    createdAt: at,
    updatedAt: at,
  };
}

describe('kstar review auto-settlement', () => {
  it('confirms usable reviews, skips undecidable ones, and leaves explicit confirmation pending', async () => {
    const { decideReviewSettlement } = await import('../../../../src/main/features/kstar/review-service');
    expect(decideReviewSettlement({ needsConfirmation: false, outcome: 'met_expected', deltaR: 0, deltaA: 1, confidence: 0.9 }))
      .toMatchObject({ action: 'confirm', fields: { reviewState: 'confirmed', reviewStatus: 'confirmed', inferenceMethod: 'auto' } });
    expect(decideReviewSettlement({ needsConfirmation: false, outcome: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0.3 }))
      .toMatchObject({ action: 'skip', fields: { reviewState: 'unknown', reviewStatus: 'skipped', inferenceMethod: 'auto' } });
    expect(decideReviewSettlement({ needsConfirmation: true, outcome: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0.3 }))
      .toEqual({ action: 'pending' });
  });

  it('persists the system settlement without inventing a user verdict', async () => {
    const userId = 'local-account-review-autonomy';
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-confirm') as never);
    const confirmed = await reviews.settleKstarReviewForSystem(userId, (await reviews.readKstarReview(userId, 'episode-confirm'))!);
    expect(confirmed.action).toBe('confirm');
    expect(await reviews.readKstarReview(userId, 'episode-confirm')).toMatchObject({
      reviewState: 'confirmed',
      reviewStatus: 'confirmed',
      needsConfirmation: false,
      inferenceMethod: 'auto',
    });

    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-skip', {
      outcome: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0.3,
    }) as never);
    const skipped = await reviews.settleKstarReviewForSystem(userId, (await reviews.readKstarReview(userId, 'episode-skip'))!);
    expect(skipped.action).toBe('skip');
    expect(await reviews.readKstarReview(userId, 'episode-skip')).toMatchObject({
      reviewState: 'unknown',
      reviewStatus: 'skipped',
      needsConfirmation: false,
    });
  });

  it('settles legacy pending reviews once and stamps an idempotent marker', async () => {
    const userId = 'local-account-review-migration';
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-m1') as never);
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-m2', {
      outcome: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0.3,
    }) as never);
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-m3', {
      reviewState: 'needs_confirmation', needsConfirmation: true, updatedAt: '2026-11-17T10:00:00.000Z',
    }) as never);
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-m4', {
      reviewState: 'needs_confirmation', needsConfirmation: true, updatedAt: '2026-11-19T12:00:00.000Z',
    }) as never);

    const { migrateKstarReviewAutonomy } = await import('../../../../src/main/util/migrate-kstar-review-autonomy');
    const now = Date.parse('2026-11-19T13:00:00.000Z');
    const stats = await migrateKstarReviewAutonomy(userId, now);
    expect(stats).toMatchObject({ skipped: false, scanned: 4, confirmed: 1, declined: 2, pending: 1, failed: 0 });
    expect(await reviews.readKstarReview(userId, 'episode-m1')).toMatchObject({ reviewStatus: 'confirmed' });
    expect(await reviews.readKstarReview(userId, 'episode-m2')).toMatchObject({ reviewStatus: 'skipped' });
    expect(await reviews.readKstarReview(userId, 'episode-m3')).toMatchObject({ reviewStatus: 'skipped' });
    expect(await reviews.readKstarReview(userId, 'episode-m4')).toMatchObject({ reviewStatus: 'pending' });

    const again = await migrateKstarReviewAutonomy(userId, now + 1_000);
    expect(again).toMatchObject({ skipped: true, confirmed: 0, declined: 0 });
  });

  it('expires only stale explicit-confirmation reviews', async () => {
    const userId = 'local-account-review-expiry';
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-stale', {
      reviewState: 'needs_confirmation', needsConfirmation: true, updatedAt: '2026-11-17T10:00:00.000Z',
    }) as never);
    await reviews.saveKstarReviewRecord(userId, reviewRecord(userId, 'episode-fresh', {
      reviewState: 'needs_confirmation', needsConfirmation: true, updatedAt: '2026-11-19T09:00:00.000Z',
    }) as never);
    const expired = await reviews.expireStaleReviewConfirmations(userId, '2026-11-18T10:00:00.000Z', 10);
    expect(expired).toBe(1);
    expect(await reviews.readKstarReview(userId, 'episode-stale')).toMatchObject({ reviewStatus: 'skipped' });
    expect(await reviews.readKstarReview(userId, 'episode-fresh')).toMatchObject({ reviewStatus: 'pending' });
  });
});
