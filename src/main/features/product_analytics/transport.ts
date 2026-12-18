/**
 * 唯一发送函数与批次切分。
 *
 * 契约 v1.1 §7.2／§9：一批最多 200 条、256 KiB、单事件 8 KiB；超限是**批次级**
 * 拒绝且不带 results，客户端要么拆分要么隔离，不得原样重发。
 *
 * 发送实现通过 `setAnalyticsSender` 注入：端点在 scope 获批前不存在，默认实现
 * 不发起任何网络请求（与 marketplace/usage-event.ts 的接缝同构）。
 */
import { createLogger } from '../../logger';
import { withCommonHeaders } from '../api_common';
import { withAuthenticatedHubRequest } from '../hub_account/auth-flow';
import { HubApiError, hubApiBase } from '../hub_account/client';
import { readConsent } from './consent';
import type { AnalyticsEvent } from './types';
import { listPending, recordDelivery, type DeliveryStatus } from './outbox';

const log = createLogger('product_analytics/transport');

export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_REQUEST_BYTES = 262_144;
export const MAX_EVENT_BYTES = 8_192;

export interface EventResult {
  event_id: string;
  status: DeliveryStatus;
  error?: { code: string; retryable?: boolean };
}

export type SendOutcome =
  | { kind: 'per-event'; results: EventResult[] }
  /** 批次级拒收：整批拒掉，必须拆分后重发。 */
  | { kind: 'batch'; code: 'S6_BATCH_TOO_LARGE' | 'S6_PAYLOAD_TOO_LARGE' | 'S6_EVENT_TOO_LARGE' };

export type AnalyticsSender = (batch: AnalyticsEvent[], userId: string) => Promise<SendOutcome>;

/** 默认发送器：端点未落地前不联网，只记一条日志。 */
const defaultSender: AnalyticsSender = async (batch) => {
  log.info('product analytics batch not sent (endpoint pending)', { count: batch.length });
  return { kind: 'per-event', results: batch.map((event) => ({ event_id: event.event_id, status: 'rejected', error: { code: 'ENDPOINT_UNAVAILABLE', retryable: true } })) };
};

let sender: AnalyticsSender = defaultSender;

export function setAnalyticsSender(next: AnalyticsSender | null): void {
  sender = next ?? defaultSender;
}

