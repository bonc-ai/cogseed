/**
 * P3-5 Scan Side: Cross-session repeated user correction frequency mining
 * and information-gain ranking for unmatched conversations.
 *
 * Suppresses one-off transient requests while boosting recurring cross-session
 * corrections so `selectSemanticCreateOrders` invests its semantic extraction
 * budget in durable user preferences and recurring pain points.
 */
import { createHash } from 'node:crypto';
import { tokenizeHybridText } from '../ontology-md/hybrid-ranker';
import type { CognitionWorkOrder } from './types';

export interface CorrectionConversationInput {
  id: string;
  title?: string;
  messages: readonly string[];
  updatedAt?: string;
}

export interface MinedCorrectionCluster {
  clusterId: string;
  representativeText: string;
  keywords: string[];
  sessionIds: string[];
  sessionCount: number;
  totalMentions: number;
  isRepeated: boolean;
  isTransientOnly: boolean;
  infoGainScore: number;
}

export interface CorrectionMiningResult {
  clusters: MinedCorrectionCluster[];
  conversationScores: Map<string, number>;
  suppressedConversationIds: Set<string>;
  boostedConversationIds: Set<string>;
}

export interface MineCorrectionsOptions {
  minSessions?: number;
  similarityThreshold?: number;
}

const CORRECTION_MARKERS = [
  '以后', '下次', '记住', '不要再', '别再', '每次都', '统一用', '默认用', '一直用',
  '改用', '换成', '不要用', '禁止', '必须', '始终', '总是', '纠正', '重申', '约定',
  '别用', '切记', '务必', '不要再',
  'from now on', 'next time', 'remember to', 'never again', 'stop doing',
  'always', 'prefer', 'instead of', 'do not use', "don't use", 'must',
];

const TRANSIENT_MARKERS = [
  '就这一次', '这一次', '这次先', '今天', '帮我查', '帮我看', '刚才这个', '临时',
  '顺便', '这一条', '当前这个', '先这样', '试试看', '查一下', '看一下',
  'just this once', 'this time only', 'for now', 'right now', 'today', 'quick check', 'one-off',
];

const BOILERPLATE_TOKENS = new Set([
  '以后', '下次', '记住', '不要', '别再', '每次', '统一', '默认', '一直', '改用',
  '换成', '禁止', '必须', '始终', '总是', '纠正', '重申', '约定', '今天', '这次',
  '刚才', '临时', '顺便', '一下', '帮我', '请', '我们', '你们', '他们',
  'always', 'never', 'must', 'remember', 'please', 'today', 'now', 'just', 'once',
]);

function countMarkerHits(textLower: string, markers: readonly string[]): number {
  let count = 0;
  for (const marker of markers) {
    if (textLower.includes(marker)) count += 1;
  }
  return count;
}

function topicTokenSet(text: string): Set<string> {
  const tokens = tokenizeHybridText(text);
  const out = new Set<string>();
  for (const tok of tokens) {
    if (!BOILERPLATE_TOKENS.has(tok)) out.add(tok);
  }
  return out;
}

function setDice(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let inter = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const tok of smaller) {
    if (larger.has(tok)) inter += 1;
  }
  return (2 * inter) / (left.size + right.size);
}

interface ConversationFeature {
  id: string;
  text: string;
  tokens: Set<string>;
  correctionHits: number;
  transientHits: number;
  isTransientCandidate: boolean;
}

function extractConversationFeature(conv: CorrectionConversationInput): ConversationFeature {
  const joined = [conv.title || '', ...conv.messages].join(' ').replace(/\s+/g, ' ').trim();
  const lower = joined.toLowerCase();
  const correctionHits = countMarkerHits(lower, CORRECTION_MARKERS);
  const transientHits = countMarkerHits(lower, TRANSIENT_MARKERS);
  const tokens = topicTokenSet(joined);
  // Only conversations carrying explicit transient markers (without durable correction cues)
  // are classified as transient chatter; short single-turn factual/entity statements must not be dropped.
  const isTransientCandidate = correctionHits === 0 && transientHits > 0;
  return {
    id: conv.id,
    text: joined.slice(0, 300),
    tokens,
    correctionHits,
    transientHits,
    isTransientCandidate,
  };
}

/**
 * Mines cross-session repeated user corrections and computes per-conversation
 * information-gain scores.
 */
