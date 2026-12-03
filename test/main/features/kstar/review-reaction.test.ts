import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-review-reaction';
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-review-reaction-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedPendingReview(cid: string, episodeId: string, updatedAt?: string) {
  const store = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const at = updatedAt || new Date().toISOString();
  await store.writeKstarJsonRecord(UID, 'episodes', {
    schemaVersion: 1, ownerId: UID, id: episodeId, sessionId: cid,
    evidenceRefs: [], createdAt: at, updatedAt: at,
  } as never);
  await reviews.saveKstarReviewRecord(UID, {
    schemaVersion: 1, ownerId: UID, id: `ksr-${episodeId}`, episodeId,
    conversationId: cid, deltaR: 'unknown', deltaA: 'unknown',
    outcome: 'unclear', attribution: 'unclear',
    reason: 'Downgraded to unverified: no produced artifact or check record backs this success claim.',
    confidence: 0.4, evidenceRefs: [], createdAt: at, updatedAt: at,
  });
}

async function readReview(episodeId: string) {
  const store = await import('../../../../src/main/features/kstar/episode-store');
  return store.readKstarJsonRecord(UID, 'reviews', `ksr-${episodeId}`) as Promise<Record<string, unknown>>;
}

describe('KSTAR review reaction settlement', () => {
  it('settles an unclear review as met when the user accepts in the next message', async () => {
    await seedPendingReview('gconv-react-a', 'kse-react-a');
    const { settleReviewReactionsOnUserMessage } = await import('../../../../src/main/features/kstar/review-reaction');
    await settleReviewReactionsOnUserMessage(UID, 'gconv-react-a', '好的，就这样，谢谢');
    const review = await readReview('kse-react-a');
    expect(review.outcome).toBe('met_expected');
    expect(review.reactionSettled).toBe(true);
    expect(String(review.reason)).toContain('accepted the delivery');
  });

  it('settles as worse when the user rejects in the next message', async () => {
    await seedPendingReview('gconv-react-b', 'kse-react-b');
    const { settleReviewReactionsOnUserMessage } = await import('../../../../src/main/features/kstar/review-reaction');
    await settleReviewReactionsOnUserMessage(UID, 'gconv-react-b', '不对，这不是我要的');
    const review = await readReview('kse-react-b');
    expect(review.outcome).toBe('worse_than_expected');
    expect(review.reactionSettled).toBe(true);
  });

  it('closes the window as unstated for a message that is a new task', async () => {
    await seedPendingReview('gconv-react-c', 'kse-react-c');
    const { settleReviewReactionsOnUserMessage } = await import('../../../../src/main/features/kstar/review-reaction');
    await settleReviewReactionsOnUserMessage(UID, 'gconv-react-c', '再帮我看下别的文件');
    const review = await readReview('kse-react-c');
    expect(review.outcome).toBe('unclear');
    expect(review.reactionSettled).toBe(true);
    // 已封口：后续消息不再改写结论。
    await settleReviewReactionsOnUserMessage(UID, 'gconv-react-c', '好的');
    expect((await readReview('kse-react-c')).outcome).toBe('unclear');
  });

  it('ignores reviews outside the reaction window or in other conversations', async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    await seedPendingReview('gconv-react-d', 'kse-react-d', old);
    await seedPendingReview('gconv-react-other', 'kse-react-other');
    const { settleReviewReactionsOnUserMessage } = await import('../../../../src/main/features/kstar/review-reaction');
    await settleReviewReactionsOnUserMessage(UID, 'gconv-react-d', '好的');
    expect((await readReview('kse-react-d')).outcome).toBe('unclear');
    expect((await readReview('kse-react-other')).outcome).toBe('unclear');
  });

  it('keeps only anchored short reactions (a new request mentioning a problem stays unstated)', async () => {
    const { classifyReviewReaction } = await import('../../../../src/main/features/kstar/review-reaction');
    expect(classifyReviewReaction('帮我看看这个有问题的地方怎么改')).toBe('unstated');
    expect(classifyReviewReaction('有问题，重新做')).toBe('rejected');
    expect(classifyReviewReaction('ok 太好了')).toBe('accepted');
    expect(classifyReviewReaction('这是一条很长的全新任务描述，超过四十个字就不再当作对上一条交付的反应处理了，直接保持未表态状态')).toBeNull();
  });
});
