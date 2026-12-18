import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

// T02e: registered Main IPC, with the same boundary setup as
// produced-readText-safety.test.ts. Source/agent/space/workspace/storage and
// publication owners stay real. Parent owns RED; no production changes here.
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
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

const UID = 'u-personal-preview-scope';
type ReadResult = { ok: boolean; error?: string; text?: string; size?: number };
type Invoke = (event: unknown, request: unknown) => Promise<ReadResult>;
let invoke: Invoke;
let dataDir: string;
let workspace: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-preview-data-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-preview-workspace-'));
  process.env.COGSEED_WORKSPACE_ROOT = dataDir;
  vi.resetModules();
  vi.clearAllMocks();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
  const userWorkspace = await import('../../../src/main/features/user_workspace');
  userWorkspace.setWorkspacePath(UID, workspace);
  // The existing account-wide full-access posture cannot widen a personal
  // source's fixed space. No new permission mode or authorization mock.
  const permissions = await import('../../../src/main/features/permissions');
  permissions.setLocalExecMode('all_files_auto');
  expect(permissions.getLocalExecMode()).toBe('all_files_auto');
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
    for (const dir of [dataDir, workspace]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readText(cid: string, file: string): Promise<ReadResult> {
  return invoke({ sender: trustedIpcSender() }, {
    channel: 'produced.readText', payload: { cid, path: file },
  });
}

async function makeSource() {
  const agents = await import('../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, {
    name: 'Preview scope assistant', description: 'Read only the current source space.',
  });
  if (!agent) throw new Error('actual assistant definition was not created');
  const root = path.join(workspace, 'fixed-space');
  fs.mkdirSync(root, { recursive: true });
  const spaces = await import('../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, {
    name: 'Fixed preview space', projectDir: root, extra_agents: [agent.agent_id],
  });
  if (!created.ok) throw new Error('actual space precondition failed');
  const spaceId = created.space.space_id;
  // Prove real registry membership, rather than the fake ASSISTANT id used
  // by the older path-only safety fixture.
  const { validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
  await validatePersonalBotSpace(UID, spaceId, agent.agent_id, undefined, 'read');
  const chats = await import('../../../src/main/features/chats');
  const { conversation } = await chats.ensurePersonalBotConversation(UID, agent.agent_id, spaceId);
  const cid = conversation.conversation_id;
  const title = 'SOURCE_TITLE_PRIVATE_PREVIEW';
  await chats.updateConversation(UID, cid, { title });
  const snapshot = await chats.getConversationSourceSnapshot(UID, cid);
  expect(snapshot?.conversation).toMatchObject({
    personal_bot_agent_id: agent.agent_id, space_id: spaceId, title,
  });
  snapshot!.assertCurrent();
  return { cid, root, title, spaceId, assistantId: agent.agent_id };
}

function expectDenied(result: ReadResult, privateBytes: string): void {
  expect(result.ok).toBe(false);
  expect(result.text).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(privateBytes);
  expect(JSON.stringify(result)).not.toContain('SOURCE_TITLE_PRIVATE_PREVIEW');
}

