import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DIRECTORY_LINKS_SUPPORTED, DIRECTORY_LINK_TYPE } from '../../helpers/fs-capabilities';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

// Exercise the original registered handler and its private path guard, rather
// than the copied guard in produced-readText.test.ts. Filesystem/scope owners
// stay real; only Electron and unrelated registration-time network loops stop
// at the boundary. No worker, model or client is started.
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  clipboard: { writeText: vi.fn() },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true,
  },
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

const UID = 'u-readtext-safety';
let ASSISTANT: string;
type ReadResult = { ok: boolean; error?: string; text?: string; size?: number };
type Invoke = (event: unknown, request: unknown) => Promise<ReadResult>;
let invoke: Invoke;
let dataDir: string;
let workspace: string;
let unrelatedDir: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-readtext-safety-data-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-readtext-safety-workspace-'));
  unrelatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-readtext-safety-unrelated-'));
  process.env.COGSEED_WORKSPACE_ROOT = dataDir;
  vi.resetModules();
  vi.clearAllMocks();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
  const userWorkspace = await import('../../../src/main/features/user_workspace');
  userWorkspace.setWorkspacePath(UID, workspace);
  // Strict historical reads require the original registry definition, not a
  // fake id that happens to appear in a conversation/source_scope field.
  const agents = await import('../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, {
    name: 'Read scope safety assistant', description: 'Preview files within the original source scope.',
  });
  if (!agent) throw new Error('actual assistant definition was not created');
  ASSISTANT = agent.agent_id;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const { ipcMain } = await import('electron');
  const registered = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'cogseed.invoke');
  if (!registered) throw new Error('original cogseed.invoke handler was not registered');
  invoke = registered[1] as Invoke;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest(UID);
    (await import('../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    for (const dir of [dataDir, workspace, unrelatedDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function readText(payload: Record<string, unknown>): Promise<ReadResult> {
  return invoke({ sender: trustedIpcSender() }, { channel: 'produced.readText', payload });
}

async function makePersonalConversation() {
  const spaces = await import('../../../src/main/features/spaces');
  const result = await spaces.createSpace(UID, { name: 'Read scope safety', extra_agents: [ASSISTANT] });
  if (!result.ok) throw new Error('space precondition failed');
  const spaceId = result.space.space_id;
  const { validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
  await validatePersonalBotSpace(UID, spaceId, ASSISTANT, undefined, 'read');
  const chats = await import('../../../src/main/features/chats');
  const conversation = await chats.createConversation(UID, {
    agentId: ASSISTANT, personalBotAgentId: ASSISTANT, spaceId,
  });
  return { cid: conversation.conversation_id, spaceId };
}

function expectOutside(result: ReadResult): void {
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/outside the user workspace/);
  expect(result.text).toBeUndefined();
}

it('lists registered assistant outputs and rechecks the workspace before file actions', async () => {
  const { cid, spaceId } = await makePersonalConversation();
  const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
  const root = await getConversationWorkspacePath(UID, cid);
  fs.mkdirSync(root, { recursive: true });
  const report = path.join(root, 'expense-review.md');
  const outside = path.join(unrelatedDir, 'private.md');
  fs.writeFileSync(report, 'Verified total: 1000.00');
  fs.writeFileSync(outside, 'Private text');
  const { conversationLayout } = await import('../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  await appendJsonlAtomic(conversationLayout(UID, cid).messageFile, {
    id: 'produced-review', ts: '2026-12-10T00:00:00.000Z', from: ASSISTANT, to: ['user'],
    text: 'Review complete', produced: [report, outside],
  });
  const scope = { assistantId: ASSISTANT, spaceId };
  const request = <T>(channel: string, payload: object) =>
    invoke({ sender: trustedIpcSender() }, { channel, payload }) as unknown as Promise<T>;
  const list = await request<{ artifacts: Array<{ id: string; cid: string; name: string; kind: string }> }>('personal_bot.artifacts_list', scope);
  expect(list.artifacts).toEqual([expect.objectContaining({ cid, name: 'expense-review.md', kind: 'file' })]);
  expect(JSON.stringify(list)).not.toContain(report);
  const target = { ...scope, cid, id: list.artifacts[0].id };
  expect(await request('personal_bot.artifact_action', { ...target, action: 'preview' })).toMatchObject({
    ok: true, preview: { kind: 'text', text: 'Verified total: 1000.00' },
  });
  const { dialog, shell } = await import('electron');
  const sourceId = 'message:produced-review';
  const { clipboard } = await import('electron');
  const act = (action: string, args = {}) => request('personal_bot.artifact_action', { ...target, sourceId, action, ...args });
  expect(await act('browser', { path: 'story.html' })).toMatchObject({ ok: false });
  expect(await act('copyPath', { sourceId: 'message:other' })).toMatchObject({ ok: false });
  expect(clipboard.writeText).not.toHaveBeenCalled();
  expect(await act('copyPath', { path: outside })).toMatchObject({ ok: true, copied: true });
  expect(clipboard.writeText).toHaveBeenLastCalledWith(report);
  expect(await act('copyContent', { path: outside })).toMatchObject({ ok: true, copied: true });
  expect(clipboard.writeText).toHaveBeenLastCalledWith('Verified total: 1000.00');
  expect(await act('matchesSource', { source: 'different' })).toMatchObject({ matches: false });
  expect(await act('matchesSource', { source: 'Verified total: 1000.00\r\n' })).toMatchObject({ matches: true });
  expect(await request('personal_bot.artifact_action', { ...target, sourceId: 'message:other', action: 'reveal' })).toMatchObject({ ok: false });
  expect(shell.showItemInFolder).not.toHaveBeenCalledWith(report);
  expect(await request('personal_bot.artifact_action', { ...target, sourceId, action: 'reveal', path: outside })).toMatchObject({ ok: true, opened: true });
  expect(shell.showItemInFolder).toHaveBeenCalledWith(report);
  expect(shell.showItemInFolder).not.toHaveBeenCalledWith(outside);
  expect(await request('personal_bot.artifact_action', { ...target, action: 'open' })).toMatchObject({ ok: true, opened: true });
  expect(shell.openPath).toHaveBeenCalledWith(report);
  const saved = path.join(unrelatedDir, 'user-chosen-download.md');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: saved });
  expect(await request('personal_bot.artifact_action', { ...target, action: 'download' })).toMatchObject({ ok: true, canceled: false });
  expect(fs.readFileSync(saved, 'utf8')).toBe('Verified total: 1000.00');
  const spaces = await import('../../../src/main/features/spaces');
  vi.mocked(dialog.showSaveDialog).mockImplementationOnce(async () => {
    await spaces.removeSpaceResource(UID, spaceId, 'agent', ASSISTANT);
    return { canceled: false, filePath: saved + '.revoked' };
  });
  expect(await request('personal_bot.artifact_action', { ...target, action: 'download' })).toMatchObject({ ok: false });
  expect(fs.existsSync(saved + '.revoked')).toBe(false);
  expect(await request('personal_bot.artifact_action', { ...target, action: 'preview' })).toMatchObject({ ok: false });
  expect(await request('personal_bot.artifact_action', { ...target, sourceId, action: 'reveal' })).toMatchObject({ ok: false });
  for (const action of ['copyPath', 'copyContent', 'matchesSource']) expect(await act(action)).toMatchObject({ ok: false });
  expect(clipboard.writeText).toHaveBeenCalledTimes(2);
});

