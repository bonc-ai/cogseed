/**
 * Per-day reservation of model-authored KSTAR drafts. The ledger is the only
 * quota owner: a reserved review is never drafted twice on the same day, and a
 * failed model call still counts (the cost was already incurred).
 */
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { kstarRecordPath } from './paths';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.evolution-draft-ledger');
const COLLECTION = 'evolution-drafts';

interface DraftReservation {
  reviewId: string;
  cardId: string;
  at: string;
}

interface EvolutionDraftLedger extends KstarJsonRecord {
  schemaVersion: 1;
  day: string;
  reviews: DraftReservation[];
}

function draftDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function reserveDraft(userId: string, input: {
  reviewId: string;
  cardId: string;
  limit: number;
  day?: string;
}): Promise<boolean> {
  const limit = Number.isSafeInteger(input.limit) ? Math.max(0, input.limit) : 0;
  if (!limit) return false;
  const day = input.day || draftDayKey();
  const id = `day-${day}`;
  return fileEditLock(`${kstarRecordPath(userId, COLLECTION, id)}.draft`).runExclusive(async () => {
    const current = await readKstarJsonRecord(userId, COLLECTION, id).catch((error) => {
      log.warn('kstar draft ledger unreadable', { userId, day, error: (error as Error).message });
      throw error;
    }) as EvolutionDraftLedger | null;
    const reviews = Array.isArray(current?.reviews) ? current!.reviews : [];
    if (reviews.some((row) => row.reviewId === input.reviewId)) return true;
    if (reviews.length >= limit) return false;
    await replaceKstarJsonRecord(userId, COLLECTION, {
      schemaVersion: 1,
      ownerId: userId,
      id,
      day,
      reviews: [...reviews, { reviewId: input.reviewId, cardId: input.cardId, at: new Date().toISOString() }],
    });
    return true;
  });
}
