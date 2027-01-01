/**
 * 运行级投影规则：轮次清单不可知时不能把"没读到"写成"确认没采用"；
 * 入口类型从开始事件沿用到终态。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const trackerLogs = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => trackerLogs }));

let root: string;
let previousRoot: string | undefined;
let tracker: typeof import('../../../../src/main/features/product_analytics/tracker');
let consent: typeof import('../../../../src/main/features/product_analytics/consent');
let outbox: typeof import('../../../../src/main/features/product_analytics/outbox');

const USER = 'uid-test';

function terminal(overrides: Record<string, unknown> = {}) {
  return {
    run_id: 'run-1',
    user_id: USER,
    conversation_id: 'cid-1',
    status: 'completed' as const,
    started_at_ms: Date.now() - 3_000,
    finished_at_ms: Date.now(),
    finished_message_id: 'msg-1',
    reuse_turn_ids: [],
    ...overrides,
  };
}

async function pendingEvents(): Promise<Record<string, unknown>[]> {
  const rows = await outbox.listPending(USER);
  return rows.map((row) => row.event as unknown as Record<string, unknown>);
}

async function terminalEvents(): Promise<Record<string, unknown>[]> {
  return (await pendingEvents()).filter((event) => event.event_kind === 'root_run_terminal');
}

/** 终态现在以「同运行的开始决策」为前提；投影类用例先登记开始。 */
async function startRun(
  runId = 'run-1',
  entryKind: 'conversation' | 'agent' | 'skill' = 'conversation',
): Promise<void> {
  await tracker.ensureRunStarted({
    userId: USER,
    rootRunId: runId,
    entryKind,
    occurredAtMs: Date.now() - 5_000,
  });
}

beforeEach(async () => {
  vi.resetModules();
  trackerLogs.warn.mockClear();
  trackerLogs.debug.mockClear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-product-analytics-tracker-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  consent = await import('../../../../src/main/features/product_analytics/consent');
  outbox = await import('../../../../src/main/features/product_analytics/outbox');
  tracker = await import('../../../../src/main/features/product_analytics/tracker');
  consent.setAnalyticsConsentReader(async () => 'granted');
});

