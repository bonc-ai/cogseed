import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

/** Observe both index queues without embedding synthetic test files. */
const kbEnqueueCalls: Array<{ userId: string; relPath: string; op: string }> = [];
vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: (userId: string, relPath: string, op = 'upsert') => {
    kbEnqueueCalls.push({ userId, relPath, op });
  },
  drain: async () => {},
  kbEvents: { on: () => {}, off: () => {}, emit: () => {} },
}));
const spaceEnqueue = vi.fn();
vi.mock('../../../src/main/features/project_library_indexer', () => ({
  enqueue: (...args: unknown[]) => spaceEnqueue(...args),
  drain: async () => {},
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'auto-archive-u1';

/** 加载被测模块（resetModules 后，保证 mock 生效且用户已激活）。 */
async function loadMod() {
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  return import('../../../src/main/features/kb_task_auto_archive');
}

function ctxRoot(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'contexts');
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kb-auto-archive-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  kbEnqueueCalls.length = 0;
  spaceEnqueue.mockReset();
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await drainMainRuntimeForTest();
  if (prevWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('slugForConversation', () => {
  it('sanitises a conversation title to a safe slug', async () => {
    const mod = await loadMod();
    expect(mod.slugForConversation('我的 调研/方案:C03', 'cid-123')).toBe('我的-调研-方案-C03');
  });

  it('falls back to task-<cid> when title is empty', async () => {
    const mod = await loadMod();
    const slug = mod.slugForConversation('  ', 'cid-9');
    expect(slug.startsWith('task-')).toBe(true);
    expect(slug).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('never yields a dot-leading or traversal segment', async () => {
    const mod = await loadMod();
    const slug = mod.slugForConversation('..hidden', 'c');
    expect(slug.startsWith('.')).toBe(false);
    expect(slug).not.toContain('..');
  });
});

describe('collectProducedSources', () => {
  it('collects only existing, indexable, non-hidden produced files', async () => {
    const mod = await loadMod();
    const keep = path.join(tmpDir, 'ws', 'report.md');
    const img = path.join(tmpDir, 'ws', 'cover.png');
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.writeFileSync(keep, '# hi');
    fs.writeFileSync(img, 'fake');
    const messages = [
      { id: 'm1', ts: 'x', from: 'commander', produced: [keep] },
      // mp4 is not indexable → dropped
      { id: 'm2', ts: 'x', from: 'commander', produced: [path.join(tmpDir, 'ws', 'clip.mp4')] },
      // missing file → dropped
      { id: 'm3', ts: 'x', from: 'commander', produced: [path.join(tmpDir, 'ws', 'nope.md')] },
      // dot file → dropped
      { id: 'm4', ts: 'x', from: 'commander', produced: [path.join(tmpDir, 'ws', '.secret.md')] },
      { id: 'm5', ts: 'x', from: 'commander', produced: [img] },
    ] as any[];
    const out = mod.collectProducedSources(messages);
    expect(out.map((s) => s.name).sort()).toEqual(['cover.png', 'report.md']);
  });

  it('dedupes repeated produced paths', async () => {
    const mod = await loadMod();
    const f = path.join(tmpDir, 'ws', 'a.md');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    const messages = [
      { id: 'm1', produced: [f] },
      { id: 'm2', produced: [f] },
    ] as any[];
    expect(mod.collectProducedSources(messages)).toHaveLength(1);
  });
});

describe('archiveSourcesToLibrary (personal scope)', () => {
  it('copies sources into contexts/from-tasks/<slug> and skips on rerun', async () => {
    const mod = await loadMod();
    const chats = await import('../../../src/main/features/chats');
    const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '绘画 demo' });

    const srcDir = path.join(tmpDir, 'ws');
    const fileA = path.join(srcDir, 'result.md');
    const fileB = path.join(srcDir, 'painting.png');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(fileA, '# 绘画说明');
    fs.writeFileSync(fileB, 'pngbytes');

    const first = await mod.archiveSourcesToLibrary(TEST_UID, cid, '绘画-demo', [
      { absPath: fileA, name: 'result.md', source: 'produced' },
      { absPath: fileB, name: 'painting.png', source: 'produced' },
    ]);
    expect(first.failed).toEqual([]);
    expect(first.dir).toBe('from-tasks/绘画-demo');
    expect(first.archived).toEqual(expect.arrayContaining([
      'from-tasks/绘画-demo/result.md',
      'from-tasks/绘画-demo/painting.png',
    ]));
    expect(fs.existsSync(path.join(ctxRoot(), 'from-tasks/绘画-demo/result.md'))).toBe(true);
    // enqueue fired for copied files
    expect(kbEnqueueCalls.some((c) => c.relPath === 'from-tasks/绘画-demo/result.md')).toBe(true);

    // Second run: same target exists → skipped (idempotent), no second copy.
    const second = await mod.archiveSourcesToLibrary(TEST_UID, cid, '绘画-demo', [
      { absPath: fileA, name: 'result.md', source: 'produced' },
    ]);
    expect(second.skipped).toEqual(['from-tasks/绘画-demo/result.md']);
  });
});

describe('startTaskAutoArchiveOrchestrator', () => {
  it('archives only completed events and dedupes by uid:runId', async () => {
    const mod = await loadMod();
    let listener: ((e: any) => void) | undefined;
    const subscribe = vi.fn((fn: any) => {
      listener = fn;
      return () => {};
    });
    const archive = vi.fn(async () => ({ dir: 'from-tasks/x', archived: ['a.md'], skipped: [], failed: [] }));
    const stop = mod.startTaskAutoArchiveOrchestrator({ subscribe, archive });

    const event = (status: string) => ({
      run_id: 'run-1',
      user_id: 'user-a',
      conversation_id: 'conv-1',
      status,
    });
    listener?.(event('failed')); // ignored
    listener?.(event('completed'));
    listener?.(event('completed')); // deduped
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive.mock.calls[0][0]).toMatchObject({ userId: 'user-a', conversationId: 'conv-1', runId: 'run-1', status: 'completed' });

    stop();
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});

async function makeSpace() {
  const spaces = await import('../../../src/main/features/spaces');
  const result = await spaces.createSpace(TEST_UID, { name: '费用复核' });
  if (!result.ok) throw new Error('test space creation failed');
  return result.space.space_id;
}

function fixture(filename: string, bytes: string | Buffer, name = filename) {
  const absPath = path.join(tmpDir, filename);
  fs.writeFileSync(absPath, bytes);
  return { absPath, name, source: 'produced' as const };
}

describe.each(['personal', 'space'])('versioned %s archives', (scope) => {
  it('serializes concurrent distinct and identical bytes, reuses any version across restart and gaps', async () => {
    let mod = await loadMod();
    const chats = await import('../../../src/main/features/chats');
    const paths = await import('../../../src/main/paths');
    const spaceId = scope === 'space' ? await makeSpace() : undefined;
    const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '报销', spaceId });
    const root = spaceId ? paths.spaceFilesDir(TEST_UID, spaceId) : ctxRoot();
    const dir = path.join(root, 'from-tasks', 'claims');
    const inputs = [1, 2, 3].map(id => {
      const bytes = Buffer.alloc(65537, 0xff);
      bytes[bytes.length - 1] = id;
      return fixture(id + '.xlsx', bytes, '报销表.xlsx');
    });
    const save = (index: number) => mod.archiveSourcesToLibrary(TEST_UID, cid, 'claims', [inputs[index]]);
    const first = await Promise.all([save(0), save(0)]);
    expect(first.flatMap(r => r.archived)).toEqual(['from-tasks/claims/报销表.xlsx']);
    expect(first.flatMap(r => r.skipped)).toEqual(['from-tasks/claims/报销表.xlsx']);
    const batch = await Promise.all([save(1), save(2), save(1)]);
    expect(batch.flatMap(r => r.failed)).toEqual([]);
    expect(batch.flatMap(r => r.archived).sort()).toEqual([
      'from-tasks/claims/报销表_v002.xlsx', 'from-tasks/claims/报销表_v003.xlsx',
    ]);
    expect(batch.flatMap(r => r.skipped)).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, '报销表.xlsx'))).toEqual(fs.readFileSync(inputs[0].absPath));
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(3);
    for (const input of inputs) {
      expect(files.some(name => fs.readFileSync(path.join(dir, name)).equals(fs.readFileSync(input.absPath)))).toBe(true);
    }
    await drainMainRuntimeForTest(TEST_UID);
    vi.resetModules();
    mod = await loadMod();
    for (const i of [2, 0, 1]) expect((await save(i)).skipped).toHaveLength(1);
    fs.unlinkSync(path.join(dir, '报销表_v002.xlsx'));
    const third = fs.readFileSync(path.join(dir, '报销表_v003.xlsx')).at(-1)! - 1;
    expect((await save(third)).skipped).toEqual(['from-tasks/claims/报销表_v003.xlsx']);
    if (spaceId) {
      expect(spaceEnqueue).toHaveBeenCalledTimes(3);
      expect(spaceEnqueue).toHaveBeenCalledWith(TEST_UID, spaceId, 'from-tasks/claims/报销表_v003.xlsx', 'upsert');
    } else {
      expect(kbEnqueueCalls.map(call => call.userId)).toEqual([TEST_UID, TEST_UID, TEST_UID]);
    }
  });

  it('refuses unsafe targets and a revoked account even when activation returns to the same user', async () => {
    const mod = await loadMod();
    const users = await import('../../../src/main/features/users');
    const chats = await import('../../../src/main/features/chats');
    const paths = await import('../../../src/main/paths');
    const spaceId = scope === 'space' ? await makeSpace() : undefined;
    const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '报销', spaceId });
    const source = fixture('switch.csv', '568');
    const save = (name = source.name) => mod.archiveSourcesToLibrary(TEST_UID, cid, 'claims', [{ ...source, name }]);
    expect((await save('../escape.csv')).failed).toHaveLength(1);
    const pending = save();
    users.activateUser('test-other');
    users.activateUser(TEST_UID);
    expect((await pending).failed.length).toBeGreaterThan(0);
    users.activateUser('test-other');
    expect((await save()).failed.length).toBeGreaterThan(0);
    const root = spaceId ? paths.spaceFilesDir(TEST_UID, spaceId) : ctxRoot();
    expect(fs.existsSync(path.join(root, 'from-tasks'))).toBe(false);
    expect(fs.existsSync(path.join(paths.userContextsDir('test-other'), 'from-tasks'))).toBe(false);
  });
});

