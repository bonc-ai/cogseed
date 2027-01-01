// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

/**
 * `listCogSeedTasks` reads every task file in the directory, so the number of
 * times one Run Center refresh calls it is a direct multiplier on disk cost —
 * and the dashboard watch stream replays that refresh on every task change.
 * A session read used to scan twice: once for itself, then again inside the
 * collaboration snapshot it delegates to.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'cogseed-scan-reuse-user';
let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-scan-reuse-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedTasks(count: number) {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
  const seeded: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const created = await tasks.createCogSeedTask(USER, {
      requestId: `req-scan-reuse-${index}`,
      task: `task ${index}`,
      executionKind: 'cogseed-native',
      agentId: 'agent-reviewer',
    });
    await lifecycle.transitionCogSeedTask(USER, created.task.taskId, 'queued');
    await lifecycle.transitionCogSeedTask(USER, created.task.taskId, 'running');
    seeded.push(created.task.taskId);
  }
  return { tasks, seeded };
}

async function countingService(listTasks: typeof import('../../../../src/main/features/cogseed_backend/task-store').listCogSeedTasks) {
  const ipc = await import('../../../../src/main/features/cogseed_backend/ipc-service');
  const scans: number[] = [];
  const service = ipc.createCogSeedIpcService({
    listTasks: async (userId: string) => {
      const result = await listTasks(userId);
      scans.push(result.length);
      return result;
    },
    isConversationAvailable: async () => true,
    countConversationAgents: async () => 1,
  });
  return { service, scans };
}

describe('task-directory scans per Run Center read', () => {
  it.each(['board', 'diagnostics', 'registry', 'recovery'] as const)(
    'keeps a concurrent purge scoped to the removed task during a %s scan', async view => {
      const { tasks, seeded: [removed, kept] } = await seedTasks(2);
      const { transitionCogSeedTask, archiveCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
      const { cogseedTaskFile } = await import('../../../../src/main/features/cogseed_backend/paths');
      const { createCogSeedIpcService } = await import('../../../../src/main/features/cogseed_backend/ipc-service');
      const { buildCogSeedAgentRegistryProjection } = await import('../../../../src/main/features/cogseed_backend/agent-registry-projection');
      const { default: fsp } = await import('node:fs/promises');
      await transitionCogSeedTask(USER, removed, 'completed');
      await archiveCogSeedTask(USER, removed);
      const service = createCogSeedIpcService();
      const file = cogseedTaskFile(USER, removed);
      const read = fsp.readFile;
      let purged = false;
      // Finish the real purge between readdir and the first open of that entry.
      const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
        if (!purged && args[0] === file) {
          purged = true;
          const result = await tasks.purgeCogSeedArchivedTasks(USER, [removed]);
          expect(result.purgedTaskIds).toEqual([removed]);
        }
        return read(...args);
      }) as typeof fsp.readFile);
      syncBuiltinESMExports();
      try {
        if (view === 'recovery') {
          await expect(tasks.listCogSeedTasks(USER)).rejects.toThrow('disappeared during recovery');
        } else if (view === 'board') {
          const board = await service.board(USER);
          expect(board.tasks.map(task => task.taskId)).toEqual([kept]);
        } else if (view === 'diagnostics') {
          const diagnostics = await service.diagnostics(USER);
          expect(diagnostics.statusCounts).toEqual({ running: 1 });
        } else {
          const projection = await buildCogSeedAgentRegistryProjection(USER, {
            listAgentSummaries: async () => [], detectAll: async () => [], listChannels: async () => [],
            listPeers: () => [], listGateways: () => [], listRemoteNodes: () => ({ nodes: [] }),
          });
          expect(projection.agents).toEqual([]);
        }
        expect(purged).toBe(true);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      fs.writeFileSync(cogseedTaskFile(USER, kept), '{bad json');
      await expect(service.board(USER)).rejects.toThrow('malformed CogSeed task');
    },
  );

  it('reads the task directory once per session projection', async () => {
    const { tasks, seeded } = await seedTasks(4);
    const { service, scans } = await countingService(tasks.listCogSeedTasks);
    const sessionId = (await tasks.readCogSeedTask(USER, seeded[0]))!.sessionId;

    scans.length = 0;
    const projection = await service.sessionProjection(USER, { sessionId });

    expect(projection.session).not.toBeNull();
    expect(projection.collaboration).not.toBeNull();
    expect(scans).toHaveLength(1);
  });

  it('reads it once when the session projection is scoped to a task', async () => {
    const { tasks, seeded } = await seedTasks(4);
    const { service, scans } = await countingService(tasks.listCogSeedTasks);

    scans.length = 0;
    const projection = await service.sessionProjection(USER, { taskId: seeded[1] });

    expect(projection.collaboration).not.toBeNull();
    expect(scans).toHaveLength(1);
  });

  it('reads it once per board projection', async () => {
    const { tasks } = await seedTasks(4);
    const { service, scans } = await countingService(tasks.listCogSeedTasks);

    scans.length = 0;
    await service.boardProjection(USER);

    expect(scans).toHaveLength(1);
  });

  it('still scans for itself when a caller supplies nothing', async () => {
    const { tasks, seeded } = await seedTasks(3);
    const { service, scans } = await countingService(tasks.listCogSeedTasks);

    scans.length = 0;
    await service.collaborationSnapshot(USER, { taskId: seeded[0] });

    expect(scans).toHaveLength(1);
  });

  it('produces the same snapshot whether the task set is handed down or re-read', async () => {
    const { tasks, seeded } = await seedTasks(3);
    const ipc = await import('../../../../src/main/features/cogseed_backend/ipc-service');
    const service = ipc.createCogSeedIpcService({
      isConversationAvailable: async () => true,
      countConversationAgents: async () => 1,
    });
    const sessionId = (await tasks.readCogSeedTask(USER, seeded[0]))!.sessionId;

    const viaSession = (await service.sessionProjection(USER, { sessionId })).collaboration;
    const standalone = await service.collaborationSnapshot(USER, { sessionId });

    expect(viaSession).toEqual(standalone);
  });

  it('reuses the visible set within one projection but never trusts stale rows on a new request', async () => {
    const { tasks, seeded } = await seedTasks(3);
    const ipc = await import('../../../../src/main/features/cogseed_backend/ipc-service');
    const first = await tasks.listCogSeedTasks(USER);
    const taskId = seeded[0];
    // Simulate a visibility change between the session read and a later
    // standalone request. Only the private reader may reuse the first scan.
    const listTasks = vi.fn<typeof tasks.listCogSeedTasks>()
      .mockResolvedValueOnce(first)
      .mockResolvedValue(first.filter(task => task.taskId !== taskId));
    const service = ipc.createCogSeedIpcService({
      listTasks,
      isConversationAvailable: async () => true,
      countConversationAgents: async () => 1,
    });

    const snapshot = await service.sessionProjection(USER, { taskId });
    expect(snapshot.collaboration?.task?.taskId).toBe(taskId);
    expect(listTasks).toHaveBeenCalledTimes(1);
    await expect(service.collaborationSnapshot(USER, { taskId, visibleTasks: first }))
      .rejects.toThrow('collaboration task not found');
    expect(listTasks).toHaveBeenCalledTimes(2);
  });
});
