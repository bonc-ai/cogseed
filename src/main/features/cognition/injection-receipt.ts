import { createHash } from 'node:crypto';
import { fileEditLock } from '../../util/locks';
import { pendingInjectionsPath, recallJsonlPath } from './paths';
import { createLogger } from '../../logger';

import { appendRecallJsonlRecord, listRecallJsonlRecords, readRecallJsonRecord, removeRecallJsonlRecords } from './store';
import type { RecallJsonRecord } from './recall-types';
import { readJson, safeId, writeJson } from '../../storage';
import { validDispatchBinding, type DispatchBinding } from './execution-result-content';

import { isMdEntityReadRefId, isOntologyMdRefId, parseMdRecordRef } from './ontology-md/ref-id';

// Asset references are data, never the filename or key of the receipt stream.
function validAssetRef(row: Record<string, unknown>): boolean {
  const id = row.assetId;
  if (safeId(id) || (isOntologyMdRefId(id) && id === id.trim() && parseMdRecordRef(id)?.kind === 'rule')) return true;
  // An entity read never conveys a projection or a delegation grant.
  return row.channel === 'agent_read' && row.status === 'injected' && row.boundary === 'real'
    && row.projectionId === undefined && row.dispatchBinding === undefined && isMdEntityReadRefId(id);
}

export interface InjectionReceipt extends RecallJsonRecord {
  schemaVersion: 1;
  taskRunId: string;
  projectionId?: string;
  assetId: string;
  assetVersion: string;
  boundary: 'real' | 'degraded' | 'test-double';
  status: 'injected' | 'dispatched' | 'omitted' | 'failed';
  /** 注入通道：projection 为投影授权资产；profile_memory 为个人背景记忆，
   * 不表达投影授权；agent_read 为模型主动读取资产；catalog_hint 为目录相关提示
   * 但本轮未取用。模型主动读入上下文计为真实带入。旧回执未指定通道时按
   * projection 读取。 */
  /** runtime binds a supplied body to its host task/result anchor, not a UI message. */
  channel?: 'projection' | 'profile_memory' | 'agent_read' | 'catalog_hint' | 'runtime';
  messageId?: string;
  /** Host coordinates for a supplied delegated turn; never a source grant. */
  dispatchBinding?: DispatchBinding;
  /** 被拦原因：status='omitted' 时带上
   *  `cognition/runtime-eligibility.ts::assetRuntimeBlockRule` 的稳定规则标识，界面据此
   *  说明"本轮未带入 + 哪条规则"。只存标识——不存原因码原文、不存资产正文。
   *  旧回执没有该字段，读取侧按「原因未知」呈现，不编造。 */
  reason?: string;
  /** 「为什么排前」因子拆解：
   *  只存因子名 + 数值 + 总分与权重来源，**不含**资产正文/任务文本/路径。
   *  幂等键不变（不进 recordInjectionReceipt 的 key）；旧回执没有该字段 →
   *  读取侧（IPC `recall.catalog.ranking`）回 explainable:false，如实说
   *  「没有记录」，不编造。 */
  ranking?: {
    score: number;
    factors: Array<{ name: 'relevance' | 'adoption' | 'scene' | 'maturity'; raw: number; weight: number; contribution: number }>;
    excluded: Array<'relevance' | 'adoption' | 'scene' | 'maturity'>;
    /** 场景缺席原因的无标识类别；不记录项目/空间 id。 */
    sceneExcludedReason?: 'no_scene_context' | 'no_matching_association';
    weightsSource?: 'configured' | 'default' | 'invalid-fallback';
  };
  createdAt: string;
}

const INJECTION_BOUNDARIES = new Set<InjectionReceipt['boundary']>(['real', 'degraded', 'test-double']);
const INJECTION_STATUSES = new Set<InjectionReceipt['status']>(['injected', 'dispatched', 'omitted', 'failed']);
const INJECTION_CHANNELS = new Set<InjectionReceipt['channel']>(['projection', 'profile_memory', 'agent_read', 'catalog_hint', 'runtime']);
const RANKING_FACTORS: ReadonlySet<NonNullable<InjectionReceipt['ranking']>['factors'][number]['name']>
  = new Set(['relevance', 'adoption', 'scene', 'maturity']);
const RANKING_WEIGHTS_SOURCES = new Set<NonNullable<InjectionReceipt['ranking']>['weightsSource']>(['configured', 'default', 'invalid-fallback']);

