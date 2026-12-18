/**
 * Personal file consumers: real registered IPC + original source/space/account
 * and publication owners. Only Office conversion and OS shell are controlled
 * external boundaries. Parent owns execution; this package adds no product hook.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';
import { makeMinimalDocx } from '../../fixtures/make-minimal-docx';

type PreviewInput = Parameters<typeof import('../../../src/main/features/office/office_preview').buildOfficePreview>[0];
type PreviewResult = Awaited<ReturnType<typeof import('../../../src/main/features/office/office_preview').buildOfficePreview>>;
type PdfInput = Parameters<typeof import('../../../src/main/features/office/office_render').renderOfficeToPdf>[0];
type PdfResult = Awaited<ReturnType<typeof import('../../../src/main/features/office/office_render').renderOfficeToPdf>>;
const boundary = vi.hoisted(() => ({
  preview: vi.fn(), pdf: vi.fn(),
  openPath: vi.fn(async () => ''), reveal: vi.fn(), trash: vi.fn(async () => {}),
}));
vi.mock('../../../src/main/features/office/office_preview', () => ({ buildOfficePreview: boundary.preview }));
vi.mock('../../../src/main/features/office/office_render', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/main/features/office/office_render')>(),
  renderOfficeToPdf: boundary.pdf,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  shell: { openPath: boundary.openPath, showItemInFolder: boundary.reveal, trashItem: boundary.trash },
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logFromRenderer: vi.fn(),
}));
vi.mock('../../../src/main/ipc/local_agents', () => ({ invokeHandlers: {} }));
vi.mock('../../../src/main/features/contacts/presence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/main/features/contacts/presence')>(),
  startPresenceHeartbeat: () => () => {},
}));
vi.mock('../../../src/main/features/a2a/relay-pump', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/main/features/a2a/relay-pump')>(),
  startRelayPump: () => () => {},
}));

const UID = 'u-personal-consumer-scope';
const OTHER_UID = 'u-personal-consumer-other';
type Result = { ok: boolean; error?: string; html?: string; text?: string; path?: string; cached?: boolean };
type Invoke = (event: unknown, request: unknown) => Promise<Result>;
let invoke: Invoke;
let dataDir: string;
let workspace: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-consumer-data-')));
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-consumer-workspace-')));
  process.env.COGSEED_WORKSPACE_ROOT = dataDir;
  vi.resetModules();
  vi.clearAllMocks();
  boundary.preview.mockReset().mockRejectedValue(new Error('Unexpected Office HTML conversion'));
  boundary.pdf.mockReset().mockRejectedValue(new Error('Unexpected Office PDF conversion'));
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
  const selected = (await import('../../../src/main/features/user_workspace')).setWorkspacePath(UID, workspace);
  if (!selected.ok) throw new Error(`Workspace setup failed: ${selected.error}`);
  (await import('../../../src/main/features/permissions')).setLocalExecMode('all_files_auto');
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const { ipcMain } = await import('electron');
  const registered = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'cogseed.invoke');
  if (!registered) throw new Error('Original cogseed.invoke handler not registered');
  invoke = registered[1] as Invoke;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest(UID);
    await drainMainRuntimeForTest(OTHER_UID);
    (await import('../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    for (const dir of [dataDir, workspace]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function call(channel: string, cid: string, file: string, extra: Record<string, unknown> = {}) {
  return invoke({ sender: trustedIpcSender() }, { channel, payload: { cid, path: file, ...extra } });
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function conversionStarted<T>(started: Promise<T>, pending: Promise<Result>): Promise<T> {
  return Promise.race([started, pending.then(result => {
    throw new Error(`Original IPC did not enter the controlled conversion boundary: ${JSON.stringify(result)}`);
  })]);
}
async function makeSource(label: string, sharedRoot?: string) {
  const agents = await import('../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, {
    name: `Consumer ${label}`, description: 'Synthetic original file consumer source.',
  });
  if (!agent) throw new Error('Original assistant fixture not created');
  const root = sharedRoot ?? path.join(workspace, `space-${label}`);
  fs.mkdirSync(root, { recursive: true });
  const spaces = await import('../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, {
    name: `Consumer space ${label}`, projectDir: root, extra_agents: [agent.agent_id],
  });
  if (!created.ok) throw new Error('Original space fixture not created');
  const spaceId = created.space.space_id;
  const { validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
  await validatePersonalBotSpace(UID, spaceId, agent.agent_id, undefined, 'read');
  const chats = await import('../../../src/main/features/chats');
  const { conversation } = await chats.ensurePersonalBotConversation(UID, agent.agent_id, spaceId);
  const cid = conversation.conversation_id;
  const current = await chats.getConversationSourceSnapshot(UID, cid);
  expect(current?.conversation).toMatchObject({ personal_bot_agent_id: agent.agent_id, space_id: spaceId });
  current!.assertCurrent();
  return { cid, root, spaceId, assistantId: agent.agent_id };
}
function officeFile(root: string): string {
  const file = path.join(root, 'private-preview.docx');
  fs.writeFileSync(file, makeMinimalDocx({ paragraphs: ['PRIVATE_ORIGINAL_OFFICE_CONTENT'] }));
  return file;
}

// Four narrowly selected consumers, not a full IPC authorization matrix.
describe('personal file consumer source fences through original registered IPC', () => {
  it('withholds HTML after real space revocation and does not reuse its stale conversion for a newly admitted source', async () => {
    const source = await makeSource('original');
    // Both source identities are admitted BEFORE capture. The only authority
    // change during conversion is revoking the original space membership.
    const next = await makeSource('next', source.root);
    const file = officeFile(source.root);
    const entered = deferred<PreviewInput>();
    const converted = deferred<PreviewResult>();
    const oldHtml = '<html>REVOKED_SOURCE_PRIVATE_HTML</html>';
    const freshHtml = '<html>NEW_SOURCE_FRESH_HTML</html>';
    boundary.preview.mockImplementation(async (input: PreviewInput): Promise<PreviewResult> => ({
      html: freshHtml, kind: input.kind, renderedBy: 'text',
    }));
    boundary.preview.mockImplementationOnce((input: PreviewInput) => {
      entered.resolve(input); return converted.promise;
    });
    const pending = call('produced.officePreviewHtml', source.cid, file);
    try {
      expect((await conversionStarted(entered.promise, pending)).absPath).toBe(file);
      const spaces = await import('../../../src/main/features/spaces');
      expect((await spaces.removeSpaceResource(UID, source.spaceId, 'agent', source.assistantId)).ok).toBe(true);
      const { validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
      await expect(validatePersonalBotSpace(UID, source.spaceId, source.assistantId, undefined, 'read')).rejects.toThrow();
      await validatePersonalBotSpace(UID, next.spaceId, next.assistantId, undefined, 'read');
    } finally {
      converted.resolve({ html: oldHtml, kind: 'word', renderedBy: 'text' });
      await pending;
    }
    const denied = await pending;
    // Soft assertions deliberately continue into the cache consumer: a leak
    // must not hide the second, independently observable stale-cache delivery.
    expect.soft(denied.ok).toBe(false);
    expect.soft(denied.html).toBeUndefined();
    expect.soft(JSON.stringify(denied)).not.toContain('REVOKED_SOURCE_PRIVATE_HTML');
    const fresh = await call('produced.officePreviewHtml', next.cid, file);
    expect(fresh.ok).toBe(true);
    expect(fresh.html).toBe(freshHtml);
    expect(JSON.stringify(fresh)).not.toContain('REVOKED_SOURCE_PRIVATE_HTML');
    expect(boundary.preview).toHaveBeenCalledTimes(2);
  });

  it('withholds pending HTML after a real account A-to-B-to-A epoch change with the same source bytes intact', async () => {
    const source = await makeSource('account');
    const file = officeFile(source.root);
    const originalBytes = fs.readFileSync(file);
    const entered = deferred<PreviewInput>();
    const converted = deferred<PreviewResult>();
    const privateHtml = '<html>OLD_ACCOUNT_EPOCH_PRIVATE_HTML</html>';
    boundary.preview.mockImplementationOnce((input: PreviewInput) => {
      entered.resolve(input); return converted.promise;
    });
    const pending = call('produced.officePreviewHtml', source.cid, file);
    try {
      expect((await conversionStarted(entered.promise, pending)).absPath).toBe(file);
      const users = await import('../../../src/main/features/users');
      users.activateUser(OTHER_UID);
      users.activateUser(UID);
      const current = await (await import('../../../src/main/features/chats')).getConversationSourceSnapshot(UID, source.cid);
      expect(current?.conversation).toMatchObject({ personal_bot_agent_id: source.assistantId, space_id: source.spaceId });
      expect(fs.readFileSync(file)).toEqual(originalBytes);
    } finally {
      converted.resolve({ html: privateHtml, kind: 'word', renderedBy: 'text' });
      await pending;
    }
    const denied = await pending;
    expect(denied.ok).toBe(false);
    expect(denied.html).toBeUndefined();
    expect(JSON.stringify(denied)).not.toContain('OLD_ACCOUNT_EPOCH_PRIVATE_HTML');
    expect(boundary.preview).toHaveBeenCalledOnce();
  });

  it('does not open a rendered PDF after the original conversation space changes during conversion', async () => {
    const source = await makeSource('pdf');
    const file = officeFile(source.root);
    const entered = deferred<PdfInput>();
    const finish = deferred<void>();
    let output = '';
    boundary.pdf.mockImplementationOnce(async (input: PdfInput): Promise<PdfResult> => {
      entered.resolve(input);
      await finish.promise;
      output = input.outPath;
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, '%PDF-1.4\nPRIVATE_CONVERSION_OUTPUT\n');
      return { path: output };
    });
    const pending = call('produced.officePreviewPdf', source.cid, file);
    try {
      expect((await conversionStarted(entered.promise, pending)).absPath).toBe(file);
      const chats = await import('../../../src/main/features/chats');
      const changed = await chats.updateConversation(UID, source.cid, { space_id: undefined });
      expect(changed).not.toBeNull();
      const current = await chats.getConversationSourceSnapshot(UID, source.cid);
      expect(current?.conversation.personal_bot_agent_id).toBe(source.assistantId);
      expect(current?.conversation.space_id).toBeUndefined();
    } finally {
      finish.resolve(undefined);
      await pending;
    }
    expect(output).not.toBe('');
    expect(fs.existsSync(output)).toBe(true);
    const denied = await pending;
    expect.soft(denied.ok).toBe(false);
    expect.soft(denied.path).toBeUndefined();
    expect(boundary.openPath).not.toHaveBeenCalled();
    expect(boundary.pdf).toHaveBeenCalledOnce();
  });

  it('allows original verified snapshots through read-only OS actions while preserving write/delete denial', async () => {
    const source = await makeSource('snapshot');
    const snapshots = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
    const mutable = path.join(source.root, 'frozen-deliverable.md');
    const body = 'VERIFIED_ORIGINAL_UID_CID_SNAPSHOT';
    fs.writeFileSync(mutable, body);
    const version = await snapshots.snapshotPublishedOutput(UID, source.cid, mutable, [source.root]);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    const published = snapshots.publishedOutputSnapshotPath(UID, source.cid, version!, path.basename(mutable));
    if (!published) throw new Error('Original publisher did not return a verified snapshot');
    fs.unlinkSync(mutable);
    expect(snapshots.isPublishedOutputSnapshot(UID, source.cid, published)).toBe(true);
    expect(snapshots.isPublishedOutputSnapshot(UID, 'wrong-consumer-cid', published)).toBe(false);
    expect(await call('produced.readText', source.cid, published)).toMatchObject({ ok: true, text: body });
    for (const channel of ['workspace.openFile', 'workspace.revealPath', 'workspace.openFileExternal']) {
      const result = await call(channel, source.cid, published);
      expect.soft(result.ok, channel).toBe(true);
      expect.soft(result.path, channel).toBe(published);
    }
    expect.soft(boundary.openPath).toHaveBeenCalledTimes(2);
    expect.soft(boundary.openPath).toHaveBeenNthCalledWith(1, published);
    expect.soft(boundary.openPath).toHaveBeenNthCalledWith(2, published);
    expect.soft(boundary.reveal).toHaveBeenCalledTimes(1);
    expect.soft(boundary.reveal).toHaveBeenCalledWith(published);
    const write = await call('produced.writeText', source.cid, published, { content: 'FORBIDDEN-MUTATION' });
    expect(write.ok).toBe(false);
    expect(fs.readFileSync(published, 'utf8')).toBe(body);
    const remove = await call('workspace.deletePath', source.cid, published);
    expect(remove.ok).toBe(false);
    expect(boundary.trash).not.toHaveBeenCalled();
    expect(fs.readFileSync(published, 'utf8')).toBe(body);
  });
});