function byteLength(event: AnalyticsEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** 按条数与字节双上限切批；单条超限的事件单独成批并标记，交由上层隔离。 */
export function chunkEvents(events: readonly AnalyticsEvent[]): { batch: AnalyticsEvent[]; oversized: boolean }[] {
  const out: { batch: AnalyticsEvent[]; oversized: boolean }[] = [];
  let current: AnalyticsEvent[] = [];
  const envelopeBytes = Buffer.byteLength(JSON.stringify(buildBatchRequest([])), 'utf8');
  let currentBytes = envelopeBytes;
  const flush = () => {
    if (current.length > 0) out.push({ batch: current, oversized: false });
    current = [];
    currentBytes = envelopeBytes;
  };
  for (const event of events) {
    const size = byteLength(event);
    if (size > MAX_EVENT_BYTES) {
      flush();
      out.push({ batch: [event], oversized: true });
      continue;
    }
    if (current.length >= MAX_EVENTS_PER_BATCH || currentBytes + size + (current.length ? 1 : 0) > MAX_REQUEST_BYTES) flush();
    currentBytes += size + (current.length ? 1 : 0);
    current.push(event);
  }
  flush();
  return out;
}

/**
 * 发送一次账号的待发队列。返回实际处理条数，供 boot 日志与测试使用。
 *
 * 批次级拒收最多重拆一次：拆到单条仍超限的，直接把该事件按不可重试隔离，
 * 避免无限重试打满队列。
 */
export async function flushPending(userId: string): Promise<{ sent: number; quarantined: number }> {
  const pending = await listPending(userId);
  if (pending.length === 0 || (await readConsent(userId)) !== 'granted') return { sent: 0, quarantined: 0 };
  let sent = 0;
  let quarantined = 0;

  for (const { batch, oversized } of chunkEvents(pending.map((entry) => entry.event))) {
    if (oversized) {
      await recordDelivery(userId, { event_id: batch[0].event_id, status: 'rejected', error_code: 'S6_EVENT_TOO_LARGE', retryable: false });
      quarantined += 1;
      continue;
    }
    const outcome = await sender(batch, userId);
    if (outcome.kind === 'batch') {
      // 拆分重发：逐条发一次，仍失败的按不可重试隔离。
      for (const event of batch) {
        const single = await sender([event], userId);
        if (single.kind === 'batch') {
          await recordDelivery(userId, { event_id: event.event_id, status: 'rejected', error_code: single.code, retryable: false });
          quarantined += 1;
          continue;
        }
        const result = single.results.find((row) => row.event_id === event.event_id);
        if (!result) continue;
        await recordDelivery(userId, {
          event_id: event.event_id,
          status: result.status,
          ...(result.error ? { error_code: result.error.code, retryable: result.error.retryable === true } : {}),
        });
        if (result.status === 'accepted' || result.status === 'duplicate') sent += 1;
        else if (result.error?.retryable !== true) quarantined += 1;
      }
      continue;
    }
    for (const result of outcome.results) {
      await recordDelivery(userId, {
        event_id: result.event_id,
        status: result.status,
        ...(result.error ? { error_code: result.error.code, retryable: result.error.retryable === true } : {}),
      });
      if (result.status === 'accepted' || result.status === 'duplicate') sent += 1;
      else if (result.error?.retryable !== true) quarantined += 1;
    }
  }
  return { sent, quarantined };
}

/** 合同 §6.2 的批量请求体；不含任何身份或环境字段（环境只进请求头）。 */
export function buildBatchRequest(batch: readonly AnalyticsEvent[]): { schema_version: 1; events: AnalyticsEvent[] } {
  return { schema_version: 1, events: [...batch] };
}

/** 合同 §2 的请求头（环境只走这里，不进事件体）。 */
export function buildBatchHeaders(requestId: string): Record<string, string> {
  return withCommonHeaders({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-CogSeed-Request-ID': requestId,
  });
}

export interface HubAnalyticsSenderDeps {
  /** 绝对地址由部署配置给出；scope 获批前没有可用值（O4）。 */
  endpoint: string;
  /** 注入的 HTTP 实现：默认用全局 fetch，测试可替换。 */
  request?: (input: {
    url: string;
    init: { method: string; headers: Record<string, string>; body: string; redirect: 'error' };
  }) => Promise<{ status: number; json: () => Promise<unknown> }>;
  newRequestId: () => string;
}

/**
 * 认证发送器：一次 token 刷新重试交给 `withAuthenticatedHubRequest`，
 * 本函数只负责把 HTTP 响应翻译成 `SendOutcome`。
 */
export function createHubAnalyticsSender(deps: HubAnalyticsSenderDeps): AnalyticsSender {
  const doFetch = deps.request ?? ((input) => fetch(input.url, input.init));
  return async (batch, userId) => {
    const body = JSON.stringify(buildBatchRequest(batch));
    const endpoint = new URL(deps.endpoint);
    if (endpoint.origin !== new URL(hubApiBase()).origin || endpoint.username || endpoint.password) {
      throw new Error('Product analytics endpoint must use the configured Hub origin');
    }
    const { status, payload } = await withAuthenticatedHubRequest(userId, async (token) => {
      const response = await doFetch({
        url: endpoint.href,
        init: {
          method: 'POST',
          headers: { ...buildBatchHeaders(deps.newRequestId()), Authorization: `Bearer ${token}` },
          body,
          redirect: 'error',
        },
      });
      const payload = await response.json().catch(() => ({})) as { error?: { code?: string }; results?: EventResult[] };
      const code = payload?.error?.code;
      if (response.status === 401 || response.status === 403) {
        throw new HubApiError(code || 'AUTH_REQUIRED', 'Product analytics authorization failed', response.status);
      }
      return { status: response.status, payload };
    });

    if (status === 413) {
      const code = payload?.error?.code;
      if (code === 'S6_BATCH_TOO_LARGE' || code === 'S6_PAYLOAD_TOO_LARGE' || code === 'S6_EVENT_TOO_LARGE') {
        return { kind: 'batch', code };
      }
      return { kind: 'batch', code: 'S6_BATCH_TOO_LARGE' };
    }

    const results = Array.isArray(payload?.results) ? payload.results : [];
    // 没有逐事件结果时按可重试处理，避免把"不知道"当成"已接收"。
    if (results.length === 0) {
      return { kind: 'per-event', results: batch.map((event) => ({ event_id: event.event_id, status: 'rejected', error: { code: 'INTERNAL_ERROR', retryable: true } })) };
    }
    return { kind: 'per-event', results };
  };
}
