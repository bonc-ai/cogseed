import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;

const UID = 'global-recycle-user';

async function acquireExclusiveWindowsLock(filePath: string): Promise<ChildProcessWithoutNullStreams> {
  const escapedPath = filePath.replace(/'/g, "''");
  const script = [
    `$stream = [System.IO.File]::Open('${escapedPath}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
    `[Console]::Out.WriteLine('locked')`,
    `[Console]::Out.Flush()`,
    `[Console]::In.ReadLine() | Out-Null`,
    `$stream.Dispose()`,
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out acquiring Windows file lock: ${stderr}`));
    }, 10_000);
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (!stdout.includes('locked')) return;
      clearTimeout(timer);
      resolve();
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (stdout.includes('locked')) return;
      clearTimeout(timer);
      reject(new Error(`Windows file-lock helper exited with ${code}: ${stderr}`));
    });
  });
  return child;
}

async function releaseExclusiveWindowsLock(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 5_000);
  await closed;
  clearTimeout(timer);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-global-recycle-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  if (prevWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('global recycle bin', () => {
  it('refreshes persisted filename placeholders and reads a bounded prefix of large archived conversations', async () => {
    const paths = await import('../../../src/main/paths');
    const recycle = await import('../../../src/main/features/recycle_bin');
    const cases = [
      { id: 'legacy', title: 'legacy.jsonl', body: JSON.stringify({ from: 'user', text: 'Autumn planning' }) + '\n', expected: 'Autumn planning' },
      { id: 'large', title: 'large', body: JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'Large conversation title' }] }) + '\n' + JSON.stringify({ role: 'assistant', content: 'x'.repeat(600_000) }) + '\n', expected: 'Large conversation title' },
      { id: 'named', title: 'Saved original title', body: JSON.stringify({ role: 'user', content: 'Different first message' }) + '\n', expected: 'Saved original title' },
      { id: 'metadata', title: 'metadata.jsonl', body: '{broken json}\n', expected: 'Archived metadata title', metadata: { chat_index_rows: [{ conversation_id: 'metadata', title: 'Archived metadata title' }] } },
    ];
    for (const item of cases) {
      const dir = path.join(paths.userRecycleDir(UID), item.id);
      await fsp.mkdir(path.join(dir, 'files/chats'), { recursive: true });
      await fsp.writeFile(path.join(dir, `files/chats/${item.id}.jsonl`), item.body);
      const rel = `cloud/chats/${item.id}.jsonl`;
      const raw = JSON.stringify({ id: item.id, kind: 'conversation', source: 'app',
        items: [{ path: rel, size: Buffer.byteLength(item.body) }], metadata: item.metadata,
        display_title: item.id === 'legacy' ? 'legacy.jsonl' : undefined,
        display_items: [{ category: 'conversation', id: item.id, path: rel, title: item.title }] });
      await fsp.writeFile(path.join(dir, 'batch.json'), raw);
      const listed = (await recycle.listRecycleBatches(UID)).find((b) => b.id === item.id)!;
      expect(listed.display_items?.[0].title).toBe(item.expected);
      if (item.id === 'legacy') expect(listed.display_title).toBeUndefined();
      expect(await fsp.readFile(path.join(dir, 'batch.json'), 'utf8')).toBe(raw);
      const restored = await recycle.restoreRecycleBatch(UID, item.id);
      expect(restored.failed_paths).toEqual([]);
      expect(await fsp.readFile(path.join(paths.userCloudRoot(UID), `chats/${item.id}.jsonl`), 'utf8')).toBe(item.body);
    }
  });

  it('enriches legacy titles from snapshots without rewriting them or changing restore/delete', async () => {
    const paths = await import('../../../src/main/paths');
    const recycle = await import('../../../src/main/features/recycle_bin');
    const snapshots = new Map<string, string>();
    async function legacy(id: string, rel: string, body?: string, metadata?: object) {
      const dir = path.join(paths.userRecycleDir(UID), id);
      const file = path.join(dir, 'files', rel.slice('cloud/'.length));
      await fsp.mkdir(path.dirname(file), { recursive: true });
      if (body !== undefined) await fsp.writeFile(file, body);
      const raw = JSON.stringify({ id, source: 'app', created_at_ms: 1,
        items: [{ path: rel, size: body?.length || 0 }], metadata });
      await fsp.writeFile(path.join(dir, 'batch.json'), raw);
      snapshots.set(id, raw);
    }
    const rel = 'cloud/chats/legacy-chat.jsonl';
    const body = JSON.stringify({ role: 'user', content: 'Plan the autumn release' }) + '\n';
    await legacy('legacy-chat', rel, body);
    await legacy('metadata-chat', 'cloud/chats/meta-chat.jsonl', undefined,
      { chat_index_rows: [{ conversation_id: 'meta-chat', title: 'Saved conversation title' }] });
    await legacy('task-a', 'cloud/auto_tasks/task-a/config.json', '{"title":"Morning report"}');
    await legacy('task-b', 'cloud/auto_tasks/task-b/config.json', '{"title":"Weekly review"}');
    await legacy('missing-task', 'cloud/auto_tasks/missing/config.json');
    const live = path.join(paths.userCloudRoot(UID), 'auto_tasks/missing/config.json');
    await fsp.mkdir(path.dirname(live), { recursive: true });
    await fsp.writeFile(live, '{"title":"UNRELATED new live content"}');
    await legacy('broken-task', 'cloud/auto_tasks/broken/config.json', '{bad json');
    if (process.platform !== 'win32') {
      await legacy('linked-task', 'cloud/auto_tasks/linked/config.json');
      await fsp.symlink(live, path.join(paths.userRecycleDir(UID), 'linked-task/files/auto_tasks/linked/config.json'));
    }
    const batches = await recycle.listRecycleBatches(UID);
    const title = (id: string) => batches.find((b) => b.id === id)?.display_items?.[0]?.title;
    expect(title('legacy-chat')).toBe('Plan the autumn release');
    expect(title('metadata-chat')).toBe('Saved conversation title');
    expect(title('task-a')).toBe('Morning report');
    expect(title('task-b')).toBe('Weekly review');
    expect(title('missing-task')).toBe('missing');
    expect(title('broken-task')).toBe('broken');
    if (process.platform !== 'win32') expect(title('linked-task')).toBe('linked');
    await recycle.listRecycleBatches(UID);
    for (const [id, raw] of snapshots) {
      expect(await fsp.readFile(path.join(paths.userRecycleDir(UID), id, 'batch.json'), 'utf8')).toBe(raw);
    }
    const restored = await recycle.restoreRecycleBatch(UID, 'legacy-chat');
    expect(restored.restored_paths).toEqual([rel]);
    expect(restored.failed_paths).toEqual([]);
    expect(await fsp.readFile(path.join(paths.userCloudRoot(UID), 'chats/legacy-chat.jsonl'), 'utf8')).toBe(body);
    await recycle.deleteRecycleBatch(UID, 'task-a');
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), 'task-a'))).toBe(false);
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), 'task-b'))).toBe(true);
    expect(await fsp.readFile(live, 'utf8')).toContain('UNRELATED');
  });

  it('archives app-deleted conversations with project membership, attachments, and sessions', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForConversation,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const cid = 'task-a';
    const pid = 'p_project1';
    const relChat = `cloud/chats/${cid}.jsonl`;
    const relAttachment = `cloud/chat_attachments/${cid}/brief.md`;
    const relSession = `cloud/sessions/gconv-${cid}.jsonl`;
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const indexFile = path.join(paths.userCloudRoot(UID), 'chats', '_index.json');
    const projectFile = paths.projectMetaFile(UID, pid);

    for (const relPath of [relChat, relAttachment, relSession]) {
      await fsp.mkdir(path.dirname(abs(relPath)), { recursive: true });
    }
    await fsp.mkdir(path.dirname(indexFile), { recursive: true });
    await fsp.mkdir(path.dirname(projectFile), { recursive: true });
    await fsp.writeFile(abs(relChat), 'task body\n');
    await fsp.writeFile(abs(relAttachment), '# brief\n');
    await fsp.writeFile(abs(relSession), '{"role":"user"}\n');
    await fsp.writeFile(projectFile, JSON.stringify({
      project_id: pid,
      name: 'Project One',
      owner_uid: UID,
      created_at: '2026-05-29T09:00:00.000Z',
      updated_at: '2026-05-29T09:00:00.000Z',
    }, null, 2));
    await fsp.writeFile(indexFile, JSON.stringify([
      {
        conversation_id: cid,
        title: 'Task A',
        kind: 'normal',
        project_id: pid,
        session_id: `gconv-${cid}`,
        created_at: '2026-05-29T10:00:00.000Z',
        updated_at: '2026-05-29T10:00:00.000Z',
      },
    ], null, 2));

    const batch = await createAppRecycleBatchForConversation(UID, cid);
    expect(batch).toEqual(expect.objectContaining({
      source: 'app',
      reason: 'app_delete',
      kind: 'conversation',
    }));
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'conversation',
        title: 'Task A',
        id: cid,
      }),
    ]);
    expect(batch?.items.map((it) => it.path).sort()).toEqual(expect.arrayContaining([
      relChat,
      relAttachment,
      relSession,
    ].sort()));
    expect(batch?.metadata?.chat_index_rows?.[0]).toEqual(expect.objectContaining({
      conversation_id: cid,
      project_id: pid,
      session_id: `gconv-${cid}`,
    }));
    expect(batch?.metadata?.project_rows?.[0]?.name).toBe('Project One');

    await fsp.rm(abs(relChat));
    await fsp.rm(path.dirname(abs(relAttachment)), { recursive: true, force: true });
    await fsp.rm(abs(relSession));
    await fsp.rm(projectFile);
    await fsp.writeFile(indexFile, '[]');

    const restored = await restoreRecycleBatch(UID, batch!.id);

    expect(restored.restored_paths).toEqual(expect.arrayContaining([relChat, relAttachment, relSession]));
    expect(restored.reactivated_paths).toContain(`cloud/projects/${pid}/project.json`);
    expect(await fsp.readFile(abs(relAttachment), 'utf-8')).toBe('# brief\n');
    expect(await fsp.readFile(abs(relSession), 'utf-8')).toBe('{"role":"user"}\n');
    const indexRows = JSON.parse(await fsp.readFile(indexFile, 'utf-8'));
    expect(indexRows[0].project_id).toBe(pid);
    expect(JSON.parse(await fsp.readFile(projectFile, 'utf-8')).name).toBe('Project One');
  });

  it('archives and restores project-contained conversations with attachments and sessions', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForConversation,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const cid = 'task-project-a';
    const pid = 'p_project2';
    const relChat = `cloud/projects/${pid}/chats/${cid}.jsonl`;
    const relAttachment = `cloud/projects/${pid}/chat_attachments/${cid}/brief.md`;
    const relSession = `cloud/projects/${pid}/sessions/gconv-${cid}.jsonl`;
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const indexFile = paths.projectChatIndexFile(UID, pid);
    const projectFile = paths.projectMetaFile(UID, pid);

    for (const relPath of [relChat, relAttachment, relSession]) {
      await fsp.mkdir(path.dirname(abs(relPath)), { recursive: true });
    }
    await fsp.mkdir(path.dirname(indexFile), { recursive: true });
    await fsp.mkdir(path.dirname(projectFile), { recursive: true });
    await fsp.writeFile(abs(relChat), 'project task body\n');
    await fsp.writeFile(abs(relAttachment), '# project brief\n');
    await fsp.writeFile(abs(relSession), '{"role":"user","content":"hi"}\n');
    await fsp.writeFile(projectFile, JSON.stringify({
      project_id: pid,
      name: 'Project Two',
      owner_uid: UID,
      created_at: '2026-07-09T09:00:00.000Z',
      updated_at: '2026-07-09T09:00:00.000Z',
    }, null, 2));
    await fsp.writeFile(indexFile, JSON.stringify([
      {
        conversation_id: cid,
        title: 'Project Task A',
        kind: 'normal',
        project_id: pid,
        session_id: `gconv-${cid}`,
        created_at: '2026-07-09T10:00:00.000Z',
        updated_at: '2026-07-09T10:00:00.000Z',
      },
    ], null, 2));

    const batch = await createAppRecycleBatchForConversation(UID, cid);
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'conversation',
        title: 'Project Task A',
        id: cid,
      }),
    ]);
    expect(batch?.items.map((it) => it.path).sort()).toEqual(expect.arrayContaining([
      relChat,
      relAttachment,
      relSession,
    ].sort()));
    expect(batch?.metadata?.chat_index_rows?.[0]).toEqual(expect.objectContaining({
      conversation_id: cid,
      project_id: pid,
      session_id: `gconv-${cid}`,
    }));

    await fsp.rm(abs(relChat));
    await fsp.rm(path.dirname(abs(relAttachment)), { recursive: true, force: true });
    await fsp.rm(abs(relSession));
    await fsp.rm(projectFile);
    await fsp.writeFile(indexFile, '[]');

    const restored = await restoreRecycleBatch(UID, batch!.id);

    expect(restored.restored_paths).toEqual(expect.arrayContaining([relChat, relAttachment, relSession]));
    expect(restored.reactivated_paths).toContain(`cloud/projects/${pid}/project.json`);
    expect(restored.reactivated_paths).toContain(relChat);
    expect(await fsp.readFile(abs(relAttachment), 'utf-8')).toBe('# project brief\n');
    const indexRows = JSON.parse(await fsp.readFile(indexFile, 'utf-8'));
    expect(indexRows[0]).toEqual(expect.objectContaining({
      conversation_id: cid,
      project_id: pid,
      session_id: `gconv-${cid}`,
    }));
  });

  it('archives app-deleted auto tasks with project metadata and task attachments', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForAutoTask,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const taskId = 'at_1234abcd';
    const pid = 'p_project1';
    const relConfig = `cloud/auto_tasks/${taskId}/config.json`;
    const relAttachment = `cloud/auto_tasks/${taskId}/attachments/input.txt`;
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const projectFile = paths.projectMetaFile(UID, pid);

    await fsp.mkdir(path.dirname(abs(relAttachment)), { recursive: true });
    await fsp.mkdir(path.dirname(projectFile), { recursive: true });
    await fsp.writeFile(abs(relConfig), JSON.stringify({
      id: taskId,
      enabled: true,
      content: 'Run the report',
      project_id: pid,
      schedule: { type: 'daily', hour: 9, minute: 0 },
      created_at: '2026-05-29T10:00:00.000Z',
      updated_at: '2026-05-29T10:00:00.000Z',
      attachments: ['input.txt'],
    }, null, 2));
    await fsp.writeFile(abs(relAttachment), 'input');
    await fsp.writeFile(projectFile, JSON.stringify({
      project_id: pid,
      name: 'Project One',
      owner_uid: UID,
      created_at: '2026-05-29T09:00:00.000Z',
      updated_at: '2026-05-29T09:00:00.000Z',
    }, null, 2));

    const batch = await createAppRecycleBatchForAutoTask(UID, taskId);

    expect(batch).toEqual(expect.objectContaining({
      source: 'app',
      reason: 'app_delete',
      kind: 'auto_task',
    }));
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'auto_task',
        title: 'Run the report',
        id: taskId,
      }),
    ]);
    expect(batch?.items.map((it) => it.path).sort()).toEqual([relAttachment, relConfig].sort());
    expect(batch?.metadata?.project_rows?.[0]?.project_id).toBe(pid);

    await fsp.rm(path.dirname(abs(relConfig)), { recursive: true, force: true });
    await fsp.rm(projectFile);

    const restored = await restoreRecycleBatch(UID, batch!.id);

    expect(restored.restored_paths.sort()).toEqual([relAttachment, relConfig].sort());
    expect(restored.reactivated_paths).toContain(`cloud/projects/${pid}/project.json`);
    expect(JSON.parse(await fsp.readFile(abs(relConfig), 'utf-8')).project_id).toBe(pid);
    expect(await fsp.readFile(abs(relAttachment), 'utf-8')).toBe('input');
    expect(JSON.parse(await fsp.readFile(projectFile, 'utf-8')).name).toBe('Project One');
  });

  it('archives app-deleted agents with a human-readable agent title', async () => {
    const paths = await import('../../../src/main/paths');
    const { createAppRecycleBatchForAgent } = await import('../../../src/main/features/recycle_bin');

    const agentId = 'agent123';
    const relAgent = `cloud/agents/${agentId}/agent.json`;
    const relChat = 'cloud/chats/task1.jsonl';
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const indexFile = path.join(paths.userCloudRoot(UID), 'chats', '_index.json');

    await fsp.mkdir(path.dirname(abs(relAgent)), { recursive: true });
    await fsp.writeFile(abs(relAgent), JSON.stringify({
      agent_id: agentId,
      name: 'Research Partner',
      description: '',
      workflow: 'Help research.',
    }, null, 2));
    await fsp.mkdir(path.dirname(abs(relChat)), { recursive: true });
    await fsp.writeFile(abs(relChat), 'task body\n');
    await fsp.mkdir(path.dirname(indexFile), { recursive: true });
    await fsp.writeFile(indexFile, JSON.stringify([
      {
        conversation_id: 'task1',
        title: 'Task One',
        kind: 'normal',
        agent_id: agentId,
        session_id: 'gconv-task1',
        created_at: '2026-06-01T10:00:00.000Z',
        updated_at: '2026-06-01T10:00:00.000Z',
      },
    ], null, 2));

    const batch = await createAppRecycleBatchForAgent(UID, agentId);

    expect(batch?.items.map((it) => it.path)).not.toContain(relChat);
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'agent',
        title: 'Research Partner',
        id: agentId,
      }),
    ]);
  });

  it('labels cloud-sync recycle batches with deleted object titles, not file counts', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createRecycleBatch,
      listRecycleBatches,
    } = await import('../../../src/main/features/recycle_bin');

    const taskId = 'at_abcdef12';
    const relConfig = `cloud/auto_tasks/${taskId}/config.json`;
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));

    await fsp.mkdir(path.dirname(abs(relConfig)), { recursive: true });
    await fsp.writeFile(abs(relConfig), JSON.stringify({
      id: taskId,
      enabled: true,
      title: 'Daily Sales Digest',
      content: 'Summarize yesterday sales',
      schedule: { type: 'daily', hour: 9, minute: 0 },
      created_at: '2026-05-29T10:00:00.000Z',
      updated_at: '2026-05-29T10:00:00.000Z',
    }, null, 2));

    const batch = await createRecycleBatch(UID, [relConfig]);

    expect(batch?.source).toBe('cloud_sync');
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'auto_task',
        title: 'Daily Sales Digest',
        id: taskId,
      }),
    ]);

    await fsp.rm(abs(relConfig));
    const [listed] = await listRecycleBatches(UID);
    expect(listed.display_items?.[0]).toEqual(expect.objectContaining({
      category: 'auto_task',
      title: 'Daily Sales Digest',
      id: taskId,
    }));
  });

  it('labels project library, skill, and saved app entries with readable titles', async () => {
    const paths = await import('../../../src/main/paths');
    const { createRecycleBatch } = await import('../../../src/main/features/recycle_bin');

    const pid = 'p_library1';
    const relProjectFile = `cloud/projects/${pid}/files/specs/overview.md`;
    const relSkill = 'cloud/skills/skill_alpha/SKILL.md';
    const relSavedApp = 'cloud/saved_apps/app_alpha/__cogseed-meta.json';
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const projectFile = paths.projectMetaFile(UID, pid);

    for (const relPath of [relProjectFile, relSkill, relSavedApp]) {
      await fsp.mkdir(path.dirname(abs(relPath)), { recursive: true });
    }
    await fsp.mkdir(path.dirname(projectFile), { recursive: true });
    await fsp.writeFile(projectFile, JSON.stringify({
      project_id: pid,
      name: 'Knowledge Hub',
      owner_uid: UID,
      created_at: '2026-06-01T09:00:00.000Z',
      updated_at: '2026-06-01T09:00:00.000Z',
    }, null, 2));
    await fsp.writeFile(abs(relProjectFile), '# Overview\n');
    await fsp.writeFile(abs(relSkill), '---\nname: Release Writer\n---\nWrite release notes.');
    await fsp.writeFile(abs(relSavedApp), JSON.stringify({
      id: 'app_alpha',
      title: 'Ops Dashboard',
    }, null, 2));

    const batch = await createRecycleBatch(UID, [relProjectFile, relSkill, relSavedApp]);

    expect(batch?.display_items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: 'space_file',
        title: 'specs/overview.md',
        detail: 'Knowledge Hub',
        path: relProjectFile,
      }),
      expect.objectContaining({
        category: 'skill',
        title: 'Release Writer',
        id: 'skill_alpha',
      }),
      expect.objectContaining({
        category: 'saved_app',
        title: 'Ops Dashboard',
        id: 'app_alpha',
      }),
    ]));
  });

  it('migrates legacy sync recycle batches into the global recycle bin', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      listRecycleBatches,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const batchId = '2026-05-29T12-00-00-000Z-legacy1';
    const relPath = 'cloud/memory/MEMORY.md';
    const legacyDir = path.join(paths.userSyncRecycleDir(UID), batchId);
    const legacyFile = path.join(legacyDir, 'files', 'memory', 'MEMORY.md');
    const restoredFile = path.join(paths.userCloudRoot(UID), 'memory', 'MEMORY.md');
    await fsp.mkdir(path.dirname(legacyFile), { recursive: true });
    await fsp.writeFile(legacyFile, 'legacy memory');
    await fsp.writeFile(path.join(legacyDir, 'batch.json'), JSON.stringify({
      id: batchId,
      source: 'app',
      reason: 'app_delete',
      kind: 'other',
      created_at_ms: Date.UTC(2026, 4, 29, 12, 0, 0),
      expires_at_ms: Date.UTC(2026, 4, 30, 12, 0, 0),
      items: [{ path: relPath, size: '13' }],
      total_bytes: 13,
      paths_preview: [relPath],
    }, null, 2));

    const [batch] = await listRecycleBatches(UID);

    expect(batch).toEqual(expect.objectContaining({
      id: batchId,
      source: 'cloud_sync',
      reason: 'remote_tombstone',
    }));
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), batchId))).toBe(true);

    const restored = await restoreRecycleBatch(UID, batchId);

    expect(restored.restored_paths).toEqual([relPath]);
    expect(await fsp.readFile(restoredFile, 'utf-8')).toBe('legacy memory');
  });

  it('rejects unsafe recycle paths without echoing the raw payload', async () => {
    const {
      assertSafeCloudRelPath,
      createAppRecycleBatch,
      createRecycleBatch,
      listRecycleBatches,
    } = await import('../../../src/main/features/recycle_bin');

    const unsafePath = 'cloud/chats/../private-secret.jsonl';

    expect(() => assertSafeCloudRelPath(unsafePath)).toThrow('unsafe recycle path');
    try {
      assertSafeCloudRelPath(unsafePath);
    } catch (err) {
      expect((err as Error).message).not.toContain('private-secret');
    }
    await expect(createRecycleBatch(UID, [unsafePath])).resolves.toBeNull();
    await expect(createAppRecycleBatch(UID, [unsafePath], { kind: 'other' })).resolves.toBeNull();
    expect(await listRecycleBatches(UID)).toEqual([]);
  });

  it('restores a project delete cascade while showing only the project in the recycle bin', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForProject,
      listRecycleBatches,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    // 项目壳已废弃（T4.5），但回收站仍须能归档/恢复遗留项目布局数据。
    // 手工构造 `cloud/projects/<pid>/` 布局：project.json + 会话 + auto_task。
    const pid = 'p_recycle1';
    const cid = 'launch-checklist';
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const relsToWrite = [
      `cloud/projects/${pid}/project.json`,
      `cloud/projects/${pid}/chats/${cid}.jsonl`,
      `cloud/projects/${pid}/chats/_index.json`,
      `cloud/projects/${pid}/auto_tasks/at_c0ffee12/config.json`,
      `cloud/projects/${pid}/auto_tasks/at_c0ffee12/attachments/brief.txt`,
    ];
    for (const rel of relsToWrite) {
      await fsp.mkdir(path.dirname(abs(rel)), { recursive: true });
    }
    await fsp.writeFile(abs(`cloud/projects/${pid}/project.json`), JSON.stringify({
      project_id: pid,
      name: 'Client Launch',
      owner_uid: UID,
      created_at: '2026-05-29T09:00:00.000Z',
      updated_at: '2026-05-29T09:00:00.000Z',
    }, null, 2));
    await fsp.writeFile(abs(`cloud/projects/${pid}/chats/${cid}.jsonl`), '{"role":"user","content":"launch checklist"}\n');
    await fsp.writeFile(abs(`cloud/projects/${pid}/chats/_index.json`), JSON.stringify([
      {
        conversation_id: cid,
        title: 'Launch checklist',
        kind: 'normal',
        project_id: pid,
        session_id: `gconv-${cid}`,
        created_at: '2026-05-29T10:00:00.000Z',
        updated_at: '2026-05-29T10:00:00.000Z',
      },
    ], null, 2));
    await fsp.writeFile(abs(`cloud/projects/${pid}/auto_tasks/at_c0ffee12/config.json`), JSON.stringify({
      id: 'at_c0ffee12',
      title: 'Weekly launch report',
      project_id: pid,
    }, null, 2));
    await fsp.writeFile(abs(`cloud/projects/${pid}/auto_tasks/at_c0ffee12/attachments/brief.txt`), 'brief');

    const batch = await createAppRecycleBatchForProject(UID, pid);
    expect(batch?.display_items).toEqual([
      expect.objectContaining({
        category: 'project',
        title: 'Client Launch',
        id: pid,
      }),
    ]);
    const batchFile = path.join(paths.userRecycleDir(UID), batch!.id, 'batch.json');
    const legacyBatch = JSON.parse(await fsp.readFile(batchFile, 'utf-8'));
    legacyBatch.display_items.push({
      category: 'auto_task',
      title: 'Weekly launch report',
      id: 'at_c0ffee12',
    });
    await fsp.writeFile(batchFile, JSON.stringify(legacyBatch, null, 2));
    const [listedProjectBatch] = await listRecycleBatches(UID);
    expect(listedProjectBatch.display_items).toEqual([
      expect.objectContaining({
        category: 'project',
        title: 'Client Launch',
        id: pid,
      }),
    ]);

    // 模拟级联删除（项目壳删除逻辑已随 projects.ts 移除）：移除全部项目文件。
    for (const rel of relsToWrite) {
      await fsp.rm(abs(rel), { force: true });
    }
    expect(fs.existsSync(abs(`cloud/projects/${pid}/project.json`))).toBe(false);

    const restored = await restoreRecycleBatch(UID, batch!.id);
    expect(restored.failed_paths).toEqual([]);
    expect(restored.restored_paths).toEqual(expect.arrayContaining([
      `cloud/projects/${pid}/project.json`,
      `cloud/projects/${pid}/chats/${cid}.jsonl`,
      `cloud/projects/${pid}/auto_tasks/at_c0ffee12/config.json`,
      `cloud/projects/${pid}/auto_tasks/at_c0ffee12/attachments/brief.txt`,
    ]));
    // #113 起：恢复成功（无失败、有进展）→ 批次被消费删除，回收站不再残留。
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), batch!.id))).toBe(false);
    expect(await listRecycleBatches(UID)).toEqual([]);

    expect(JSON.parse(await fsp.readFile(abs(`cloud/projects/${pid}/project.json`), 'utf-8')).name).toBe('Client Launch');
    expect(JSON.parse(await fsp.readFile(abs(`cloud/projects/${pid}/chats/_index.json`), 'utf-8'))[0]).toEqual(expect.objectContaining({
      conversation_id: cid,
      project_id: pid,
    }));
    const attachmentPath = path.join(
      paths.userCloudRoot(UID),
      'projects',
      pid,
      'auto_tasks',
      'at_c0ffee12',
      'attachments',
      'brief.txt',
    );
    expect(await fsp.readFile(attachmentPath, 'utf-8')).toBe('brief');
  });

  it('fails a project recycle snapshot if any cascade file cannot be archived', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForProject,
      listRecycleBatches,
    } = await import('../../../src/main/features/recycle_bin');

    const pid = 'p_recycle2';
    const abs = (relPath: string) => path.join(paths.userCloudRoot(UID), ...relPath.slice('cloud/'.length).split('/'));
    const projectMetaRel = `cloud/projects/${pid}/project.json`;
    await fsp.mkdir(path.dirname(abs(projectMetaRel)), { recursive: true });
    await fsp.writeFile(abs(projectMetaRel), JSON.stringify({
      project_id: pid,
      name: 'Do Not Lose Files',
      owner_uid: UID,
      created_at: '2026-05-29T09:00:00.000Z',
      updated_at: '2026-05-29T09:00:00.000Z',
    }, null, 2));
    const protectedFile = path.join(paths.projectFilesDir(UID, pid), 'locked.txt');
    await fsp.mkdir(path.dirname(protectedFile), { recursive: true });
    await fsp.writeFile(protectedFile, 'must stay recoverable');
    const lockChild = process.platform === 'win32'
      ? await acquireExclusiveWindowsLock(protectedFile)
      : null;
    if (!lockChild) await fsp.chmod(protectedFile, 0o000);

    try {
      await expect(createAppRecycleBatchForProject(UID, pid)).rejects.toMatchObject({
        code: 'recycle_archive_failed',
      });
      expect(await listRecycleBatches(UID)).toEqual([]);
      expect(JSON.parse(await fsp.readFile(abs(projectMetaRel), 'utf-8')).name).toBe('Do Not Lose Files');
      // 受保护文件不可读（chmod 000），但必须原样保留未被回收。
      expect(fs.existsSync(protectedFile)).toBe(true);
    } finally {
      if (lockChild) await releaseExclusiveWindowsLock(lockChild);
      else await fsp.chmod(protectedFile, 0o600).catch(() => {});
    }
  });

  it('archives and restores an empty knowledge-base directory', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForCloudEntry,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const rel = 'cloud/contexts/empty-library';
    await fsp.mkdir(path.join(paths.userCloudRoot(UID), 'contexts', 'empty-library'), { recursive: true });

    const batch = await createAppRecycleBatchForCloudEntry(UID, rel, 'context', { targetPath: rel });
    expect(batch?.display_title).toBe('知识库 · empty-library');
    expect(batch?.display_summary).toContain('个人知识库');
    expect(batch?.items).toEqual([{ path: rel, size: 0, type: 'directory' }]);
    expect(batch?.display_items?.[0]).toEqual(expect.objectContaining({
      category: 'context',
      title: 'empty-library',
      path: rel,
    }));

    await fsp.rm(path.join(paths.userCloudRoot(UID), 'contexts', 'empty-library'), { recursive: true });
    const restored = await restoreRecycleBatch(UID, batch!.id);
    expect(restored.failed_paths).toEqual([]);
    expect(restored.restored_paths).toEqual([rel]);
    expect(fs.statSync(path.join(paths.userCloudRoot(UID), 'contexts', 'empty-library')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), batch!.id))).toBe(false);
  });

  it('archives and restores a workspace knowledge base including its empty areas', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatchForWorkspace,
      restoreRecycleBatch,
    } = await import('../../../src/main/features/recycle_bin');

    const sid = 'sp_recycle1';
    const metaRel = `cloud/spaces/${sid}.json`;
    const contentDir = paths.spaceContentDir(UID, sid);
    const docRel = path.join(contentDir, 'contexts', 'brief.md');
    const emptyRel = path.join(contentDir, 'contexts', 'empty');
    await fsp.mkdir(path.dirname(docRel), { recursive: true });
    await fsp.mkdir(emptyRel, { recursive: true });
    await fsp.writeFile(path.join(contentDir, paths.SPACE_DIR_MARKER), `${sid}\n`);
    await fsp.writeFile(docRel, 'workspace brief');
    await fsp.writeFile(paths.spaceMetaFile(UID, sid), JSON.stringify({
      space_id: sid,
      name: 'Recoverable Space',
      secondary_template_ids: [],
      extra_skills: [],
      extra_agents: [],
    }));

    const batch = await createAppRecycleBatchForWorkspace(UID, sid, 'Recoverable Space');
    expect(batch?.display_title).toBe('知识库 · Recoverable Space');
    expect(batch?.display_summary).toContain('工作空间知识库');
    expect(batch).toEqual(expect.objectContaining({ kind: 'workspace', label: 'Recoverable Space' }));
    expect(batch?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: metaRel, type: 'file' }),
      expect.objectContaining({ path: `cloud/spaces/${sid}/.space-id`, type: 'file' }),
      expect.objectContaining({ path: expect.stringContaining('contexts/brief.md'), type: 'file' }),
      expect.objectContaining({ path: expect.stringContaining('contexts/empty'), type: 'directory' }),
    ]));

    await fsp.rm(paths.spaceMetaFile(UID, sid), { force: true });
    await fsp.rm(contentDir, { recursive: true, force: true });
    const restored = await restoreRecycleBatch(UID, batch!.id);
    expect(restored.failed_paths).toEqual([]);
    expect(JSON.parse(await fsp.readFile(paths.spaceMetaFile(UID, sid), 'utf-8')).name).toBe('Recoverable Space');
    expect(fs.readFileSync(path.join(contentDir, paths.SPACE_DIR_MARKER), 'utf8')).toBe(`${sid}\n`);
    expect(await fsp.readFile(path.join(contentDir, 'contexts', 'brief.md'), 'utf-8')).toBe('workspace brief');
    expect(fs.statSync(path.join(contentDir, 'contexts', 'empty')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(paths.userRecycleDir(UID), batch!.id))).toBe(false);
  });

  it('labels deleted knowledge-base folders and files with their owning library', async () => {
    const paths = await import('../../../src/main/paths');
    const {
      createAppRecycleBatch,
      createAppRecycleBatchForWorkspace,
    } = await import('../../../src/main/features/recycle_bin');

    const personalRel = 'cloud/contexts/personal-library/notes/brief.md';
    await fsp.mkdir(path.dirname(path.join(paths.userCloudRoot(UID), ...personalRel.slice('cloud/'.length).split('/'))), { recursive: true });
    await fsp.writeFile(path.join(paths.userCloudRoot(UID), ...personalRel.slice('cloud/'.length).split('/')), 'personal brief');
    const personalBatch = await createAppRecycleBatch(UID, [personalRel], {
      kind: 'context', targetPath: personalRel,
    });
    expect(personalBatch?.display_title).toBe('文件 · personal-library/notes/brief.md');
    expect(personalBatch?.display_summary).toContain('Markdown 文件');

    const sid = 'sp_display1';
    const contentDir = paths.spaceContentDir(UID, sid);
    const sharedRel = `cloud/spaces/${path.basename(contentDir)}/contexts/notes/brief.md`;
    await fsp.mkdir(path.dirname(path.join(paths.userCloudRoot(UID), ...sharedRel.slice('cloud/'.length).split('/'))), { recursive: true });
    await fsp.writeFile(path.join(paths.userCloudRoot(UID), ...sharedRel.slice('cloud/'.length).split('/')), 'shared brief');
    await fsp.writeFile(paths.spaceMetaFile(UID, sid), JSON.stringify({
      space_id: sid, name: 'Shared Space', secondary_template_ids: [], extra_skills: [], extra_agents: [],
    }));
    const sharedBatch = await createAppRecycleBatch(UID, [sharedRel], {
      kind: 'space_file', targetPath: sharedRel, targetSpaceId: sid, label: 'Shared Space',
    });
    expect(sharedBatch?.display_title).toBe('文件 · Shared Space / notes/brief.md');
    expect(sharedBatch?.display_summary).toBe('工作空间知识库 · Markdown 文件 · 12 B');
  });

});