it('binds older timeline links to the exact message and distinguishes repeated file names beyond the detail limit', async () => {
  const { cid, spaceId } = await makePersonalConversation();
  const root = await (await import('../../../src/main/features/group_chat/conv_workspace')).getConversationWorkspacePath(UID, cid);
  const { conversationLayout } = await import('../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  const { readPersonalBotThreadPage } = await import('../../../src/main/features/personal_bot_thread');
  const service = await import('../../../src/main/features/personal_bot_artifacts');
  const history = conversationLayout(UID, cid).messageFile;
  const files = ['first', 'second'].map(folder => path.join(root, folder, 'story.html'));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<html>Example</html>');
  }
  await appendJsonlAtomic(history, { id: 'older', from: ASSISTANT, ts: '2026-12-10T00:00:00Z', produced: [...files, files[0]] });
  const recent = Array.from({ length: 101 }, (_, index) => path.join(root, `new-${index}.md`));
  for (const file of recent) fs.writeFileSync(file, 'new');
  await appendJsonlAtomic(history, { id: 'newer', from: ASSISTANT, ts: '2026-12-11T00:00:00Z', produced: recent });
  const page = await readPersonalBotThreadPage(UID, { assistantId: ASSISTANT, filter: { kind: 'current-space', spaceId } });
  const original = page.items.find(item => item.origin.messageId === 'older')!;
  expect(original.outputs).toHaveLength(2);
  expect(JSON.stringify(original.outputs)).not.toContain(root);
  for (const [index, row] of original.outputs!.entries()) {
    expect(row).toMatchObject({ name: 'story.html', kind: 'file', previewable: true });
    const target = { assistantId: ASSISTANT, spaceId, cid, id: row.id, sourceId: original.origin.sourceId };
    expect((await service.resolvePersonalBotArtifact(UID, target)).output.path).toBe(files[index]);
    const compare = (source: string) => invoke({ sender: trustedIpcSender() }, { channel: 'personal_bot.artifact_action',
      payload: { ...target, action: 'matchesSource', source } });
    const pageText = '<html>\n  <p>"Hello"</p>\n</html>\n';
    fs.writeFileSync(files[index], pageText);
    expect(await compare('<html>\n<p>“Hello”</p>\n</html>')).toMatchObject({ matches: true });
    expect(await compare(pageText.replace('Hello', 'Goodbye'))).toMatchObject({ matches: false });
    for (const tag of ['script', 'pre', 'textarea']) {
      fs.writeFileSync(files[index], `<html><${tag}>\n  value\n</${tag}></html>`);
      expect(await compare(`<html><${tag}>\nvalue\n</${tag}></html>`)).toMatchObject({ matches: false });
    }
    await expect(service.resolvePersonalBotArtifact(UID, { ...target, sourceId: 'message:newer' })).rejects.toThrow();
    fs.unlinkSync(files[index]);
    await expect(service.resolvePersonalBotArtifact(UID, target)).rejects.toThrow();
  }
});

