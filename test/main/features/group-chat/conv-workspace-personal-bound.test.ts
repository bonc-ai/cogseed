import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

// T02c RED contract: use the original conversation/space/state stores and
// workspace resolvers. Only logging is mocked; no model or client is involved.
// A personal binding becoming unavailable must not select a fallback, persist
// a workspace slug, migrate files, or grant fallback roots to result readers.
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 't02c-owner-user';
const OWNER = 't02c-owner';
const UNAVAILABLE = 'E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t02c-workspace-')));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = path.join(root, 'data');
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const { agentDefinitionFile } = await import('../../../../src/main/paths');
  const file = agentDefinitionFile(UID, OWNER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    agent_id: OWNER, name: 'Synthetic workspace owner', workflow: '',
    description_en: 'Synthetic workspace contract assistant',
    description_zh: '合成工作目录契约助手',
    created_at: '2026-12-03T00:00:00.000Z', updated_at: '2026-12-03T00:00:00.000Z',
  }));
});

afterEach(async () => {
  await drainMainRuntimeForTest(UID);
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

// Snapshot only the disposable fixture tree, including state/index bytes and
// directory names, so failed resolution cannot hide a migration or new root.
function diskSnapshot(dir = root): unknown {
  return fs.readdirSync(dir).sort().map(name => {
    const entry = path.join(dir, name);
    return [name, fs.statSync(entry).isDirectory()
      ? diskSnapshot(entry) : fs.readFileSync(entry).toString('base64')];
  });
}

async function fixture(personal = true) {
  const [spaces, chats, state, workspaces, paths, layout] = await Promise.all([
    import('../../../../src/main/features/spaces'),
    import('../../../../src/main/features/chats'),
    import('../../../../src/main/features/group_chat/state'),
    import('../../../../src/main/features/group_chat/conv_workspace'),
    import('../../../../src/main/paths'),
    import('../../../../src/main/util/project-layout'),
  ]);
  // A normal directory outside application data, never a system/temp root.
  const boundDir = path.join(root, 'owner-project');
  fs.mkdirSync(boundDir);
  fs.writeFileSync(path.join(boundDir, 'keep.txt'), 'owner material');
  const created = await spaces.createSpace(UID, {
    name: 'Synthetic bound workspace', projectDir: boundDir, extra_agents: [OWNER],
  });
  if (!created.ok) throw new Error('Bound space fixture creation failed');
  const sid = created.space.space_id;
  const conversation = await chats.createConversation(UID, {
    title: 'Synthetic bound task', agentId: OWNER, spaceId: sid,
    ...(personal ? { personalBotAgentId: OWNER } : {}),
  });
  const cid = conversation.conversation_id;
  expect((await chats.getConversation(UID, cid))?.personal_bot_agent_id)
    .toBe(personal ? OWNER : undefined);
  expect((await spaces.getSpace(UID, sid))?.project_dir).toBe(boundDir);
  const fallbackRoot = paths.spaceWorkspaceDir(UID, sid);
  const stateFile = layout.conversationLayout(UID, cid).stateFile;
  return { spaces, chats, state, workspaces, paths, sid, cid, boundDir, fallbackRoot, stateFile };
}

async function expectUnavailableWithoutMutation(f: Awaited<ReturnType<typeof fixture>>) {
  const before = diskSnapshot();
  const stateBefore = fs.existsSync(f.stateFile) ? fs.readFileSync(f.stateFile, 'utf8') : undefined;
  const fallbackBefore = fs.existsSync(f.fallbackRoot);
  // Read-only consumers must fail closed without calling the execution resolver.
  expect.soft(await f.workspaces.getConversationWorkspaceReadRoots(UID, f.cid)).toEqual([]);
  expect.soft(diskSnapshot()).toEqual(before);
  await expect.soft(f.workspaces.getConversationWorkspacePath(UID, f.cid))
    .rejects.toThrow(UNAVAILABLE);
  expect(fs.existsSync(f.fallbackRoot)).toBe(fallbackBefore);
  expect(fs.existsSync(f.stateFile) ? fs.readFileSync(f.stateFile, 'utf8') : undefined).toBe(stateBefore);
  expect(diskSnapshot()).toEqual(before);
}

describe('T02c: personal bound workspace must not fall back', () => {
  it('uses an actually unbound personal space own implicit workspace without granting another root or writing state', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const workspaces = await import('../../../../src/main/features/group_chat/conv_workspace');
    const state = await import('../../../../src/main/features/group_chat/state');
    const paths = await import('../../../../src/main/paths');
    const created = await spaces.createSpace(UID, {
      name: 'Synthetic genuinely unbound space', extra_agents: [OWNER],
    });
    if (!created.ok) throw new Error('Unbound space fixture creation failed');
    const sid = created.space.space_id;
    const stored = JSON.parse(fs.readFileSync(paths.spaceMetaFile(UID, sid), 'utf8'));
    expect(Object.prototype.hasOwnProperty.call(stored, 'project_dir')).toBe(false);
    const conversation = await chats.createConversation(UID, {
      title: 'Synthetic unbound personal task', agentId: OWNER,
      personalBotAgentId: OWNER, spaceId: sid,
    });
    const cid = conversation.conversation_id;
    const ownRoot = paths.spaceWorkspaceDir(UID, sid);
    const before = diskSnapshot();
    const roots = await workspaces.getConversationWorkspaceReadRoots(UID, cid);
    expect(roots).toHaveLength(1);
    expect(path.dirname(roots[0])).toBe(ownRoot);
    expect(roots).not.toContain(paths.DEFAULT_USER_WORKSPACE);
    expect(await workspaces.getConversationWorkspacePath(UID, cid)).toBe(roots[0]);
    expect((await state.readState(UID, cid)).workspace_dir).toBeUndefined();
    expect(diskSnapshot()).toEqual(before);
  });

  it('uses the valid owner-bound folder in place without choosing a slug or moving owner files', async () => {
    const f = await fixture();
    const before = diskSnapshot();
    expect(await f.workspaces.getConversationWorkspacePath(UID, f.cid)).toBe(f.boundDir);
    expect((await f.state.readState(UID, f.cid)).workspace_dir).toBeUndefined();
    expect(fs.readFileSync(path.join(f.boundDir, 'keep.txt'), 'utf8')).toBe('owner material');
    expect(diskSnapshot()).toEqual(before);
  });

  it('grants only the current personal bound read root without default-root access or state mutation', async () => {
    const f = await fixture();
    const unrelated = path.join(f.paths.DEFAULT_USER_WORKSPACE, 'unrelated.txt');
    fs.writeFileSync(unrelated, 'unrelated default workspace material');
    const before = diskSnapshot();
    expect(await f.workspaces.getConversationWorkspaceReadRoots(UID, f.cid)).toEqual([f.boundDir]);
    expect((await f.state.readState(UID, f.cid)).workspace_dir).toBeUndefined();
    expect(diskSnapshot()).toEqual(before);
  });

  it('rejects a deleted bound folder without fallback roots, directories or state writes', async () => {
    const f = await fixture();
    // Establish that this exact original binding was executable before removal.
    expect(await f.workspaces.getConversationWorkspacePath(UID, f.cid)).toBe(f.boundDir);
    fs.rmSync(f.boundDir, { recursive: true });
    expect((await f.spaces.getSpace(UID, f.sid))?.project_dir).toBe(f.boundDir);
    await expectUnavailableWithoutMutation(f);
    expect(fs.existsSync(f.boundDir)).toBe(false);
  });

  it('rejects an actually deleted space while retaining the original personal conversation binding', async () => {
    const f = await fixture();
    expect(await f.spaces.deleteSpace(UID, f.sid)).toEqual({ ok: true });
    expect(await f.spaces.getSpace(UID, f.sid)).toBeNull();
    expect(await f.chats.getConversation(UID, f.cid)).toMatchObject({
      personal_bot_agent_id: OWNER, space_id: f.sid,
    });
    await expectUnavailableWithoutMutation(f);
    expect(fs.readFileSync(path.join(f.boundDir, 'keep.txt'), 'utf8')).toBe('owner material');
  });

  it('preserves ordinary conversation binding and the original missing-folder fallback', async () => {
    const f = await fixture(false);
    expect(await f.workspaces.getConversationWorkspacePath(UID, f.cid)).toBe(f.boundDir);
    fs.rmSync(f.boundDir, { recursive: true });
    const fallback = await f.workspaces.getConversationWorkspacePath(UID, f.cid);
    expect(path.dirname(fallback)).toBe(f.fallbackRoot);
    expect((await f.state.readState(UID, f.cid)).workspace_dir).toBe(path.basename(fallback));
    const before = diskSnapshot();
    expect(await f.workspaces.getConversationWorkspaceReadRoots(UID, f.cid)).toEqual([
      f.paths.DEFAULT_USER_WORKSPACE, f.fallbackRoot,
    ]);
    expect(diskSnapshot()).toEqual(before);
  });
});