it('blocks missing or unreadable ownership before any personal write', async () => {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const layout = await import('../../../src/main/util/project-layout');
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '报销' });
  const source = fixture('missing.csv', '568');
  const save = (id: string) => mod.archiveSourcesToLibrary(TEST_UID, id, 'claims', [source]);
  expect((await save('missing')).failed).toHaveLength(1);
  fs.writeFileSync(layout.conversationLayout(TEST_UID, cid).indexFile, '{truncated');
  expect((await save(cid)).failed).toHaveLength(1);
  expect(fs.existsSync(path.join(ctxRoot(), 'from-tasks'))).toBe(false);
});

it('archives only this run and its referenced attachment, refusing stale or missing host space facts', async () => {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const paths = await import('../../../src/main/paths');
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const sid = await makeSpace();
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '报销', spaceId: sid });
  const file = conversationMessageFile(TEST_UID, cid);
  const root = paths.spaceWorkspaceDir(TEST_UID, sid);
  const attachments = paths.chatAttachmentDir(TEST_UID, cid);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(attachments, { recursive: true });
  for (const name of ['a.csv', 'old.csv']) fs.writeFileSync(path.join(root, name), name);
  for (const name of ['ref.csv', 'unsent.csv']) fs.writeFileSync(path.join(attachments, name), name);
  const reply = { id: 'result', run_id: 'r', from: 'commander', turn_end: true, produced: [path.join(root, 'a.csv')] };
  const scope = { version: 1, workspace_id: sid, assistant_id: 'commander' };
  const save = (source_scope?: typeof scope) => {
    fs.writeFileSync(file, [
      { ...reply, id: 'old', run_id: 'previous', source_scope: { ...scope, workspace_id: null }, produced: [path.join(root, 'old.csv')] },
      { id: 'anchor', from: 'user', attachments: ['ref.csv'] },
      { ...reply, source_scope },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    return mod.archiveTaskConversationArtifacts({
      userId: TEST_UID, conversationId: cid, runId: 'r', anchorMessageId: 'anchor', status: 'completed',
    });
  };
  expect((await save())?.failed).toHaveLength(1);
  expect((await save({ ...scope, workspace_id: null }))?.failed).toHaveLength(1);
  fs.unlinkSync(path.join(root, 'a.csv'));
  expect(await save(scope)).toMatchObject({ archived: [], failed: [{ error: 'archive_source_unavailable' }] });
  fs.writeFileSync(path.join(root, 'a.csv'), 'a.csv');
  const result = await save(scope);
  expect(result?.failed).toEqual([]);
  expect(result?.archived.sort()).toEqual(['from-tasks/报销/a.csv', 'from-tasks/报销/ref.csv']);
  await chats.setConversationSpace(TEST_UID, cid, null);
  expect((await save(scope))?.failed).toHaveLength(1);
  expect(fs.existsSync(path.join(ctxRoot(), 'from-tasks'))).toBe(false);
});

