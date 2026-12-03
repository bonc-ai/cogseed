import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'uWs';

beforeEach(async () => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ws-space-')));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const userWorkspace = await import('../../../../src/main/features/user_workspace');
  const selectedWorkspace = path.join(tmpDir, 'user-workspace');
  fs.mkdirSync(selectedWorkspace, { recursive: true });
  expect(userWorkspace.setWorkspacePath(UID, selectedWorkspace)).toEqual({
    ok: true,
    path: selectedWorkspace,
  });
});

afterEach(() => {
  vi.useRealTimers();
  if (prevWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadConvWs() {
  return import('../../../../src/main/features/group_chat/conv_workspace');
}

function neutralDir(cid: string): string {
  return `chat-${createHash('sha256').update(cid).digest('hex').slice(0, 16)}`;
}

function diskSnapshot(dir = tmpDir): unknown {
  return fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).isDirectory() ? diskSnapshot(file) : fs.readFileSync(file).toString('base64')];
  });
}

describe('conv_workspace › neutral implicit directories', () => {
  it('keeps concurrent previews and first execution stable across title/date changes and directory creation', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const state = await import('../../../../src/main/features/group_chat/state');
    const convWs = await loadConvWs();
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');
    const conv = await chats.createConversation(UID, { title: '做工作量统计时工时怎么算' });
    const cid = conv.conversation_id;
    const expected = path.join(getWorkspacePath(UID), neutralDir(cid));
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const [title, date] of [
      ['做工作量统计时工时怎么算', new Date(2026, 10, 18, 23, 59, 59)],
      ['New conversation', new Date(2026, 10, 19, 0, 0, 1)],
      ['完全不同的标题', new Date(2027, 0, 1)],
    ] as const) {
      vi.setSystemTime(date);
      await chats.updateConversation(UID, cid, { title });
      const before = diskSnapshot();
      const previews = await Promise.all(Array.from({ length: 4 }, () => convWs.resolveReceptionWorkspaceReadOnly(UID, cid)));
      expect(previews).toEqual(Array(4).fill({ root: expected, source: 'default' }));
      expect(diskSnapshot()).toEqual(before);
      expect((await state.readState(UID, cid)).workspace_dir).toBeUndefined();
      expect(fs.existsSync(expected)).toBe(false);
    }
    // A tool may materialize the preview before execution persists the choice.
    fs.mkdirSync(expected);
    fs.writeFileSync(path.join(expected, 'keep.txt'), 'keep');
    const resolved = await Promise.all(Array.from({ length: 4 }, () => convWs.getConversationWorkspacePath(UID, cid)));
    expect(resolved).toEqual(Array(4).fill(expected));
    expect(await convWs.resolveReceptionWorkspaceReadOnly(UID, cid)).toEqual({ root: expected, source: 'default' });
    expect((await state.readState(UID, cid)).workspace_dir).toBe(neutralDir(cid));
    expect(fs.readFileSync(path.join(expected, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it.each(['相同标题', 'New conversation', 'CON', '../A:B?🔥'])('uses distinct safe cid names for conversations titled %s without creating directories', async title => {
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await loadConvWs();
    const first = await chats.createConversation(UID, { title });
    const second = await chats.createConversation(UID, { title });
    const paths: string[] = [];
    for (const conv of [first, second]) {
      const before = diskSnapshot();
      const preview = await convWs.resolveReceptionWorkspaceReadOnly(UID, conv.conversation_id);
      expect(diskSnapshot()).toEqual(before);
      const result = await convWs.getConversationWorkspacePath(UID, conv.conversation_id);
      expect(preview?.root).toBe(result);
      expect(path.basename(result)).toBe(neutralDir(conv.conversation_id));
      expect(path.basename(result)).toMatch(/^chat-[a-f0-9]{16}$/);
      expect(fs.existsSync(result)).toBe(false);
      paths.push(result);
    }
    expect(paths[0]).not.toBe(paths[1]);
  });

  it.each(['做工作量统计时工时怎么算', 'chat-2026-11-18-2'])('preserves an existing frozen directory %s and its files', async frozen => {
    const chats = await import('../../../../src/main/features/chats');
    const state = await import('../../../../src/main/features/group_chat/state');
    const convWs = await loadConvWs();
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');
    const conv = await chats.createConversation(UID, { title: '新标题' });
    await state.setWorkspaceDirOnce(UID, conv.conversation_id, frozen);
    const expected = path.join(getWorkspacePath(UID), frozen);
    fs.mkdirSync(expected);
    fs.writeFileSync(path.join(expected, 'keep.txt'), 'keep');
    const before = diskSnapshot();
    expect((await convWs.resolveReceptionWorkspaceReadOnly(UID, conv.conversation_id))?.root).toBe(expected);
    expect(await convWs.getConversationWorkspacePath(UID, conv.conversation_id)).toBe(expected);
    expect(diskSnapshot()).toEqual(before);
  });

  it('preserves an explicit directory ahead of an implicit name without writing state or directories', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const state = await import('../../../../src/main/features/group_chat/state');
    const convWs = await loadConvWs();
    const conv = await chats.createConversation(UID, { title: '做工作量统计时工时怎么算' });
    const explicit = path.join(tmpDir, 'explicit-materials');
    fs.mkdirSync(explicit);
    await state.setCodingProjectDir(UID, conv.conversation_id, explicit, { explicit: true });
    const before = diskSnapshot();
    expect(await convWs.resolveReceptionWorkspaceReadOnly(UID, conv.conversation_id)).toEqual({ root: explicit, source: 'explicit' });
    expect(await convWs.getConversationWorkspacePath(UID, conv.conversation_id)).toBe(explicit);
    expect(diskSnapshot()).toEqual(before);
  });
});

/** 空间内容目录（目录名跟随空间名，经 paths.spaceContentDir 解析）。 */
async function spaceDirFor(sid: string): Promise<string> {
  const paths = await import('../../../../src/main/paths');
  return paths.spaceContentDir(UID, sid);
}

describe('conv_workspace › 空间会话工作区按空间分开存放', () => {
  it('空间会话 → 空间工作区目录（spaces/<sid>/workspace/<slug>），未绑会话 → userWorkSpace', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await loadConvWs();
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');

    const created = await spaces.createSpace(UID, { name: '空间A' });
    if (!created.ok) throw new Error('create space failed');
    const bound = await chats.createConversation(UID, { title: '任务甲', spaceId: created.space.space_id });
    const orphan = await chats.createConversation(UID, { title: '孤儿任务' });

    const boundPath = await convWs.getConversationWorkspacePath(UID, bound.conversation_id);
    const orphanPath = await convWs.getConversationWorkspacePath(UID, orphan.conversation_id);

    expect(boundPath).toBe(path.join(await spaceDirFor(created.space.space_id), 'workspace', neutralDir(bound.conversation_id)));
    expect(orphanPath).toBe(path.join(getWorkspacePath(UID), neutralDir(orphan.conversation_id)));
  });

  it('已有空间会话工作区从 userWorkSpace 惰性迁移到空间目录', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await loadConvWs();
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');

    const created = await spaces.createSpace(UID, { name: '迁移空间' });
    if (!created.ok) throw new Error('create failed');
    const sid = created.space.space_id;
    const conv = await chats.createConversation(UID, { title: '旧任务', spaceId: sid });

    // 模拟旧布局：state.workspace_dir = 旧任务，文件在 userWorkSpace（getWorkspacePath 根）/旧任务
    const legacyDir = path.join(getWorkspacePath(UID), '旧任务');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, '成果.docx'), 'x');
    const stateFile = path.join(tmpDir, UID, 'cloud', 'chats', conv.conversation_id, 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, status: 'idle', workspace_dir: '旧任务' }));

    const newPath = await convWs.getConversationWorkspacePath(UID, conv.conversation_id);
    const expected = path.join(await spaceDirFor(sid), 'workspace', '旧任务');
    expect(newPath).toBe(expected);
    expect(fs.existsSync(path.join(expected, '成果.docx'))).toBe(true);
  });
});

