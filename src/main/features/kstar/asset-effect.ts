/**
 * 只读资产效果表：按「资产 + 版本」汇总真实任务里的采用次数与复盘结果。
 *
 * 采用口径复用 listAppliedUsageReceipts（applied + real），join 只走
 * episodeReceiptRunIds（episode.taskRunId 与回执 taskRunId 不是同一命名空间）。
 * 本模块不写任何存储、不改回执；effectVerified 字段保持原样，效果是派生结论。
 */
import { createLogger } from '../../logger';
import {
  listAppliedUsageReceipts,
  listAssetUsageReceipts,
  type AppliedUsageReceipt,
  type AssetUsageReceipt,
} from '../recall/asset-usage-receipt';
import { listKstarEpisodes } from './episode-store';
import { episodeReceiptRunIds } from './reuse-turn-ids';
import { isKstarReviewEvolutionReady, readKstarReview } from './review-service';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

const log = createLogger('kstar.asset-effect');

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_FORMAT_ENTRIES = 6;
const DEFAULT_MAX_CHARS = 300;

export type KstarAssetEffectGap =
  | 'usage_unavailable'
  | 'episodes_unavailable'
  | 'reviews_unavailable';

export interface KstarAssetEffectOutcomes {
  better: number;
  met: number;
  worse: number;
  unclear: number;
  unknown: number;
}

export interface KstarAssetEffectEntry {
  assetId: string;
  assetVersion: string;
  usedTaskCount: number;
  outcomes: KstarAssetEffectOutcomes;
  confirmedReviewCount: number;
  lastUsedAt?: string;
}

export interface KstarAssetEffectSnapshot {
  assets: KstarAssetEffectEntry[];
  truncated: boolean;
  gaps: KstarAssetEffectGap[];
  generatedAt: string;
}

export interface ReadKstarAssetEffectOptions {
  /** 只统计这些 taskRunId；缺省为全部 episode 的 receipt run ids。 */
  taskRunIds?: readonly string[];
  assetIds?: readonly string[];
  limit?: number;
}

interface RunEffect {
  usedAt: string;
  outcome: keyof KstarAssetEffectOutcomes;
  confirmed: boolean;
}

interface WorkingEntry {
  assetId: string;
  assetVersion: string;
  runs: Map<string, RunEffect>;
}

function emptySnapshot(gaps: KstarAssetEffectGap[]): KstarAssetEffectSnapshot {
  return { assets: [], truncated: false, gaps, generatedAt: new Date().toISOString() };
}

function outcomeBucket(outcome: KstarReviewRecord['outcome'] | undefined): keyof KstarAssetEffectOutcomes {
  switch (outcome) {
    case 'better_than_expected': return 'better';
    case 'met_expected': return 'met';
    case 'worse_than_expected': return 'worse';
    case 'unclear': return 'unclear';
    default: return 'unknown';
  }
}

/**
 * 每条回执按「资产版本 + taskRunId」去重后计一次结果：同一任务对同一版本的
 * 多条回执不双计；找不到 episode 或复盘时记 unknown，不补零、不猜好结果。
 */