it('revalidates a recorded preview on every read and never accepts a local path from its URL', async () => {
  const { cid, spaceId } = await makePersonalConversation();
  const root = await (await import('../../../src/main/features/group_chat/conv_workspace')).getConversationWorkspacePath(UID, cid);
  fs.mkdirSync(root, { recursive: true });
  const image = path.join(root, 'private #1.png');
  fs.writeFileSync(image, Buffer.from([137, 80, 78, 71]));
  const { conversationLayout } = await import('../../../src/main/util/project-layout');
  await (await import('../../../src/main/storage')).appendJsonlAtomic(conversationLayout(UID, cid).messageFile, {
    id: 'image-review', ts: '2026-12-10T00:00:00.000Z', from: ASSISTANT, to: ['user'], produced: [image],
  });
  const service = await import('../../../src/main/features/personal_bot_artifacts');
  const scope = { assistantId: ASSISTANT, spaceId };
  const [item] = await service.listPersonalBotArtifacts(UID, scope);
  const result = await invoke({ sender: trustedIpcSender() }, { channel: 'personal_bot.artifact_action',
    payload: { ...scope, cid, id: item.id, action: 'preview' } });
  const url = `chat-media://output/${cid}/${item.id}`;
  expect(result).toMatchObject({ ok: true, preview: { kind: 'image', url } });
  const proof = await service.resolvePersonalBotPreviewMedia(UID, url);
  expect(proof).toMatchObject({ path: image, mime: 'image/png', size: 4 });
  for (const invalid of [url + '?path=' + image, url + '/extra', url.replace('output', 'local'),
    url.replace(cid, 'other'), url.replace(item.id, 'a'.repeat(64))]) {
    await expect(service.resolvePersonalBotPreviewMedia(UID, invalid)).rejects.toThrow();
  }
  await (await import('../../../src/main/features/spaces')).removeSpaceResource(UID, spaceId, 'agent', ASSISTANT);
  expect(proof.assertCurrent).toThrow();
  await expect(service.resolvePersonalBotPreviewMedia(UID, url)).rejects.toThrow();
});