it('does not repeat a write when the terminal receipt was lost', async () => {
  const mod = await loadMod();
  const archive = vi.fn().mockRejectedValue(new Error('lost after publish'));
  let listener: (event: any) => void;
  const stop = mod.startTaskAutoArchiveOrchestrator({ archive, subscribe(fn) { listener = fn; return () => {}; } });
  const event = { user_id: TEST_UID, conversation_id: 'cid', run_id: 'r', status: 'completed' };
  listener!(event);
  await new Promise(resolve => setTimeout(resolve, 10));
  listener!(event);
  expect(archive).toHaveBeenCalledTimes(1);
  stop();
});

it('stops a batch when the conversation moves after admission, without redirecting or retrying', async () => {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const contexts = await import('../../../src/main/features/contexts');
  const paths = await import('../../../src/main/paths');
  const sid = await makeSpace();
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '移入空间' });
  const write = contexts.archiveContextFileForUser;
  const intercepted = vi.spyOn(contexts, 'archiveContextFileForUser').mockImplementationOnce(async (...args) => {
    await chats.setConversationSpace(TEST_UID, cid, sid);
    return write(...args);
  });
  const result = await mod.archiveSourcesToLibrary(TEST_UID, cid, 'claims', [
    fixture('a.csv', '500'), fixture('b.csv', '568'),
  ]);
  expect(result.archived).toEqual([]);
  expect(result.failed).toContainEqual(expect.objectContaining({ error: 'archive_scope_changed' }));
  expect(intercepted).toHaveBeenCalledTimes(1);
  for (const root of [ctxRoot(), paths.spaceFilesDir(TEST_UID, sid)]) {
    expect(fs.existsSync(path.join(root, 'from-tasks'))).toBe(false);
  }
});

