/** 轻量执行轨迹（RunTrace）：被动记录真实执行信号（工具失败/重试、用户纠正/采纳、实际调用的本体与技能）。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { appendJsonl, readJsonl, safeId } from '../../storage';
import { kstarRoot } from './paths';

export type RunTraceKind = 'turn' | 'user_reaction';

export interface RunTraceRecord extends Record<string, unknown> {
  schemaVersion: 1;
  ownerId: string;
  id: string;
  kind: RunTraceKind;
  cid: string;
  turnId?: string;
  ts: string;
  actorId?: string;
  status?: 'completed' | 'failed' | 'cancelled';
  toolTotal?: number;
  toolFailures?: Array<{ name: string; count: number }>;
  toolRetries?: Array<{ name: string; count: number }>;
  ontologyStandingIds?: string[];
  ontologyReadIds?: string[];
  skillInvokedIds?: string[];
  reaction?: 'accepted' | 'rejected';
  textExcerpt?: string;
}

export interface ProcessToolSignalsSummary {
  toolTotal: number;
  toolFailures: Array<{ name: string; count: number }>;
  toolRetries: Array<{ name: string; count: number }>;
}

function dayStamp(iso: string): string {
  const m = String(iso || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : new Date().toISOString().slice(0, 10);
}

export function runTraceDir(userId: string): string {
  return path.join(kstarRoot(userId), 'run-traces');
}

export function runTraceDayPath(userId: string, day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('invalid run-trace day');
  return path.join(runTraceDir(userId), `${day}.jsonl`);
}

/** 从回合 processItems 中被动汇总真实工具失败与同回合重试信号，不做额外模型调用。 */
export function summarizeProcessToolSignals(processItems: readonly unknown[]): ProcessToolSignalsSummary {
  let toolTotal = 0;
  const failures = new Map<string, number>();
  const failedSeen = new Set<string>();
  const retries = new Map<string, number>();

  for (const raw of Array.isArray(processItems) ? processItems : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    let toolName = '';
    let isEnd = false;
    let isError = false;

    const evt = (item.type === 'event' || item.type === 'progress') && item.event && typeof item.event === 'object'
      ? item.event as Record<string, unknown>
      : null;
    if (evt && evt.stream === 'tool' && evt.data && typeof evt.data === 'object') {
      const data = evt.data as Record<string, unknown>;
      const phase = String(data.phase || '').toLowerCase();
      toolName = String(data.name || data.toolName || data.tool || '').trim();
      isEnd = phase === 'end' || phase === 'complete' || phase === 'completed';
      isError = data.isError === true;
    } else if (item.type === 'chatItem' && item.item && typeof item.item === 'object') {
      const chatItem = item.item as Record<string, unknown>;
      if (chatItem.kind === 'toolExecution' && chatItem.payload && typeof chatItem.payload === 'object') {
        const payload = chatItem.payload as Record<string, unknown>;
        const status = String(chatItem.status || '').toLowerCase();
        toolName = String(payload.toolName || payload.name || '').trim();
        isEnd = status === 'completed' || status === 'failed';
        isError = status === 'failed' || payload.isError === true;
      }
    }

    if (!toolName || !isEnd) continue;
    toolTotal += 1;
    if (failedSeen.has(toolName)) {
      retries.set(toolName, (retries.get(toolName) || 0) + 1);
    }
    if (isError) {
      failedSeen.add(toolName);
      failures.set(toolName, (failures.get(toolName) || 0) + 1);
    }
  }

  return {
    toolTotal,
    toolFailures: [...failures.entries()].map(([name, count]) => ({ name, count })),
    toolRetries: [...retries.entries()].map(([name, count]) => ({ name, count })),
  };
}

export async function appendRunTrace(userId: string, record: RunTraceRecord): Promise<void> {
  if (!safeId(userId) || !safeId(record.cid)) throw new Error('invalid run-trace reference');
  const day = dayStamp(record.ts);
  await appendJsonl(runTraceDayPath(userId, day), record);
}

export interface RunTraceSignalDigest {
  conversationScores: Map<string, number>;
  conversationHints: Map<string, string>;
  assetScores: Map<string, number>;
  assetHints: Map<string, string>;
}

interface SignalBucket {
  score: number;
  failedTurns: number;
  rejectedCount: number;
  acceptedCount: number;
  toolIssues: Map<string, number>;
}

function getBucket(buckets: Map<string, SignalBucket>, id: string): SignalBucket {
  let bucket = buckets.get(id);
  if (!bucket) {
    bucket = { score: 0, failedTurns: 0, rejectedCount: 0, acceptedCount: 0, toolIssues: new Map() };
    buckets.set(id, bucket);
  }
  return bucket;
}

