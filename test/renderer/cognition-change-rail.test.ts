import { describe, expect, it, vi } from 'vitest';

import { loadCognitionAssets } from './helpers/cognition-renderer';

type Notice = { collection: string; generation: number; recordId?: string; op?: string };
type ResolveRead = (value: { ok: true; assets: Array<{ id: string }> }) => void;

describe('cognition change rail', () => {


  it('refreshes nightly status on evolution notices and queues completion behind an in-flight running read', async () => {
    const handlers = new Map<string, (notice: Notice) => void>();
    const pendingReads: Array<(value: unknown) => void> = [];
    const invoke = vi.fn((channel: string) => channel === 'kstar.nightly.status'
      ? new Promise(resolve => pendingReads.push(resolve))
      : Promise.resolve({ ok: true }));
    const { ns, store } = loadCognitionAssets({}, { name: 'overview' }, {
      cogseed: { invoke, onPushEvent: (channel: string, handler: (notice: Notice) => void) => {
        handlers.set(channel, handler);
        return () => handlers.delete(channel);
      } },
    });
    ns.setupChangeRail(() => true);
    handlers.get('cognition:changed')!({ collection: 'evolution-nightly', generation: 1 });
    await vi.waitFor(() => expect(pendingReads).toHaveLength(1));
    handlers.get('cognition:changed')!({ collection: 'evolution-nightly', generation: 2 });
    pendingReads[0]({ ok: true, settings: { enabled: true }, runtime: { running: true } });
    await vi.waitFor(() => expect(pendingReads).toHaveLength(2));
    const completed = { ok: true, settings: { enabled: true }, runtime: { running: false }, lastRun: { runId: 'r', counts: { scanned: 2 } }, recentRuns: [] };
    pendingReads[1](completed);
    await vi.waitFor(() => expect(store.nightly).toEqual(completed));
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['kstar.nightly.status', 'kstar.nightly.status']);
  });



  it('keeps the renderer tree link dead: candidate/tree notices never trigger tree IPC', async () => {
    const handlers = new Map<string, (notice: Notice) => void>();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'recall.candidates.list') return { ok: true, candidates: [] };
      return { ok: true };
    });
    const { ns, store } = loadCognitionAssets({}, {}, {
      cogseed: {
        invoke,
        onPushEvent: (channel: string, handler: (notice: Notice) => void) => {
          handlers.set(channel, handler);
          return () => handlers.delete(channel);
        },
      },
    });
    ns.setupChangeRail(() => true);

    // 认知树页面全靠现算（viewTree 从 assets/captures 现算），渲染层不再
    // 持有 store.tree / treeRequested / loadTree：candidates 变更只刷候选块，
    // tree/graph 落盘广播无映射静默忽略——主进程 recall.tree.* 服务与通道
    // 保留（tree-service.test.ts 锁定），但渲染层零调用。
    handlers.get('cognition:changed')!({ collection: 'candidates', generation: 1 });
    await ns.flushPendingRefresh();
    expect(invoke).toHaveBeenCalledWith('recall.candidates.list', { view: 'activity-queue' });

    handlers.get('cognition:changed')!({ collection: 'tree', generation: 1 });
    handlers.get('cognition:changed')!({ collection: 'graph', generation: 1 });
    await ns.flushPendingRefresh();
    await ns.reload();
    expect(invoke.mock.calls.filter(([channel]) => String(channel).startsWith('recall.tree.'))).toHaveLength(0);
    expect(store.tree).toBeUndefined();
    expect(store.treeRequested).toBeUndefined();
  });

  it('ontology notices cannot reload the retired candidate pool', async () => {
    const handlers = new Map<string, (notice: Notice) => void>();
    const invoke = vi.fn(async (channel: string) => (
      channel === 'recall.candidates.list' ? { ok: true, candidates: [] }
        : channel === 'personalOntology.candidates.list' ? { ok: true, candidate_updates: [] }
        : { ok: true }
    ));
    const { ns } = loadCognitionAssets({}, {}, {
      cogseed: {
        invoke,
        onPushEvent: (channel: string, handler: (notice: Notice) => void) => {
          handlers.set(channel, handler);
          return () => handlers.delete(channel);
        },
      },
    });
    ns.setupChangeRail(() => true);

    handlers.get('cognition:changed')!({ collection: 'ontology-candidates', generation: 1 });
    await ns.flushPendingRefresh();
    expect(invoke).toHaveBeenCalledWith('recall.candidates.list', { view: 'activity-queue' });
    expect(invoke.mock.calls.some(([channel]) => channel === 'personalOntology.candidates.list')).toBe(false);
  });
});