/** ranking 拆解的形状校验（只认因子名闭集与有限数；**不存任何正文**）。 */
function isValidRanking(value: unknown): value is NonNullable<InjectionReceipt['ranking']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ranking = value as NonNullable<InjectionReceipt['ranking']>;
  if (typeof ranking.score !== 'number' || !Number.isFinite(ranking.score)) return false;
  if (!Array.isArray(ranking.factors) || !ranking.factors.every((factor) => (
    factor && typeof factor === 'object'
    && RANKING_FACTORS.has(factor.name)
    && typeof factor.raw === 'number' && Number.isFinite(factor.raw)
    && typeof factor.weight === 'number' && Number.isFinite(factor.weight)
    && typeof factor.contribution === 'number' && Number.isFinite(factor.contribution)
  ))) return false;
  if (!Array.isArray(ranking.excluded) || !ranking.excluded.every((name) => RANKING_FACTORS.has(name))) return false;
  if (ranking.sceneExcludedReason !== undefined && (
    !['no_scene_context', 'no_matching_association'].includes(ranking.sceneExcludedReason)
    || !ranking.excluded.includes('scene')
  )) return false;
  if (ranking.weightsSource !== undefined && !RANKING_WEIGHTS_SOURCES.has(ranking.weightsSource)) return false;
  return true;
}

function asInjectionReceipt(userId: string, value: RecallJsonRecord): InjectionReceipt {
  if (
    value.schemaVersion !== 1
    || value.ownerId !== userId
    || !safeId(value.id)
    || !safeId(value.taskRunId)
    || (value.projectionId !== undefined && !safeId(value.projectionId))
    || !validAssetRef(value)
    || typeof value.assetVersion !== 'string'
    || !value.assetVersion.trim()
    || !INJECTION_BOUNDARIES.has(value.boundary as InjectionReceipt['boundary'])
    || !INJECTION_STATUSES.has(value.status as InjectionReceipt['status'])
    || (value.channel !== undefined && !INJECTION_CHANNELS.has(value.channel as InjectionReceipt['channel']))
    || (value.messageId !== undefined && !safeId(value.messageId))
    || (value.dispatchBinding !== undefined && !validDispatchBinding(value.dispatchBinding, String(value.taskRunId)))
    || (value.reason !== undefined && typeof value.reason !== 'string')
    || (value.ranking !== undefined && !isValidRanking(value.ranking))
    || typeof value.createdAt !== 'string'
  ) throw new Error('malformed injection receipt');
  return value as InjectionReceipt;
}

type InjectionInput = Pick<InjectionReceipt,
  'taskRunId' | 'projectionId' | 'assetId' | 'assetVersion' | 'boundary' | 'status' | 'messageId'
  | 'channel' | 'dispatchBinding' | 'reason' | 'ranking'>;

function prepareReceipt(userId: string, input: InjectionInput, createdAt = new Date().toISOString()): InjectionReceipt {
  if (
    !safeId(userId)
    || !safeId(input.taskRunId)
    || (input.projectionId !== undefined && !safeId(input.projectionId))
    || !validAssetRef(input)
    || typeof input.assetVersion !== 'string'
    || !input.assetVersion.trim()
    || !INJECTION_BOUNDARIES.has(input.boundary)
    || !INJECTION_STATUSES.has(input.status)
    || (input.channel !== undefined && !INJECTION_CHANNELS.has(input.channel))
    || (input.messageId !== undefined && !safeId(input.messageId))
    || (input.dispatchBinding !== undefined && (!validDispatchBinding(input.dispatchBinding, input.taskRunId) || input.status !== 'dispatched'))
    || (input.reason !== undefined && typeof input.reason !== 'string')
    || (input.ranking !== undefined && !isValidRanking(input.ranking))
  ) throw new Error('invalid injection receipt reference');
  // reason / ranking 刻意不进幂等键：同一轮同一资产被拦多次仍是同一条留痕，
  // 排序拆解也只随首条落形（重写不产生第二条回执）。
  const key = `${input.taskRunId}:${input.assetId}:${input.assetVersion}:${input.status}:${input.messageId || ''}`;
  return {
    schemaVersion: 1, ownerId: userId,
    id: `inj-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`,
    taskRunId: input.taskRunId, ...(input.projectionId ? { projectionId: input.projectionId } : {}),
    assetId: input.assetId, assetVersion: input.assetVersion, boundary: input.boundary,
    status: input.status,
    ...(input.channel ? { channel: input.channel } : {}),
    ...(input.dispatchBinding ? { dispatchBinding: input.dispatchBinding } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.ranking ? { ranking: input.ranking } : {}),
    createdAt,
  };
}

const receiptLog = createLogger('recall:injection-receipt');
const RECEIPT_ID_INDEX_LIMIT = 100_000;
const receiptIdIndex = new Map<string, Set<string>>();
const REPLAY_LIMIT = 32;

