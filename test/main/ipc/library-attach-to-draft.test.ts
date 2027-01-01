import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';

// The "@ Library" picker attaches a global/project Library file into a
// composer draft pool via `contexts.attachToDraft` / `spaces.files.attachToDraft`.
// Both channels used to be unregistered (renderer called them, main threw
// "unknown channel") — this covers the fix.

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    askForMediaAccess: vi.fn(async () => true),
  },
}));

vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: vi.fn(),
  kbEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../../../src/main/features/search', () => ({
  upsertContext: vi.fn(),
  dropContext: vi.fn(),
}));

vi.mock('../../../src/main/features/kb_vector', () => ({
  findBySha1: vi.fn(() => null),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'uLibraryAttachToDraft';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-library-attach-to-draft-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  vi.clearAllMocks();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function invoke(channel: string, payload: any): Promise<any> {
  const electron = await import('electron') as any;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const call = electron.ipcMain.handle.mock.calls.find(([name]: [string]) => name === 'cogseed.invoke');
  expect(call).toBeTruthy();
  const handler = call[1];
  return handler({ sender: trustedIpcSender() }, { channel, payload });
}

describe('contexts.attachToDraft', () => {
  it('imports a global Library file into the commander draft pool', async () => {
    const contexts = await import('../../../src/main/features/contexts');
    const chatAttachments = await import('../../../src/main/features/chat_attachments');
    contexts.writeContextFile('notes/attach-me.md', '# Attach me');

    const res = await invoke('contexts.attachToDraft', { relPath: 'notes/attach-me.md', cid: 'main_chat' });

    expect(res.ok).toBe(true);
    expect(res.info).toMatchObject({ name: 'attach-me.md' });
    const items = chatAttachments.listPendingAttachments(TEST_UID, 'main_chat');
    expect(items.map((i) => i.name)).toContain('attach-me.md');
  });

  it('rejects a path that escapes the Library root', async () => {
    const res = await invoke('contexts.attachToDraft', { relPath: '../../etc/passwd', cid: 'main_chat' });
    expect(res.ok).toBe(false);
  });

  it('rejects a draft cid that is not a valid composer pool id', async () => {
    const contexts = await import('../../../src/main/features/contexts');
    contexts.writeContextFile('notes/attach-me.md', '# Attach me');
    const res = await invoke('contexts.attachToDraft', { relPath: 'notes/attach-me.md', cid: '../escape' });
    expect(res.ok).toBe(false);
  });
});

describe('library folder attachments', () => {
  async function assistantFor() {
    const agents = await import('../../../src/main/features/agents');
    const assistant = await agents.createPersonalAssistantForUser(TEST_UID, { name: 'Folder attachment test' });
    if (!assistant) throw new Error('assistant precondition failed');
    return assistant;
  }
  async function draftFor(assistantId: string, spaceId: string | null) {
    const chatAttachments = await import('../../../src/main/features/chat_attachments');
    const draft = await chatAttachments.createPersonalDraft(TEST_UID, { assistantId, spaceId });
    return { draft: { ...draft, assistantId, spaceId }, chatAttachments };
  }

  it('imports a personal Library folder as one folder snapshot without exposing its child files', async () => {
    const contexts = await import('../../../src/main/features/contexts');
    contexts.writeContextFile('folder-a/inside.md', '# Inside');
    contexts.writeContextFile('folder-a/nested/second.md', '# Nested');
    const assistant = await assistantFor();
    const { draft, chatAttachments } = await draftFor(assistant.agent_id, null);
    const { _libraryDraftHandlersForTest } = await import('../../../src/main/ipc/index');

    const result = await _libraryDraftHandlersForTest['contexts.attachToDraft']({
      relPath: 'folder-a', cid: draft.draftCid, personalDraft: draft, folder: true,
    }, { userId: TEST_UID });

    expect(result.info).toMatchObject({ kind: 'folder', displayName: 'folder-a', fileCount: 2 });
    const items = chatAttachments.listPendingAttachments(TEST_UID, draft.draftCid);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'folder', displayName: 'folder-a', fileCount: 2 });
    expect(items.map(item => item.name)).not.toContain('inside.md');
  });

  it('imports a workspace Library folder as one snapshot in the Bot space', async () => {
    const spaces = await import('../../../src/main/features/spaces');
    const { spaceFilesDir } = await import('../../../src/main/paths');
    const assistant = await assistantFor();
    const created = await spaces.createSpace(TEST_UID, { name: 'Folder Library Space', extra_agents: [assistant.agent_id] });
    if (!created.ok) throw new Error('space precondition failed');
    const spaceId = created.space.space_id;
    const folder = path.join(spaceFilesDir(TEST_UID, spaceId), 'folder-b');
    fs.mkdirSync(path.join(folder, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'one.md'), '# One');
    fs.writeFileSync(path.join(folder, 'nested', 'two.md'), '# Two');
    const { draft, chatAttachments } = await draftFor(assistant.agent_id, spaceId);
    const { _libraryDraftHandlersForTest } = await import('../../../src/main/ipc/index');

    const result = await _libraryDraftHandlersForTest['spaces.files.attachToDraft']({
      spaceId, name: 'folder-b', cid: draft.draftCid, personalDraft: draft, folder: true,
    }, { userId: TEST_UID });

    expect(result.info).toMatchObject({ kind: 'folder', displayName: 'folder-b', fileCount: 2 });
    const items = chatAttachments.listPendingAttachments(TEST_UID, draft.draftCid);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'folder', displayName: 'folder-b', fileCount: 2 });
    expect(items.map(item => item.name)).not.toContain('one.md');
  });
});

