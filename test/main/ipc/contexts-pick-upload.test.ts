import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const TEST_UID = 'uContextPickUpload';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-context-pick-upload-'));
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

function contextsRoot(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'contexts');
}

async function invoke(channel: string, payload: any): Promise<any> {
  const electron = await import('electron') as any;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const call = electron.ipcMain.handle.mock.calls.find(([name]: [string]) => name === 'cogseed.invoke');
  expect(call).toBeTruthy();
  const handler = call[1];
  return handler({ sender: trustedIpcSender() }, { channel, payload });
}

describe('contexts.pickAndUpload', () => {
  it.each([
    ['contexts.pickAndUpload', false],
    ['contexts.pickAndUploadDir', true],
  ] as const)('invalidates a pending %s after the active account changes', async (channel, switchBack) => {
    const source = path.join(tmpDir, 'selected-library');
    const file = path.join(source, 'late.md');
    fs.mkdirSync(source);
    fs.writeFileSync(file, '# Late selection');
    const electron = await import('electron') as any;
    const users = await import('../../../src/main/features/users');
    const other = 'uContextPickUploadOther';
    electron.dialog.showOpenDialog.mockImplementationOnce(async () => {
      users.activateUser(other);
      if (switchBack) users.activateUser(TEST_UID);
      return { canceled: false, filePaths: [switchBack ? source : file] };
    });

    const result = await invoke(channel, {});
    expect(result.ok).toBe(false);
    for (const uid of [TEST_UID, other]) {
      const root = path.join(tmpDir, uid, 'cloud', 'contexts');
      expect(fs.existsSync(path.join(root, 'late.md'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'selected-library', 'late.md'))).toBe(false);
    }
  });

  it('rejects dot-prefixed and unsupported files returned by the native picker', async () => {
    const sourceDir = path.join(tmpDir, 'source');
    fs.mkdirSync(sourceDir, { recursive: true });
    const hidden = path.join(sourceDir, '.cogseed-native-deps-verified.json');
    const unsupported = path.join(sourceDir, 'tool.exe');
    const visible = path.join(sourceDir, 'note.md');
    fs.writeFileSync(hidden, '{}', 'utf8');
    fs.writeFileSync(unsupported, 'MZ', 'utf8');
    fs.writeFileSync(visible, '# note', 'utf8');

    const electron = await import('electron') as any;
    electron.dialog.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [hidden, unsupported, visible],
    });

    const res = await invoke('contexts.pickAndUpload', {});
    const opts = electron.dialog.showOpenDialog.mock.calls[0]?.[0];
    const defaultPath = String(opts?.defaultPath || '');
    expect(path.isAbsolute(defaultPath)).toBe(true);
    expect([
      path.resolve(tmpDir),
      path.resolve(path.join(tmpDir, '..', 'userWorkSpace')),
    ]).toContain(path.resolve(defaultPath));
    expect(res.ok).toBe(true);
    expect(res.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ ok: false, name: '.cogseed-native-deps-verified.json', reason: 'hidden' }),
      expect.objectContaining({ ok: false, name: 'tool.exe', reason: 'ext' }),
      expect.objectContaining({ ok: true, name: 'note.md', path: 'note.md' }),
    ]));
    expect(fs.existsSync(path.join(contextsRoot(), '.cogseed-native-deps-verified.json'))).toBe(false);
    expect(fs.existsSync(path.join(contextsRoot(), 'tool.exe'))).toBe(false);
    expect(fs.readFileSync(path.join(contextsRoot(), 'note.md'), 'utf8')).toBe('# note');
  });

  it.runIf(process.platform === 'darwin')('does not seed the native picker with a macOS media-library workspace', async () => {
    const prevHome = process.env.HOME;
    const prevGuard = process.env.COGSEED_TCC_GUARD_FORCE;
    try {
      process.env.COGSEED_TCC_GUARD_FORCE = '1';
      const fakeHome = path.join(tmpDir, 'fake-home');
      const pictures = path.join(fakeHome, 'Pictures');
      fs.mkdirSync(pictures, { recursive: true });
      process.env.HOME = fakeHome;

      const paths = await import('../../../src/main/paths');
      const cfgFile = paths.userWorkspaceConfigFile(TEST_UID);
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      fs.writeFileSync(cfgFile, JSON.stringify({
        selectedPath: pictures,
        updatedAt: '2026-07-03T00:00:00.000Z',
        recentPaths: [],
      }), 'utf8');

      const electron = await import('electron') as any;
      electron.dialog.showOpenDialog.mockResolvedValueOnce({
        canceled: true,
        filePaths: [],
      });

      const res = await invoke('contexts.pickAndUpload', {});
      const opts = electron.dialog.showOpenDialog.mock.calls[0]?.[0];
      const defaultPath = String(opts?.defaultPath || '');
      expect(res.ok).toBe(true);
      expect(path.resolve(defaultPath)).not.toBe(path.resolve(pictures));
      expect(defaultPath).not.toContain(`${path.sep}Pictures`);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevGuard === undefined) delete process.env.COGSEED_TCC_GUARD_FORCE;
      else process.env.COGSEED_TCC_GUARD_FORCE = prevGuard;
    }
  });
});

