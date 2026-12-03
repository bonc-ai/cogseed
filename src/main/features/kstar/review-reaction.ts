import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { readKstarJsonRecord, listKstarJsonRecords } from './episode-store';
import { saveKstarReviewRecord } from './review-service';
import { scheduleKstarEvolution } from './evolution-evaluate';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

/**
 * review-reaction.ts — 对话型交付的达成不靠模型自评，等真实证据：用户的下一条
 * 消息。收口时复盘多为 unclear；用户接下来的一条消息是最便宜、最真实的表态。
 * 只做前缀判定（宁可漏判，不把新任务误判成否定），结算一次即封口。
 */

const log = createLogger('kstar.review-reaction');
const PENDING_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_REACTION_CHARS = 40;

const REJECT_PREFIXES = [
  /^不对/, /^错了/, /^不是这样/, /^不是这个/, /^不是我要/, /^不行/, /^重来/,
  /^重新(做|弄|来|改)/, /^再改/, /^没按/, /^我说的是/, /^有问题/, /^不满意/, /^做错/,
];
const ACCEPT_PREFIXES = [
  /^好/, /^可以/, /^没问题/, /^行(?![动吗么])/, /^对(?!比|方|象)/, /^谢谢/, /^多谢/,
  /^辛苦了/, /^收到/, /^明白/, /^就这样/, /^不错/, /^棒/, /^完美/, /^搞定/,
  /^(ok|okay|thanks|thank you|great|perfect|good|works|done)\b/i,
];

export type ReviewReaction = 'accepted' | 'rejected' | 'unstated';

export function classifyReviewReaction(text: string | undefined): ReviewReaction | null {
  const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > MAX_REACTION_CHARS) return null;
  if (REJECT_PREFIXES.some((pattern) => pattern.test(trimmed))) return 'rejected';
  if (ACCEPT_PREFIXES.some((pattern) => pattern.test(trimmed))) return 'accepted';
  return 'unstated';
}

function pendingReviews(reviews: readonly unknown[], conversationId: string): KstarReviewRecord[] {
  const cutoff = Date.now() - PENDING_WINDOW_MS;
  return reviews.filter((row): row is KstarReviewRecord => {
    const review = row as Partial<KstarReviewRecord>;
    if (review.conversationId !== conversationId) return false;
    if (review.outcome !== 'unclear' || review.reactionSettled === true) return false;
    const at = Date.parse(String(review.updatedAt || review.createdAt || ''));
    return Number.isFinite(at) && at >= cutoff;
  });
}

/**
 * The user's next message in a conversation settles any pending unclear review.
 * Accepted/rejected outcomes overwrite the placeholder and reach the learning
 * loop; anything else closes the window as unstated (no fake signal either way).
 */
export async function settleReviewReactionsOnUserMessage(
  userId: string,
  conversationId: string,
  text: string | undefined,
): Promise<void> {
  if (!safeId(userId) || !safeId(conversationId)) return;
  const reaction = classifyReviewReaction(text);
  if (!reaction) return;
  try {
    const reviews = await listKstarJsonRecords(userId, 'reviews');
    const pending = pendingReviews(reviews, conversationId);
    if (!pending.length) return;
    const excerpt = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    for (const review of pending) {
      const settled: KstarReviewRecord = reaction === 'accepted'
        ? {
          ...review,
          outcome: 'met_expected',
          confidence: Math.max(review.confidence, 0.8),
          reactionSettled: true,
          reason: `${review.reason} User accepted the delivery in the next message: "${excerpt}"`,
          updatedAt: new Date().toISOString(),
        }
        : reaction === 'rejected'
          ? {
            ...review,
            outcome: 'worse_than_expected',
            confidence: Math.max(review.confidence, 0.8),
            reactionSettled: true,
            reason: `${review.reason} User rejected the delivery in the next message: "${excerpt}"`,
            updatedAt: new Date().toISOString(),
          }
          : {
            ...review,
            reactionSettled: true,
            reason: `${review.reason} User's next message did not state acceptance; outcome stays unverified.`,
            updatedAt: new Date().toISOString(),
          };
      await saveKstarReviewRecord(userId, settled);
      log.info('kstar review reaction settled', {
        userId, episodeId: review.episodeId, reaction, outcome: settled.outcome,
      });
      if (reaction === 'rejected') {
        const episode = await readKstarJsonRecord(userId, 'episodes', review.episodeId)
          .catch(() => null) as KstarEpisodeRecord | null;
        if (episode?.requirementId) {
          scheduleKstarEvolution(userId, episode.requirementId, 'review_confirmed');
        }
      }
    }
  } catch (error) {
    log.warn('kstar review reaction settle degraded', {
      userId, conversationId, error: (error as Error).message,
    });
  }
}
