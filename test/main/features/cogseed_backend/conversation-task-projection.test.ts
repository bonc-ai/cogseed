// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { cogseedRuntimeSessionToolResultsDir } from '../../../../src/main/paths';

import { createCogSeedIpcService, type CogSeedIpcServiceDeps } from '../../../../src/main/features/cogseed_backend/ipc-service';
import type { CogSeedSessionRecord, CogSeedTaskRecord, CogSeedTaskEvent } from '../../../../src/main/features/cogseed_backend/types';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

// The global test setup already pins COGSEED_WORKSPACE_ROOT to a throwaway
// directory, so this file shares one module graph: the service and the test
// must read the same device identity file, not two copies of `paths.ts`.
const TEST_UID = 'user-a';

const runtime = vi.hoisted(() => ({ readSession: vi.fn() }));
vi.mock('../../../../src/main/features/cogseed_runtime/kernel/session-store', async (importOriginal) => ({
  ...await importOriginal<object>(),
  readNativeRuntimeSession: runtime.readSession,
}));

function publish(requestId: string, results: Array<{ path: string; status: string; reason?: string; snapshotVersion?: string }>) {
  return {
    type: 'turn',
    role: 'tool',
    request_id: requestId,
    tool: {
      name: 'publish_outputs',
      result: { isError: false, content: JSON.stringify({ requested: results.length, results }) },
    },
  };
}


beforeEach(() => {
  runtime.readSession.mockReset().mockResolvedValue({ records: [] });
});

afterEach(async () => {
  await drainMainRuntimeForTest();
});

const session: CogSeedSessionRecord = {
  schemaVersion: 1,
  sessionId: 'cogseed-session-gconv-conv-a',
  runtimeSessionId: 'mruntime-conv-a',
  ownerId: TEST_UID,
  createdAt: '2026-11-23T00:00:00.000Z',
  updatedAt: '2026-11-23T00:00:00.000Z',
  sessionKind: 'member_agent',
  actorRole: 'member_agent',
  actorId: 'dev-progress',
  conversationId: 'conv-a',
  displayName: 'Release audit',
  lifecycleState: 'active',
  roster: [],
};

function task(over: Partial<CogSeedTaskRecord> = {}): CogSeedTaskRecord {
  return {
    schemaVersion: 1,
    taskId: 'cogseed-task-a',
    sessionId: session.sessionId,
    runtimeSessionId: session.runtimeSessionId,
    requestId: 'req-a',
    ownerId: TEST_UID,
    status: 'completed',
    task: 'Release audit',
    conversationId: 'conv-a',
    agentId: 'dev-progress',
    executionKind: 'cogseed-native',
    createdAt: '2026-11-23T00:00:00.000Z',
    updatedAt: '2026-11-23T00:01:00.000Z',
    ...over,
  };
}

function milestone(kind: 'file' | 'join', name: string, version = 'v1', evidenceId = `ev-${name}`) {
  return {
    id: `ms-${name}`,
    goal: 'deliver',
    status: 'met' as const,
    receipts: [{
      evidenceId,
      taskId: 'cogseed-task-a',
      runtimeSessionId: session.runtimeSessionId,
      workingDir: '/work',
      kind,
      version,
      ...(kind === 'file' ? { realPath: `/work/out/${name}` } : {}),
    }],
  };
}

async function serviceFor(tasks: CogSeedTaskRecord[], deps: Partial<CogSeedIpcServiceDeps> = {}) {
  const service = createCogSeedIpcService({
    controller: {} as never,
    readTask: (async (uid: string, taskId: string) => tasks.find((item) => item.taskId === taskId) ?? null) as never,
    listTasks: (async () => tasks) as never,
    listSessions: (async () => [session]) as never,
    readSession: (async () => session) as never,
    readEvents: (async () => []) as never,
    readCoordination: (async () => null) as never,
    readWorkflowRun: async () => null,
    readWorkflowContext: async () => null,
    readWorkflowEvents: async () => [],
    ...deps,
  });
  return service;
}