it('reports an unconfirmed write without destroying the first copy or repeating its index call', async () => {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const sid = await makeSpace();
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '回执', spaceId: sid });
  const src = fixture('receipt.csv', '568');
  spaceEnqueue.mockImplementationOnce(() => { throw new Error('receipt lost'); });
  const save = () => mod.archiveSourcesToLibrary(TEST_UID, cid, 'claims', [src]);
  expect(await save()).toMatchObject({
    archived: [], skipped: [], failed: [{ name: 'receipt.csv', error: 'archive_write_unconfirmed' }],
  });
  expect(await save()).toMatchObject({ archived: [], skipped: ['from-tasks/claims/receipt.csv'], failed: [] });
  expect(spaceEnqueue).toHaveBeenCalledTimes(1);
});

it('bounds a resumed ledger by both host message ids and rejects missing, conflicting or deleted anchors', async () => {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const paths = await import('../../../src/main/paths');
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const sid = await makeSpace();
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '恢复', spaceId: sid });
  const root = paths.spaceWorkspaceDir(TEST_UID, sid);
  fs.mkdirSync(root, { recursive: true });
  const output = (id: string, run_id = 'ledger') => {
    const file = path.join(root, id + '.csv');
    fs.writeFileSync(file, id);
    return { id, run_id, from: 'commander', produced: [file],
      source_scope: { version: 1, workspace_id: sid, assistant_id: 'commander' } };
  };
  const anchor = { id: 'resume', from: 'user', run_id: 'ledger' };
  const save = (anchors: unknown[], finish = 'done') => {
    const rows = [output('prior'), ...anchors, output('other', 'unrelated'), output('intermediate'),
      { id: 'done', from: 'commander', run_id: 'ledger' }, output('future')];
    fs.writeFileSync(conversationMessageFile(TEST_UID, cid), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    return mod.archiveTaskConversationArtifacts({
      userId: TEST_UID, conversationId: cid, runId: 'terminal', anchorMessageId: 'resume',
      finishedMessageId: finish, status: 'completed',
    });
  };
  for (const anchors of [[], [anchor, anchor], [{ ...anchor, deleted_at: 'deleted' }], [{ ...anchor, from: 'commander' }]]) {
    expect((await save(anchors))?.failed).toHaveLength(1);
  }
  expect((await save([anchor], 'missing'))?.failed).toHaveLength(1);
  expect((await save([anchor], 'prior'))?.failed).toHaveLength(1);
  expect(fs.existsSync(path.join(paths.spaceFilesDir(TEST_UID, sid), 'from-tasks'))).toBe(false);
  expect((await save([anchor]))?.archived).toEqual(['from-tasks/恢复/intermediate.csv']);
});

