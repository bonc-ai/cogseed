// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

// Only collection is synthetic. Task/session stores, host publication scope,
// write provenance, snapshot preservation, persisted receipts and projection
// are the production implementations. No runtime, model or CLI is started.
const { precipitate } = vi.hoisted(() => ({ precipitate: vi.fn() }));
vi.mock('../../../../src/main/features/meeting_kb_precipitate', () => ({ precipitatePublishedOutputs: precipitate }));
import { userRoot } from '../../../../src/main/paths';
import { createCogSeedTask } from '../../../../src/main/features/cogseed_backend/task-store';
import { createCogSeedIpcService } from '../../../../src/main/features/cogseed_backend/ipc-service';
import { runPublishRuntimeOutputs } from '../../../../src/main/features/cogseed_backend/publish-runtime-outputs';
import { createNativeRuntimeSession, appendNativeSessionRecord, readNativeRuntimeSession } from '../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const UID = 'publication-combination-test';
const CID = 'publication-combination-conversation';
afterEach(async () => {
  await drainMainRuntimeForTest();
  precipitate.mockReset();
  await fs.rm(userRoot(UID), { recursive: true, force: true });
});

describe('host publication → conversation projection combination', () => {
  it.each(['root', 'child'] as const)('keeps the other task intact when %s collection fails, clears, or rejects', async changedKind => {
    expect(process.env.COGSEED_SCENARIO).not.toBe('1');
    expect(process.env.COGSEED_WORKSPACE_ROOT).toContain('cogseed-vitest-');
    const workspace = path.join(userRoot(UID), 'local', 'combination-workspaces');
    const root = (await createCogSeedTask(UID, { requestId: 'req-combination-root', task: 'Root writes its own file',
      agentId: 'root-specialist', conversationId: CID, executionKind: 'cogseed-native' })).task;
    const child = (await createCogSeedTask(UID, { requestId: 'req-combination-child', task: 'Child writes its own file',
      agentId: 'child-specialist', conversationId: CID, executionKind: 'cogseed-native', parentTaskId: root.taskId })).task;
    expect(root.runtimeSessionId).not.toBe(child.runtimeSessionId);
    const cases = [root, child].map((task, index) => ({ task, kind: index ? 'child' : 'root',
      dir: path.join(workspace, index ? 'child' : 'root'), content: index ? '# Child output' : '# Root output' }));
    let collectionFailed = false;
    precipitate.mockImplementation(async (_uid, _cid, files: string[]) => files.map(absPath => ({ absPath,
      artifactKind: 'notes', added: collectionFailed ? [] : [path.basename(absPath)], skipped: [],
      failed: collectionFailed ? [{ rel: path.basename(absPath), error: 'synthetic collection failure' }] : [] })));
    const declare = async (item: typeof cases[number], files: string[]) => {
      // Each actor calls with its own durable request/session and writable root.
      const input = { paths: files };
      const result = await runPublishRuntimeOutputs({ userId: UID, requestId: item.task.requestId,
        runtimeSessionId: item.task.runtimeSessionId, workingDir: item.dir, writableRoots: [item.dir], input });
      await appendNativeSessionRecord(UID, item.task.runtimeSessionId, { type: 'turn', role: 'tool',
        request_id: item.task.requestId, content: result.content, created_at: '2026-11-27T10:00:02Z',
        tool: { name: 'publish_outputs', input, result } });
      return result;
    };
    for (const item of cases) {
      await fs.mkdir(item.dir, { recursive: true });
      const file = path.join(item.dir, 'output.md');
      await fs.writeFile(file, item.content);
      await createNativeRuntimeSession(UID, item.task.runtimeSessionId, '2026-11-27T10:00:00Z');
      await appendNativeSessionRecord(UID, item.task.runtimeSessionId, { type: 'turn', role: 'tool',
        request_id: item.task.requestId, content: 'ok', created_at: '2026-11-27T10:00:01Z',
        tool: { name: 'write_file', input: { path: file, content: item.content }, result: { content: 'ok' } } });
      const result = await declare(item, [file]);
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content).results[0]).toMatchObject({ path: file, status: 'added',
        snapshotVersion: createHash('sha256').update(item.content).digest('hex') });
    }
    const service = createCogSeedIpcService({ controller: {} as never });
    const project = () => service.conversation(UID, { conversationId: CID });
    const page = await project();
    expect(page.roots).toHaveLength(1);
    expect(page.roots[0].children.map(row => row.taskId)).toEqual([child.taskId]);
    for (const item of cases) {
      const row = page.tasks.find(row => row.taskId === item.task.taskId)!;
      expect(row.agentId).toBe(item.task.agentId);
      expect(row.outputs).toHaveLength(1);
      expect(row.outputs[0].version).toBe(createHash('sha256').update(item.content).digest('hex'));
      expect(await fs.readFile(row.outputs[0].snapshotPath!, 'utf8')).toBe(item.content);
      const session = await readNativeRuntimeSession(UID, item.task.runtimeSessionId);
      expect(session.records.filter(record => record.type === 'turn' && record.tool?.name === 'publish_outputs')).toHaveLength(1);
    }
    const changed = cases.find(item => item.kind === changedKind)!;
    const untouched = cases.find(item => item !== changed)!;
    const originalOther = page.tasks.find(row => row.taskId === untouched.task.taskId)!;
    const checkOther = (rows: Awaited<ReturnType<typeof project>>['tasks']) => {
      expect(rows.find(row => row.taskId === untouched.task.taskId)).toEqual(originalOther);
      expect(rows.find(row => row.taskId === changed.task.taskId)?.agentId).toBe(changed.task.agentId);
    };
    collectionFailed = true;
    const failed = await declare(changed, [path.join(changed.dir, 'output.md')]);
    expect(JSON.parse(failed.content).results[0].status).toBe('failed');
    const collectionPage = await project(); checkOther(collectionPage.tasks);
    const collected = collectionPage.tasks.find(row => row.taskId === changed.task.taskId)!;
    expect(collected.outputs).toEqual([expect.objectContaining({ version: page.tasks.find(row => row.taskId === changed.task.taskId)!.outputs[0].version,
      collection: { status: 'failed' } })]);
    expect(await fs.readFile(collected.outputs[0].snapshotPath!, 'utf8')).toBe(changed.content);

    await declare(changed, []);
    const cleared = await project(); checkOther(cleared.tasks);
    expect(cleared.tasks.find(row => row.taskId === changed.task.taskId)?.outputs).toEqual([]);
    await fs.rm(path.join(changed.dir, 'output.md'));
    const rejected = await declare(changed, [path.join(changed.dir, 'output.md')]);
    expect(rejected.isError).toBe(true);
    const rejectedPage = await project(); checkOther(rejectedPage.tasks);
    expect(rejectedPage.tasks.find(row => row.taskId === changed.task.taskId)).toMatchObject({ outputs: [],
      publication: { status: 'unavailable', delivered: 0 } });
    expect(precipitate.mock.calls.map(call => call[2])).toEqual([
      [path.join(cases[0].dir, 'output.md')], [path.join(cases[1].dir, 'output.md')], [path.join(changed.dir, 'output.md')],
    ]);
  });
});
