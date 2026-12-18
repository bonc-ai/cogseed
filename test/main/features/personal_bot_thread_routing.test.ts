import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Conversation } from '../../../src/main/features/chats';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('segment routing must not call a model'); },
  async chatWithModel() { throw new Error('segment routing must not call a model'); },
}));

// T03a first RED contracts only. Proposed optional fourth argument to the
// ORIGINAL chats.ensurePersonalBotConversation, not an implemented API claim:
// { requireExplicitDefault: true, isCurrent?: () => boolean }.
// Marker creation/normalization belongs to the original chats owner. Never
// adopt or stamp a legacy orphan; this suite does not prescribe a migration.
const UID = 't03a-routing-user';
const AGENT = 't03a-routing-assistant';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t03a-routing-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function strictDefault(isCurrent?: () => boolean) {
  const chats = await import('../../../src/main/features/chats');
  // RED may precede the owning module's type change. Keep the escape local.
  return (chats.ensurePersonalBotConversation as any)(UID, AGENT, null, {
    requireExplicitDefault: true, ...(isCurrent ? { isCurrent } : {}),
  }) as Promise<{ conversation: Conversation; created: boolean } | null>;
}

async function originalFiles(conversation: Conversation) {
  const { conversationLayout, conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const projectId = conversation.project_id ?? null;
  return {
    meta: conversationLayout(UID, conversation.conversation_id, projectId).metaFile,
    messages: conversationMessageFile(UID, conversation.conversation_id, projectId),
    index: path.join(path.dirname(conversationMessageFile(UID, conversation.conversation_id, projectId)), '_index.json'),
  };
}

function readRows(file: string): Array<Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function expectExplicitDefault(conversation: unknown): void {
  expect(conversation).toMatchObject({ personal_bot_agent_id: AGENT, personal_bot_default_scope: true });
  expect(conversation).not.toHaveProperty('project_id');
  expect(conversation).not.toHaveProperty('space_id');
}

// Snapshot actual source files, including metadata, index and JSONL. Guard
// failures may reject or return no conversation; neither may leave a source.
function sourceBytes(): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else files[path.relative(root, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  visit(path.join(root, UID, 'cloud', 'chats'));
  return files;
}

describe('T03a: original conversation default segment find/create', () => {
  it('keeps a legacy bound orphan unchanged and creates/reuses a distinct marked default', async () => {
    const chats = await import('../../../src/main/features/chats');
    const legacy = await chats.createConversation(UID, { agentId: AGENT, personalBotAgentId: AGENT });
    const files = await originalFiles(legacy);
    fs.writeFileSync(files.messages, JSON.stringify({ id: 'legacy-message', ts: legacy.created_at,
      from: 'user', to: ['commander'], text: 'Original history remains in its original scope.' }) + '\n');
    const oldMeta = fs.readFileSync(files.meta);
    const oldMessages = fs.readFileSync(files.messages);
    const oldRow = readRows(files.index).find(row => row.conversation_id === legacy.conversation_id);

    // Existing three-argument callers retain their original orphan behavior.
    expect(await chats.ensurePersonalBotConversation(UID, AGENT, null))
      .toMatchObject({ created: false, conversation: { conversation_id: legacy.conversation_id } });
    const first = await strictDefault();
    expect(first?.created).toBe(true);
    expect(first?.conversation.conversation_id).not.toBe(legacy.conversation_id);
    expectExplicitDefault(first?.conversation);
    const second = await strictDefault();
    expect(second).toMatchObject({ created: false, conversation: { conversation_id: first!.conversation.conversation_id } });
    expectExplicitDefault(await chats.getConversation(UID, first!.conversation.conversation_id));
    const newFiles = await originalFiles(first!.conversation);
    expectExplicitDefault(JSON.parse(fs.readFileSync(newFiles.meta, 'utf8')));
    expectExplicitDefault(readRows(newFiles.index).find(row => row.conversation_id === first!.conversation.conversation_id));
    expect(fs.readFileSync(files.meta)).toEqual(oldMeta);
    expect(fs.readFileSync(files.messages)).toEqual(oldMessages);
    expect(readRows(files.index).find(row => row.conversation_id === legacy.conversation_id)).toEqual(oldRow);
  });

  it('serializes concurrent strict ensures into one newly marked original cid', async () => {
    const results = await Promise.all([strictDefault(), strictDefault(), strictDefault()]);
    expect(new Set(results.map(result => result?.conversation.conversation_id)).size).toBe(1);
    expect(results.filter(result => result?.created)).toHaveLength(1);
    for (const result of results) expectExplicitDefault(result?.conversation);
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.listPersonalBotConversations(UID, AGENT, 0, null)).toHaveLength(1);
  });

  it('creates no original source record when the guard is false on entry', async () => {
    const guard = vi.fn(() => false);
    const before = sourceBytes();
    const [outcome] = await Promise.allSettled([strictDefault(guard)]);
    expect(guard).toHaveBeenCalled();
    expect(sourceBytes()).toEqual(before);
    if (outcome.status === 'fulfilled') expect(outcome.value?.conversation).toBeUndefined();
  });

  it('rechecks authority after waiting for the original lifecycle lock', async () => {
    const chats = await import('../../../src/main/features/chats');
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withAssistantLifecycleGateLock(UID, AGENT, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const before = sourceBytes();
    let current = true;
    const guard = vi.fn(() => current);
    // Call the original function directly so the request enters while the
    // lifecycle owner is held; no timers or mocked locks drive the race.
    const settled = Promise.allSettled([(chats.ensurePersonalBotConversation as any)(UID, AGENT, null,
      { requireExplicitDefault: true, isCurrent: guard })]);
    current = false;
    release.resolve();
    await held;
    const [outcome] = await settled;
    expect(guard).toHaveBeenCalled();
    expect(sourceBytes()).toEqual(before);
    if (outcome.status === 'fulfilled') expect(outcome.value?.conversation).toBeUndefined();
  });

  it.each(['project', 'space'] as const)('never accepts a default marker conflicting with a %s binding', async scope => {
    const chats = await import('../../../src/main/features/chats');
    if (scope === 'project') {
      const { projectMetaFile } = await import('../../../src/main/paths');
      const file = projectMetaFile(UID, 't03a-project');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ project_id: 't03a-project', name: 'Original project',
        owner_uid: UID, created_at: '2026-12-03T00:00:00.000Z', updated_at: '2026-12-03T00:00:00.000Z' }));
    }
    const conflicting = await chats.createConversation(UID, { agentId: AGENT, personalBotAgentId: AGENT,
      ...(scope === 'project' ? { projectId: 't03a-project' } : { spaceId: 'sp_t03a' }) });
    const files = await originalFiles(conflicting);
    // Historical/conflicting input must reach the original normalizer; do
    // not depend on a future creation option accepting invalid new state.
    const rows = readRows(files.index);
    rows.find(row => row.conversation_id === conflicting.conversation_id)!.personal_bot_default_scope = true;
    fs.writeFileSync(files.index, JSON.stringify(rows));
    fs.writeFileSync(files.meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(files.meta, 'utf8')),
      personal_bot_default_scope: true }));
    const originalMeta = fs.readFileSync(files.meta);
    const result = await strictDefault();
    expect(result?.created).toBe(true);
    expect(result?.conversation.conversation_id).not.toBe(conflicting.conversation_id);
    expectExplicitDefault(result?.conversation);
    expect(fs.readFileSync(files.meta)).toEqual(originalMeta);
  });

  it('keeps explicit-space reuse unchanged even with strict-default options', async () => {
    const chats = await import('../../../src/main/features/chats');
    const existing = await chats.createConversation(UID, { agentId: AGENT,
      personalBotAgentId: AGENT, spaceId: 'sp_t03a' });
    expect(await chats.ensurePersonalBotConversation(UID, AGENT, 'sp_t03a'))
      .toMatchObject({ created: false, conversation: { conversation_id: existing.conversation_id } });
    const strict = await (chats.ensurePersonalBotConversation as any)(UID, AGENT, 'sp_t03a',
      { requireExplicitDefault: true });
    expect(strict).toMatchObject({ created: false, conversation: {
      conversation_id: existing.conversation_id, space_id: 'sp_t03a',
    } });
    expect(strict.conversation).not.toHaveProperty('personal_bot_default_scope');
  });
});