async function prepareExpense(ordinary = false) {
  const mod = await loadMod();
  const chats = await import('../../../src/main/features/chats');
  const { createCogSeedTask } = await import('../../../src/main/features/cogseed_backend/task-store');
  const { transitionCogSeedTask } = await import('../../../src/main/features/cogseed_backend/lifecycle');
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const { publishedOutputSnapshotPath, snapshotPublishedOutput } = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
  const paths = await import('../../../src/main/paths');
  const spaceId = await makeSpace();
  const { conversation_id: cid } = await chats.createConversation(TEST_UID, { title: '原报销', spaceId });
  const ledger = 'run_1234567890abcdef12345678';
  const aggregate = ordinary ? '14a9efb9ab02' : ledger;
  const { task } = await createCogSeedTask(TEST_UID, {
    requestId: 'req-groupchat-run-' + aggregate, task: 'expense', conversationId: cid, executionKind: 'group-chat',
    groupChatRunId: aggregate, groupChatSourceMessageId: ordinary ? 'reply' : 'original',
  });
  for (const status of ['queued', 'running', 'completed'] as const) {
    await transitionCogSeedTask(TEST_UID, task.taskId, status);
  }
  const workspace = paths.spaceWorkspaceDir(TEST_UID, spaceId);
  fs.mkdirSync(workspace, { recursive: true });
  const original = path.join(workspace, 'report.csv');
  fs.writeFileSync(original, '568.00');
  const version = await snapshotPublishedOutput(TEST_UID, cid, original, [workspace]);
  const snapshot = publishedOutputSnapshotPath(TEST_UID, cid, version!, 'report.csv')!;
  fs.writeFileSync(original, 'changed after publish');
  const messages = [
    { id: 'unrelated', from: 'user', run_id: ledger },
    { id: 'reply', from: 'user', run_id: ledger },
    { id: 'finish', from: 'commander', run_id: ledger, produced: [snapshot], turn_end: true,
      source_scope: { version: 1, assistant_id: 'commander', workspace_id: spaceId } },
  ];
  fs.writeFileSync(conversationMessageFile(TEST_UID, cid), messages.map(row => JSON.stringify(row)).join('\n') + '\n');
  const input = { userId: TEST_UID, conversationId: cid, taskId: task.taskId,
    anchorMessageId: 'reply', finishedMessageId: 'finish', runId: aggregate, status: 'completed' as const };
  const target = path.join(paths.spaceFilesDir(TEST_UID, spaceId), 'from-tasks', '原报销', 'report.csv');
  return { mod, chats, input, snapshot, target, spaceId };
}