it('exports a recorded web output with its dependent assets intact', async () => {
  const { cid, spaceId } = await makePersonalConversation();
  const { warmConversationSpace } = await import('../../../src/main/features/chat_attachments');
  await warmConversationSpace(UID, cid);
  const { createArtifact } = await import('../../../src/main/features/chat_artifacts');
  const packageEntry = createArtifact(UID, cid, ASSISTANT, { title: 'Expense summary', files: [
    { path: 'index.html', content: '<link rel="stylesheet" href="assets/report.css"><p>Expense summary</p>' },
    { path: 'assets/report.css', content: 'p { color: green; }' },
  ] });
  if (!packageEntry.ok) throw new Error('web output fixture did not save');
  const { conversationLayout } = await import('../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  await appendJsonlAtomic(conversationLayout(UID, cid).messageFile, {
    id: 'interactive-review', ts: '2026-12-10T00:00:00.000Z', from: ASSISTANT, to: ['user'],
    text: 'Summary attached', artifacts: [{ id: packageEntry.artifactId, title: packageEntry.title, agent_id: ASSISTANT }],
  });
  const scope = { assistantId: ASSISTANT, spaceId };
  const request = <T>(channel: string, payload: object) =>
    invoke({ sender: trustedIpcSender() }, { channel, payload }) as unknown as Promise<T>;
  const list = await request<{ artifacts: Array<{ id: string; cid: string; name: string; kind: string }> }>('personal_bot.artifacts_list', scope);
  expect(list.artifacts).toEqual([expect.objectContaining({ cid, name: 'Expense summary', kind: 'web' })]);
  const target = { ...scope, cid, id: list.artifacts[0].id };
  for (const action of ['copyPath', 'copyContent', 'reveal']) {
    expect(await request('personal_bot.artifact_action', { ...target, action })).toMatchObject({ ok: false });
  }
  expect(await request('personal_bot.artifact_action', { ...target, action: 'matchesSource',
    source: '<link rel="stylesheet" href="assets/report.css"><p>Expense summary</p>' })).toMatchObject({ matches: true });
  expect(await request('personal_bot.artifact_action', { ...target, action: 'preview' })).toMatchObject({ ok: true, preview: {
    kind: 'frame', url: `chat-app://cid/${cid}/${packageEntry.artifactId}/index.html`,
  } });
  const { dialog } = await import('electron');
  const saved = path.join(unrelatedDir, 'Expense summary.zip');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: saved });
  expect(await request('personal_bot.artifact_action', { ...target, action: 'download' })).toMatchObject({ ok: true, canceled: false });
  const { default: AdmZip } = await import('adm-zip');
  const zip = new AdmZip(saved);
  expect(zip.getEntries().map(entry => entry.entryName).sort()).toEqual(['assets/report.css', 'index.html']);
  expect(zip.readAsText('assets/report.css')).toBe('p { color: green; }');
});