export function resetInjectionReceiptIdIndexForTest(): void {
  receiptIdIndex.clear();
}

class ReceiptConflict extends Error {}
class PurgedAsset extends Error {}

function checkIdentity(first: InjectionReceipt, row: InjectionReceipt) {
  if (first.taskRunId !== row.taskRunId || first.assetId !== row.assetId
    || first.assetVersion !== row.assetVersion || first.status !== row.status || first.messageId !== row.messageId) {
    throw new ReceiptConflict('conflicting injection receipt identity');
  }
}

// Old concurrent appends may have different timestamps or optional annotations.
// Keep the first accepted evidence, never combine fields or rewrite source lines.
async function readLedger(userId: string) {
  const rows = new Map<string, InjectionReceipt>();
  for (const raw of await listRecallJsonlRecords(userId, 'injection-receipts', 'events', 0)) {
    const row = asInjectionReceipt(userId, raw);
    const existing = rows.get(row.id);
    if (existing) checkIdentity(existing, row);
    else rows.set(row.id, row);
  }
  return rows;
}

async function readPending(userId: string) {
  const data = await readJson<{ rows?: InjectionReceipt[] }>(pendingInjectionsPath(userId), { strict: true });
  const pending = new Map<string, InjectionReceipt>();
  if (Object.keys(data).length === 0) return pending;
  if (!Array.isArray(data.rows)) throw new Error('invalid pending receipt queue');
  for (const raw of data.rows) {
    const row = asInjectionReceipt(userId, raw);
    const clean = prepareReceipt(userId, row, row.createdAt);
    if (clean.id !== row.id || !Number.isFinite(Date.parse(row.createdAt))) throw new Error('invalid pending receipt');
    const first = pending.get(row.id);
    if (first) checkIdentity(first, clean);
    else pending.set(row.id, clean);
  }
  return pending;
}

async function savePending(userId: string, pending: Map<string, InjectionReceipt>) {
  await writeJson(pendingInjectionsPath(userId), { rows: [...pending.values()] });
}

// All operations below hold the receipt stream lock. The asset cascade takes
// this same lock after writing its tombstone, so retries cannot resurrect it.
async function persistLocked(userId: string, file: string, row: InjectionReceipt) {
  if (safeId(row.assetId) && (await readRecallJsonRecord(userId, 'ability-assets', row.assetId))?.status === 'purged') {
    throw new PurgedAsset('ability asset has been purged; injection receipt refused');
  }
  let ids = receiptIdIndex.get(file);
  if (!ids || ids.has(row.id)) {
    const rows = await readLedger(userId);
    if (rows.size < RECEIPT_ID_INDEX_LIMIT) {
      ids = new Set(rows.keys());
      receiptIdIndex.set(file, ids);
    } else {
      receiptIdIndex.delete(file);
    }
    const existing = rows.get(row.id);
    if (existing) {
      checkIdentity(existing, row);
      return existing;
    }
  }
  try {
    await appendRecallJsonlRecord(userId, 'injection-receipts', 'events', row);
  } catch (error) {
    // An append can fail after bytes landed. Re-read durable ids before retrying.
    receiptIdIndex.delete(file);
    throw error;
  }
  ids?.add(row.id);
  if (ids && ids.size >= RECEIPT_ID_INDEX_LIMIT) receiptIdIndex.delete(file);
  return row;
}

async function replayLocked(userId: string, file: string) {
  const pending = await readPending(userId);
  if (!pending.size) return;
  const originalSize = pending.size;
  for (const [id, row] of [...pending].slice(0, REPLAY_LIMIT)) {
    try {
      await persistLocked(userId, file, row);
    } catch (error) {
      if (!(error instanceof PurgedAsset)) {
        // A blocked entry must not starve a different asset. Stop on a storage
        // outage rather than repeating the same failing I/O for every entry.
        if (pending.size > 1) {
          pending.delete(id);
          pending.set(id, row);
        }
        if (!(error instanceof ReceiptConflict)) break;
        continue;
      }
    }
    pending.delete(id);
  }
  if (originalSize > 1 || !pending.size) await savePending(userId, pending);
  if (pending.size) receiptLog.warn('injection receipt replay pending', { remaining: pending.size });
}

async function replaySafely(userId: string, file: string) {
  try {
    await replayLocked(userId, file);
  } catch {
    receiptLog.warn('injection receipt queue unavailable');
  }
}

