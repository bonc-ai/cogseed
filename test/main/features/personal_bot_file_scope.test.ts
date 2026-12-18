/** T02e short-read proof contracts at the real feature/store owners.
 * Parent owns first RED. No source/path/membership decision is mocked, no IPC
 * consumer is involved, and no model/client is started. Retarget cases retain
 * ONE short scope; the history case consumes ONLY its verified snapshot so an
 * execution-cwd lease cannot accidentally become a history-read prerequisite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Conversation } from '../../../src/main/features/chats';
import { DIRECTORY_SYMLINKS_SUPPORTED } from '../../helpers/fs-capabilities';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: {}, shell: {},
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'u-short-file-scope';
let tmp: string;
let base: string;
let ownerId: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-short-file-scope-')));
  process.env.COGSEED_WORKSPACE_ROOT = path.join(tmp, 'container');
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
  base = path.join(tmp, 'selected-base');
  fs.mkdirSync(base);
  const workspaces = await import('../../../src/main/features/user_workspace');
  expect(workspaces.setWorkspacePath(UID, base).ok).toBe(true);
  const agents = await import('../../../src/main/features/agents');
  const owner = await agents.createPersonalAssistantForUser(UID, {
    name: 'Short read scope assistant', description: 'Read within the original source scope.',
  });
  if (!owner) throw new Error('actual native assistant definition was not created');
  ownerId = owner.agent_id;
});

describe('T01 to execution workspace lease cross-root authority', () => {
  it('revokes the same execution lease when another real project index wins with a stronger tombstone while the original row, meta and directory survive', async () => {
    const chats = await import('../../../src/main/features/chats');
    const resolver = await import('../../../src/main/features/group_chat/conv_workspace');
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const { projectMetaFile, projectChatIndexFile } = await import('../../../src/main/paths');
    const { writeJson } = await import('../../../src/main/storage');
    const conversation = await chats.createConversation(UID, {
      agentId: ownerId, personalBotAgentId: ownerId, personalBotDefaultScope: true,
    });
    const cid = conversation.conversation_id;
    const layout = conversationLayout(UID, cid, null);
    const originalIndex = fs.readFileSync(layout.indexFile);
    const oldRow = (JSON.parse(originalIndex.toString('utf8')) as Conversation[])
      .find(row => row.conversation_id === cid);
    if (!oldRow) throw new Error('original live compact-index row was not created');
    expect(oldRow.deleted_at).toBeUndefined();
    // Keep a genuine old recovery representation as well as the live index.
    // If current creation omits the legacy copy, seed only that absent file
    // through original storage; never replace existing/malformed metadata.
    if (!fs.existsSync(layout.metaFile)) await writeJson(layout.metaFile, oldRow);
    const originalMeta = fs.readFileSync(layout.metaFile);
    const root = await resolver.getConversationWorkspacePath(UID, cid);
    fs.mkdirSync(root, { recursive: true });
    const material = path.join(root, 'surviving-original.md');
    fs.writeFileSync(material, 'ORIGINAL_WORKSPACE_BYTES_STILL_PRESENT');
    const rootIdentity = fs.statSync(root);
    const originalState = optionalBytes(layout.stateFile);

    // Establish a real second physical root BEFORE capture. Only its compact
    // index's selected authority changes later, not the project directory set.
    const projectId = 'execution-lease-cross-root-winner';
    await writeJson(projectMetaFile(UID, projectId), {
      project_id: projectId, name: 'Cross-root execution authority', owner_uid: UID,
      created_at: oldRow.created_at, updated_at: oldRow.updated_at,
    });
    await writeJson(projectChatIndexFile(UID, projectId), []);
    expect((await chats.getConversationSourceSnapshot(UID, cid))?.conversation)
      .toMatchObject({ conversation_id: cid, personal_bot_agent_id: ownerId });
    const { capturePersonalBotExecutionWorkspaceScope } = await import('../../../src/main/features/personal_bot_file_scope');
    const lease = await capturePersonalBotExecutionWorkspaceScope(UID, cid, {
      actorId: ownerId, requirePersonal: true,
    });
    if (!lease) throw new Error('original personal execution lease was not captured');
    expect(lease.root).toBe(fs.realpathSync(root));
    expect(() => lease.assertCurrent()).not.toThrow();

    // Same original sync-shaped rank fixture as T01: a later action and higher
    // revision. The original source reader, not a copied merge/rank function,
    // decides whether this tombstone supersedes the old live source.
    const newer = new Date(Math.max(Date.parse(oldRow.created_at), Date.parse(oldRow.updated_at)) + 1000).toISOString();
    await writeJson(projectChatIndexFile(UID, projectId), [{
      ...oldRow, project_id: projectId, updated_at: newer, deleted_at: newer,
      _sync_rev: (oldRow._sync_rev || 0) + 1,
    }]);
    expect(await chats.getConversationSourceSnapshot(UID, cid)).toBeNull();
    expect(fs.readFileSync(layout.indexFile)).toEqual(originalIndex);
    expect(fs.readFileSync(layout.metaFile)).toEqual(originalMeta);
    expect(optionalBytes(layout.stateFile)).toBe(originalState);
    const currentRoot = fs.statSync(root);
    expect(currentRoot.isDirectory()).toBe(true);
    expect(currentRoot.dev).toBe(rootIdentity.dev);
    expect(currentRoot.ino).toBe(rootIdentity.ino);
    expect(fs.readFileSync(material, 'utf8')).toBe('ORIGINAL_WORKSPACE_BYTES_STILL_PRESENT');
    // This is a new T01 -> long-lease counterexample, not evidence that earlier
    // bounded PASS certified all T02 source consistency. Never recapture this
    // lease, invalidate its caches, or substitute a caller-authored policy.
    expect(() => lease.assertCurrent()).toThrow(/E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE/);
  });
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest(UID);
    (await import('../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    vi.restoreAllMocks();
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function optionalBytes(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : null;
}

describe('personal short file scope original authority', () => {
  it.runIf(DIRECTORY_SYMLINKS_SUPPORTED).each(['implicit', 'explicit'] as const)(
    'revokes the same short scope after its original %s logical workspace retargets, even while canonical A survives', async (selection) => {
      const chats = await import('../../../src/main/features/chats');
      const resolver = await import('../../../src/main/features/group_chat/conv_workspace');
      const state = await import('../../../src/main/features/group_chat/state');
      const { conversationLayout } = await import('../../../src/main/util/project-layout');
      const { userWorkspaceConfigFile } = await import('../../../src/main/paths');
      const conversation = await chats.createConversation(UID, {
        agentId: ownerId, personalBotAgentId: ownerId, personalBotDefaultScope: true,
      });
      const cid = conversation.conversation_id;
      const a = path.join(base, 'A');
      const b = path.join(base, 'B');
      fs.mkdirSync(a); fs.mkdirSync(b);
      const fileA = path.join(a, 'private.md');
      fs.writeFileSync(fileA, 'ORIGINAL_CANONICAL_A_PRIVATE_BYTES');
      fs.writeFileSync(path.join(b, 'private.md'), 'RETARGETED_B_PRIVATE_BYTES');
      const logical = selection === 'implicit'
        ? await resolver.getConversationWorkspacePath(UID, cid)
        : path.join(base, 'explicit-choice');
      fs.symlinkSync(a, logical, 'dir');
      if (selection === 'explicit') await state.setCodingProjectDir(UID, cid, logical, { explicit: true });
      const source = await chats.getConversationSourceSnapshot(UID, cid);
      if (!source) throw new Error('original source was not created');
      expect(await resolver.resolveReceptionWorkspaceReadOnly(UID, cid, source.conversation, { includeLogicalRoot: true }))
        .toMatchObject({ root: a, logicalRoot: logical, source: selection === 'implicit' ? 'default' : 'explicit' });
      const { capturePersonalBotFileScope } = await import('../../../src/main/features/personal_bot_file_scope');
      const scope = await capturePersonalBotFileScope(UID, cid);
      expect(scope.allowsPath(fileA)).toBe(true);
      expect(() => scope.assertCurrent()).not.toThrow();
      const layout = conversationLayout(UID, cid);
      const authorityFiles = [layout.indexFile, layout.metaFile, layout.stateFile, userWorkspaceConfigFile(UID)];
      const originalBytes = authorityFiles.map(optionalBytes);
      const identities = [base, a, b].map(dir => {
        const stat = fs.statSync(dir);
        return { dir, dev: stat.dev, ino: stat.ino };
      });

      // Only the original lexical landing changes. Reusing canonical A must
      // not conceal a different current workspace selection in the same scope.
      fs.unlinkSync(logical);
      fs.symlinkSync(b, logical, 'dir');
      expect(fs.realpathSync(logical)).toBe(b);
      expect((await resolver.resolveReceptionWorkspaceReadOnly(UID, cid, source.conversation))?.root).toBe(b);
      expect(authorityFiles.map(optionalBytes)).toEqual(originalBytes);
      source.assertCurrent();
      for (const identity of identities) {
        const current = fs.statSync(identity.dir);
        expect(current.isDirectory()).toBe(true);
        expect(current.dev).toBe(identity.dev);
        expect(current.ino).toBe(identity.ino);
      }
      expect(fs.readFileSync(fileA, 'utf8')).toBe('ORIGINAL_CANONICAL_A_PRIVATE_BYTES');
      // No scope refresh or new capture after the retarget.
      expect(() => scope.assertCurrent()).toThrow(/outside the user workspace/);
    },
  );

  it('keeps a snapshot-only short scope valid after its mutable bound directory disappears while original read authority remains live', async () => {
    const bound = path.join(tmp, 'mutable-bound-folder');
    fs.mkdirSync(bound);
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, {
      name: 'Historical snapshot space', projectDir: bound, extra_agents: [ownerId],
    });
    if (!created.ok) throw new Error('actual bound space was not created');
    const spaceId = created.space.space_id;
    const chats = await import('../../../src/main/features/chats');
    const { conversation } = await chats.ensurePersonalBotConversation(UID, ownerId, spaceId);
    const cid = conversation.conversation_id;
    const source = await chats.getConversationSourceSnapshot(UID, cid);
    if (!source) throw new Error('original source was not created');
    expect(source.conversation).toMatchObject({ personal_bot_agent_id: ownerId, space_id: spaceId });
    const resolver = await import('../../../src/main/features/group_chat/conv_workspace');
    expect((await resolver.resolveReceptionWorkspaceReadOnly(UID, cid, source.conversation))?.root).toBe(bound);
    const snapshots = await import('../../../src/main/features/cogseed_backend/published-output-snapshots');
    const original = path.join(bound, 'published.md');
    const publishedBytes = 'VERIFIED_UID_CID_HISTORY_WITHOUT_MUTABLE_CWD';
    fs.writeFileSync(original, publishedBytes);
    const version = await snapshots.snapshotPublishedOutput(UID, cid, original, [bound]);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    const published = snapshots.publishedOutputSnapshotPath(UID, cid, version!, path.basename(original));
    if (!published) throw new Error('original snapshot owner returned no path');
    expect(snapshots.isPublishedOutputSnapshot(UID, cid, published)).toBe(true);
    expect(snapshots.isPublishedOutputSnapshot(UID, 'different-history-cid', published)).toBe(false);
    const { capturePersonalBotFileScope } = await import('../../../src/main/features/personal_bot_file_scope');
    const scope = await capturePersonalBotFileScope(UID, cid);
    // Intentionally never admit original or any other mutable path to this
    // scope: its sole consumer is the write-backed UID/CID snapshot.
    expect(scope.allowsPath(published)).toBe(true);
    expect(() => scope.assertCurrent()).not.toThrow();
    fs.rmSync(bound, { recursive: true, force: true });
    expect(fs.existsSync(bound)).toBe(false);
    source.assertCurrent();
    const { validatePersonalBotSpace } = await import('../../../src/main/features/personal_bot');
    await validatePersonalBotSpace(UID, spaceId, ownerId, undefined, 'read');
    expect((await chats.getConversationSourceSnapshot(UID, cid))?.conversation)
      .toMatchObject({ personal_bot_agent_id: ownerId, space_id: spaceId });
    expect(snapshots.isPublishedOutputSnapshot(UID, cid, published)).toBe(true);
    expect(fs.readFileSync(published, 'utf8')).toBe(publishedBytes);
    // Retain the same original proof; history must not inherit the long
    // execution lease's requirement that the mutable working folder survives.
    expect(() => scope.assertCurrent()).not.toThrow();
    expect(scope.allowsPath(published)).toBe(true);
  });
});