it('persists an uncertain write, suppresses terminal replay after restart and repairs only the original publication once', async () => {
  const { mod, input, snapshot, target } = await prepareExpense();
  const files = await import('../../../src/main/features/project_files');
  vi.spyOn(files, 'archiveSpaceFile').mockRejectedValueOnce(new Error('disk unavailable'));
  expect((await mod.archiveTaskConversationArtifacts(input))?.failed).toHaveLength(1);
  expect(fs.readFileSync(snapshot, 'utf8')).toBe('568.00');
  expect(fs.existsSync(target)).toBe(false);
  await drainMainRuntimeForTest(TEST_UID);
  vi.resetModules();
  const restarted = await loadMod();
  const nextFiles = await import('../../../src/main/features/project_files');
  const archive = vi.spyOn(nextFiles, 'archiveSpaceFile');
  const { cogseedIpcService: ipc } = await import('../../../src/main/features/cogseed_backend/ipc-service');
  const taskId = input.taskId;
  expect(await restarted.archiveTaskConversationArtifacts(input)).toBeNull();
  expect(archive).not.toHaveBeenCalled();
  const task = await ipc.read(TEST_UID, { taskId });
  expect(task).toMatchObject({ status: 'completed', libraryArchive: { state: 'unconfirmed', revision: 1 } });
  expect(JSON.stringify(task)).not.toContain(snapshot);
  const { cogseedResultDeliveryLeaseFile } = await import('../../../src/main/features/cogseed_backend/paths');
  const lease = cogseedResultDeliveryLeaseFile(TEST_UID, 'cogseed-exec-archive-' + taskId);
  const abandoned = (pid: number) => {
    fs.writeFileSync(lease, JSON.stringify({ schemaVersion: 1, token: '0'.repeat(32), pid, acquiredAt: new Date(0).toISOString() }));
    fs.utimesSync(lease, new Date(0), new Date(0));
  };
  abandoned(process.pid);
  await expect(restarted.retryTaskArchive(TEST_UID, taskId, 1)).rejects.toThrow('busy');
  expect(archive).not.toHaveBeenCalled();
  abandoned(2147483647);
  const action = { taskId, action: 'retry-archive', archiveRevision: 1 };
  await Promise.all([ipc.action(TEST_UID, action), ipc.action(TEST_UID, action)]);
  expect(archive).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('568.00');
  expect(spaceEnqueue).toHaveBeenCalledTimes(1);
  expect((await ipc.board(TEST_UID)).tasks.find(row => row.taskId === taskId))
    .toMatchObject({ status: 'completed', libraryArchive: { state: 'archived', revision: 2 } });
  expect((await ipc.action(TEST_UID, action)).task.libraryArchive?.state).toBe('archived');
  expect(archive).toHaveBeenCalledTimes(1);
});