async function writeWithRetry(userId: string, file: string, row: InjectionReceipt) {
  try {
    return await persistLocked(userId, file, row);
  } catch (error) {
    if (error instanceof PurgedAsset || error instanceof ReceiptConflict) throw error;
  }
  try {
    return await persistLocked(userId, file, row);
  } catch (error) {
    if (error instanceof PurgedAsset || error instanceof ReceiptConflict) throw error;
    try {
      const pending = await readPending(userId);
      const existing = pending.get(row.id);
      if (existing) checkIdentity(existing, row);
      else {
        pending.set(row.id, row);
        await savePending(userId, pending);
      }
    } catch {
      receiptLog.error('injection receipt could not be queued');
    }
    throw error;
  }
}

export async function recordInjectionReceipt(userId: string, input: InjectionInput): Promise<InjectionReceipt> {
  const row = prepareReceipt(userId, input);
  const file = recallJsonlPath(userId, 'injection-receipts', 'events');
  return fileEditLock(file).runExclusive(async () => {
    await replaySafely(userId, file);
    return writeWithRetry(userId, file, row);
  });
}

/** A failed item must not abort the turn or replay successful siblings.
 * Drain old failures only once per batch, never between siblings during an outage. */
export async function recordInjectionBatch(userId: string, inputs: readonly InjectionInput[]): Promise<void> {
  if (!inputs.length) return;
  const file = recallJsonlPath(userId, 'injection-receipts', 'events');
  await fileEditLock(file).runExclusive(async () => {
    await replaySafely(userId, file);
    let failed = 0;
    for (const input of inputs) {
      try {
        await writeWithRetry(userId, file, prepareReceipt(userId, input));
      } catch {
        failed++;
      }
    }
    if (failed) receiptLog.warn('injection receipt persistence incomplete', { failed, total: inputs.length });
  });
}

export async function listInjectionReceipts(userId: string, taskRunId?: string): Promise<InjectionReceipt[]> {
  if (!safeId(userId) || (taskRunId !== undefined && !safeId(taskRunId))) {
    throw new Error('invalid injection receipt reference');
  }
  const file = recallJsonlPath(userId, 'injection-receipts', 'events');
  return fileEditLock(file).runExclusive(async () => {
    await replaySafely(userId, file);
    return [...(await readLedger(userId)).values()].filter(row => !taskRunId || row.taskRunId === taskRunId);
  });
}

export async function purgeInjectionReceipts(userId: string, assetId: string): Promise<void> {
  const file = recallJsonlPath(userId, 'injection-receipts', 'events');
  await fileEditLock(file).runExclusive(async () => {
    if ((await readRecallJsonRecord(userId, 'ability-assets', assetId))?.status !== 'purged') {
      throw new Error('injection cleanup requires a purged asset');
    }
    const pending = await readPending(userId);
    const before = pending.size;
    for (const [id, row] of pending) if (row.assetId === assetId) pending.delete(id);
    if (pending.size !== before) await savePending(userId, pending);
    receiptIdIndex.delete(file);
    const result = await removeRecallJsonlRecords(userId, 'injection-receipts', 'events',
      row => row.assetId !== assetId, { dropMalformedLines: true });
    if (result.droppedMalformed) receiptLog.warn('purge dropped malformed injection records', { lines: result.droppedMalformed });
  });
}

/** 个人背景通道每项均写 profile_memory 注入回执，不表达投影授权。
 * 正式资产镜像同时写 usage-records，保持带入统计与投影、派发和主动读取一致；
 * onto-* 兼容镜像没有正式资产身份，不写正式资产使用记录。 */
export async function recordProfileMemoryInjection(
  userId: string,
  entries: ReadonlyArray<{ id: string; source: string; version: string }>,
  context: { taskRunId: string; messageId?: string },
): Promise<void> {
  const { recordRecallUsage } = await import('./usage-service');
  for (const entry of entries) {
    await recordInjectionReceipt(userId, {
      assetId: entry.id,
      assetVersion: entry.version,
      taskRunId: context.taskRunId,
      ...(context.messageId ? { messageId: context.messageId } : {}),
      boundary: 'real',
      status: 'injected',
      channel: 'profile_memory',
    });
    if (!entry.id.startsWith('onto-')) {
      await recordRecallUsage(userId, {
        assetId: entry.id,
        assetVersion: entry.version,
        taskRunId: context.taskRunId,
        ...(context.messageId ? { messageId: context.messageId } : {}),
        boundary: 'real',
        outcome: 'injected',
      });
    }
  }
}

/** Exact host-side lookup. Receipt ids are validated before the JSONL stream
 * is touched so callers cannot turn a lookup into a path/reference probe. */
export async function readInjectionReceipt(userId: string, receiptId: string): Promise<InjectionReceipt | undefined> {
  if (!safeId(userId) || !safeId(receiptId)) throw new Error('invalid injection receipt reference');
  return (await listInjectionReceipts(userId)).find((record) => record.id === receiptId);
}