export async function readKstarAssetEffect(
  userId: string,
  options: ReadKstarAssetEffectOptions = {},
): Promise<KstarAssetEffectSnapshot> {
  const gaps: KstarAssetEffectGap[] = [];
  let receipts: AssetUsageReceipt[];
  try {
    receipts = await listAssetUsageReceipts(userId);
  } catch (error) {
    log.warn('asset usage receipts unavailable', { userId, error: (error as Error).message });
    return emptySnapshot(['usage_unavailable']);
  }
  let episodes: KstarEpisodeRecord[];
  try {
    episodes = await listKstarEpisodes(userId);
  } catch (error) {
    log.warn('kstar episodes unavailable', { userId, error: (error as Error).message });
    return emptySnapshot(['episodes_unavailable']);
  }

  const episodeByRunId = new Map<string, KstarEpisodeRecord>();
  for (const episode of episodes) {
    for (const runId of episodeReceiptRunIds(episode)) {
      if (!episodeByRunId.has(runId)) episodeByRunId.set(runId, episode);
    }
  }
  const requested = options.taskRunIds ? [...new Set(options.taskRunIds)] : undefined;
  const candidateRunIds = requested
    ? requested.filter((runId) => episodeByRunId.has(runId))
    : [...episodeByRunId.keys()];
  if (!candidateRunIds.length) return emptySnapshot(gaps);

  const createdAtById = new Map(receipts.map((receipt) => [receipt.id, receipt.createdAt]));
  let applied: AppliedUsageReceipt[];
  try {
    applied = await listAppliedUsageReceipts(userId, { taskRunIds: candidateRunIds }, receipts);
  } catch (error) {
    log.warn('applied usage receipts unavailable', { userId, error: (error as Error).message });
    return emptySnapshot([...gaps, 'usage_unavailable']);
  }

  const assetFilter = options.assetIds ? new Set(options.assetIds) : undefined;
  const reviewCache = new Map<string, KstarReviewRecord | null>();
  const entries = new Map<string, WorkingEntry>();
  for (const receipt of applied) {
    if (assetFilter && !assetFilter.has(receipt.assetId)) continue;
    const key = JSON.stringify([receipt.assetId, receipt.assetVersion]);
    let entry = entries.get(key);
    if (!entry) {
      entry = { assetId: receipt.assetId, assetVersion: receipt.assetVersion, runs: new Map() };
      entries.set(key, entry);
    }
    if (entry.runs.has(receipt.taskRunId)) continue;

    const episode = episodeByRunId.get(receipt.taskRunId);
    let review: KstarReviewRecord | null = null;
    if (episode) {
      const cached = reviewCache.get(episode.id);
      if (cached !== undefined) {
        review = cached;
      } else {
        try {
          review = await readKstarReview(userId, episode.id);
        } catch (error) {
          review = null;
          if (!gaps.includes('reviews_unavailable')) gaps.push('reviews_unavailable');
          log.warn('kstar review unavailable for effect row', {
            userId, episodeId: episode.id, error: (error as Error).message,
          });
        }
        reviewCache.set(episode.id, review);
      }
    }
    entry.runs.set(receipt.taskRunId, {
      usedAt: createdAtById.get(receipt.id) || '',
      outcome: review ? outcomeBucket(review.outcome) : 'unknown',
      confirmed: review ? isKstarReviewEvolutionReady(review) : false,
    });
  }

  const requestedLimit = options.limit ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(requestedLimit)))
    : DEFAULT_LIMIT;
  const all = [...entries.values()].map((entry) => {
    const outcomes: KstarAssetEffectOutcomes = { better: 0, met: 0, worse: 0, unclear: 0, unknown: 0 };
    let confirmedReviewCount = 0;
    let lastUsedAt = '';
    for (const run of entry.runs.values()) {
      outcomes[run.outcome] += 1;
      if (run.confirmed) confirmedReviewCount += 1;
      if (run.usedAt > lastUsedAt) lastUsedAt = run.usedAt;
    }
    return {
      assetId: entry.assetId,
      assetVersion: entry.assetVersion,
      usedTaskCount: entry.runs.size,
      outcomes,
      confirmedReviewCount,
      ...(lastUsedAt ? { lastUsedAt } : {}),
    } satisfies KstarAssetEffectEntry;
  }).sort((left, right) => right.usedTaskCount - left.usedTaskCount
    || left.assetId.localeCompare(right.assetId)
    || left.assetVersion.localeCompare(right.assetVersion));

  return {
    assets: all.slice(0, limit),
    truncated: all.length > limit,
    gaps,
    generatedAt: new Date().toISOString(),
  };
}

/** 紧凑证据串，供演进卡 reasons 与日志使用；空表返回空串。 */
export function formatKstarAssetEffectEvidence(
  snapshot: KstarAssetEffectSnapshot,
  maxChars = DEFAULT_MAX_CHARS,
): string {
  if (!snapshot.assets.length) return '';
  const cap = Number.isFinite(maxChars)
    ? Math.max(16, Math.floor(maxChars))
    : DEFAULT_MAX_CHARS;
  const rows = snapshot.assets.slice(0, MAX_FORMAT_ENTRIES).map((entry) =>
    `${entry.assetId}@${entry.assetVersion} used=${entry.usedTaskCount}`
    + ` better=${entry.outcomes.better} met=${entry.outcomes.met} worse=${entry.outcomes.worse}`
    + ` unclear=${entry.outcomes.unclear} unknown=${entry.outcomes.unknown}`
    + ` confirmed=${entry.confirmedReviewCount}`);
  let text = `asset_effect: ${rows.join('; ')}`;
  if (snapshot.assets.length > MAX_FORMAT_ENTRIES) text += '; …';
  if (text.length > cap) text = `${text.slice(0, Math.max(1, cap - 1))}…`;
  return text;
}
