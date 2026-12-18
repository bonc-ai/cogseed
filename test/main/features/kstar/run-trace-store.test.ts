import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const UID = 'run-trace-user';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-run-trace-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('轻量 RunTrace 轨迹与日常自评降级', () => {
  it('summarizes tool failures and same-turn retries across legacy and chatItem process formats', async () => {
    const { summarizeProcessToolSignals } = await import('../../../../src/main/features/kstar/run-trace-store');
    const summary = summarizeProcessToolSignals([
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'read_file', isError: true } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'read_file', isError: false } } },
      { type: 'chatItem', item: { kind: 'toolExecution', status: 'failed', payload: { toolName: 'run_command' } } },
      { type: 'chatItem', item: { kind: 'toolExecution', status: 'completed', payload: { toolName: 'run_command' } } },
      { type: 'chatItem', item: { kind: 'toolExecution', status: 'completed', payload: { toolName: 'grep_files' } } },
    ]);

    expect(summary.toolTotal).toBe(5);
    expect(summary.toolFailures).toEqual([
      { name: 'read_file', count: 1 },
      { name: 'run_command', count: 1 },
    ]);
    expect(summary.toolRetries).toEqual([
      { name: 'read_file', count: 1 },
      { name: 'run_command', count: 1 },
    ]);
  });

  it('appends and reads back passive RunTrace records without modifying episodes or reviews', async () => {
    const { appendRunTrace, listRunTraces } = await import('../../../../src/main/features/kstar/run-trace-store');
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-1',
      kind: 'turn',
      cid: 'conv-1',
      turnId: 'turn-1',
      ts: '2026-12-08T07:00:00.000Z',
      status: 'completed',
      toolTotal: 2,
      ontologyStandingIds: ['rule-1'],
      ontologyReadIds: ['fact-2'],
      skillInvokedIds: ['ppt-visual-design'],
    });
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-react-1',
      kind: 'user_reaction',
      cid: 'conv-1',
      ts: '2026-12-08T07:01:00.000Z',
      reaction: 'rejected',
      textExcerpt: '不对，重新按模板来',
    });

    const rows = await listRunTraces(UID, { days: 7, limit: 20 });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'turn', ontologyStandingIds: ['rule-1'], ontologyReadIds: ['fact-2'] });
    expect(rows[1]).toMatchObject({ kind: 'user_reaction', reaction: 'rejected' });
  });

  it('skips background LLM self-review refinement on routine turns without requirement, forecast, or tool failures', async () => {
    const createDispatch = vi.fn(async () => async () => '{}');
    vi.doMock('../../../../src/main/features/kstar/nightly-authorization', () => ({
      createReviewModelDispatch: createDispatch,
    }));
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const result = await closure.captureRuntimeKstarClosure({
      userId: UID,
      runId: 'run-routine-1',
      request: {
        protocol_version: 1,
        type: 'run',
        request_id: 'req-routine',
        runtime_session_id: 'mruntime-routine',
        user_id: UID,
        task: '帮我看下今天周报写法',
        context: [],
        attachments: [],
      },
      events: [
        { type: 'result', request_id: 'req-routine', runtime_session_id: 'mruntime-routine', status: 'completed', text: '建议先列要点。' } as never,
      ],
      createdAt: '2026-12-08T07:10:00.000Z',
    });
    expect(result.episode.r.status).toBe('completed');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(createDispatch).not.toHaveBeenCalled();
  });

  it('summarizes RunTrace distress signals and prioritizes high-signal scan orders', async () => {
    const { summarizeRunTracesBySignal } = await import('../../../../src/main/features/kstar/run-trace-store');
    const { selectSemanticOrders, selectSemanticCreateOrders } = await import('../../../../src/main/features/cognition/scan/semantic');

    const digest = summarizeRunTracesBySignal([
      {
        schemaVersion: 1,
        ownerId: UID,
        id: 'rt-fail-1',
        kind: 'turn',
        cid: 'conv-hot',
        turnId: 'turn-hot',
        ts: '2026-12-08T08:00:00.000Z',
        status: 'failed',
        toolTotal: 2,
        toolFailures: [{ name: 'bash', count: 1 }],
        toolRetries: [{ name: 'bash', count: 1 }],
        ontologyStandingIds: ['rule-hot'],
        skillInvokedIds: ['skill-hot'],
      },
      {
        schemaVersion: 1,
        ownerId: UID,
        id: 'rt-react-hot',
        kind: 'user_reaction',
        cid: 'conv-hot',
        ts: '2026-12-08T08:01:00.000Z',
        reaction: 'rejected',
      },
      {
        schemaVersion: 1,
        ownerId: UID,
        id: 'rt-ok',
        kind: 'turn',
        cid: 'conv-calm',
        turnId: 'turn-calm',
        ts: '2026-12-08T08:02:00.000Z',
        status: 'completed',
        toolTotal: 1,
        ontologyStandingIds: ['rule-calm'],
      },
    ]);

    expect(digest.conversationScores.get('conv-hot')).toBe(14);
    expect(digest.conversationScores.get('conv-calm')).toBeUndefined();
    expect(digest.conversationHints.get('conv-hot')).toContain('用户负反馈 1 次');
    expect(digest.conversationHints.get('conv-hot')).toContain('bash(2)');
    expect(digest.assetScores.get('rule-hot')).toBe(9);
    expect(digest.assetScores.get('skill-hot')).toBe(9);
    expect(digest.assetScores.get('rule-calm')).toBeUndefined();

    const makeOrder = (id: string, convId: string, assetId?: string) => ({
      id,
      asset: assetId ? { kind: 'ontology' as const, id: assetId, title: assetId, version: '1', matchText: '', status: 'active' } : undefined,
      conclusion: 'no_change' as const,
      reason: assetId ? 'baseline' : 'conversation_pending_semantic_extraction',
      evidence: {
        structuralIssueKeys: [],
        conversationIds: [convId],
        usageReceiptIds: [],
        reviewIds: [],
      },
    });

    const orderedAssets = selectSemanticOrders(
      [makeOrder('o-1', 'conv-calm', 'rule-calm'), makeOrder('o-2', 'conv-calm', 'rule-hot')],
      1,
      digest.assetScores,
    );
    expect(orderedAssets.map((o) => o.asset?.id)).toEqual(['rule-hot']);

    const orderedCreates = selectSemanticCreateOrders(
      [makeOrder('c-1', 'conv-calm'), makeOrder('c-2', 'conv-hot')],
      1,
      digest.conversationScores,
    );
    expect(orderedCreates.map((o) => o.evidence.conversationIds[0])).toEqual(['conv-hot']);
  });
});