afterEach(() => {
  consent.setAnalyticsConsentReader(null);
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('终态投影', () => {
  it('轮次清单缺失时采用结果落 missing，且不带计数', async () => {
    const { reuse_turn_ids: _drop, ...withoutTurns } = terminal();
    await startRun();
    await tracker.noteRunTerminal(withoutTurns as never);
    const events = await terminalEvents();
    expect(events).toHaveLength(1);
    const adoption = events[0].adoption_summary as Record<string, unknown>;
    expect(adoption.state).toBe('missing');
    expect(adoption.ontology_count).toBeUndefined();
    expect(adoption.unverified_count).toBeUndefined();
  });

  it('轮次清单被截断时同样落 missing', async () => {
    await startRun();
    await tracker.noteRunTerminal(terminal({ reuse_turn_ids_truncated: true }) as never);
    const adoption = (await terminalEvents())[0].adoption_summary as Record<string, unknown>;
    expect(adoption.state).toBe('missing');
  });

  it('已知为空轮次清单才允许 complete 且计数为 0', async () => {
    await startRun();
    await tracker.noteRunTerminal(terminal() as never);
    const adoption = (await terminalEvents())[0].adoption_summary as Record<string, unknown>;
    expect(adoption).toMatchObject({ state: 'complete', ontology_count: 0, ability_asset_count: 0, unverified_count: 0 });
  });

  it('等待用户补充不发终态事件', async () => {
    await startRun();
    await tracker.noteRunTerminal(terminal({ status: 'waiting_input' }) as never);
    expect(await terminalEvents()).toHaveLength(0);
  });

  it('成功但缺持久化最终消息时不发终态事件', async () => {
    await startRun();
    await tracker.noteRunTerminal(terminal({ finished_message_id: undefined }) as never);
    expect(await terminalEvents()).toHaveLength(0);
  });

  it('耗时如实保留，不截断到 9999', async () => {
    await startRun();
    await tracker.noteRunTerminal(terminal({ started_at_ms: Date.now() - 30_000 }) as never);
    expect((await terminalEvents())[0].duration_ms).toBeGreaterThanOrEqual(29_000);
  });
});

describe('开始决策', () => {
  it('同一运行重复调用只产生一条开始事件', async () => {
    const input = { userId: USER, rootRunId: 'run-1', entryKind: 'conversation' as const, occurredAtMs: Date.now() };
    await tracker.ensureRunStarted(input);
    await tracker.ensureRunStarted({ ...input, occurredAtMs: input.occurredAtMs + 1 });
    const started = (await pendingEvents()).filter((event) => event.event_kind === 'root_run_started');
    expect(started).toHaveLength(1);
  });

  it('本地台账已有该运行的开始事件时不再发射（跨进程幂等）', async () => {
    await outbox.enqueueEvent(USER, {
      schema_version: 1,
      event_id: 'prior-process-event',
      event_kind: 'root_run_started',
      root_run_id: 'run-1',
      occurred_at: new Date().toISOString(),
      trigger_kind: 'user',
      entry_kind: 'agent',
      asset_availability_state: 'unknown',
      collection_policy_version: 'pending-human-approval',
    } as never, 'pending-human-approval');
    const emitted = await tracker.ensureRunStarted({
      userId: USER,
      rootRunId: 'run-1',
      entryKind: 'conversation',
      occurredAtMs: Date.now(),
      // 只有复用标识的运行（恢复重建）才回查台账。
      resumed: true,
    });
    expect(emitted).toBe(true);
    const started = (await pendingEvents()).filter((event) => event.event_kind === 'root_run_started');
    expect(started).toHaveLength(1);
    // 入口沿用台账里那条，不因本次调用的缺省值被改写。
    expect(started[0].entry_kind).toBe('agent');
  });

  it('从 ONTOLOGY.md 计算可用资产并排除已归档本体', async () => {
    const { createOntologyMd, mutateOntologyMd, setOntologyMdStatus } = await import('../../../../src/main/features/cognition/ontology-md/store');
    for (const id of ['active', 'archived']) {
      await createOntologyMd(USER, { id, title: `${id} ontology`, markdown: '## 规则\n' });
      await mutateOntologyMd(USER, id, { kind: 'upsertRule', title: 'Example rule', body: 'Use plain language' });
    }
    await setOntologyMdStatus(USER, 'archived', 'archived');

    await startRun();

    expect(await pendingEvents()).toEqual([expect.objectContaining({
      event_kind: 'root_run_started',
      asset_availability_state: 'available',
      asset_available_count: 1,
    })]);
  });

  it('未授权时不发射开始，并把决策记为否', async () => {
    consent.setAnalyticsConsentReader(async () => 'unavailable');
    const emitted = await tracker.ensureRunStarted({
      userId: USER,
      rootRunId: 'run-1',
      entryKind: 'conversation',
      occurredAtMs: Date.now(),
    });
    expect(emitted).toBe(false);
    expect(await pendingEvents()).toHaveLength(0);
  });
});

describe('终态前置条件', () => {
  it('没有开始决策时不发终态', async () => {
    await tracker.noteRunTerminal(terminal({ run_id: 'run-unregistered' }) as never);
    expect(await pendingEvents()).toHaveLength(0);
    expect(trackerLogs.warn).toHaveBeenCalledWith('terminal skipped without start decision', expect.any(Object));
  });

  it('开始被授权闸门拦下时，事后授权也不补发终态', async () => {
    consent.setAnalyticsConsentReader(async () => 'unavailable');
    await tracker.ensureRunStarted({ userId: USER, rootRunId: 'run-1', entryKind: 'conversation', occurredAtMs: Date.now() });
    // 运行跑到一半才授权：决策已是不发，终态不能再补上。
    consent.setAnalyticsConsentReader(async () => 'granted');
    await tracker.noteRunTerminal(terminal() as never);
    expect(await pendingEvents()).toHaveLength(0);
    expect(trackerLogs.debug).toHaveBeenCalledWith('terminal skipped because start was suppressed', expect.any(Object));
    expect(trackerLogs.warn).not.toHaveBeenCalledWith('terminal skipped because start was suppressed', expect.any(Object));
  });

  it('终态等待开始写入，并且并发通知只投影一次', async () => {
    let resolveConsent!: (state: 'granted') => void;
    consent.setAnalyticsConsentReader(() => new Promise((resolve) => { resolveConsent = resolve; }));
    const start = tracker.ensureRunStarted({
      userId: USER, rootRunId: 'run-1', entryKind: 'skill', occurredAtMs: Date.now(),
    });
    const first = tracker.noteRunTerminal(terminal() as never);
    const duplicate = tracker.noteRunTerminal(terminal() as never);
    resolveConsent('granted');
    await Promise.all([start, first, duplicate]);

    const events = await pendingEvents();
    expect(events.map((event) => event.event_kind)).toEqual(['root_run_started', 'root_run_terminal']);
    expect(events.every((event) => event.entry_kind === 'skill')).toBe(true);
  });

  it('有开始决策时终态照常发，且成对', async () => {
    await tracker.ensureRunStarted({ userId: USER, rootRunId: 'run-1', entryKind: 'conversation', occurredAtMs: Date.now() });
    await tracker.noteRunTerminal(terminal() as never);
    const kinds = (await pendingEvents()).map((event) => event.event_kind);
    expect(kinds).toEqual(['root_run_started', 'root_run_terminal']);
  });
});

describe('入口沿用', () => {
  it('终态沿用开始事件记录的入口类型', async () => {
    await tracker.noteRunStarted({ userId: USER, rootRunId: 'run-1', entryKind: 'agent', occurredAtMs: Date.now() });
    await tracker.noteRunTerminal(terminal() as never);
    const events = await pendingEvents();
    const started = events.find((event) => event.event_kind === 'root_run_started');
    const ended = events.find((event) => event.event_kind === 'root_run_terminal');
    expect(started?.entry_kind).toBe('agent');
    expect(ended?.entry_kind).toBe('agent');
  });
});