describe('conversation task projection', () => {
  it('derives a missing generic session conversation from unambiguous owned tasks and rejects conflicting scopes', async () => {
    const generic = { ...session, conversationId: undefined };
    const service = await serviceFor([task()], { readSession: async () => generic });
    const result = await service.session(TEST_UID, { sessionId: generic.sessionId });
    expect(result.session?.taskCount).toBe(1);
    expect(result.collaboration?.task.conversationId).toBe('conv-a');
    const mixed = await serviceFor([task(), task({ taskId: 'cogseed-task-foreign', conversationId: 'conv-b' })], { readSession: async () => generic });
    expect(await mixed.session(TEST_UID, { sessionId: generic.sessionId })).toEqual({ session: null, collaboration: null });
  });

  it('recovers legacy native children only through verified parent and persisted coordination membership', async () => {
    const parent = task({ taskId: 'cogseed-task-root' });
    const legacy = task({ taskId: 'cogseed-task-legacy', conversationId: undefined, parentTaskId: parent.taskId, coordinationId: 'cogseed-coord-valid' });
    const coordination = { schemaVersion: 1 as const, ownerId: TEST_UID, coordinationId: legacy.coordinationId!,
      parentTaskId: parent.taskId, parentRuntimeSessionId: parent.runtimeSessionId, childTaskIds: [legacy.taskId],
      status: 'running' as const, maxChildren: 4, maxDepth: 1, createdAt: parent.createdAt, updatedAt: parent.updatedAt };
    const service = await serviceFor([parent, legacy,
      task({ taskId: 'cogseed-task-unlisted', conversationId: undefined, parentTaskId: parent.taskId, coordinationId: legacy.coordinationId }),
      task({ taskId: 'cogseed-task-foreign', conversationId: 'conv-b', parentTaskId: parent.taskId, coordinationId: legacy.coordinationId }),
    ], { readCoordination: async () => coordination });
    const page = await service.conversation(TEST_UID, { conversationId: 'conv-a' });
    expect(page.roots[0].children.map(row => row.taskId)).toEqual([legacy.taskId]);
    expect((await service.session(TEST_UID, { taskId: parent.taskId })).collaboration?.tasks.map(row => row.taskId)).toEqual([parent.taskId, legacy.taskId]);
    expect((await service.session(TEST_UID, { taskId: legacy.taskId })).collaboration?.task.conversationId).toBe('conv-a');
    expect(legacy.conversationId).toBeUndefined();
    for (const patch of [{ ownerId: 'user-b' }, { parentTaskId: 'cogseed-task-missing' }, { parentRuntimeSessionId: 'wrong-runtime' }, { childTaskIds: [] }]) {
      const denied = await serviceFor([parent, legacy], { readCoordination: async () => ({ ...coordination, ...patch }) });
      expect((await denied.conversation(TEST_UID, { conversationId: 'conv-a' })).roots[0].children).toEqual([]);
    }
  });

  it('paginates roots and includes descendants even when a child is the newest task', async () => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-root', updatedAt: '2026-11-23T00:04:00Z' }),
      task({ taskId: 'cogseed-task-child', parentTaskId: 'cogseed-task-root', updatedAt: '2026-11-23T00:09:00Z' }),
      task({ taskId: 'cogseed-task-grandchild', parentTaskId: 'cogseed-task-child' }),
      task({ taskId: 'cogseed-task-older' }),
    ]);
    const page = await service.conversation(TEST_UID, { conversationId: 'conv-a', limit: 1 });
    expect(page.roots.map(row => row.taskId)).toEqual(['cogseed-task-root']);
    expect(page.roots[0].children.map(row => row.taskId)).toEqual(['cogseed-task-child', 'cogseed-task-grandchild']);
    expect(page.tasks.find(row => row.taskId === 'cogseed-task-child')).toMatchObject({ rootTaskId: 'cogseed-task-root', parentTaskId: 'cogseed-task-root' });
    expect(page.nextRootOffset).toBe(1);
    const next = await service.conversation(TEST_UID, { conversationId: 'conv-a', limit: 1, rootOffset: page.nextRootOffset });
    expect(next.roots.map(row => row.taskId)).toEqual(['cogseed-task-older']);
    expect(next.nextRootOffset).toBeUndefined();
  });

  it('does not authorize relationships by trace or cross a user/conversation/archived parent boundary', async () => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-foreign', conversationId: 'conv-b' }),
      task({ taskId: 'cogseed-task-orphan', parentTaskId: 'cogseed-task-foreign' }),
      task({ taskId: 'cogseed-task-root', traceId: 'shared-trace' }),
      task({ taskId: 'cogseed-task-other-user', ownerId: 'user-b', parentTaskId: 'cogseed-task-root' }),
      task({ taskId: 'cogseed-task-other-conv', conversationId: 'conv-b', parentTaskId: 'cogseed-task-root', traceId: 'shared-trace' }),
      task({ taskId: 'cogseed-task-unscoped', conversationId: undefined, parentTaskId: 'cogseed-task-root' }),
      task({ taskId: 'cogseed-task-trace-only', traceId: 'shared-trace' }),
      task({ taskId: 'cogseed-task-hidden', archivedAt: '2026-11-23T00:01:00Z' }),
      task({ taskId: 'cogseed-task-hidden-child', parentTaskId: 'cogseed-task-hidden' }),
    ]);
    const page = await service.conversation(TEST_UID, { conversationId: 'conv-a' });
    expect(page.tasks.map(row => row.taskId).sort()).toEqual([
      'cogseed-task-hidden-child', 'cogseed-task-orphan', 'cogseed-task-root', 'cogseed-task-trace-only',
    ]);
    expect(page.roots.find(row => row.taskId === 'cogseed-task-orphan')).toMatchObject({ parentUnavailable: true, rootTaskId: 'cogseed-task-orphan' });
    expect(page.tasks.find(row => row.taskId === 'cogseed-task-orphan')?.parentTaskId).toBeUndefined();
    expect(page.roots.find(row => row.taskId === 'cogseed-task-root')?.children).toEqual([]);
    const snapshot = (await service.session(TEST_UID, { taskId: 'cogseed-task-root' })).collaboration!;
    expect(snapshot.tasks.map(row => row.taskId)).toEqual(['cogseed-task-root']);
    const orphan = (await service.session(TEST_UID, { taskId: 'cogseed-task-orphan' })).collaboration!;
    expect(orphan.tasks.map(row => row.taskId)).toEqual(['cogseed-task-orphan']);
  });

  it('bounds descendants and handles malformed cycles without losing the root', async () => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-root' }),
      ...Array.from({ length: 130 }, (_, i) => task({ taskId: `cogseed-task-child-${i}`, parentTaskId: 'cogseed-task-root' })),
      task({ taskId: 'cogseed-task-cycle-a', parentTaskId: 'cogseed-task-cycle-b' }),
      task({ taskId: 'cogseed-task-cycle-b', parentTaskId: 'cogseed-task-cycle-a' }),
    ]);
    const page = await service.conversation(TEST_UID, { conversationId: 'conv-a' });
    const root = page.roots.find(row => row.taskId === 'cogseed-task-root')!;
    expect(root.children).toHaveLength(100);
    expect(root.childrenTruncated).toBe(true);
    expect(page.roots.filter(row => row.taskId.startsWith('cogseed-task-cycle'))).toHaveLength(1);
  });

  it('keeps an explicitly selected archived task inspectable without importing an archived parent', async () => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-archived', archivedAt: '2026-11-23T00:01:00Z' }),
      task({ taskId: 'cogseed-task-live', parentTaskId: 'cogseed-task-archived' }),
    ]);
    const archived = (await service.session(TEST_UID, { taskId: 'cogseed-task-archived' })).collaboration!;
    expect(archived.task.taskId).toBe('cogseed-task-archived');
    const live = (await service.session(TEST_UID, { taskId: 'cogseed-task-live' })).collaboration!;
    expect(live.tasks.map(row => row.taskId)).toEqual(['cogseed-task-live']);
  });

  it('does not include a foreign conversation in a reused session summary', async () => {
    const service = await serviceFor([
      task(),
      task({ taskId: 'cogseed-task-foreign', conversationId: 'conv-b', updatedAt: '2026-11-24T00:00:00Z' }),
    ]);
    const detail = await service.session(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(detail.session?.latestTaskId).toBe('cogseed-task-a');
    expect(detail.session?.taskCount).toBe(1);
    expect(detail.collaboration?.tasks.map(row => row.taskId)).toEqual(['cogseed-task-a']);
    expect(await service.session(TEST_UID, { taskId: 'cogseed-task-foreign' })).toEqual({ session: null, collaboration: null });
  });

  it('reads a bounded latest event window through session.read beyond the first 200 events', async () => {
    const events: CogSeedTaskEvent[] = Array.from({ length: 2305 }, (_, i) => ({
      schemaVersion: 1, eventId: `cogseed-event-${i}`, taskId: 'cogseed-task-a', sessionId: session.sessionId,
      sequence: i + 1, type: i === 2304 ? 'tool.finished' : 'progress',
      createdAt: new Date(Date.parse('2026-11-23T00:00:00Z') + i * 1000).toISOString(),
      payload: i === 2304 ? { toolName: 'publish_outputs' } : {},
    }));
    const readEvents = vi.fn(async (_uid: string, _tid: string, after = 0, limit = 200, options: { latest?: boolean } = {}) => {
      const rows = events.filter(row => row.sequence > after);
      return options.latest ? rows.slice(-limit) : rows.slice(0, limit);
    });
    const service = await serviceFor([task()], { readEvents });
    const snapshot = (await service.session(TEST_UID, { taskId: 'cogseed-task-a' })).collaboration!;
    expect(snapshot.lastProgress).toMatchObject({ eventId: 'cogseed-event-2304', toolName: 'publish_outputs' });
    expect(snapshot.timeline.at(-1)?.sequence).toBe(2305);
    expect(snapshot.timeline.length).toBeLessThanOrEqual(500);
    expect(readEvents).toHaveBeenCalledExactlyOnceWith(TEST_UID, 'cogseed-task-a', 0, 500, { latest: true });
    expect(readEvents.mock.calls.every(call => Number(call[3]) <= 500)).toBe(true);
  });

  it.each(['failed', 'not_written'])('does not resurrect an older publication or milestones after a final %s receipt', async (status) => {
    runtime.readSession.mockResolvedValue({ records: [
      publish('req-a', [{ path: '/work/old.md', status: 'added' }]),
      publish('req-resume', [{ path: '/work/final.md', status }]),
    ] });
    const service = await serviceFor([task({
      lastResumeRequestId: 'req-resume', milestones: [milestone('file', 'old.md')],
    })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([]);
    expect(row.publication).toEqual({ status: 'failed', requested: 1, delivered: 0 });
  });

  it('reports partial delivery on a failed task and keeps file publication distinct from result delivery', async () => {
    runtime.readSession.mockResolvedValue({ records: [publish('req-a', [
      { path: '/work/final.md', status: 'added' }, { path: '/work/missing.md', status: 'not_written' },
    ])] });
    const service = await serviceFor([task({ status: 'failed', resultDeliveryState: 'pending-recovery' })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs.map(output => output.name)).toEqual(['final.md']);
    expect(row.publication).toEqual({ status: 'partial', requested: 2, delivered: 1 });
    expect(row.resultDeliveryState).toBe('pending-recovery');
    expect(row.actions.recoverResult).toBe(true);
  });

  it('fails closed on a latest unreadable declaration instead of using previous files', async () => {
    const unreadable = publish('req-a', []);
    unreadable.tool.result.content = '<tool-result persisted but unavailable>';
    runtime.readSession.mockResolvedValue({ records: [
      publish('req-a', [{ path: '/work/old.md', status: 'added' }]), unreadable,
    ] });
    const service = await serviceFor([task({ milestones: [milestone('file', 'old.md')] })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([]);
    expect(row.publication).toEqual({ status: 'unavailable', delivered: 0 });
  });

  it.each(['null', 'reject'])('does not use legacy milestones when a local native record is %s', async (mode) => {
    if (mode === 'reject') runtime.readSession.mockRejectedValue(new Error('unreadable'));
    else runtime.readSession.mockResolvedValue(null);
    const service = await serviceFor([task({ milestones: [milestone('file', 'old.md')] })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([]);
    expect(row.publication).toEqual({ status: 'unavailable', delivered: 0 });
  });

  it('keeps non-native and remote legacy paths independent of an unavailable shared native session', async () => {
    runtime.readSession.mockResolvedValue(null);
    const service = await serviceFor([
      task({ milestones: [milestone('file', 'native.md')] }),
      task({ taskId: 'cogseed-task-cli', executionKind: 'local-cli', milestones: [milestone('file', 'cli.md')] }),
      task({ taskId: 'cogseed-task-remote', deviceId: 'other-device', milestones: [milestone('file', 'remote.md')] }),
      task({ taskId: 'cogseed-task-group', executionKind: 'group-chat', milestones: [milestone('file', 'group.md')] }),
    ]);
    const rows = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    for (const kind of ['cli', 'remote', 'group']) {
      const row = rows.find(row => row.taskId === 'cogseed-task-' + kind)!;
      expect(row.outputs.map(file => file.name)).toEqual([kind + '.md']);
      expect(row.publication).toBeUndefined();
    }
    expect(rows.find(row => row.taskId === 'cogseed-task-a')?.outputs).toEqual([]);
    // A readable shared session must not apply a native declaration to these rows either.
    runtime.readSession.mockResolvedValue({ records: [publish('req-a', [])] });
    const readable = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    for (const kind of ['cli', 'remote', 'group']) {
      expect(readable.find(row => row.taskId === 'cogseed-task-' + kind)?.outputs.map(file => file.name)).toEqual([kind + '.md']);
    }
  });

  it.each(['failed', 'timeout', 'skipped'])('keeps a %s collection receipt separate from a readable version snapshot', async status => {
    const snapshotVersion = 'd'.repeat(64);
    const reason = status === 'skipped' ? 'not_indexable' : 'collection problem';
    runtime.readSession.mockResolvedValue({ records: [publish('req-a', [{ path: '/work/snapshot.md', status, reason, snapshotVersion }])] });
    const [row] = (await (await serviceFor([task()])).conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.status).toBe('completed');
    expect(row.publication).toEqual({ status: 'published', requested: 1, delivered: 1 });
    expect(row.outputs).toEqual([expect.objectContaining({ name: 'snapshot.md', version: snapshotVersion,
      snapshotPath: expect.stringContaining(snapshotVersion), collection: { status, reason } })]);
  });

  it.each(['root', 'child'])('keeps root/child declarations independent when the %s is cleared or fails', async changed => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-root', requestId: 'req-root', milestones: [milestone('file', 'old-root.md')] }),
      task({ taskId: 'cogseed-task-child', requestId: 'req-child', parentTaskId: 'cogseed-task-root', milestones: [milestone('file', 'old-child.md')] }),
    ]);
    const initial = ['root', 'child'].map(kind => publish('req-' + kind, [{ path: '/work/' + kind + '.md', status: 'added' }]));
    for (const latest of [undefined, [], [{ path: '/work/rejected.md', status: 'failed' }]]) {
      runtime.readSession.mockResolvedValue({ records: [...initial, ...(latest ? [publish('req-' + changed, latest)] : [])] });
      const rows = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
      for (const kind of ['root', 'child']) {
        expect(rows.find(row => row.taskId === 'cogseed-task-' + kind)?.outputs.map(file => file.name))
          .toEqual(latest && changed === kind ? [] : [kind + '.md']);
      }
    }
  });

  it('returns only this conversation, newest first, without archived rows', async () => {
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-old', updatedAt: '2026-11-23T00:01:00.000Z' }),
      task({ taskId: 'cogseed-task-new', updatedAt: '2026-11-23T00:05:00.000Z' }),
      task({ taskId: 'cogseed-task-other', conversationId: 'conv-b' }),
      task({ taskId: 'cogseed-task-archived', archivedAt: '2026-11-23T00:06:00.000Z' }),
    ]);

    const projection = await service.conversation(TEST_UID, { conversationId: 'conv-a' });
    expect(projection.conversationId).toBe('conv-a');
    expect(projection.tasks.map((item) => item.taskId)).toEqual(['cogseed-task-new', 'cogseed-task-old']);
  });

  it('projects only host-verified file receipts as deliverables', async () => {
    const service = await serviceFor([
      task({
        milestones: [
          milestone('file', 'release-audit.md', 'v2', 'ev-md'),
          milestone('file', 'release-audit.json', 'v1', 'ev-json'),
          milestone('join', 'ignored.txt'),
        ],
      }),
    ]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([
      expect.objectContaining({ name: 'release-audit.md', version: 'v2', receiptRef: 'ev-md' }),
      expect.objectContaining({ name: 'release-audit.json', version: 'v1', receiptRef: 'ev-json' }),
    ]);
  });

  it('uses the final verified declaration for this task, including local-only files', async () => {
    const original = publish('req-a', [{ path: '/work/draft.md', status: 'added' }]);
    const snapshotVersion = 'c'.repeat(64);
    const final = publish('req-resume', [
      { path: '/work/todos.md', status: 'skipped', reason: 'not_indexable', snapshotVersion },
      { path: '/work/rejected.md', status: 'not_written' },
      { path: '/work/out/previous.md', status: 'added' },
    ]);
    runtime.readSession.mockResolvedValue({ records: [
      original, final, publish('req-other', [{ path: '/work/other.md', status: 'added' }]),
    ] });
    const service = await serviceFor([task({
      lastResumeRequestId: 'req-resume',
      milestones: [milestone('file', 'previous.md'), milestone('file', 'superseded.md')],
    })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([
      expect.objectContaining({
        realPath: path.normalize('/work/todos.md'), name: 'todos.md',
        version: snapshotVersion, snapshotPath: expect.stringContaining(snapshotVersion),
      }),
      expect.objectContaining({ realPath: '/work/out/previous.md', receiptRef: 'ev-previous.md' }),
    ]);
    expect(row.title).toBe('Release audit');
    expect(runtime.readSession).toHaveBeenCalledWith(TEST_UID, session.runtimeSessionId);
  });

  it('honors an explicit empty declaration and ignores an invalid later attempt', async () => {
    const rejected = publish('req-a', [{ path: '/work/existing.md', status: 'outside_roots' }]);
    rejected.tool.result.isError = true;
    runtime.readSession.mockResolvedValue({ records: [
      publish('req-a', [{ path: '/work/draft.md', status: 'added' }]),
      publish('req-a', []), rejected,
    ] });
    const service = await serviceFor([task({ milestones: [milestone('file', 'draft.md')] })]);
    const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    expect(row.outputs).toEqual([]);
  });

  it('projects a publication stored under its Runtime result reference', async () => {
    const inline = publish('req-a', [{ path: '/work/spilled.md', status: 'skipped', reason: 'not_indexable' }]);
    const content = inline.tool.result.content;
    const sourceVersion = createHash('sha256').update(content).digest('hex');
    const ref = `publish_outputs.${sourceVersion}`;
    const directory = cogseedRuntimeSessionToolResultsDir(TEST_UID, session.runtimeSessionId);
    const file = path.join(directory, `${ref}.txt`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, content);
    try {
      runtime.readSession.mockResolvedValue({ records: [{
        ...inline,
        tool: {
          ...inline.tool,
          result: {
            ...inline.tool.result,
            content: '<tool-result persisted>',
            persistedOutput: { ref, sourceVersion },
          },
        },
      }] });
      const service = await serviceFor([task()]);
      const [row] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
      expect(row.outputs.map(output => output.name)).toEqual(['spilled.md']);
      await fs.writeFile(file, content.replace('spilled.md', 'altered.md'));
      const [changed] = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
      expect(changed.outputs).toEqual([]);
    } finally {
      await fs.rm(file, { force: true });
    }
  });

  it('reports the accepting device and flags it as current only on a match', async () => {
    const { getOrCreateDeviceId } = await import('../../../../src/main/util/device_identity');
    const current = getOrCreateDeviceId(TEST_UID);
    const service = await serviceFor([
      task({ taskId: 'cogseed-task-local', deviceId: current }),
      task({ taskId: 'cogseed-task-remote', deviceId: 'other-device' }),
      task({ taskId: 'cogseed-task-legacy' }),
    ]);

    const rows = (await service.conversation(TEST_UID, { conversationId: 'conv-a' })).tasks;
    const byId = new Map(rows.map((row) => [row.taskId, row]));
    expect(byId.get('cogseed-task-local')).toMatchObject({ deviceId: current, deviceIsCurrent: true });
    expect(byId.get('cogseed-task-remote')).toMatchObject({ deviceId: 'other-device', deviceIsCurrent: false });
    // A record written before the field existed must not claim today's machine.
    expect(byId.get('cogseed-task-legacy')?.deviceId).toBeUndefined();
    expect(byId.get('cogseed-task-legacy')?.deviceIsCurrent).toBeUndefined();
  });

  it('rejects a missing or malformed conversation id', async () => {
    const service = await serviceFor([task()]);
    await expect(service.conversation(TEST_UID, {})).rejects.toThrow();
    await expect(service.conversation(TEST_UID, { conversationId: '../escape' })).rejects.toThrow();
  });
});


describe('conversation execution joins (W2)', () => {
  it('projects a validated optional executionId and omits malformed or absent links', async () => {
    const service = await serviceFor([
      task({ executionId: 'cogseed-exec-741d199fd9d2' }),
      task({ taskId: 'cogseed-task-missing' }),
      task({ taskId: 'cogseed-task-bad', executionId: '../private/transcript' }),
      task({ taskId: 'cogseed-task-long', executionId: 'x'.repeat(121) }),
      task({ taskId: 'cogseed-task-foreign', conversationId: 'conv-b', executionId: 'foreign-exec' }),
      task({ taskId: 'cogseed-task-other-owner', ownerId: 'user-b', executionId: 'other-exec' }),
    ]);
    const page = await service.conversation(TEST_UID, { conversationId: 'conv-a' });
    expect(page.tasks.find(row => row.taskId === 'cogseed-task-a')).toHaveProperty('executionId', 'cogseed-exec-741d199fd9d2');
    expect(page.roots.find(row => row.taskId === 'cogseed-task-a')).toHaveProperty('executionId', 'cogseed-exec-741d199fd9d2');
    for (const id of ['missing', 'bad', 'long']) expect(page.tasks.find(row => row.taskId === 'cogseed-task-' + id)).not.toHaveProperty('executionId');
    expect(JSON.stringify(page)).not.toMatch(/foreign-exec|other-exec|private\/transcript|runtimeSessionId/);
  });
});