function formatSignalHint(bucket: SignalBucket): string {
  const parts: string[] = [];
  if (bucket.rejectedCount > 0) parts.push(`用户负反馈 ${bucket.rejectedCount} 次`);
  if (bucket.failedTurns > 0) parts.push(`失败回合 ${bucket.failedTurns} 次`);
  if (bucket.toolIssues.size > 0) {
    const tools = [...bucket.toolIssues.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([name, count]) => `${name}(${count})`)
      .join('、');
    parts.push(`工具失败/重试 ${tools}`);
  }
  if (!parts.length && bucket.acceptedCount > 0) {
    parts.push(`用户正向确认 ${bucket.acceptedCount} 次`);
  }
  if (!parts.length) return '';
  const text = `近期执行信号：${parts.join('；')}`;
  return text.length > 260 ? `${text.slice(0, 259)}…` : text;
}

/** 汇总近期被动 RunTrace 信号，用于夜间发现排优及向语义评审提供真实执行线索。 */
export function summarizeRunTracesBySignal(traces: readonly RunTraceRecord[]): RunTraceSignalDigest {
  const convBuckets = new Map<string, SignalBucket>();
  const assetBuckets = new Map<string, SignalBucket>();

  for (const trace of traces) {
    if (!trace || typeof trace !== 'object' || !trace.cid) continue;
    const conv = getBucket(convBuckets, trace.cid);
    if (trace.kind === 'user_reaction') {
      if (trace.reaction === 'rejected') {
        conv.rejectedCount += 1;
        conv.score += 5;
      } else if (trace.reaction === 'accepted') {
        conv.acceptedCount += 1;
        conv.score += 1;
      }
      continue;
    }
    if (trace.kind !== 'turn') continue;
    const isFailed = trace.status === 'failed';
    const failCount = Array.isArray(trace.toolFailures)
      ? trace.toolFailures.reduce((sum, item) => sum + Math.max(0, Number(item?.count) || 0), 0)
      : 0;
    const retryCount = Array.isArray(trace.toolRetries)
      ? trace.toolRetries.reduce((sum, item) => sum + Math.max(0, Number(item?.count) || 0), 0)
      : 0;
    const distress = (isFailed ? 4 : 0) + failCount * 3 + retryCount * 2;
    if (distress <= 0) continue;

    conv.score += distress;
    if (isFailed) conv.failedTurns += 1;
    const mergeTools = (bucket: SignalBucket) => {
      for (const list of [trace.toolFailures, trace.toolRetries]) {
        for (const item of Array.isArray(list) ? list : []) {
          const name = String(item?.name || '').trim();
          const count = Math.max(0, Number(item?.count) || 0);
          if (name && count > 0) bucket.toolIssues.set(name, (bucket.toolIssues.get(name) || 0) + count);
        }
      }
    };
    mergeTools(conv);

    const touchedIds = new Set<string>([
      ...(Array.isArray(trace.ontologyStandingIds) ? trace.ontologyStandingIds : []),
      ...(Array.isArray(trace.ontologyReadIds) ? trace.ontologyReadIds : []),
      ...(Array.isArray(trace.skillInvokedIds) ? trace.skillInvokedIds : []),
    ].map((id) => String(id || '').trim()).filter(Boolean));
    for (const id of touchedIds) {
      const asset = getBucket(assetBuckets, id);
      asset.score += distress;
      if (isFailed) asset.failedTurns += 1;
      mergeTools(asset);
    }
  }

  const conversationScores = new Map<string, number>();
  const conversationHints = new Map<string, string>();
  for (const [id, bucket] of convBuckets) {
    if (bucket.score <= 0) continue;
    conversationScores.set(id, bucket.score);
    const hint = formatSignalHint(bucket);
    if (hint) conversationHints.set(id, hint);
  }
  const assetScores = new Map<string, number>();
  const assetHints = new Map<string, string>();
  for (const [id, bucket] of assetBuckets) {
    if (bucket.score <= 0) continue;
    assetScores.set(id, bucket.score);
    const hint = formatSignalHint(bucket);
    if (hint) assetHints.set(id, hint);
  }
  return { conversationScores, conversationHints, assetScores, assetHints };
}

export async function listRunTraces(
  userId: string,
  options: { days?: number; limit?: number } = {},
): Promise<RunTraceRecord[]> {
  if (!safeId(userId)) throw new Error('invalid run-trace user');
  const dir = runTraceDir(userId);
  let names: string[] = [];
  try {
    names = (await fs.readdir(dir))
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort((a, b) => b.localeCompare(a));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const days = Math.max(1, options.days ?? 7);
  const limit = Math.max(1, options.limit ?? 200);
  const chunksNewestFirst: RunTraceRecord[][] = [];
  let remaining = limit;
  for (const file of names.slice(0, days)) {
    if (remaining <= 0) break;
    const rows = await readJsonl<RunTraceRecord>(path.join(dir, file), limit);
    const valid = rows.filter((row) => row && row.schemaVersion === 1 && row.ownerId === userId);
    if (!valid.length) continue;
    const take = valid.slice(-remaining);
    chunksNewestFirst.push(take);
    remaining -= take.length;
  }
  return chunksNewestFirst.reverse().flat();
}