it('never follows a moved conversation, changed snapshot or account, or a stale manual retry', async () => {
  const { mod, chats, input, snapshot, target, spaceId } = await prepareExpense();
  const files = await import('../../../src/main/features/project_files');
  const users = await import('../../../src/main/features/users');
  const archive = vi.spyOn(files, 'archiveSpaceFile').mockRejectedValueOnce(new Error('no acknowledgement'));
  await mod.archiveTaskConversationArtifacts(input);
  const retry = (revision = 1) => mod.retryTaskArchive(TEST_UID, input.taskId, revision);
  const pending = retry();
  users.activateUser('different-account');
  users.activateUser(TEST_UID);
  await expect(pending).rejects.toThrow();
  await chats.setConversationSpace(TEST_UID, input.conversationId, null);
  await expect(retry()).rejects.toThrow();
  expect(archive).toHaveBeenCalledTimes(1);
  await chats.setConversationSpace(TEST_UID, input.conversationId, spaceId);
  fs.writeFileSync(snapshot, 'changed');
  expect((await retry())?.failed).toHaveLength(1);
  expect(await retry()).toBeNull();
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.existsSync(path.join(ctxRoot(), 'from-tasks'))).toBe(false);
  expect(spaceEnqueue).not.toHaveBeenCalled();
});

it('recovers an interrupted completion receipt without reindexing a publication already on disk', async () => {
  const { mod, input, target } = await prepareExpense();
  const storage = await import('../../../src/main/storage');
  const save = storage.writeJson;
  vi.spyOn(storage, 'writeJson').mockImplementation(async (file, row, isCurrent) => {
    if ((row as any).state === 'archived') throw new Error('interrupted');
    return save(file, row, isCurrent);
  });
  expect((await mod.archiveTaskConversationArtifacts(input))?.failed).toHaveLength(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('568.00');
  vi.restoreAllMocks();
  expect(await mod.archiveTaskConversationArtifacts(input)).toBeNull();
  expect((await mod.retryTaskArchive(TEST_UID, input.taskId, 1))?.skipped).toHaveLength(1);
  expect(spaceEnqueue).toHaveBeenCalledTimes(1);
});

it('joins an ordinary aggregate to a separate ledger only by the original persisted user message', async () => {
  const { mod, input, target } = await prepareExpense(true);
  const save = mod.archiveTaskConversationArtifacts;
  expect((await save({ ...input, anchorMessageId: 'unrelated' }))?.failed).toHaveLength(1);
  expect((await save({ ...input, runId: 'another-aggregate' }))?.failed).toHaveLength(1);
  expect(fs.existsSync(target)).toBe(false);
  expect((await save(input))?.archived).toHaveLength(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('568.00');
});

it('distinguishes a missing declared snapshot from no deliverables and never promotes a replacement to a retry', async () => {
  const { mod, input, snapshot, target } = await prepareExpense(true);
  const { cogseedIpcService: ipc } = await import('../../../src/main/features/cogseed_backend/ipc-service');
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const file = conversationMessageFile(TEST_UID, input.conversationId);
  const history = fs.readFileSync(file, 'utf8');
  const task = { taskId: input.taskId };
  fs.writeFileSync(file, history.replace(JSON.stringify([snapshot]), '[]'));
  expect(await mod.archiveTaskConversationArtifacts(input)).toBeNull();
  expect((await ipc.read(TEST_UID, task)).libraryArchive).toBeUndefined();
  fs.writeFileSync(file, history);
  fs.unlinkSync(snapshot);
  expect((await mod.archiveTaskConversationArtifacts({ ...input, anchorMessageId: 'unrelated' }))?.failed).toHaveLength(1);
  expect((await ipc.read(TEST_UID, task)).libraryArchive).toBeUndefined();
  expect((await mod.archiveTaskConversationArtifacts(input))?.failed).toHaveLength(1);
  expect((await ipc.read(TEST_UID, task)).libraryArchive).toEqual({ state: 'unconfirmed', revision: 0 });
  fs.writeFileSync(snapshot, '568.00');
  expect(await mod.archiveTaskConversationArtifacts(input)).toBeNull();
  expect(await mod.retryTaskArchive(TEST_UID, input.taskId, 1)).toBeNull();
  expect(await mod.retryTaskArchive(TEST_UID, input.taskId, 0)).toBeNull();
  expect(fs.existsSync(target)).toBe(false);
  expect(spaceEnqueue).not.toHaveBeenCalled();
});
