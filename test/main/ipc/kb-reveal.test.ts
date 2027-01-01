import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';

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
const TEST_UID = 'uKbRevealOwner';
const FOREIGN_UID = 'uKbRevealForeign';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kb-reveal-'));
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

function contextsRoot(uid = TEST_UID): string {
  return path.join(tmpDir, uid, 'cloud', 'contexts');
}

async function invoke(channel: string, payload: any): Promise<any> {
  const electron = await import('electron') as any;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const call = electron.ipcMain.handle.mock.calls.find(([name]: [string]) => name === 'cogseed.invoke');
  expect(call).toBeTruthy();
  return call[1]({ sender: trustedIpcSender() }, { channel, payload });
}

async function makeForeignSpace(): Promise<string> {
  const users = await import('../../../src/main/features/users');
  users.activateUser(FOREIGN_UID);
  const spaces = await import('../../../src/main/features/spaces');
  const created = await spaces.createSpace(FOREIGN_UID, { name: 'foreign' });
  if (!created.ok) throw new Error('foreign space failed');
  const root = (await import('../../../src/main/paths')).spaceContextsDir(FOREIGN_UID, created.space.space_id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'secret.md'), 'foreign');
  users.activateUser(TEST_UID);
  return created.space.space_id;
}

describe('kb.reveal', () => {
  it('resolves a personal path on the server and never returns it', async () => {
    const rel = '笔记库/report.md';
    fs.mkdirSync(path.dirname(path.join(contextsRoot(), rel)), { recursive: true });
    fs.writeFileSync(path.join(contextsRoot(), rel), 'content');
    const res = await invoke('kb.reveal', { path: rel });
    expect(res).toEqual({ ok: true });
    const { shell } = await import('electron') as any;
    expect(shell.showItemInFolder).toHaveBeenCalledWith(path.join(contextsRoot(), rel));
    expect(JSON.stringify(res)).not.toContain(tmpDir);
  });

  it('reveals external entries without write scope', async () => {
    const rel = 'external/source.md';
    fs.mkdirSync(path.dirname(path.join(contextsRoot(), rel)), { recursive: true });
    fs.writeFileSync(path.join(contextsRoot(), rel), 'content');
    const res = await invoke('kb.reveal', { path: rel });
    expect(res).toEqual({ ok: true });
    const { shell } = await import('electron') as any;
    expect(shell.showItemInFolder).toHaveBeenCalledWith(path.join(contextsRoot(), rel));
  });

  it('resolves an owned workspace entry server-side and rejects a foreign spaceId', async () => {
    const users = await import('../../../src/main/features/users');
    const spaces = await import('../../../src/main/features/spaces');
    const owned = await spaces.createSpace(TEST_UID, { name: 'owned' });
    if (!owned.ok) throw new Error('owned space failed');
    const paths = await import('../../../src/main/paths');
    const root = paths.spaceContextsDir(TEST_UID, owned.space.space_id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'own.md'), 'content');

    const res = await invoke('kb.reveal', { spaceId: owned.space.space_id, path: 'own.md' });
    expect(res).toEqual({ ok: true });
    const { shell } = await import('electron') as any;
    expect(shell.showItemInFolder).toHaveBeenLastCalledWith(path.join(root, 'own.md'));
    expect(JSON.stringify(res)).not.toContain(tmpDir);

    const foreignId = await makeForeignSpace();
    const res2 = await invoke('kb.reveal', { spaceId: foreignId, path: 'secret.md' });
    expect(res2).toMatchObject({ ok: false, error: 'invalid spaceId' });
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(1);
    expect(users.getActiveUserId()).toBe(TEST_UID);
  });

  it('rejects traversal, hidden paths, absolute paths and missing entries', async () => {
    const cases = ['../secret.md', 'notes/../secret.md', '.cache/a.md', path.join(tmpDir, 'x.md'), 'missing.md'];
    for (const value of cases) {
      const res = await invoke('kb.reveal', { path: value });
      expect(res.ok).toBe(false);
    }
    const { shell } = await import('electron') as any;
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
  });
});