describe('personal produced.readText source ceiling through registered IPC', () => {
  it('keeps scoped files, current attachments and verified snapshots readable but rejects a default-workspace sibling under global full access', async () => {
    const { cid, root } = await makeSource();
    const scoped = path.join(root, 'scoped.md');
    fs.writeFileSync(scoped, 'valid fixed-space bytes');
    expect(await readText(cid, scoped)).toMatchObject({ ok: true, text: 'valid fixed-space bytes' });

    const { chatAttachmentDirForConversation } = await import('../../../src/main/util/project-layout');
    const attachments = chatAttachmentDirForConversation(UID, cid);
    fs.mkdirSync(attachments, { recursive: true });
    const attachment = path.join(attachments, 'current.md');
    fs.writeFileSync(attachment, 'valid current attachment');
    expect(await readText(cid, attachment)).toMatchObject({ ok: true, text: 'valid current attachment' });

    const snapshots = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
    const source = path.join(root, 'published.md');
    fs.writeFileSync(source, 'verified fixed-space publication');
    const version = await snapshots.snapshotPublishedOutput(UID, cid, source, [root]);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    const published = snapshots.publishedOutputSnapshotPath(UID, cid, version!, path.basename(source));
    if (!published) throw new Error('original publication owner returned no snapshot');
    fs.unlinkSync(source);
    expect(snapshots.isPublishedOutputSnapshot(UID, cid, published)).toBe(true);
    expect(await readText(cid, published)).toMatchObject({ ok: true, text: 'verified fixed-space publication' });

    const sibling = path.join(workspace, 'another-source-private.md');
    const privateBytes = 'DEFAULT_SIBLING_PRIVATE_BYTES';
    fs.writeFileSync(sibling, privateBytes);
    // Both files are beneath the user default, but only one belongs to this
    // fixed source. The IPC union must not turn the default into an override.
    expectDenied(await readText(cid, sibling), privateBytes);
  });

  it('preserves an original verified snapshot after its mutable bound folder disappears, without reviving direct paths or revoked sources', async () => {
    const { cid, root, spaceId, assistantId } = await makeSource();
    const snapshots = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
    const chats = await import('../../../src/main/features/chats');
    const spaces = await import('../../../src/main/features/spaces');
    const { resolvePersonalBotAgent, validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
    const { conversationLayout, chatAttachmentDirForConversation } = await import('../../../src/main/util/project-layout');
    const { spaceMetaFile } = await import('../../../src/main/paths');
    const source = path.join(root, 'frozen-deliverable.md');
    const frozenBytes = 'ORIGINAL_UID_CID_FROZEN_DELIVERABLE';
    fs.writeFileSync(source, frozenBytes);
    const version = await snapshots.snapshotPublishedOutput(UID, cid, source, [root]);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    const published = snapshots.publishedOutputSnapshotPath(UID, cid, version!, path.basename(source));
    if (!published) throw new Error('original publication owner returned no snapshot');
    expect(await readText(cid, published)).toMatchObject({ ok: true, text: frozenBytes });

    // Preserve the attachment-denial boundary while only the immutable
    // publication lane becomes independent of the missing execution folder.
    const attachments = chatAttachmentDirForConversation(UID, cid);
    fs.mkdirSync(attachments, { recursive: true });
    const attachment = path.join(attachments, 'surviving-attachment.md');
    const attachmentBytes = 'ATTACHMENT_WITHOUT_LIVE_WORKSPACE';
    fs.writeFileSync(attachment, attachmentBytes);
    expect(await readText(cid, attachment)).toMatchObject({ ok: true, text: attachmentBytes });

    const external = path.join(workspace, 'external-unpublished.md');
    const externalBytes = 'EXTERNAL_UNPUBLISHED_PRIVATE_BYTES';
    fs.writeFileSync(external, externalBytes);
    fs.rmSync(root, { recursive: true, force: true });
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(source)).toBe(false);
    // Only the mutable cwd is gone. Original source, definition and effective
    // read membership remain live; no execution-folder grant is synthesized.
    const live = await chats.getConversationSourceSnapshot(UID, cid);
    expect(live?.conversation).toMatchObject({ personal_bot_agent_id: assistantId, space_id: spaceId });
    live!.assertCurrent();
    expect((await resolvePersonalBotAgent(UID, assistantId)).agent_id).toBe(assistantId);
    await validatePersonalBotSpace(UID, spaceId, assistantId, undefined, 'read');
    expect(snapshots.isPublishedOutputStoragePath(published)).toBe(true);
    expect(snapshots.isPublishedOutputSnapshot(UID, cid, published)).toBe(true);
    expect(snapshots.isPublishedOutputSnapshot(UID, 'another-preview-cid', published)).toBe(false);
    expect(fs.readFileSync(published, 'utf8')).toBe(frozenBytes);
    expectDenied(await readText(cid, source), frozenBytes);
    expectDenied(await readText(cid, external), externalBytes);
    expect(fs.readFileSync(attachment, 'utf8')).toBe(attachmentBytes);
    expectDenied(await readText(cid, attachment), attachmentBytes);
    // Parent RED should fail here for the cwd prerequisite, rather than for a
    // missing snapshot, fake assistant, wrong cid or revoked read membership.
    expect(await readText(cid, published)).toMatchObject({ ok: true, text: frozenBytes });

    // Frozen bytes are history, not a perpetual grant. Keep the original
    // snapshot on disk while independently removing each live authority.
    const layout = conversationLayout(UID, cid);
    const meta = spaceMetaFile(UID, spaceId);
    const originalIndex = fs.readFileSync(layout.indexFile);
    const originalSpace = fs.readFileSync(meta);
    const originalConversationMeta = fs.existsSync(layout.metaFile) ? fs.readFileSync(layout.metaFile) : null;
    const rows = JSON.parse(originalIndex.toString('utf8')) as Array<{ conversation_id: string }>;
    for (const state of ['missing-source', 'revoked-member', 'missing-space'] as const) {
      try {
        if (state === 'missing-source') {
          fs.writeFileSync(layout.indexFile, JSON.stringify(rows.filter(row => row.conversation_id !== cid)));
          // T01 now legitimately recovers a meta-only source. Remove BOTH
          // authoritative representations for this missing-source fixture;
          // retaining meta must not be reclassified as unavailable history.
          fs.rmSync(layout.metaFile, { force: true });
          expect(await chats.getConversationSourceSnapshot(UID, cid)).toBeNull();
        } else if (state === 'revoked-member') {
          expect((await spaces.removeSpaceResource(UID, spaceId, 'agent', assistantId)).ok).toBe(true);
          await expect(validatePersonalBotSpace(UID, spaceId, assistantId, undefined, 'read')).rejects.toThrow();
        } else {
          fs.unlinkSync(meta);
          expect(await spaces.getSpace(UID, spaceId)).toBeNull();
        }
        expect(snapshots.isPublishedOutputSnapshot(UID, cid, published)).toBe(true);
        expect(fs.readFileSync(published, 'utf8')).toBe(frozenBytes);
        const denied = await readText(cid, published);
        expect(denied.ok, `${state} must revoke even a surviving verified snapshot`).toBe(false);
        expectDenied(denied, frozenBytes);
      } finally {
        fs.writeFileSync(layout.indexFile, originalIndex);
        fs.writeFileSync(meta, originalSpace);
        if (originalConversationMeta === null) fs.rmSync(layout.metaFile, { force: true });
        else fs.writeFileSync(layout.metaFile, originalConversationMeta);
      }
    }
  });

  it('does not revive preview title/body from warmed roots when the authoritative source is missing, deleted or unreadable', async () => {
    const { cid, root, title } = await makeSource();
    const chats = await import('../../../src/main/features/chats');
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, cid);
    const privateBytes = 'CACHED_SOURCE_PRIVATE_BODY';
    const file = path.join(root, 'surviving-preview.md');
    fs.writeFileSync(file, `${title}\n${privateBytes}`);
    const originalIndex = fs.readFileSync(layout.indexFile);
    const originalMeta = fs.existsSync(layout.metaFile) ? fs.readFileSync(layout.metaFile) : null;
    const rows = JSON.parse(originalIndex.toString('utf8')) as Array<{
      conversation_id: string; deleted_at?: string;
    }>;
    expect(rows.some(row => row.conversation_id === cid)).toBe(true);

    for (const state of ['missing', 'deleted', 'unreadable'] as const) {
      // Warm the original enriched-list/path caches, then model an external
      // sync/recovery edit of the authoritative source. Do not reset caches or
      // stub getConversation/allowed roots into the desired answer.
      expect(await chats.listConversations(UID)).toContainEqual(expect.objectContaining({ conversation_id: cid, title }));
      expect(await readText(cid, file)).toMatchObject({ ok: true, text: `${title}\n${privateBytes}` });
      const changed = state === 'unreadable' ? '{ unreadable source index'
        : JSON.stringify(state === 'missing'
          ? rows.filter(row => row.conversation_id !== cid)
          : rows.map(row => row.conversation_id === cid
            ? { ...row, deleted_at: '2026-12-04T00:00:00.000Z' } : row));
      fs.writeFileSync(layout.indexFile, changed);
      // T01 recovers a meta-only conversation; remove meta alongside the index row
      // when modelling an authoritative missing source.
      if (state === 'missing') fs.rmSync(layout.metaFile, { force: true });
      try {
        // The file still exists inside the original default AND scoped roots;
        // existence and cached location are not a surviving source grant.
        expect(fs.readFileSync(file, 'utf8')).toBe(`${title}\n${privateBytes}`);
        const result = await readText(cid, file);
        expect(result.ok, `${state} source must reject cached preview roots`).toBe(false);
        expectDenied(result, privateBytes);
      } finally {
        fs.writeFileSync(layout.indexFile, originalIndex);
        if (originalMeta === null) fs.rmSync(layout.metaFile, { force: true });
        else fs.writeFileSync(layout.metaFile, originalMeta);
      }
    }
  });
});