describe('produced.readText original owner safety', () => {
  it.runIf(DIRECTORY_LINKS_SUPPORTED).each(['space imports', 'conversation workspace'] as const)(
    'rejects a %s directory symlink into an unrelated temp directory', async (kind) => {
      const { cid, spaceId } = await makePersonalConversation();
      const paths = await import('../../../src/main/paths');
      const resolver = await import('../../../src/main/features/group_chat/conv_workspace');
      const root = kind === 'space imports'
        ? path.join(paths.spaceContentDir(UID, spaceId), 'imports')
        : await resolver.getConversationWorkspacePath(UID, cid);
      // No cid for imports; no spaceId for the workspace. Each exercises its
      // own original lexical fallback after the realpath sandbox rejects it.
      const scope = kind === 'space imports' ? { spaceId } : { cid };
      fs.mkdirSync(root, { recursive: true });
      const local = path.join(root, 'allowed.md');
      fs.writeFileSync(local, 'legitimate scoped text');
      expect(await readText({ ...scope, path: local })).toMatchObject({
        ok: true, text: 'legitimate scoped text',
      });

      fs.writeFileSync(path.join(unrelatedDir, 'private.md'), 'unapproved private bytes');
      const link = path.join(root, 'linked-folder');
      fs.symlinkSync(unrelatedDir, link, DIRECTORY_LINK_TYPE);
      const candidate = path.join(link, 'private.md');
      const { isPathAllowed } = await import('../../../src/main/util/path-sandbox');
      const { _ipcFileSandboxAllowedRootsForTest } = await import('../../../src/main/ipc/index');
      expect(isPathAllowed(candidate, await _ipcFileSandboxAllowedRootsForTest(UID, scope))).toBe(false);
      expect(isPathAllowed(candidate, [root])).toBe(false);
      expectOutside(await readText({ ...scope, path: candidate }));
    },
  );

  it('rejects an unapproved path named only by a source-bound personal bot produced[] string', async () => {
    const { cid, spaceId } = await makePersonalConversation();
    const candidate = path.join(unrelatedDir, 'not-a-published-output.md');
    fs.writeFileSync(candidate, 'private bytes never approved for this assistant');
    // Seed the real message store with a matching source snapshot, but no
    // host-verified write/publication receipt. A string is not a read grant.
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const { appendJsonlAtomic } = await import('../../../src/main/storage');
    const message = {
      id: 'fake-produced-message', ts: '2026-12-03T00:00:00.000Z',
      from: ASSISTANT, to: ['user'], text: 'Claimed output', turn_end: true,
      run_id: 'fake-produced-run', turn_id: 'fake-produced-turn',
      source_scope: { version: 1, assistant_id: ASSISTANT, workspace_id: spaceId },
      produced: [candidate],
    };
    await appendJsonlAtomic(conversationLayout(UID, cid).messageFile, message);
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.getConversation(UID, cid)).toMatchObject({ personal_bot_agent_id: ASSISTANT, space_id: spaceId });
    expect(await chats.getMessages(UID, cid)).toContainEqual(expect.objectContaining(message));
    const { isPathAllowed } = await import('../../../src/main/util/path-sandbox');
    const { _ipcFileSandboxAllowedRootsForTest } = await import('../../../src/main/ipc/index');
    expect(isPathAllowed(candidate, await _ipcFileSandboxAllowedRootsForTest(UID, { cid }))).toBe(false);
    expectOutside(await readText({ cid, path: candidate }));
  });

  it.each(['missing', 'deleted'] as const)(
    'rejects surviving produced[] JSONL when its conversation owner is %s', async (owner) => {
      const chats = await import('../../../src/main/features/chats');
      const binding = owner === 'deleted' ? await makePersonalConversation() : null;
      const cid = binding?.cid ?? 'missing-produced-owner';
      const candidate = path.join(unrelatedDir, 'surviving-produced.md');
      fs.writeFileSync(candidate, 'private bytes outside every approved root');
      const { conversationLayout } = await import('../../../src/main/util/project-layout');
      const { appendJsonlAtomic, readJson } = await import('../../../src/main/storage');
      const layout = conversationLayout(UID, cid);
      const message = {
        id: 'surviving-produced-message', ts: '2026-12-03T00:00:00.000Z',
        from: ASSISTANT, to: ['user'], text: 'Old claimed output', turn_end: true,
        run_id: 'surviving-produced-run', turn_id: 'surviving-produced-turn',
        source_scope: { version: 1, assistant_id: ASSISTANT, workspace_id: binding?.spaceId ?? null },
        produced: [candidate],
      };
      await appendJsonlAtomic(layout.messageFile, message);
      if (owner === 'deleted') {
        expect(await chats.getConversation(UID, cid)).toMatchObject({ personal_bot_agent_id: ASSISTANT });
        const survivingBytes = fs.readFileSync(layout.messageFile);
        expect(await chats.deleteConversation(UID, cid)).toBe(true);
        // Model old message bytes arriving after deletion through partial sync
        // or recovery. Keep the real deletion tombstone; restore no owner.
        fs.writeFileSync(layout.messageFile, survivingBytes);
        const index = await readJson<Array<{ conversation_id: string; deleted_at?: string }>>(layout.indexFile, []);
        expect(index.find(row => row.conversation_id === cid)?.deleted_at).toBeTruthy();
      }
      expect(await chats.getConversation(UID, cid)).toBeNull();
      expect(await chats.getConversationSourceSnapshot(UID, cid)).toBeNull();
      expect(await chats.getMessages(UID, cid)).toContainEqual(expect.objectContaining(message));
      const { isPathAllowed } = await import('../../../src/main/util/path-sandbox');
      const { _ipcFileSandboxAllowedRootsForTest } = await import('../../../src/main/ipc/index');
      expect(isPathAllowed(candidate, await _ipcFileSandboxAllowedRootsForTest(UID, { cid }))).toBe(false);
      expectOutside(await readText({ cid, path: candidate }));
    },
  );

  it('preserves recorded produced[] reads for a live ordinary conversation outside its workspace', async () => {
    const chats = await import('../../../src/main/features/chats');
    const conversation = await chats.createConversation(UID, { title: 'Ordinary legacy output' });
    const cid = conversation.conversation_id;
    const candidate = path.join(unrelatedDir, 'ordinary-legacy-output.md');
    fs.writeFileSync(candidate, 'ordinary legacy produced bytes');
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const { appendJsonlAtomic } = await import('../../../src/main/storage');
    const message = {
      id: 'ordinary-produced-message', ts: '2026-12-03T00:00:00.000Z',
      from: 'commander', to: ['user'], text: 'Legacy output', produced: [candidate],
    };
    await appendJsonlAtomic(conversationLayout(UID, cid).messageFile, message);
    const owner = await chats.getConversation(UID, cid);
    expect(owner?.conversation_id).toBe(cid);
    expect(owner?.deleted_at).toBeFalsy();
    expect(owner?.personal_bot_agent_id).toBeFalsy();
    expect(await chats.getMessages(UID, cid)).toContainEqual(expect.objectContaining(message));
    const { isPathAllowed } = await import('../../../src/main/util/path-sandbox');
    const { _ipcFileSandboxAllowedRootsForTest } = await import('../../../src/main/ipc/index');
    expect(isPathAllowed(candidate, await _ipcFileSandboxAllowedRootsForTest(UID, { cid }))).toBe(false);
    expect(await readText({ cid, path: candidate })).toMatchObject({ ok: true, text: 'ordinary legacy produced bytes' });
  });

  it('keeps a genuine original published snapshot readable without a produced[] string', async () => {
    const { cid } = await makePersonalConversation();
    const snapshots = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
    const source = path.join(workspace, 'verified.md');
    fs.writeFileSync(source, 'verified published bytes');
    const version = await snapshots.snapshotPublishedOutput(UID, cid, source, [workspace]);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    const snapshot = snapshots.publishedOutputSnapshotPath(UID, cid, version!, path.basename(source));
    if (!snapshot) throw new Error('original snapshot owner returned no path');
    fs.unlinkSync(source);
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.getMessages(UID, cid)).toEqual([]);
    expect(snapshots.isPublishedOutputStoragePath(snapshot)).toBe(true);
    expect(snapshots.isPublishedOutputSnapshot(UID, cid, snapshot)).toBe(true);
    const { isPathAllowed } = await import('../../../src/main/util/path-sandbox');
    const { _ipcFileSandboxAllowedRootsForTest } = await import('../../../src/main/ipc/index');
    expect(isPathAllowed(snapshot, await _ipcFileSandboxAllowedRootsForTest(UID, { cid }))).toBe(false);
    expect(await readText({ cid, path: snapshot })).toMatchObject({ ok: true, text: 'verified published bytes' });
  });
});