describe('conv_workspace › 方案 Y：归属变更工作区随迁（不丢文件）', () => {
  async function makeBoundConv(spaceName: string) {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const created = await spaces.createSpace(UID, { name: spaceName });
    if (!created.ok) throw new Error('create failed');
    const conv = await chats.createConversation(UID, { title: '任务', spaceId: created.space.space_id });
    // Historical title-based paths retain their migration/collision contract.
    const { setWorkspaceDirOnce } = await import('../../../../src/main/features/group_chat/state');
    await setWorkspaceDirOnce(UID, conv.conversation_id, '任务');
    const p = await convWs.getConversationWorkspacePath(UID, conv.conversation_id);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, '成果.docx'), 'x');
    return { sid: created.space.space_id, cid: conv.conversation_id };
  }

  it('解绑空间 → 工作区从空间目录迁到 userWorkSpace（文件不丢）', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');
    const { sid, cid } = await makeBoundConv('解绑空间');

    await chats.setConversationSpace(UID, cid, null);
    const p2 = await convWs.getConversationWorkspacePath(UID, cid);
    expect(p2).toBe(path.join(getWorkspacePath(UID), '任务'));
    expect(fs.existsSync(path.join(p2, '成果.docx'))).toBe(true); // 文件随迁
  });

  it('目标 slug 已占用时迁到唯一目录并更新会话工作区状态', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const state = await import('../../../../src/main/features/group_chat/state');
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');
    const { cid } = await makeBoundConv('冲突空间');
    const occupied = path.join(getWorkspacePath(UID), '任务');
    fs.mkdirSync(occupied, { recursive: true });
    fs.writeFileSync(path.join(occupied, '已有.txt'), 'keep');

    await chats.setConversationSpace(UID, cid, null);

    const migrated = path.join(getWorkspacePath(UID), '任务-2');
    expect(await convWs.getConversationWorkspacePath(UID, cid)).toBe(migrated);
    expect(fs.readFileSync(path.join(occupied, '已有.txt'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(migrated, '成果.docx'), 'utf8')).toBe('x');
    expect((await state.readState(UID, cid)).workspace_dir).toBe('任务-2');
  });

  it('换空间 A→B → 工作区从 A 迁到 B（文件不丢）', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const { sid: sidA, cid } = await makeBoundConv('换绑A');
    const createdB = await spaces.createSpace(UID, { name: '换绑B' });
    if (!createdB.ok) throw new Error('create failed');
    const sidB = createdB.space.space_id;

    await chats.setConversationSpace(UID, cid, sidB);
    const p = await convWs.getConversationWorkspacePath(UID, cid);
    expect(p).toBe(path.join(await spaceDirFor(sidB), 'workspace', '任务'));
    expect(fs.existsSync(path.join(p, '成果.docx'))).toBe(true);
    // 旧空间目录已搬空
    expect(fs.existsSync(path.join(await spaceDirFor(sidA), 'workspace', '任务', '成果.docx'))).toBe(false);
  });

  it('删除空间 → 工作区迁到 userWorkSpace，空间目录删后文件仍在（会话保留产物）', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const { getWorkspacePath } = await import('../../../../src/main/features/user_workspace');
    const { sid, cid } = await makeBoundConv('待删空间');
    const dirBefore = await spaceDirFor(sid);

    const del = await spaces.deleteSpace(UID, sid);
    expect(del.ok).toBe(true);
    // 会话 space_id 清空 + 工作区已迁到 userWorkSpace（文件不丢）
    const conv = await chats.getConversation(UID, cid);
    expect(conv?.space_id).toBeUndefined();
    const p = await convWs.getConversationWorkspacePath(UID, cid);
    expect(p).toBe(path.join(getWorkspacePath(UID), '任务'));
    expect(fs.existsSync(path.join(p, '成果.docx'))).toBe(true);
    // 空间目录已删
    expect(fs.existsSync(dirBefore)).toBe(false);
  });
});