describe('T08: original personal conversation space ownership', () => {
  it('rejects moving and unbinding personal history without rewriting or relocating its original files', async () => {
    const chats = await import('../../../src/main/features/chats');
    const { createSpace } = await import('../../../src/main/features/spaces');
    const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
    const { setWorkspaceDirOnce } = await import('../../../src/main/features/group_chat/state');
    const one = await createSpace(UID, { name: 'Synthetic original space' });
    const two = await createSpace(UID, { name: 'Synthetic different space' });
    if (!one.ok || !two.ok) throw new Error('Original space fixture not created');
    const from = one.space.space_id;
    const to = two.space.space_id;
    const original = await chats.createConversation(UID, { title: 'Original scoped source',
      personalBotAgentId: AGENT, spaceId: from });
    const ordinary = await chats.createConversation(UID, { title: 'Ordinary source', spaceId: from });
    const orphan = await chats.createConversation(UID, { title: 'Legacy orphan', personalBotAgentId: AGENT });
    const files = await originalFiles(original);
    fs.writeFileSync(files.messages, JSON.stringify({
      id: 'original-message', ts: original.created_at, from: 'user', text: 'Original scoped history',
    }) + '\n');
    await setWorkspaceDirOnce(UID, original.conversation_id, 'synthetic-original-workspace');
    const workspace = await getConversationWorkspacePath(UID, original.conversation_id);
    fs.mkdirSync(workspace, { recursive: true });
    const output = path.join(workspace, 'original-output.txt');
    fs.writeFileSync(output, 'Original scoped output');

    const before = sourceBytes();
    expect(await chats.setConversationSpace(UID, original.conversation_id, from)).toEqual(original);
    expect(await chats.setConversationSpace(UID, orphan.conversation_id, null)).toEqual(orphan);
    expect.soft(await chats.setConversationSpace(UID, original.conversation_id, to, null,
      { expectedSpaceId: from })).toBeNull();
    expect.soft(await chats.setConversationSpace(UID, original.conversation_id, null)).toBeNull();
    expect.soft(await chats.setConversationSpace(UID, orphan.conversation_id, to)).toBeNull();
    expect.soft(sourceBytes()).toEqual(before);
    expect.soft(fs.existsSync(output)).toBe(true);
    if (fs.existsSync(output)) expect(fs.readFileSync(output, 'utf8')).toBe('Original scoped output');
    expect(await chats.setConversationSpace(UID, ordinary.conversation_id, to))
      .toMatchObject({ conversation_id: ordinary.conversation_id, space_id: to });
  });
});

