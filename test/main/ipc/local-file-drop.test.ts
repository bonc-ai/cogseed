import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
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

vi.mock('../../../src/main/features/project_library_indexer', () => ({
  enqueue: vi.fn(),
  enqueueDelete: vi.fn(),
  projectKbEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../../../src/main/features/search', () => ({
  upsertContext: vi.fn(),
  dropContext: vi.fn(),
}));

vi.mock('../../../src/main/features/kb_vector', () => ({
  findBySha1: vi.fn(() => null),
}));

let tmpDir: string;
let srcDir: string;
let prevWs: string | undefined;
const TEST_UID = 'uDropImportOwner';
const FOREIGN_UID = 'uDropImportForeign';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-local-drop-'));
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-drop-src-'));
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
  fs.rmSync(srcDir, { recursive: true, force: true });
});

async function getImportHandler() {
  const electron = await import('electron') as any;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const call = electron.ipcMain.handle.mock.calls.find(([name]: [string]) => name === 'cogseed.importLocalFiles');
  expect(call, 'cogseed.importLocalFiles must be registered on ipcMain.handle').toBeTruthy();
  return call[1] as (event: any, request: unknown) => Promise<any>;
}

describe('cogseed.importLocalFiles IPC & preload bridge', () => {
  it('rejects untrusted IPC senders before touching disk', async () => {
    const handler = await getImportHandler();
    const res = await handler({ sender: { id: 999, getURL: () => 'https://evil.example' } }, {
      scope: 'contexts',
      targetDir: '',
      entries: [],
    });
    expect(res).toEqual({ ok: false, error: 'untrusted ipc sender', code: 'E_IPC_SENDER' });
  });

  it('imports dropped files and recursively imports dropped directories into personal KB while blocking internal CogSeed dirs', async () => {
    const sourceRoot = path.join(srcDir, 'external-drop-src');
    const subDir = path.join(sourceRoot, 'GuideFolder', 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    const singleFile = path.join(sourceRoot, 'note.md');
    const nestedFile = path.join(subDir, 'chapter1.md');
    fs.writeFileSync(singleFile, '# Single Note\n');
    fs.writeFileSync(nestedFile, '# Chapter 1\n');
    const internalDir = path.join(tmpDir, 'InternalSecretDir');
    fs.mkdirSync(internalDir, { recursive: true });

    const handler = await getImportHandler();
    const sender = trustedIpcSender();
    const res = await handler({ sender }, {
      scope: 'contexts',
      targetDir: 'research',
      entries: [
        { path: singleFile, name: 'note.md', size: 14 },
        { path: path.join(sourceRoot, 'GuideFolder'), name: 'GuideFolder', size: 0 },
        { path: internalDir, name: 'InternalSecretDir', size: 0 },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.scannedDirs).toBe(1);
    const importedTargets = res.files.filter((f: any) => f.ok).map((f: any) => f.path || f.target);
    expect(importedTargets).toEqual([
      'research/note.md',
      'research/GuideFolder/nested/chapter1.md',
    ]);
    const denied = res.files.find((f: any) => !f.ok && f.name === 'InternalSecretDir');
    expect(denied?.reason).toBe('E_COGSEED_DIR');
    const personalRoot = path.join(tmpDir, TEST_UID, 'cloud', 'contexts');
    expect(fs.readFileSync(path.join(personalRoot, 'research/note.md'), 'utf8')).toBe('# Single Note\n');
    expect(fs.readFileSync(path.join(personalRoot, 'research/GuideFolder/nested/chapter1.md'), 'utf8')).toBe('# Chapter 1\n');
  });

  it('imports dropped files and folders into workspace KB and rejects foreign spaceId', async () => {
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(TEST_UID, { name: 'Team KB' });
    if (!created.ok) throw new Error('failed to create space');
    const spaceId = created.space.space_id;

    const users = await import('../../../src/main/features/users');
    users.activateUser(FOREIGN_UID);
    const foreignCreated = await spaces.createSpace(FOREIGN_UID, { name: 'Foreign KB' });
    if (!foreignCreated.ok) throw new Error('failed to create foreign space');
    users.activateUser(TEST_UID);

    const sourceRoot = path.join(srcDir, 'space-drop-src');
    fs.mkdirSync(path.join(sourceRoot, 'Bundle'), { recursive: true });
    const docPath = path.join(sourceRoot, 'spec.md');
    const bundleDoc = path.join(sourceRoot, 'Bundle', 'readme.md');
    fs.writeFileSync(docPath, '# Spec\n');
    fs.writeFileSync(bundleDoc, '# Bundle Readme\n');

    const handler = await getImportHandler();
    const sender = trustedIpcSender();

    const okRes = await handler({ sender }, {
      scope: 'space',
      spaceId,
      targetDir: 'docs',
      entries: [
        { path: docPath, name: 'spec.md', size: 7 },
        { path: path.join(sourceRoot, 'Bundle'), name: 'Bundle', size: 0 },
      ],
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.scannedDirs).toBe(1);
    expect(okRes.files.filter((f: any) => f.ok).map((f: any) => f.info?.relPath)).toEqual([
      'docs/spec.md',
      'docs/Bundle/readme.md',
    ]);

    const deniedRes = await handler({ sender }, {
      scope: 'space',
      spaceId: foreignCreated.space.space_id,
      targetDir: '',
      entries: [{ path: docPath, name: 'spec.md', size: 7 }],
    });
    expect(deniedRes.ok).toBe(false);
    expect(deniedRes.error).toContain('invalid spaceId');
  });

  it('preload forwards space scope + spaceId for KB drops and personal_bot.thread_draft_import for composer drops', async () => {
    const invokeCalls: Array<{ channel: string; payload: any }> = [];
    const preloadSource = fs.readFileSync(path.resolve(__dirname, '../../../src/main/preload.js'), 'utf8');
    let exposedApi: any = null;
    const fakeElectron = {
      contextBridge: {
        exposeInMainWorld: (key: string, api: any) => {
          if (key === 'cogseed') exposedApi = api;
        },
      },
      ipcRenderer: {
        invoke: vi.fn(async (channel: string, payload?: any) => {
          invokeCalls.push({ channel, payload });
          return { ok: true, files: [] };
        }),
        sendSync: vi.fn(() => ({ lang: 'zh', dict: {} })),
        send: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
      },
      webUtils: {
        getPathForFile: vi.fn((file: { __osPath?: string }) => file?.__osPath || ''),
      },
    };
    const sandbox: any = {
      require: (id: string) => {
        if (id === 'electron') return fakeElectron;
        throw new Error(`unexpected require: ${id}`);
      },
      console,
      process: { env: {}, argv: [] },
      Buffer,
    };
    vm.runInNewContext(preloadSource, sandbox, { filename: 'preload.js' });
    expect(exposedApi).toBeTruthy();

    await exposedApi.importLocalFiles(
      'space',
      [{ name: 'arch.md', size: 128, __osPath: '/tmp/arch.md' }],
      { spaceId: 'sp_team1', targetDir: 'guides' },
    );
    expect(invokeCalls[0]).toEqual({
      channel: 'cogseed.importLocalFiles',
      payload: {
        scope: 'space',
        spaceId: 'sp_team1',
        projectId: '',
        targetDir: 'guides',
        entries: [{ path: '/tmp/arch.md', name: 'arch.md', size: 128 }],
      },
    });

    await exposedApi.importDroppedAttachments(
      'draft-cid-1',
      [{ name: 'report.pdf', __osPath: '/tmp/report.pdf' }],
      { draftCid: 'draft-cid-1', bindingToken: 'tok-1', assistantId: 'commander', spaceId: null },
    );
    expect(invokeCalls[1]).toEqual({
      channel: 'cogseed.invoke',
      payload: {
        channel: 'personal_bot.thread_draft_import',
        payload: {
          draftCid: 'draft-cid-1',
          bindingToken: 'tok-1',
          assistantId: 'commander',
          spaceId: null,
          entries: [{ sourcePath: '/tmp/report.pdf', name: 'report.pdf' }],
        },
      },
    });
  });
});
