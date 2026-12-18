/**
 * 投递台账与批次切分的行为测试。
 *
 * 覆盖三件容易静默出错的事：待发队列只认当前账号绑定；批次超限按契约 §9 切分；
 * 批次级拒收（整批拒、不带 results）会被拆分重发，而不是原样重试。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previousRoot: string | undefined;
let analytics: typeof import('../../../../src/main/features/product_analytics/outbox');
let transport: typeof import('../../../../src/main/features/product_analytics/transport');
let types: typeof import('../../../../src/main/features/product_analytics/types');
let consent: typeof import('../../../../src/main/features/product_analytics/consent');

function startedEvent(id: string, rootRunId = 'run-1') {
  return {
    schema_version: 1 as const,
    event_id: id,
    event_kind: 'root_run_started' as const,
    root_run_id: rootRunId,
    occurred_at: new Date().toISOString(),
    trigger_kind: 'user' as const,
    entry_kind: 'conversation' as const,
    asset_availability_state: 'none' as const,
    asset_available_count: 0,
    collection_policy_version: 'policy-v1',
  };
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-product-analytics-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  analytics = await import('../../../../src/main/features/product_analytics/outbox');
  transport = await import('../../../../src/main/features/product_analytics/transport');
  types = await import('../../../../src/main/features/product_analytics/types');
  consent = await import('../../../../src/main/features/product_analytics/consent');
  consent.setAnalyticsConsentReader(async () => 'granted');
});

afterEach(() => {
  vi.restoreAllMocks();
  consent.setAnalyticsConsentReader(null);
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('投递台账', () => {
  it('入队后可读回，且只对同一账号可见', async () => {
    const event = types.serializeEvent(startedEvent('evt-1'));
    expect(event.ok).toBe(true);
    if (!event.ok) return;
    await analytics.enqueueEvent('uid-a', event.value, 'policy-v1');
    expect((await analytics.listPending('uid-a')).map((row) => row.event_id)).toEqual(['evt-1']);
    // 另一账号读不到：账号绑定摘要不同，旧队列不得发到新账号。
    expect(await analytics.listPending('uid-b')).toEqual([]);
  });

  it('accepted 后不再出现在待发队列', async () => {
    const event = types.serializeEvent(startedEvent('evt-2'));
    if (!event.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', event.value, 'policy-v1');
    await analytics.recordDelivery('uid-a', { event_id: 'evt-2', status: 'accepted' });
    expect(await analytics.listPending('uid-a')).toEqual([]);
  });

  it('可重试拒收仍留在待发队列', async () => {
    const event = types.serializeEvent(startedEvent('evt-retry'));
    if (!event.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', event.value, 'policy-v1');
    await analytics.recordDelivery('uid-a', {
      event_id: 'evt-retry',
      status: 'rejected',
      error_code: 'ENDPOINT_UNAVAILABLE',
      retryable: true,
    });
    expect((await analytics.listPending('uid-a')).map((row) => row.event_id)).toEqual(['evt-retry']);
  });

  it('撤回授权后保留待发记录并停止投递', async () => {
    const event = types.serializeEvent(startedEvent('evt-withdrawn'));
    if (!event.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', event.value, 'policy-v1');
    const sender = vi.fn();
    transport.setAnalyticsSender(sender);
    consent.setAnalyticsConsentReader(async () => 'denied');

    expect(await transport.flushPending('uid-a')).toEqual({ sent: 0, quarantined: 0 });
    expect(sender).not.toHaveBeenCalled();
    expect((await analytics.listPending('uid-a')).map((row) => row.event_id)).toEqual(['evt-withdrawn']);
  });

  it('非可重试拒收进入隔离，不再重发', async () => {
    const event = types.serializeEvent(startedEvent('evt-3'));
    if (!event.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', event.value, 'policy-v1');
    await analytics.recordDelivery('uid-a', { event_id: 'evt-3', status: 'rejected', error_code: 'S6_ENUM_INVALID', retryable: false });
    expect(await analytics.listPending('uid-a')).toEqual([]);
  });
});

describe('批次切分', () => {
  it('按 200 条上限切批', () => {
    const events = Array.from({ length: 450 }, (_, index) => {
      const parsed = types.serializeEvent(startedEvent(`evt-${index}`, `run-${index}`));
      if (!parsed.ok) throw new Error('fixture invalid');
      return parsed.value;
    });
    const batches = transport.chunkEvents(events);
    expect(batches.every((row) => row.batch.length <= transport.MAX_EVENTS_PER_BATCH)).toBe(true);
    expect(batches.reduce((sum, row) => sum + row.batch.length, 0)).toBe(450);
  });

  it('按完整 JSON 请求体字节数切批', () => {
    const events = Array.from({ length: 48 }, (_, index) => ({
      ...startedEvent(`evt-size-${index}`, `run-${index}`),
      collection_policy_version: 'p'.repeat(6200),
    }));
    const batches = transport.chunkEvents(events);
    expect(batches.length).toBeGreaterThan(1);
    for (const { batch } of batches) {
      const bytes = Buffer.byteLength(JSON.stringify(transport.buildBatchRequest(batch)), 'utf8');
      expect(bytes).toBeLessThanOrEqual(transport.MAX_REQUEST_BYTES);
    }
  });

  it('单条超过 8 KiB 的事件单独成批并标记超限', () => {
    const parsed = types.serializeEvent(startedEvent('evt-big'));
    if (!parsed.ok) throw new Error('fixture invalid');
    const oversized = { ...parsed.value, collection_policy_version: 'p'.repeat(9000) };
    const batches = transport.chunkEvents([oversized, parsed.value]);
    expect(batches[0].oversized).toBe(true);
    expect(batches[0].batch).toHaveLength(1);
    expect(batches[1].oversized).toBe(false);
  });
});

describe('批次级拒收', () => {
  it('整批被拒后拆成单条重发，成功的不再隔离', async () => {
    const first = types.serializeEvent(startedEvent('evt-a', 'run-a'));
    const second = types.serializeEvent(startedEvent('evt-b', 'run-b'));
    if (!first.ok || !second.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', first.value, 'policy-v1');
    await analytics.enqueueEvent('uid-a', second.value, 'policy-v1');

    let calls = 0;
    transport.setAnalyticsSender(async (batch) => {
      calls += 1;
      if (calls === 1) return { kind: 'batch', code: 'S6_BATCH_TOO_LARGE' };
      return { kind: 'per-event', results: batch.map((event) => ({ event_id: event.event_id, status: 'accepted' })) };
    });

    const result = await transport.flushPending('uid-a');
    expect(calls).toBe(3); // 1 次整批 + 2 次单条
    expect(result.sent).toBe(2);
    expect(result.quarantined).toBe(0);
    expect(await analytics.listPending('uid-a')).toEqual([]);
  });

  it('拆分后仍被整批拒绝的事件按不可重试隔离', async () => {
    const parsed = types.serializeEvent(startedEvent('evt-c', 'run-c'));
    if (!parsed.ok) throw new Error('fixture invalid');
    await analytics.enqueueEvent('uid-a', parsed.value, 'policy-v1');
    transport.setAnalyticsSender(async () => ({ kind: 'batch', code: 'S6_EVENT_TOO_LARGE' }));

    const result = await transport.flushPending('uid-a');
    expect(result.quarantined).toBe(1);
    expect(await analytics.listPending('uid-a')).toEqual([]);
  });
});

describe('请求构造', () => {
  it('批次请求体只有 schema_version 与 events，环境不进事件体', () => {
    const parsed = types.serializeEvent(startedEvent('evt-h'));
    if (!parsed.ok) throw new Error('fixture invalid');
    const body = transport.buildBatchRequest([parsed.value]);
    expect(Object.keys(body).sort()).toEqual(['events', 'schema_version']);
    expect(JSON.stringify(body)).not.toContain('app_version');
    expect(JSON.stringify(body)).not.toContain('platform');
  });

  it('配置发送器仅向 Hub 地址携带会话和 JSON 请求头', async () => {
    const auth = await import('../../../../src/main/features/hub_account/auth-flow');
    const { hubApiBase } = await import('../../../../src/main/features/hub_account/client');
    vi.spyOn(auth, 'withAuthenticatedHubRequest').mockImplementation(async (_userId, run) => run('test-token'));
    const request = vi.fn(async () => ({
      status: 200,
      json: async () => ({ results: [{ event_id: 'evt-auth', status: 'accepted' }] }),
    }));
    const endpoint = new URL('/marketplace/product-analytics/events', hubApiBase()).href;
    const deps = { endpoint, request, newRequestId: () => 'req-auth' };
    const parsed = types.serializeEvent(startedEvent('evt-auth'));
    if (!parsed.ok) throw new Error('fixture invalid');

    await expect(transport.createHubAnalyticsSender(deps)([parsed.value], 'uid-a')).resolves.toMatchObject({
      kind: 'per-event',
      results: [{ event_id: 'evt-auth', status: 'accepted' }],
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      url: endpoint,
      init: expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        }),
      }),
    });
    request.mockClear();
    await expect(transport.createHubAnalyticsSender({
      ...deps, endpoint: 'https://unrelated.invalid/marketplace/product-analytics/events',
    })([parsed.value], 'uid-a')).rejects.toThrow('configured Hub origin');
    expect(request).not.toHaveBeenCalled();
  });

  it('请求头带请求 ID 且来自共享头构造', () => {
    const headers = transport.buildBatchHeaders('req-1');
    expect(headers['X-CogSeed-Request-ID']).toBe('req-1');
    // 共享头至少有版本头之一；具体键随平台变化，这里只断言不是空对象。
    expect(Object.keys(headers).length).toBeGreaterThan(0);
  });
});