describe('spaces.files.attachToDraft', () => {
  it('imports a project Library file into that project draft pool', async () => {
    const spaces = await import('../../../src/main/features/spaces');
    const chatAttachments = await import('../../../src/main/features/chat_attachments');
    const { spaceFilesDir } = await import('../../../src/main/paths');

    const space = await spaces.createSpace(TEST_UID, { name: 'Attach Draft Project' });
    if (!space.ok) throw new Error('space precondition failed');
    const spaceId = space.space.space_id;
    const dir = spaceFilesDir(TEST_UID, spaceId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'brief.md'), '# Brief', 'utf8');

    const draftCid = `projchat-${spaceId}`;
    const res = await invoke('spaces.files.attachToDraft', { spaceId, name: 'brief.md', cid: draftCid });

    expect(res.ok).toBe(true);
    expect(res.info).toMatchObject({ name: 'brief.md' });
    const items = chatAttachments.listPendingAttachments(TEST_UID, draftCid);
    expect(items.map((i) => i.name)).toContain('brief.md');
  });

  it('rejects a project id that does not exist', async () => {
    const res = await invoke('spaces.files.attachToDraft', {
      spaceId: 'not-a-real-project',
      name: 'brief.md',
      cid: 'projchat-not-a-real-project',
    });
    expect(res.ok).toBe(false);
  });

  it('rejects a file from a different project when the bot does not request a copy', async () => {
    const { _libraryDraftHandlersForTest } = await import('../../../src/main/ipc/index');
    const draft = {
      draftCid: 'pdraft.target', bindingToken: 'binding', assistantId: 'assistant', spaceId: 'sp_target',
    };

    await expect(_libraryDraftHandlersForTest['spaces.files.attachToDraft']({
      spaceId: 'sp_source', name: 'brief.md', cid: draft.draftCid, personalDraft: draft,
    }, { userId: TEST_UID })).rejects.toThrow('invalid cid');
  });

  it('copies an explicitly selected file into the bot draft without changing its project', async () => {
    const { _libraryDraftHandlersForTest } = await import('../../../src/main/ipc/index');
    const spaceFiles = await import('../../../src/main/features/project_files');
    const chatAttachments = await import('../../../src/main/features/chat_attachments');
    const source = path.join(tmpDir, 'source-brief.md');
    fs.writeFileSync(source, '# Source brief', 'utf8');
    const draft = {
      draftCid: 'pdraft.target', bindingToken: 'binding', assistantId: 'assistant', spaceId: 'sp_target',
    };
    const resolve = vi.spyOn(spaceFiles, 'resolveSpaceFileAbsPath')
      .mockResolvedValue({ ok: true, absPath: source } as never);
    const imported = {
      ok: true as const,
      info: { name: 'brief.md', attachmentId: 'att_1', revision: 'a'.repeat(64) },
    };
    const importDraft = vi.spyOn(chatAttachments, 'importPersonalDraftPath')
      .mockResolvedValue(imported as never);

    const result = await _libraryDraftHandlersForTest['spaces.files.attachToDraft']({
      spaceId: 'sp_source', name: 'brief.md', cid: draft.draftCid, personalDraft: draft, copyToBot: true,
    }, { userId: TEST_UID });

    expect(result).toEqual({ info: imported.info });
    expect(resolve).toHaveBeenCalledWith(TEST_UID, 'sp_source', 'brief.md');
    expect(importDraft).toHaveBeenCalledWith(TEST_UID, draft, source, undefined, true);
  });
});
