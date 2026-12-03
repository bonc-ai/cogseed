import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'action-snapshot-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-action-snapshot-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('kstar/action-snapshot — 行动前快照 append-only', () => {
  it('按 session 追加预期快照，可重建且不覆盖历史', async () => {
    const { appendActionSnapshots, listActionSnapshots, forecastFromSnapshot, actionSnapshotPath } = await import('../../../../src/main/features/kstar/action-snapshot');
    const request = {
      runtimeSessionId: 'mruntime-snap', requestId: 'req-1', traceId: 'trace-1',
      skillVersionPins: [{ skillId: 'cognition-asset-template', version: '8', manifestHash: 'h' }],
    };
    const first = await appendActionSnapshots(uid, request, {
      schemaVersion: 1,
      actions: [{ sequence: 0, action: '整理材料', expectedTools: ['read_file'], expectedActors: [], expectedResult: '材料清单', acceptanceSignals: ['清单存在'] }],
      knowledge: { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-materials', version: '2' }] },
    });
    const second = await appendActionSnapshots(uid, { ...request, requestId: 'req-2' }, {
      schemaVersion: 1,
      actions: [{ sequence: 0, action: '写周报', expectedTools: ['write_file'], expectedActors: [], expectedResult: '周报文件', acceptanceSignals: [] }],
      knowledge: { basis: 'not_applicable', refs: [] },
    });
    expect(first).toHaveLength(1);
    expect(first[0].envelopeSequence).toBe(0);
    expect(second[0].seq).toBe(1);
    expect(second[0].id).not.toBe(first[0].id);
    expect(second[0].knowledgePin.skillVersionPins).toEqual({ 'cognition-asset-template': '8' });
    expect(first[0].knowledgePin.declared).toEqual({
      basis: 'read', refs: [{ kind: 'ontology', id: 'rule-materials', version: '2' }],
    });
    expect(second[0].knowledgePin.declared).toEqual({ basis: 'not_applicable', refs: [] });
    const snapshots = await listActionSnapshots(uid, 'mruntime-snap');
    expect(snapshots.map((snapshot) => snapshot.seq)).toEqual([0, 1]);
    const forecast = forecastFromSnapshot(snapshots[0]);
    expect(forecast.aHat.expectedTools).toEqual(['read_file']);
    expect(forecast.rHat.summary).toBe('材料清单');
    expect(forecast.knowledge).toEqual({ basis: 'read', refs: [{ kind: 'ontology', id: 'rule-materials', version: '2' }] });
    expect(fs.readFileSync(actionSnapshotPath(uid, 'mruntime-snap'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('按任务引用和时间窗找到跨 session 的预测，不串其他任务', async () => {
    const { appendActionSnapshots, listActionSnapshotsByTaskRef } = await import('../../../../src/main/features/kstar/action-snapshot');
    const envelope = {
      schemaVersion: 1 as const,
      actions: [{ sequence: 0, action: '交付', expectedTools: [], expectedActors: [], expectedResult: '交付物', acceptanceSignals: ['存在'] }],
      knowledge: { basis: 'not_applicable' as const, refs: [] },
    };
    await appendActionSnapshots(uid, { runtimeSessionId: 'run-a', requestId: 'req-a', traceId: 'kst-task-1' }, envelope, { frozenAt: '2026-11-12T07:00:00.000Z' });
    await appendActionSnapshots(uid, { runtimeSessionId: 'run-b', requestId: 'req-b', traceId: 'kst-task-2' }, envelope, { frozenAt: '2026-11-12T07:00:30.000Z' });
    await appendActionSnapshots(uid, { runtimeSessionId: 'run-c', requestId: 'req-c', traceId: 'kst-task-1' }, envelope, { frozenAt: '2026-11-12T07:01:00.000Z' });
    const found = await listActionSnapshotsByTaskRef(uid, 'kst-task-1', '2026-11-12T06:59:00.000Z', '2026-11-12T07:00:45.000Z');
    expect(found.map((snapshot) => snapshot.instance.runtimeSessionId)).toEqual(['run-a']);
    const both = await listActionSnapshotsByTaskRef(uid, 'kst-task-1', '2026-11-12T06:59:00.000Z', '2026-11-12T07:02:00.000Z');
    expect(both.map((snapshot) => snapshot.instance.runtimeSessionId)).toEqual(['run-a', 'run-c']);
    // 任务时间可能是本地时间、快照是 UTC；按时间值比较，不能按字符串。
    const offset = await listActionSnapshotsByTaskRef(uid, 'kst-task-1', '2026-11-12T14:59:00.000+08:00', '2026-11-12T15:00:45.000+08:00');
    expect(offset.map((snapshot) => snapshot.instance.runtimeSessionId)).toEqual(['run-a']);
  });

  it('只写处理引用，不落 finalText 正文', async () => {
    const { appendRuntimeObservationRef, listRuntimeObservationRefs } = await import('../../../../src/main/features/kstar/action-snapshot');
    await appendRuntimeObservationRef(uid, {
      runtimeSessionId: 'mruntime-snap', requestId: 'req-1',
      forecastIds: ['fc-1'], finalTextChars: 12, observationRefs: ['runtime:mruntime-snap:req-1'],
    });
    const refs = await listRuntimeObservationRefs(uid, 'mruntime-snap');
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ forecastIds: ['fc-1'], finalTextChars: 12 });
    expect(JSON.stringify(refs)).not.toContain('正文');
  });
});