describe('space library picker', () => {
  it.each(['spaces.files.pickAndUpload', 'spaces.files.pickAndUploadDir'])(
    'does not publish %s after the picker crosses an account generation',
    async channel => {
      const { createSpace } = await import('../../../src/main/features/spaces');
      const { spaceFilesDir } = await import('../../../src/main/paths');
      const users = await import('../../../src/main/features/users');
      const electron = await import('electron');
      const space = await createSpace(TEST_UID, { name: 'Isolated library' });
      if (!space.ok) throw new Error('cannot seed isolated space');
      const spaceId = space.space.space_id;
      const source = path.join(tmpDir, 'picked');
      const file = path.join(source, 'late.md');
      fs.mkdirSync(source);
      fs.writeFileSync(file, '# Late picker result');
      vi.mocked(electron.dialog.showOpenDialog).mockImplementationOnce(async () => {
        users.activateUser('uOtherSpacePicker');
        users.activateUser(TEST_UID);
        return { canceled: false, filePaths: [channel.endsWith('Dir') ? source : file] };
      });

      const result = await invoke(channel, { spaceId, targetDir: 'nested' });
      expect(result.ok).toBe(false);
      expect(fs.existsSync(path.join(spaceFilesDir(TEST_UID, spaceId), 'nested'))).toBe(false);
    },
  );

  it('keeps personal files when the recycle snapshot cannot be written', async () => {
    const { userContextsDir, userRecycleDir } = await import('../../../src/main/paths');
    const file = path.join(userContextsDir(TEST_UID), 'protected.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Protected');
    const recycleDir = userRecycleDir(TEST_UID);
    fs.mkdirSync(path.dirname(recycleDir), { recursive: true });
    fs.writeFileSync(recycleDir, 'simulated archive path collision');
    expect(await invoke('contexts.delete', { path: 'protected.md' })).toMatchObject({
      ok: false, error: 'recycle_failed',
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('# Protected');
  });

  it('keeps a space file when the recycle archive is unavailable', async () => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const { spaceFilesDir, userRecycleDir } = await import('../../../src/main/paths');
    const space = await createSpace(TEST_UID, { name: 'Recycle unavailable' });
    if (!space.ok) throw new Error('cannot seed isolated space');
    const spaceId = space.space.space_id;
    const file = path.join(spaceFilesDir(TEST_UID, spaceId), 'original.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Original');
    const recycleDir = userRecycleDir(TEST_UID);
    fs.mkdirSync(path.dirname(recycleDir), { recursive: true });
    fs.writeFileSync(recycleDir, 'simulated archive path collision');
    const result = await invoke('spaces.files.delete', { spaceId, name: 'original.md' });
    expect(result).toMatchObject({ ok: false, error: 'space_file_recycle_failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe('# Original');
  });

  it('imports into the nested space directory and reads original bytes from its recycle receipt', async () => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const { spaceFilesDir } = await import('../../../src/main/paths');
    const { listRecycleBatches, restoreRecycleBatch } = await import('../../../src/main/features/recycle_bin');
    const electron = await import('electron');
    const space = await createSpace(TEST_UID, { name: 'Isolated library' });
    if (!space.ok) throw new Error('cannot seed isolated space');
    const spaceId = space.space.space_id;
    const source = path.join(tmpDir, 'document.md');
    fs.writeFileSync(source, '# Selected document');
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [source] });
    const result = await invoke('spaces.files.pickAndUpload', { spaceId, targetDir: 'nested' });
    expect(result.files[0]).toMatchObject({ ok: true, info: { relPath: 'nested/document.md' } });
    const textPath = path.join(spaceFilesDir(TEST_UID, spaceId), 'nested', 'document.md');
    expect(fs.readFileSync(textPath, 'utf8')).toBe('# Selected document');
    const removed = await invoke('spaces.files.delete', { spaceId, name: 'nested/document.md' });
    expect(removed.ok).toBe(true);
    expect(fs.existsSync(textPath)).toBe(false);
    const [batch] = await listRecycleBatches(TEST_UID);
    const rel = `cloud/spaces/${path.basename(path.dirname(spaceFilesDir(TEST_UID, spaceId)))}/contexts/nested/document.md`;
    expect(batch?.items).toEqual([expect.objectContaining({ path: rel })]);
    const restored = await restoreRecycleBatch(TEST_UID, batch.id);
    expect(restored.restored_paths).toContain(rel);
    expect(fs.readFileSync(textPath, 'utf8')).toBe('# Selected document');
  });
});
