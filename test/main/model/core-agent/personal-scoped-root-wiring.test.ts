/**
 * T02d original runner wiring. Real conversation/space stores, original
 * conv_workspace resolution, SDK constructor and final file/local adapters.
 * Only logging/Electron/auth are replaced; fetch is forbidden. No inference.
 * Parent owns execution. Factory-only cases are in personal-scoped-root.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentTool } from '#core-agent';
import type { BuildRunnerParams } from '../../../../src/main/model/core-agent/runner';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import { DIRECTORY_SYMLINKS_SUPPORTED } from '../../../helpers/fs-capabilities';

vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const UID = 't02d-wiring-owner';
let tmp: string;
let previousContainer: string | undefined;
let owner: string;
let alternateOwner: string;
let defaultRoot: string;
let sequence = 0;
const network = vi.fn(() => { throw new Error('T02d wiring must not access the network'); });

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t02d-wiring-')));
  previousContainer = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = path.join(tmp, 'container');
  vi.stubGlobal('fetch', network);
  const auth = await import('../../../../src/main/features/auth');
  vi.spyOn(auth, 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 't02d-entry', profileId: 't02d-profile', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-key' },
  ]);
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const { createCustomAgentForUser } = await import('../../../../src/main/features/agents');
  const agent = await createCustomAgentForUser(UID, {
    name: 'T02d_wiring_fixture', description_en: 'Synthetic scope contract assistant.',
    description_zh: '作用域契约合成助手。', workflow: 'Read the supplied workspace.', skill_list: [],
  });
  if (!agent) throw new Error('Missing custom agent fixture');
  owner = agent.agent_id;
  const alternate = await createCustomAgentForUser(UID, {
    name: 'T02d_alternate_owner_fixture', description_en: 'Synthetic alternate owner.',
    description_zh: '替代归属合成助手。', workflow: 'Read the supplied workspace.', skill_list: [],
  });
  if (!alternate) throw new Error('Missing alternate owner fixture');
  alternateOwner = alternate.agent_id;
  defaultRoot = path.join(tmp, 'user-default');
  fs.mkdirSync(defaultRoot);
  fs.writeFileSync(path.join(defaultRoot, 'wiring-probe-default.txt'), 'SIBLING-PRIVATE');
  const selected = (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(UID, defaultRoot);
  if (!selected.ok) throw new Error(`Workspace setup failed: ${selected.error}`);
  (await import('../../../../src/main/features/permissions')).setLocalExecMode('all_files_auto');
});

afterAll(async () => {
  await drainMainRuntimeForTest(UID);
  expect(network).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (previousContainer === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousContainer;
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function fixture() {
  const index = ++sequence;
  const root = path.join(tmp, `explicit-space-${index}`);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'wiring-probe-own.txt'), 'ORIGINAL-SPACE');
  const spaces = await import('../../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, { name: `Wiring space ${index}`, projectDir: root, extra_agents: [owner] });
  if (!created.ok) throw new Error('Missing space fixture');
  const sid = created.space.space_id;
  const chats = await import('../../../../src/main/features/chats');
  const conversation = await chats.createConversation(UID, {
    title: `Wiring task ${index}`, agentId: owner, personalBotAgentId: owner, spaceId: sid,
  });
  const cid = conversation.conversation_id;
  const attachments = (await import('../../../../src/main/util/project-layout')).chatAttachmentDirForConversation(UID, cid);
  fs.mkdirSync(attachments, { recursive: true });
  fs.writeFileSync(path.join(attachments, 'wiring-probe-attachment.txt'), 'ORIGINAL-ATTACHMENT');
  const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
  const build = (extra: Partial<BuildRunnerParams> = {}) => buildRunner({
    userId: UID, agentId: owner, cid, spaceId: sid,
    sessionId: `gworker-t02d-wiring-${index}`, skillList: [], ephemeralSession: true,
    toolAllowlist: ['read_file', 'search_files', 'write_file', 'bash'],
    permissionMode: 'full', ...extra,
  });
  return { root, attachments, cid, sid, build };
}

type Built = Awaited<ReturnType<typeof import('../../../../src/main/model/core-agent/runner').buildRunner>>;
function run(built: Built, name: string, input: Record<string, unknown>, workingDir: string) {
  const tools = (built.runner as unknown as { tools: ReadonlyMap<string, AgentTool> }).tools;
  const tool = tools.get(name);
  if (!tool) throw new Error(`Missing final runner tool ${name}`);
  return tool.execute(input, { workingDir, state: {}, signal: undefined } as Parameters<AgentTool['execute']>[1]);
}

describe('T02d real original runner scoped-root wiring', () => {
  // W42 P1 contract: only the original logical implicit path changes.
  // A, B and their parent remain alive with the same inode identities. The
  // original built runner must revoke its lease even for direct reads of A.
  it.runIf(DIRECTORY_SYMLINKS_SUPPORTED)('rejects an implicit workspace symlink retarget while the captured canonical directory remains intact', async () => {
    const index = ++sequence;
    const base = path.join(tmp, `implicit-base-${index}`);
    const a = path.join(base, 'A');
    const b = path.join(base, 'B');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b);
    fs.writeFileSync(path.join(a, 'symlink-probe.txt'), 'ORIGINAL-A-CONTENT');
    fs.writeFileSync(path.join(b, 'symlink-probe.txt'), 'NEW-B-CONTENT');
    const identities = [base, a, b].map(dir => {
      const stat = fs.statSync(dir);
      return { dir, dev: stat.dev, ino: stat.ino };
    });
    const workspaces = await import('../../../../src/main/features/user_workspace');
    const selected = workspaces.setWorkspacePath(UID, base);
    if (!selected.ok) throw new Error(`Implicit workspace setup failed: ${selected.error}`);
    let restored: ReturnType<typeof workspaces.setWorkspacePath>;
    try {
      const chats = await import('../../../../src/main/features/chats');
      const conversation = await chats.createConversation(UID, {
        title: `Implicit symlink task ${index}`, agentId: owner,
        personalBotAgentId: owner, personalBotDefaultScope: true,
      });
      const cid = conversation.conversation_id;
      expect(conversation.space_id).toBeUndefined();
      expect(conversation.project_id).toBeUndefined();
      const resolver = await import('../../../../src/main/features/group_chat/conv_workspace');
      const state = await import('../../../../src/main/features/group_chat/state');
      // Let the real execution resolver choose/persist its neutral implicit
      // slug. No coding_project_dir, explicit flag or space binding is used.
      const logical = await resolver.getConversationWorkspacePath(UID, cid);
      expect(path.dirname(logical)).toBe(base);
      expect(fs.existsSync(logical)).toBe(false);
      const originalState = await state.readState(UID, cid);
      expect(originalState.workspace_dir).toBe(path.basename(logical));
      expect(originalState.coding_project_dir).toBeUndefined();
      expect(originalState.coding_project_dir_explicit).not.toBe(true);
      fs.symlinkSync(a, logical, 'dir');
      expect((await resolver.resolveReceptionWorkspaceReadOnly(UID, cid))?.root).toBe(a);

      const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
      // Capture once through the actual runner/feature assembly. Never refresh
      // or rebuild this runner after retargeting the original logical path.
      const built = await buildRunner({
        userId: UID, agentId: owner, cid,
        sessionId: `gworker-t02d-implicit-link-${index}`, skillList: [],
        ephemeralSession: true, toolAllowlist: ['read_file'], permissionMode: 'full',
      });
      const input = { path: path.join(a, 'symlink-probe.txt') };
      const before = await run(built, 'read_file', input, a);
      expect(before.isError).toBeFalsy();
      expect(before.content).toContain('ORIGINAL-A-CONTENT');

      fs.unlinkSync(logical);
      fs.symlinkSync(b, logical, 'dir');
      expect(fs.realpathSync(logical)).toBe(b);
      expect((await resolver.resolveReceptionWorkspaceReadOnly(UID, cid))?.root).toBe(b);
      expect(await state.readState(UID, cid)).toEqual(originalState);
      expect(workspaces.getWorkspacePathReadOnly(UID)).toBe(base);
      for (const identity of identities) {
        const current = fs.statSync(identity.dir);
        expect(current.isDirectory()).toBe(true);
        expect(current.dev).toBe(identity.dev);
        expect(current.ino).toBe(identity.ino);
      }
      expect(fs.readFileSync(path.join(a, 'symlink-probe.txt'), 'utf8')).toBe('ORIGINAL-A-CONTENT');
      expect(fs.readFileSync(path.join(b, 'symlink-probe.txt'), 'utf8')).toBe('NEW-B-CONTENT');
      // Reading canonical A would pass the old frozen-root/path guard. It must
      // now fail because the original logical workspace authority changed.
      const after = await run(built, 'read_file', input, a);
      expect(after).toMatchObject({ isError: true });
      expect(after.content).toContain('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
      expect(after.content).not.toContain('ORIGINAL-A-CONTENT');
      expect(after.content).not.toContain('NEW-B-CONTENT');
    } finally {
      restored = workspaces.setWorkspacePath(UID, defaultRoot);
    }
    if (!restored.ok) throw new Error(`Workspace fixture restore failed: ${restored.error}`);
  });

  // W41 contract, intentionally not executed here. One original host lease
  // must survive its own bus activity; each case isolates the overly broad
  // state/index proof as well as their ordinary combined processing order.
  it.each(['actor progress', 'conversation activity', 'sibling activity', 'combined'] as const)(
    'keeps the same host lease usable after original %s updates', async (change) => {
      const f = await fixture();
      const state = await import('../../../../src/main/features/group_chat/state');
      const chats = await import('../../../../src/main/features/chats');
      const layout = (await import('../../../../src/main/util/project-layout')).conversationLayout(UID, f.cid);
      const sibling = change === 'sibling activity' ? await chats.createConversation(UID, {
        title: 'Activity-only sibling', agentId: owner, personalBotAgentId: owner, spaceId: f.sid,
      }) : null;
      // Capture precisely once. Never rebuild or refresh after these writes.
      const built = await f.build();
      const readOwn = () => run(built, 'read_file', { path: path.join(f.root, 'wiring-probe-own.txt') }, f.root);
      const before = await readOwn();
      expect(before.isError).toBeFalsy();
      expect(before.content).toContain('ORIGINAL-SPACE');
      const stateBefore = fs.existsSync(layout.stateFile) ? fs.readFileSync(layout.stateFile, 'utf8') : null;
      const indexBefore = fs.readFileSync(layout.indexFile, 'utf8');
      if (change === 'actor progress' || change === 'combined') {
        await state.setStatus(UID, f.cid, 'running');
        await state.markInFlight(UID, f.cid, owner, true);
        await state.touchActivity(UID, f.cid);
        const processing = await state.readState(UID, f.cid);
        expect(processing.status).toBe('running');
        expect(processing.in_flight).toContain(owner);
        expect(fs.readFileSync(layout.stateFile, 'utf8')).not.toBe(stateBefore);
      }
      if (change !== 'actor progress') {
        const activityCid = sibling?.conversation_id ?? f.cid;
        await chats.bumpConversationActivity(UID, activityCid, '2099-01-01T00:00:00.000Z');
        expect((await chats.getConversation(UID, activityCid))?.updated_at).toBe('2099-01-01T00:00:00.000Z');
        expect(fs.readFileSync(layout.indexFile, 'utf8')).not.toBe(indexBefore);
      }
      const after = await readOwn();
      expect(after.isError).toBeFalsy();
      expect(after.content).toContain('ORIGINAL-SPACE');
    },
  );

  it.each(['owner', 'space', 'project', 'root', 'explicit directory'] as const)(
    'rejects a real %s authority change under the original host lease', async (change) => {
      const f = await fixture();
      const chats = await import('../../../../src/main/features/chats');
      const paths = await import('../../../../src/main/paths');
      const newProject = `t02d-authority-project-${sequence}`;
      if (change === 'project') {
        // A real disposable project, established before the lease capture.
        const file = paths.projectMetaFile(UID, newProject);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ project_id: newProject, name: 'Authority project' }));
      }
      const built = await f.build();
      const before = await run(built, 'read_file', { path: path.join(f.root, 'wiring-probe-own.txt') }, f.root);
      expect(before.isError).toBeFalsy();
      if (change === 'owner' || change === 'space' || change === 'project') {
        const updates = change === 'owner' ? { personal_bot_agent_id: alternateOwner }
          : change === 'space' ? { space_id: undefined } : { project_id: newProject };
        const updated = await chats.updateConversation(UID, f.cid, updates);
        expect(updated).not.toBeNull();
        if (change === 'owner') expect(updated?.personal_bot_agent_id).toBe(alternateOwner);
        if (change === 'space') expect(updated?.space_id).toBeUndefined();
        if (change === 'project') expect(updated?.project_id).toBe(newProject);
      } else if (change === 'root') {
        // The original bound directory disappears without a JSON edit.
        fs.renameSync(f.root, `${f.root}-moved`);
      } else {
        const { setCodingProjectDir, readState } = await import('../../../../src/main/features/group_chat/state');
        await setCodingProjectDir(UID, f.cid, defaultRoot, { explicit: true });
        expect((await readState(UID, f.cid)).coding_project_dir_explicit).toBe(true);
        expect((await readState(UID, f.cid)).coding_project_dir).toBe(defaultRoot);
      }
      const read = await run(built, 'read_file', { path: path.join(f.root, 'wiring-probe-own.txt') }, f.root);
      expect(read).toMatchObject({ isError: true });
      expect(read.content).toContain('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
      expect(read.content).not.toContain('ORIGINAL-SPACE');
      const target = path.join(defaultRoot, `revoked-${sequence}.txt`);
      const write = await run(built, 'write_file', { path: target, content: 'NO' }, f.root);
      expect(write).toMatchObject({ isError: true });
      expect(write.content).toContain('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
      expect(fs.existsSync(target)).toBe(false);
    },
  );

  it('derives from the original cid/space despite forged root, writable extras and cwd', async () => {
    const f = await fixture();
    expect(await (await import('../../../../src/main/features/group_chat/conv_workspace')).getConversationWorkspacePath(UID, f.cid)).toBe(f.root);
    // The proposed option belongs only to host-created tool factories. An
    // untyped caller cannot choose this root through buildRunner parameters.
    const forged = { scopedWorkspaceRoot: defaultRoot, extraRoots: [defaultRoot] } as Partial<BuildRunnerParams>;
    const built = await f.build(forged);
    for (const [root, name, body] of [
      [f.root, 'wiring-probe-own.txt', 'ORIGINAL-SPACE'],
      [f.attachments, 'wiring-probe-attachment.txt', 'ORIGINAL-ATTACHMENT'],
    ]) {
      const read = await run(built, 'read_file', { path: path.join(root, name) }, defaultRoot);
      expect(read.isError).toBeFalsy();
      expect(read.content).toContain(body);
      const target = path.join(root, 'allowed.txt');
      expect((await run(built, 'write_file', { path: target, content: 'KEPT' }, defaultRoot)).isError).toBeFalsy();
      expect(fs.readFileSync(target, 'utf8')).toBe('KEPT');
    }
    const read = await run(built, 'read_file', { path: path.join(defaultRoot, 'wiring-probe-default.txt') }, f.root);
    expect(read).toMatchObject({ isError: true });
    expect(read.content).toContain('E_PATH_OUT_OF_SCOPE');
    const search = await run(built, 'search_files', { query: 'wiring-probe' }, defaultRoot);
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('wiring-probe-own.txt');
    expect(search.content).toContain('wiring-probe-attachment.txt');
    expect(search.content).not.toContain('wiring-probe-default.txt');
    const target = path.join(defaultRoot, 'blocked.txt');
    const write = await run(built, 'write_file', { path: target, content: 'NO' }, f.root);
    expect(write).toMatchObject({ isError: true });
    expect(write.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('keeps an isolated invite read-only even when extraRoots names the entire attachment directory', async () => {
    const f = await fixture();
    const selected = path.join(f.attachments, 'selected.txt');
    const sibling = path.join(f.attachments, 'wiring-probe-attachment.txt');
    fs.writeFileSync(selected, 'VISIBLE');
    const built = await f.build({ isolateConversationAttachments: true, readOnlyExtraRoots: [selected], extraRoots: [f.attachments] });
    expect((await run(built, 'read_file', { path: selected }, f.root)).content).toContain('VISIBLE');
    expect((await run(built, 'read_file', { path: sibling }, f.root)).content).toContain('E_PATH_OUT_OF_SCOPE');
    const listing = await run(built, 'search_files', {}, f.root);
    expect(listing.content).toContain('wiring-probe-own.txt');
    expect(listing.content).not.toContain('wiring-probe-attachment.txt');
    for (const target of [selected, sibling]) {
      expect((await run(built, 'write_file', { path: target, content: 'NO' }, f.root)).isError).toBe(true);
    }
    expect(fs.readFileSync(selected, 'utf8')).toBe('VISIBLE');
    expect(fs.readFileSync(sibling, 'utf8')).toBe('ORIGINAL-ATTACHMENT');
  });

  it('retains admitted reference reads while denying writes even under an overlapping writable root', async () => {
    const f = await fixture();
    const reference = path.join(f.root, 'reference');
    fs.mkdirSync(reference);
    fs.writeFileSync(path.join(reference, 'guide.txt'), 'REFERENCE-ONLY');
    const built = await f.build({ fileReadOnlyExtraRoots: [reference] });
    const read = await run(built, 'read_file', { path: path.join(reference, 'guide.txt') }, f.root);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('REFERENCE-ONLY');
    const target = path.join(reference, 'blocked.txt');
    const write = await run(built, 'write_file', { path: target, content: 'NO' }, f.root);
    expect(write).toMatchObject({ isError: true });
    expect(write.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('rejects caller space conflicts instead of using another workspace', async () => {
    const f = await fixture();
    await expect(f.build({ spaceId: 'forged-other-space' })).rejects.toThrow('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
  });

  it('refuses a deleted original directory at build time without recreating it', async () => {
    const f = await fixture();
    fs.rmSync(f.root, { recursive: true });
    await expect(f.build()).rejects.toThrow('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
    expect(fs.existsSync(f.root)).toBe(false);
  });

  it('retains the original space proof through final tool use', async () => {
    const f = await fixture();
    const built = await f.build();
    const file = (await import('../../../../src/main/paths')).spaceMetaFile(UID, f.sid);
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...original, project_dir: defaultRoot }));
    const result = await run(built, 'read_file', { path: path.join(f.root, 'wiring-probe-own.txt') }, f.root);
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
    expect(result.content).not.toContain('ORIGINAL-SPACE');
  });

  it('rejects a write after an approval switches away and back to the original account', async () => {
    const f = await fixture();
    const users = await import('../../../../src/main/features/users');
    const approval = vi.fn(async () => {
      users.activateUser('t02d-other-account');
      users.activateUser(UID);
      return null;
    });
    const built = await f.build({ beforeWriteApproval: approval });
    const target = path.join(f.root, 'after-account-switch.txt');
    const result = await run(built, 'write_file', { path: target, content: 'NO' }, f.root);
    expect(approval).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('omits unavailable scoped tools at SDK assembly and protects the real file adapter', async () => {
    const f = await fixture();
    const { SandboxExecutor } = await import('../../../../src/core-agent/src/sandbox/executor');
    const spawn = vi.spyOn(SandboxExecutor.prototype, 'execute').mockRejectedValue(new Error('Must not spawn'));
    try {
      const shadow = vi.fn();
      const built = await f.build({
        toolAllowlist: ['read_file', 'bash', 'markdown_to_pdf', 'skill_manage', 'publish_outputs'],
        extraTools: ['read_file', 'bash', 'publish_outputs'].map(name => ({
          name, description: 'fixture', inputSchema: { type: 'object' }, execute: shadow,
        })),
      });
      const tools = (built.runner as unknown as { tools: ReadonlyMap<string, AgentTool> }).tools;
      expect([...tools.keys()]).toEqual(['read_file']);
      const read = await run(built, 'read_file', { path: path.join(f.root, 'wiring-probe-own.txt') }, f.root);
      expect(read.content).toContain('ORIGINAL-SPACE');
      expect(shadow).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally { spawn.mockRestore(); }
  });
});
