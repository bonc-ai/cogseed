/**
 * 本地投递台账：入队、已接收、隔离三段，供 M1 的"本地回执 → 事件 → 落库行"对账使用。
 *
 * 机器私有状态，落在 `<uid>/local/product-analytics/`。三段各自 append-only：
 * 入队即写一条 outbox 记录，服务端回执再写一条 status 记录，读取时按 event_id 收敛。
 * 这样即使中途崩溃，也能看出"生成了但没发出去"与"发出去但没回执"的区别。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { appendJsonlAtomic, nowIso, readJsonl } from '../../storage';
import { userLocalRoot } from '../../paths';
import type { AnalyticsEvent, RootRunStartedEvent } from './types';

const OUTBOX_FILE = 'outbox.jsonl';
const LEDGER_FILE = 'delivery.jsonl';

function analyticsDir(userId: string): string {
  return path.join(userLocalRoot(userId), 'product-analytics');
}

function outboxPath(userId: string): string {
  return path.join(analyticsDir(userId), OUTBOX_FILE);
}

function ledgerPath(userId: string): string {
  return path.join(analyticsDir(userId), LEDGER_FILE);
}

/** 账号绑定摘要：只用于拦截"把旧账号的队列发到新账号"，不含原始 uid。 */
export function accountBinding(userId: string): string {
  return createHash('sha256').update(`s6-product-analytics-account:v1:${userId}`).digest('hex').slice(0, 32);
}

export interface OutboxEntry {
  event_id: string;
  queued_at: string;
  account_binding: string;
  collection_policy_version: string;
  event: AnalyticsEvent;
}

export type DeliveryStatus = 'accepted' | 'duplicate' | 'rejected' | 'conflict';

export interface DeliveryRecord {
  event_id: string;
  status: DeliveryStatus;
  recorded_at: string;
  /** 服务端回的安全错误码；不含正文。 */
  error_code?: string;
  retryable?: boolean;
}

export async function enqueueEvent(userId: string, event: AnalyticsEvent, policyVersion: string): Promise<void> {
  const entry: OutboxEntry = {
    event_id: event.event_id,
    queued_at: nowIso(),
    account_binding: accountBinding(userId),
    collection_policy_version: policyVersion,
    event,
  };
  await appendJsonlAtomic(outboxPath(userId), entry);
}

function isDeliveryRecord(row: unknown): row is DeliveryRecord {
  if (!row || typeof row !== 'object') return false;
  const value = row as DeliveryRecord;
  return typeof value.event_id === 'string' && typeof value.status === 'string';
}

function isOutboxEntry(row: unknown): row is OutboxEntry {
  if (!row || typeof row !== 'object') return false;
  const value = row as OutboxEntry;
  return typeof value.event_id === 'string' && typeof value.account_binding === 'string'
    && !!value.event && typeof value.event === 'object';
}

async function readDeliveryLedger(userId: string): Promise<DeliveryRecord[]> {
  const rows = await readJsonl(ledgerPath(userId)).catch((): unknown[] => []);
  return (rows as unknown[]).filter(isDeliveryRecord);
}

export async function recordDelivery(userId: string, record: Omit<DeliveryRecord, 'recorded_at'>): Promise<void> {
  await appendJsonlAtomic(ledgerPath(userId), { ...record, recorded_at: nowIso() });
}

/**
 * 待发送队列：未收到 accepted/duplicate 且未被隔离的事件。
 * 账号绑定不一致的条目一律不返回——旧账号的队列不得发到当前账号。
 */
export async function listPending(userId: string): Promise<OutboxEntry[]> {
  const rows = (await readJsonl(outboxPath(userId)).catch((): unknown[] => [])) as unknown[];
  const binding = accountBinding(userId);
  const ledger = await readDeliveryLedger(userId);
  const settled = new Set(
    ledger.filter((record) => record.status === 'accepted' || record.status === 'duplicate').map((record) => record.event_id),
  );
  const quarantined = new Set(
    ledger.filter((record) => record.status === 'conflict'
      || (record.status === 'rejected' && record.retryable !== true)).map((record) => record.event_id),
  );
  return rows
    .filter(isOutboxEntry)
    .filter((entry) => entry.account_binding === binding)
    .filter((entry) => !settled.has(entry.event_id) && !quarantined.has(entry.event_id));
}

/**
 * 某个运行是否已经生成过开始事件（不看是否已送达）。
 *
 * 用于跨进程幂等：恢复出来的运行若上一进程已经发过开始，就不再造第二条——
 * 同一 `(account, root_run_id, event_kind)` 内容不完全一致会被接收侧判成语义冲突，
 * 整条运行会被排除出统计，比少发一条更糟。
 */
export async function findQueuedStarted(
  userId: string,
  rootRunId: string,
): Promise<RootRunStartedEvent | null> {
  const rows = (await readJsonl(outboxPath(userId)).catch((): unknown[] => [])) as unknown[];
  const binding = accountBinding(userId);
  for (const row of rows) {
    if (!isOutboxEntry(row)) continue;
    if (row.account_binding !== binding) continue;
    const event = row.event;
    if (event.event_kind === 'root_run_started' && event.root_run_id === rootRunId) return event;
  }
  return null;
}