export function mineRepeatedCorrections(
  conversations: readonly CorrectionConversationInput[],
  options: MineCorrectionsOptions = {},
): CorrectionMiningResult {
  const minSessions = Math.max(2, Math.floor(options.minSessions ?? 2));
  const similarityThreshold = options.similarityThreshold ?? 0.42;

  const features = conversations
    .filter((c) => c && typeof c.id === 'string' && c.id.length > 0)
    .map(extractConversationFeature);

  // Greedy centroid clustering across sessions by topic token overlap
  const groups: Array<{
    members: ConversationFeature[];
    tokens: Set<string>;
  }> = [];

  for (const feat of features) {
    let bestGroup: (typeof groups)[number] | null = null;
    let bestSim = 0;
    for (const group of groups) {
      const sim = setDice(feat.tokens, group.tokens);
      if (sim >= similarityThreshold && sim > bestSim) {
        bestSim = sim;
        bestGroup = group;
      }
    }
    if (bestGroup) {
      bestGroup.members.push(feat);
      for (const tok of feat.tokens) {
        if (bestGroup.tokens.size < 40) bestGroup.tokens.add(tok);
      }
    } else {
      groups.push({ members: [feat], tokens: new Set(feat.tokens) });
    }
  }

  const clusters: MinedCorrectionCluster[] = [];
  const conversationScores = new Map<string, number>();
  const suppressedConversationIds = new Set<string>();
  const boostedConversationIds = new Set<string>();

  for (const group of groups) {
    const sessionIds = [...new Set(group.members.map((m) => m.id))];
    const sessionCount = sessionIds.length;
    const totalCorrectionHits = group.members.reduce((sum, m) => sum + m.correctionHits, 0);
    const totalTransientHits = group.members.reduce((sum, m) => sum + m.transientHits, 0);
    const isRepeated = sessionCount >= minSessions;
    const isTransientOnly = !isRepeated && totalCorrectionHits === 0 && (totalTransientHits > 0 || group.members.every((m) => m.isTransientCandidate));

    let infoGainScore = 0;
    if (isRepeated) {
      const freqGain = Math.log2(1 + sessionCount);
      const correctionMultiplier = 1 + Math.min(2, totalCorrectionHits * 0.4);
      infoGainScore = Number((freqGain * correctionMultiplier * 3.0).toFixed(4));
    } else if (!isTransientOnly) {
      infoGainScore = Number((1.0 + Math.min(2, totalCorrectionHits * 0.5)).toFixed(4));
    } else {
      infoGainScore = 0;
    }

    const keywords = [...group.tokens].slice(0, 8);
    const clusterId = `corr-${createHash('sha256').update(sessionIds.slice().sort().join('\0')).digest('hex').slice(0, 12)}`;
    const representative = [...group.members].sort((a, b) => b.correctionHits - a.correctionHits || a.id.localeCompare(b.id))[0];

    clusters.push({
      clusterId,
      representativeText: representative?.text || '',
      keywords,
      sessionIds,
      sessionCount,
      totalMentions: group.members.length,
      isRepeated,
      isTransientOnly,
      infoGainScore,
    });

    for (const sid of sessionIds) {
      const prev = conversationScores.get(sid) ?? -1;
      if (infoGainScore > prev) conversationScores.set(sid, infoGainScore);
      if (isRepeated) {
        boostedConversationIds.add(sid);
        suppressedConversationIds.delete(sid);
      } else if (isTransientOnly && !boostedConversationIds.has(sid)) {
        suppressedConversationIds.add(sid);
      }
    }
  }

  clusters.sort((a, b) => b.infoGainScore - a.infoGainScore || b.sessionCount - a.sessionCount || a.clusterId.localeCompare(b.clusterId));

  return {
    clusters,
    conversationScores,
    suppressedConversationIds,
    boostedConversationIds,
  };
}

export interface RankCreateOrdersByInfoGainOptions extends MineCorrectionsOptions {
  baseScores?: ReadonlyMap<string, number>;
  /** When true (default), drops conversations classified as one-off transient requests. */
  dropSuppressed?: boolean;
  /** When true, also suppresses single-session orders that did not recur across sessions. */
  suppressSingleSession?: boolean;
}

/**
 * Ranks unmatched `create` work orders by cross-session correction information gain,
 * boosting recurring corrections and suppressing one-off transient requests.
 */
export function rankCreateOrdersByInfoGain(
  orders: readonly CognitionWorkOrder[],
  conversations: readonly CorrectionConversationInput[],
  options: RankCreateOrdersByInfoGainOptions = {},
): CognitionWorkOrder[] {
  if (!orders.length) return [];

  const mining = mineRepeatedCorrections(conversations, options);
  const dropSuppressed = options.dropSuppressed !== false;
  const suppressSingleSession = options.suppressSingleSession === true;

  const scored = orders
    .map((order, index) => {
      const cids = order.evidence.conversationIds;
      const isBoosted = cids.some((id) => mining.boostedConversationIds.has(id));
      const isSuppressed = cids.length > 0 && cids.every((id) => mining.suppressedConversationIds.has(id));
      const infoGain = cids.reduce((best, id) => Math.max(best, mining.conversationScores.get(id) ?? 0), 0);
      const base = cids.reduce((best, id) => Math.max(best, options.baseScores?.get(id) ?? 0), 0);
      const totalScore = isSuppressed
        ? base * 0.05
        : infoGain * 10 + base + (isBoosted ? 25 : 0);

      return {
        order,
        index,
        isBoosted,
        isSuppressed,
        totalScore,
      };
    })
    .filter((entry) => {
      if (suppressSingleSession && !entry.isBoosted) return false;
      if (dropSuppressed && entry.isSuppressed) return false;
      return true;
    })
    .sort((a, b) => b.totalScore - a.totalScore || a.index - b.index);

  return scored.map((entry) => entry.order);
}