type ResolveConversation = () => Promise<{ conversation: Conversation; created: boolean }>;
type WithResolution = <T>(
  userId: string, agentId: string, spaceId: string | null,
  options: { requireExplicitDefault?: boolean; isCurrent?: () => boolean },
  operation: (resolve: ResolveConversation) => Promise<T>,
) => Promise<T>;

async function originalResolution(): Promise<WithResolution> {
  const chats = await import('../../../src/main/features/chats');
  const { withPersonalBotConversationResolution } = chats as { withPersonalBotConversationResolution?: WithResolution };
  expect(withPersonalBotConversationResolution, 'original lifecycle resolution scope').toBeTypeOf('function');
  return withPersonalBotConversationResolution!;
}

describe('original personal conversation lifecycle resolution scope', () => {
  it('allows one resolution under the held lifecycle gate, then closes the saved resolver', async () => {
    const withResolution = await originalResolution();
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const lifecycleHeld = Promise.withResolvers<void>();
    const releaseLifecycle = Promise.withResolvers<void>();
    const held = withAssistantLifecycleGateLock(UID, AGENT, async () => {
      lifecycleHeld.resolve();
      await releaseLifecycle.promise;
    });
    await lifecycleHeld.promise;
    const operation = vi.fn(async (resolve: ResolveConversation) => {
      const created = resolve();
      await expect(resolve()).rejects.toThrow(/already used/);
      expectExplicitDefault((await created).conversation);
      return resolve;
    });
    try {
      const scoped = withResolution(UID, AGENT, null, { requireExplicitDefault: true }, operation);
      expect(operation).not.toHaveBeenCalled();
      releaseLifecycle.resolve();
      const escaped = await scoped;
      await expect(escaped()).rejects.toThrow(/scope closed/);
      expect(operation).toHaveBeenCalledTimes(1);
      const chats = await import('../../../src/main/features/chats');
      expect(await chats.listPersonalBotConversations(UID, AGENT, 0, null)).toHaveLength(1);
    } finally {
      releaseLifecycle.resolve();
      await held;
    }
  });

  it.each(['return', 'throw'] as const)('revokes and drains a pending resolution when the callback chooses to %s', async action => {
    const withResolution = await originalResolution();
    const { default: fsp } = await import('node:fs/promises');
    const { userChatsDir } = await import('../../../src/main/paths');
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const chats = await import('../../../src/main/features/chats');
    const ordinary = await chats.createConversation(UID);
    const index = path.join(userChatsDir(UID), '_index.json');
    const before = sourceBytes();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const readFile = fsp.readFile;
    let heldRead = false;
    const readBarrier = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
      const raw = await readFile(...args);
      if (!heldRead && args[0] === index) {
        heldRead = true;
        reached.resolve();
        await release.promise;
      }
      return raw;
    }) as typeof fsp.readFile);
    syncBuiltinESMExports();
    const failed = new Error('callback failure');
    const events: string[] = [];
    let saved: ResolveConversation | undefined;
    let contender: Promise<void> | undefined;
    const scoped = withResolution(UID, AGENT, null, { requireExplicitDefault: true }, async resolve => {
      saved = resolve;
      void resolve().then(() => events.push('created'), () => events.push('revoked'));
      await reached.promise;
      contender = withAssistantLifecycleGateLock(UID, AGENT, async () => { events.push('lifecycle acquired'); });
      if (action === 'throw') throw failed;
      return 'callback value';
    });
    const result = Promise.allSettled([scoped]);
    try {
      await Promise.race([reached.promise, scoped]);
      // Flush callback cleanup and the waiting lock's microtasks while the
      // original source read still owns the barrier.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(events).toEqual([]);
      release.resolve();
      const [outcome] = await result;
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        if (action === 'throw') expect(outcome.reason).toBe(failed);
        else expect(outcome.reason.message).toMatch(/scope closed/);
      }
      await contender;
      expect(events).toEqual(['revoked', 'lifecycle acquired']);
      await expect(saved!()).rejects.toThrow(/scope closed/);
      expect(sourceBytes()).toEqual(before);
      expect(await chats.getConversation(UID, ordinary.conversation_id)).not.toBeNull();
    } finally {
      release.resolve();
      await result;
      await contender;
      readBarrier.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
