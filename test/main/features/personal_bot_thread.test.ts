import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Conversation, CreateConversationOptions, MessageRecord } from '../../../src/main/features/chats';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
// A read-only projection has no reason to invoke a model, including via an
// incidental store import. Keep any accidental invocation a hard failure.
vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('thread reads must not call a model'); },
  async chatWithModel() { throw new Error('thread reads must not call a model'); },
}));

/** Initial three contracts observed RED by the parent in WINDOW38. Remaining
 * cursor/race/performance coverage follows the first production increment.
 * Target API: readPersonalBotThreadPage(userId, request) -> {items,nextCursor}.
 * Items use original source identity, never the page-relative array index.
 * Native messages retain their id/ts. Legacy identity may use either an
 * absolute parsed-record index or original JSONL byte offset, without repair.
 */
type ThreadRequest = {
  assistantId: string;
  filter: { kind: 'all-readable-spaces' } | { kind: 'current-space'; spaceId: string | null };
  conversationId?: string;
  limit?: number;
  cursor?: string;
};
type ThreadItem = {
  key: string;
  kind: 'message' | 'unavailable';
  timestamp: string | null;
  origin: {
    conversationId: string;
    assistantId: string;
    spaceId: string | null;
    projectId?: string;
    sourceId: string;
    messageId?: string;
    sourceIndex?: number;
    byteOffset?: number;
  };
  message?: Partial<MessageRecord>;
};
type ThreadPage = { items: ThreadItem[]; nextCursor: string | null };

const UID = 'thread-user';
const FOREIGN_UID = 'thread-foreign-user';
const TS = '2026-12-03T01:00:00.000Z';
let root: string;
let previousRoot: string | undefined;
let assistantId: string;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-personal-thread-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
  const assistant = await (await import('../../../src/main/features/agents'))
    .createPersonalAssistantForUser(UID, { name: 'Thread assistant', instructions: 'Synthetic history only.' });
  if (!assistant) throw new Error('assistant fixture creation failed');
  assistantId = assistant.agent_id;
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function readPage(userId: string, request: ThreadRequest): Promise<ThreadPage> {
  // Original-store contract: no mock of the aggregate or its source readers.
  const thread = await import('../../../src/main/features/personal_bot_thread');
  return thread.readPersonalBotThreadPage(userId, request);
}

async function collect(request: ThreadRequest): Promise<ThreadItem[]> {
  const items: ThreadItem[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined = request.cursor;
  for (let pageNumber = 0; pageNumber < 30; pageNumber += 1) {
    const page = await readPage(UID, { ...request, cursor });
    expect(page.items.length).toBeLessThanOrEqual(request.limit ?? 50);
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    expect(typeof page.nextCursor).toBe('string');
    expect(page.nextCursor.length).toBeGreaterThan(0);
    expect(cursors.has(page.nextCursor)).toBe(false);
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error('thread cursor did not terminate within fixture bounds');
}

function message(id: string, text = id): MessageRecord {
  return { id, ts: TS, from: 'user', to: ['commander'], text };
}

async function seed(
  userId: string, options: CreateConversationOptions, rows: Array<Partial<MessageRecord>>,
): Promise<Conversation> {
  const chats = await import('../../../src/main/features/chats');
  const conversation = await chats.createConversation(userId, options);
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  // Raw historical JSONL fixtures, as in chats.test.ts. Both enumeration and
  // reads still pass through the original conversation/message stores.
  fs.writeFileSync(conversationMessageFile(userId, conversation.conversation_id, conversation.project_id ?? null),
    rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return conversation;
}

function diskBytes(): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(root, file);
      if (entry.isDirectory()) { result[`${relative}/`] = ''; visit(file); }
      else result[relative] = fs.readFileSync(file).toString('base64');
    }
  };
  visit(root);
  return result;
}

const allSpaces = { kind: 'all-readable-spaces' } as const;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('T01 personal assistant main thread: original-store read-only contract', () => {
  it('admits each physical duplicate index row before an older positive revision can mask newer legacy metadata', async () => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const space = await createSpace(UID, { name: 'Duplicate physical rows', extra_agents: [assistantId] });
    if (!space.ok) throw new Error('space fixture creation failed');
    const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId,
      spaceId: space.space.space_id }, [message('duplicate-row-private', 'must not leak through an inherited revision')]);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, conversation.conversation_id, null);
    const original: Conversation = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'))
      .find((row: Conversation) => row.conversation_id === conversation.conversation_id);
    if (!original) throw new Error('original source index row missing');
    const newer = new Date(Math.max(Date.parse(original.created_at), Date.parse(original.updated_at)) + 1000).toISOString();
    const olderStamped = { ...original, _sync_rev: Math.max(original._sync_rev || 0, 1) };
    const newerLegacy = { ...original, updated_at: newer, _sync_rev: 0 };
    delete olderStamped.space_id;
    delete newerLegacy.space_id;
    // Keep both original-shaped rows in ONE physical index. The later row
    // wins original activity ranking, but its own revision remains zero.
    fs.writeFileSync(layout.indexFile, JSON.stringify([olderStamped, newerLegacy]));
    const metadata = JSON.parse(fs.readFileSync(layout.metaFile, 'utf8'));
    metadata.updated_at = newer;
    metadata.space_id = { id: space.space.space_id };
    fs.writeFileSync(layout.metaFile, JSON.stringify(metadata));
    const stored: Conversation[] = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'));
    expect(stored).toHaveLength(2);
    expect(stored.map(row => row.conversation_id)).toEqual([conversation.conversation_id, conversation.conversation_id]);
    expect(stored[0]._sync_rev).toBeGreaterThan(0);
    expect(stored[1]._sync_rev).toBe(0);
    expect(stored.every(row => row.space_id === undefined && row.deleted_at === undefined)).toBe(true);
    const chats = await import('../../../src/main/features/chats');
    chats.invalidateConversationCaches(UID);
    const bodyOwner = vi.spyOn(chats, 'getConversationMessageSourceSnapshot');
    const before = diskBytes();

    await expect(readPage(UID, { assistantId, filter: allSpaces, limit: 1 })).rejects.toThrow();

    expect(bodyOwner).not.toHaveBeenCalled();
    expect(diskBytes()).toEqual(before);
  });

  it('retains a stronger legacy global tombstone whose logical project points at a weaker live physical row', async () => {
    const { projectMetaFile, userChatsDir } = await import('../../../src/main/paths');
    const { writeJson } = await import('../../../src/main/storage');
    const projectId = 'logical-project-p';
    await writeJson(projectMetaFile(UID, projectId), { project_id: projectId, name: 'Logical project P',
      owner_uid: UID, created_at: TS, updated_at: TS });
    const conversation = await seed(UID, { conversationId: 'logical-root-source', projectId,
      agentId: assistantId, personalBotAgentId: assistantId },
    ['m1', 'm2', 'm3'].map(id => message(id, `project P original ${id}`)));
    const request: ThreadRequest = { assistantId, filter: allSpaces, limit: 1 };
    const first = await readPage(UID, request);
    expect(first.items).toHaveLength(1);
    expect(first.items[0].origin.projectId).toBe(projectId);
    expect(first.nextCursor).not.toBeNull();
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const projectLayout = conversationLayout(UID, conversation.conversation_id, projectId);
    const indexBefore = fs.readFileSync(projectLayout.indexFile);
    const metaBefore = fs.readFileSync(projectLayout.metaFile);
    const bodyBefore = fs.readFileSync(projectLayout.messageFile);
    const oldRow: Conversation = JSON.parse(indexBefore.toString('utf8'))
      .find((row: Conversation) => row.conversation_id === conversation.conversation_id);
    if (!oldRow) throw new Error('original project P index row missing');
    expect(oldRow.deleted_at).toBeUndefined();
    const newer = new Date(Math.max(Date.parse(oldRow.created_at), Date.parse(oldRow.updated_at)) + 1000).toISOString();
    // Allowed pre-migration shape: physical global index, logical project P.
    // Both records deliberately name P; project_id cannot locate the winning
    // physical record. Original rank selects this newer global tombstone.
    await writeJson(path.join(userChatsDir(UID), '_index.json'), [{ ...oldRow,
      project_id: projectId, deleted_at: newer, updated_at: newer, _sync_rev: (oldRow._sync_rev || 0) + 1 }]);
    const chats = await import('../../../src/main/features/chats');
    chats.invalidateConversationCaches(UID);
    const canonical = await chats.listPersonalBotConversationSources(UID, assistantId);
    expect(canonical.conversations).toEqual([]);
    canonical.assertCurrent();
    const bodyOwner = vi.spyOn(chats, 'getConversationMessageSourceSnapshot');
    const before = diskBytes();

    const continuation = await readPage(UID, { ...request, cursor: first.nextCursor! });

    expect(continuation.items).toEqual([]);
    expect(continuation.nextCursor).toBeNull();
    expect(bodyOwner).not.toHaveBeenCalled();
    expect(fs.readFileSync(projectLayout.indexFile)).toEqual(indexBefore);
    expect(fs.readFileSync(projectLayout.metaFile)).toEqual(metaBefore);
    expect(fs.readFileSync(projectLayout.messageFile)).toEqual(bodyBefore);
    expect(diskBytes()).toEqual(before);
  });

  it.each(['object', 'null'] as const)(
    'rejects malformed %s scope in legacy metadata even when its live revisionless index row remains',
    async (shape) => {
      const { createSpace } = await import('../../../src/main/features/spaces');
      const space = await createSpace(UID, { name: 'Indexed legacy scope', extra_agents: [assistantId] });
      if (!space.ok) throw new Error('space fixture creation failed');
      const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId,
        spaceId: space.space.space_id }, [message('legacy-index-body', 'must not leak through tolerant legacy merge')]);
      const { conversationLayout } = await import('../../../src/main/util/project-layout');
      const layout = conversationLayout(UID, conversation.conversation_id, null);
      const index: Conversation[] = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'));
      const row = index.find(item => item.conversation_id === conversation.conversation_id);
      if (!row) throw new Error('live legacy index fixture missing');
      delete row.space_id;
      row._sync_rev = 0;
      expect(row.deleted_at).toBeUndefined();
      fs.writeFileSync(layout.indexFile, JSON.stringify(index));
      const metadata = JSON.parse(fs.readFileSync(layout.metaFile, 'utf8'));
      metadata.space_id = shape === 'object' ? { id: space.space.space_id } : null;
      fs.writeFileSync(layout.metaFile, JSON.stringify(metadata));
      const chats = await import('../../../src/main/features/chats');
      chats.invalidateConversationCaches(UID);
      const bodyOwner = vi.spyOn(chats, 'getConversationMessageSourceSnapshot');
      const before = diskBytes();

      await expect(readPage(UID, { assistantId, filter: allSpaces, limit: 1 })).rejects.toThrow();

      expect(bodyOwner).not.toHaveBeenCalled();
      expect(diskBytes()).toEqual(before);
    },
  );

  it('honors a newer cross-root indexed tombstone on continuation while the hinted live row remains intact', async () => {
    const conversation = await seed(UID, { conversationId: 'cross-root-source', agentId: assistantId,
      personalBotAgentId: assistantId }, ['m1', 'm2', 'm3'].map(id => message(id, `original ${id}`)));
    const request: ThreadRequest = { assistantId, filter: allSpaces, limit: 1 };
    const first = await readPage(UID, request);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const oldLayout = conversationLayout(UID, conversation.conversation_id, null);
    const oldIndexBytes = fs.readFileSync(oldLayout.indexFile);
    const oldBodyBytes = fs.readFileSync(oldLayout.messageFile);
    const oldRow: Conversation = JSON.parse(oldIndexBytes.toString('utf8'))
      .find((row: Conversation) => row.conversation_id === conversation.conversation_id);
    if (!oldRow) throw new Error('old hinted index row missing');
    const newer = new Date(Math.max(Date.parse(oldRow.created_at), Date.parse(oldRow.updated_at)) + 1000).toISOString();
    const { projectMetaFile, projectChatIndexFile } = await import('../../../src/main/paths');
    const { writeJson } = await import('../../../src/main/storage');
    const projectId = 'cross-root-winner';
    // A sync-shaped original index in a real second physical root. Original
    // last-action time/revision rank must supersede the still-present live row.
    await writeJson(projectMetaFile(UID, projectId), { project_id: projectId, name: 'Cross-root winner',
      owner_uid: UID, created_at: newer, updated_at: newer });
    await writeJson(projectChatIndexFile(UID, projectId), [{ ...oldRow, project_id: projectId,
      updated_at: newer, deleted_at: newer, _sync_rev: (oldRow._sync_rev || 0) + 1 }]);
    const chats = await import('../../../src/main/features/chats');
    chats.invalidateConversationCaches(UID);
    const canonical = await chats.listPersonalBotConversationSources(UID, assistantId);
    expect(canonical.conversations).toEqual([]);
    canonical.assertCurrent();
    const bodyOwner = vi.spyOn(chats, 'getConversationMessageSourceSnapshot');
    const before = diskBytes();

    const continuation = await readPage(UID, { ...request, cursor: first.nextCursor! });

    expect(continuation.items).toEqual([]);
    expect(continuation.nextCursor).toBeNull();
    expect(bodyOwner).not.toHaveBeenCalled();
    expect(fs.readFileSync(oldLayout.indexFile)).toEqual(oldIndexBytes);
    expect(fs.readFileSync(oldLayout.messageFile)).toEqual(oldBodyBytes);
    expect(diskBytes()).toEqual(before);
  });

  it.each([
    { field: 'space_id', shape: 'object' },
    { field: 'space_id', shape: 'array' },
    { field: 'space_id', shape: 'invalid-string' },
    { field: 'project_id', shape: 'object' },
    { field: 'project_id', shape: 'array' },
    { field: 'project_id', shape: 'invalid-string' },
  ])('rejects meta-only $field as $shape before body reads instead of degrading its source scope', async ({ field, shape }) => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const space = await createSpace(UID, { name: 'Malformed metadata scope', extra_agents: [assistantId] });
    if (!space.ok) throw new Error('space fixture creation failed');
    const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId,
      spaceId: space.space.space_id }, [message('scoped-private-body', 'must never become unscoped history')]);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, conversation.conversation_id, null);
    const metadata = JSON.parse(fs.readFileSync(layout.metaFile, 'utf8'));
    expect(metadata.space_id).toBe(space.space.space_id);
    const scopeId = field === 'space_id' ? space.space.space_id : 'legacy-project';
    metadata[field] = shape === 'object' ? { id: scopeId }
      : shape === 'array' ? [scopeId] : `../${scopeId}`;
    fs.writeFileSync(layout.metaFile, JSON.stringify(metadata));
    const index: Conversation[] = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'));
    fs.writeFileSync(layout.indexFile, JSON.stringify(index.filter(row => row.conversation_id !== conversation.conversation_id)));
    const chats = await import('../../../src/main/features/chats');
    chats.invalidateConversationCaches(UID);
    // Observe the actual original owner; do not replace it or synthesize rows.
    const bodyOwner = vi.spyOn(chats, 'getConversationMessageSourceSnapshot');
    const before = diskBytes();

    await expect(readPage(UID, { assistantId, filter: allSpaces, limit: 1 })).rejects.toThrow();

    expect(bodyOwner).not.toHaveBeenCalled();
    expect(diskBytes()).toEqual(before);
  });

  it('rejects corrupt or invalid-shaped source indexes without treating them as missing recovery indexes', async () => {
    const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId },
      [message('stale-meta-body', 'must not be exposed behind a corrupt index')]);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, conversation.conversation_id, null);
    const chats = await import('../../../src/main/features/chats');
    for (const corrupt of ['{', '{"items":{}}']) {
      fs.writeFileSync(layout.indexFile, corrupt);
      chats.invalidateConversationCaches(UID);
      const before = diskBytes();
      await expect(readPage(UID, { assistantId, filter: allSpaces, limit: 1 })).rejects.toThrow();
      expect(diskBytes()).toEqual(before);
    }
    // Actual absence is a different original-store state: recovery is allowed
    // from the intact original metadata, without recreating its missing index.
    fs.unlinkSync(layout.indexFile);
    chats.invalidateConversationCaches(UID);
    const beforeMissing = diskBytes();
    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });
    expect(items.map(item => item.origin.messageId)).toEqual(['stale-meta-body']);
    expect(fs.existsSync(layout.indexFile)).toBe(false);
    expect(diskBytes()).toEqual(beforeMissing);
  });

  it('does not recreate a removed original chats root while rechecking continuation sources', async () => {
    await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [
      message('root-first', 'original body one'), message('root-second', 'original body two'),
    ]);
    const request: ThreadRequest = { assistantId, filter: allSpaces, limit: 1 };
    const first = await readPage(UID, request);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const { userChatsDir } = await import('../../../src/main/paths');
    const originalRoot = userChatsDir(UID);
    fs.rmSync(originalRoot, { recursive: true, force: true });
    const before = diskBytes();

    const continuation = await readPage(UID, { ...request, cursor: first.nextCursor! });

    expect(continuation.items).toEqual([]);
    expect(continuation.nextCursor).toBeNull();
    expect(fs.existsSync(originalRoot)).toBe(false);
    expect(diskBytes()).toEqual(before);
  });

  it('keeps a fixed original frontier across backdated appends/new sources and rejects changed cursor bindings', async () => {
    const original = await seed(UID, { conversationId: 'frontier-z', agentId: assistantId,
      personalBotAgentId: assistantId }, ['m1', 'm2', 'm3', 'm4'].map(id => message(id)));
    await seed(UID, { conversationId: 'frontier-a', agentId: assistantId,
      personalBotAgentId: assistantId }, ['m5', 'm6'].map(id => message(id)));
    const request: ThreadRequest = { assistantId, filter: allSpaces, limit: 2 };
    const first = await readPage(UID, request);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();

    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageFile(UID, original.conversation_id, null);
    const { appendJsonlAtomic } = await import('../../../src/main/storage');
    await appendJsonlAtomic(file, { ...message('appended-backdated'), ts: '2000-01-01T00:00:00.000Z' });
    await appendJsonlAtomic(file, { ...message('appended-new'), ts: '2026-12-04T01:00:00.000Z' });
    await seed(UID, { conversationId: 'frontier-new', agentId: assistantId,
      personalBotAgentId: assistantId }, [{ ...message('new-cid-backdated'), ts: '1999-01-01T00:00:00.000Z' }]);
    const before = diskBytes();

    const rest = await collect({ ...request, cursor: first.nextCursor! });
    const fixed = first.items.concat(rest);
    expect(fixed.map(item => item.origin.messageId).sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(new Set(fixed.map(item => item.key)).size).toBe(6);
    const refreshed = await readPage(UID, { ...request, limit: 100 });
    expect(refreshed.items.map(item => item.origin.messageId).sort()).toEqual([
      'appended-backdated', 'appended-new', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'new-cid-backdated',
    ]);
    await expect(readPage(UID, { ...request, cursor: `${first.nextCursor}x` })).rejects.toThrow(/cursor/i);
    await expect(readPage(UID, { ...request, cursor: first.nextCursor!,
      filter: { kind: 'current-space', spaceId: null } })).rejects.toThrow(/cursor/i);
    expect(diskBytes()).toEqual(before);
  });

  it('opens an exact source without mixing other history and binds its pagination cursor', async () => {
    const binding = { agentId: assistantId, personalBotAgentId: assistantId };
    const first = await seed(UID, { ...binding }, ['m1', 'm2'].map(id => message(id)));
    const other = await seed(UID, { ...binding }, [message('foreign-source')]);
    const request = { assistantId, filter: allSpaces, limit: 1, conversationId: first.conversation_id };
    const page = await readPage(UID, request);
    expect((await collect(request)).map(item => item.origin.conversationId)).toEqual([first.conversation_id, first.conversation_id]);
    await expect(readPage(UID, { ...request, cursor: page.nextCursor!, conversationId: other.conversation_id }))
      .rejects.toThrow(/cursor/i);
  });

  it('rejects a late real-owner read after account A switches to B and back to A', async () => {
    await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [message('original-account-body')]);
    const chats = await import('../../../src/main/features/chats');
    const users = await import('../../../src/main/features/users');
    const actual = chats.getConversationMessageSourceSnapshot;
    const entered = gate(), resume = gate();
    vi.spyOn(chats, 'getConversationMessageSourceSnapshot').mockImplementationOnce(async (...args) => {
      const snapshot = await actual(...args);
      entered.release();
      await resume.promise;
      return snapshot; // actual original file/frontier/page/proof, never fake rows
    });
    const pending = readPage(UID, { assistantId, filter: allSpaces, limit: 2 });
    const rejected = expect(pending).rejects.toThrow(/account|generation/i);
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('owner read gate was bypassed'); })]);
      users.activateUser(FOREIGN_UID);
      users.activateUser(UID);
    } finally { resume.release(); }
    await rejected;
  });

  it('delivers the original page once while a title, activity and another index row change', async () => {
    const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [message('first-request')]);
    const chats = await import('../../../src/main/features/chats');
    const sibling = await chats.createConversation(UID, { title: 'Unrelated draft' });
    const actual = chats.getConversationMessageSourceSnapshot;
    const race = vi.spyOn(chats, 'getConversationMessageSourceSnapshot').mockImplementationOnce(async (...args) => {
      const snapshot = await actual(...args);
      await chats.updateConversation(UID, conversation.conversation_id, { title: 'Synthetic title generated in parallel' });
      await chats.updateConversation(UID, sibling.conversation_id, { title: 'Unrelated update' });
      return snapshot;
    });

    const page = await readPage(UID, { assistantId, filter: allSpaces });
    expect(page.items.map(item => item.origin.messageId)).toEqual(['first-request']);
    expect(race).toHaveBeenCalledTimes(1);
  });

  it('rejects an earlier source byte-ABA during the last source proof await', async () => {
    await seed(UID, { conversationId: 'aba-a', agentId: assistantId, personalBotAgentId: assistantId },
      [message('a', 'original-body-a')]);
    await seed(UID, { conversationId: 'aba-b', agentId: assistantId, personalBotAgentId: assistantId },
      [message('b', 'original-body-b')]);
    const chats = await import('../../../src/main/features/chats');
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const actual = chats.getConversationMessageSourceSnapshot;
    const entered = gate(), resume = gate();
    let firstFile: string | undefined;
    let earlierChecked = false;
    let opened = 0;
    vi.spyOn(chats, 'getConversationMessageSourceSnapshot').mockImplementation(async (...args) => {
      const snapshot = await actual(...args);
      const ordinal = opened++;
      if (ordinal === 0) firstFile = conversationMessageFile(args[0], args[1], args[2]);
      return { ...snapshot, async assertCurrent() {
        await snapshot.assertCurrent();
        if (ordinal === 0) earlierChecked = true;
        if (ordinal === 1) {
          if (!earlierChecked) throw new Error('earlier original proof was not checked');
          entered.release();
          await resume.promise;
        }
      } };
    });
    const pending = readPage(UID, { assistantId, filter: allSpaces, limit: 10 });
    const rejected = expect(pending).rejects.toThrow(/source.*changed|read proof/i);
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('final original proof gate was bypassed'); })]);
      expect(opened).toBe(2);
      if (!firstFile) throw new Error('earlier original source file missing');
      const original = fs.readFileSync(firstFile);
      const rewritten = original.toString('utf8').replace('original-body', 'mutated--body');
      expect(rewritten).not.toBe(original.toString('utf8'));
      fs.writeFileSync(firstFile, rewritten);
      fs.writeFileSync(firstFile, original);
      // Deterministic version difference even on coarse filesystem clocks;
      // both retained prefix hashes still match the restored original bytes.
      fs.utimesSync(firstFile, new Date(0), new Date(0));
      expect(fs.readFileSync(firstFile)).toEqual(original);
    } finally { resume.release(); }
    await rejected;
  });

  it('recovers an explicitly bound meta-only original source without rebuilding its missing index row', async () => {
    const conversation = await seed(UID, { conversationId: 'meta-only', agentId: assistantId,
      personalBotAgentId: assistantId }, [message('meta-only-body', 'original surviving body')]);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, conversation.conversation_id, conversation.project_id ?? null);
    const metaBefore = fs.readFileSync(layout.metaFile);
    const bodyBefore = fs.readFileSync(layout.messageFile);
    expect(JSON.parse(metaBefore.toString('utf8')).personal_bot_agent_id).toBe(assistantId);
    const index: Conversation[] = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'));
    fs.writeFileSync(layout.indexFile, JSON.stringify(index.filter(row => row.conversation_id !== conversation.conversation_id)));
    (await import('../../../src/main/features/chats')).invalidateConversationCaches(UID);
    const before = diskBytes();

    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });

    expect(fs.readFileSync(layout.metaFile)).toEqual(metaBefore);
    expect(fs.readFileSync(layout.messageFile)).toEqual(bodyBefore);
    expect(diskBytes()).toEqual(before);
    expect(items.map(item => ({ cid: item.origin.conversationId, id: item.origin.messageId, text: item.message?.text })))
      .toEqual([{ cid: conversation.conversation_id, id: 'meta-only-body', text: 'original surviving body' }]);
  });

  it('does not repair stale participant metadata on an excluded ordinary conversation during aggregate reads', async () => {
    await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [
      message('owned', 'owned history'),
    ]);
    const ordinary = await seed(UID, { agentId: assistantId }, [
      { ...message('ordinary-commander', 'excluded commander history'), from: 'commander', to: ['user'] },
    ]);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const layout = conversationLayout(UID, ordinary.conversation_id, ordinary.project_id ?? null);
    // Real legacy owner files: the index summary is stale and the original
    // roster has not recorded the Commander message already present in JSONL.
    const index: Conversation[] = JSON.parse(fs.readFileSync(layout.indexFile, 'utf8'));
    const row = index.find(item => item.conversation_id === ordinary.conversation_id);
    if (!row) throw new Error('ordinary conversation index fixture missing');
    row.participant_summary_updated_at = '2000-01-01T00:00:00.000Z';
    row.commander_in_chat = false;
    fs.writeFileSync(layout.indexFile, JSON.stringify(index));
    fs.mkdirSync(layout.groupDir, { recursive: true });
    fs.writeFileSync(layout.membersFile, JSON.stringify({ version: 1, actors: [], commander_spoken: false }));
    (await import('../../../src/main/features/chats')).invalidateConversationCaches(UID);
    const membersBefore = fs.readFileSync(layout.membersFile);
    const before = diskBytes();

    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });

    expect(items.map(item => item.message?.text)).toEqual(['owned history']);
    expect(fs.readFileSync(layout.membersFile)).toEqual(membersBefore);
    expect(diskBytes()).toEqual(before);
  });

  it('lets a later physical tombstone suppress an older body with the same native id', async () => {
    await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [
      message('retained', 'retained history'),
      message('same-id', 'old body must not reappear'),
      { ...message('same-id', ''), deleted_at: TS },
    ]);
    const before = diskBytes();

    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });

    expect(items.map(item => ({ id: item.origin.messageId, text: item.message?.text })))
      .toEqual([{ id: 'retained', text: 'retained history' }]);
    expect(diskBytes()).toEqual(before);
  });

  it('retains currently authorized explicit-space history when its assistant is disabled', async () => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const space = await createSpace(UID, { name: 'Disabled history', extra_agents: [assistantId] });
    if (!space.ok) throw new Error('space fixture creation failed');
    const conversation = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId,
      spaceId: space.space.space_id }, [message('before-disable', 'authorized old body')]);
    await (await import('../../../src/main/features/agents')).setAgentEnabledForUser(UID, assistantId, false);
    const before = diskBytes();

    const items = await collect({ assistantId, filter: { kind: 'current-space', spaceId: space.space.space_id }, limit: 1 });
    expect(items).toHaveLength(1);
    expect(items[0].origin.conversationId).toBe(conversation.conversation_id);
    expect(items[0].message.text).toBe('authorized old body');
    expect(diskBytes()).toEqual(before);
  });

  it('keeps equal-second requests before their replies across page boundaries', async () => {
    await seed(UID, { conversationId: 'same-second', agentId: assistantId, personalBotAgentId: assistantId }, [
      { ...message('z-request', 'same-second request'), from: 'user' },
      { ...message('a-reply', 'same-second reply'), from: 'commander' },
    ]);
    const newestFirst = await collect({ assistantId, filter: allSpaces, limit: 1 });
    expect(newestFirst.map(item => item.origin.messageId)).toEqual(['a-reply', 'z-request']);
  });

  it('pages beyond 100 conversations and 100 messages without losing equal-timestamp or repeated native ids', async () => {
    const expected: string[] = [];
    for (let index = 0; index < 101; index += 1) {
      const cid = `thread-${String(index).padStart(3, '0')}`;
      const rows = index === 0
        ? Array.from({ length: 103 }, (_, n) => message(`m-${String(n).padStart(3, '0')}`))
        : [message('m-000')];
      await seed(UID, { conversationId: cid, agentId: assistantId, personalBotAgentId: assistantId }, rows);
      expected.push(...rows.map(row => `${cid}/${row.id}`));
    }
    const before = diskBytes();
    const request: ThreadRequest = { assistantId, filter: allSpaces, limit: 17 };
    const first = await collect(request);
    const rebuilt = await collect({ ...request, limit: 31 });

    expect(first).toHaveLength(203);
    expect(first.every(item => item.kind === 'message')).toBe(true);
    expect(first.map(item => `${item.origin.conversationId}/${item.origin.messageId}`).sort())
      .toEqual(expected.sort());
    expect(new Set(first.map(item => item.key)).size).toBe(203);
    expect(first.every(item => item.timestamp === TS && item.origin.sourceId && item.key)).toBe(true);
    expect(rebuilt).toEqual(first);
    expect(diskBytes()).toEqual(before);
  });

  it('requires explicit ownership and keeps the original project and space rather than absorbing ordinary/group/foreign history', async () => {
    const agents = await import('../../../src/main/features/agents');
    const other = await agents.createPersonalAssistantForUser(UID, { name: 'Other assistant' });
    if (!other) throw new Error('other assistant fixture creation failed');
    const { createSpace } = await import('../../../src/main/features/spaces');
    const space = await createSpace(UID, { name: 'Thread space', extra_agents: [assistantId, other.agent_id] });
    if (!space.ok) throw new Error('space fixture creation failed');
    const { projectMetaFile } = await import('../../../src/main/paths');
    const projectFile = projectMetaFile(UID, 'legacy-project');
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(projectFile, JSON.stringify({ project_id: 'legacy-project', name: 'Legacy project',
      owner_uid: UID, created_at: TS, updated_at: TS }));
    const bound = await seed(UID, { conversationId: 'owned-thread', agentId: assistantId,
      personalBotAgentId: assistantId, spaceId: space.space.space_id, projectId: 'legacy-project' }, [
      message('shared-id', 'owned user message'),
      { ...message('collaborator', 'owned collaborator reply'), from: other.agent_id, to: ['user'] },
    ]);
    await seed(UID, { agentId: assistantId }, [message('ordinary', 'ordinary secret')]);
    await seed(UID, { kind: 'group', agentId: assistantId }, [{ ...message('group', 'group secret'),
      member_snapshot: { member_agent_ids: [assistantId, other.agent_id] } }]);
    await seed(UID, { agentId: assistantId, personalBotAgentId: other.agent_id }, [message('other', 'other assistant secret')]);
    const users = await import('../../../src/main/features/users');
    users.activateUser(FOREIGN_UID);
    const foreign = await agents.createPersonalAssistantForUser(FOREIGN_UID, { name: 'Foreign assistant' });
    if (!foreign) throw new Error('foreign assistant fixture creation failed');
    await seed(FOREIGN_UID, { conversationId: bound.conversation_id, agentId: foreign.agent_id,
      personalBotAgentId: foreign.agent_id }, [message('shared-id', 'foreign account secret')]);
    users.activateUser(UID);
    const before = diskBytes();

    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });
    expect(items.map(item => item.message.text).sort())
      .toEqual(['owned collaborator reply', 'owned user message']);
    for (const item of items) {
      expect(item.origin).toMatchObject({ conversationId: bound.conversation_id, assistantId,
        spaceId: space.space.space_id, projectId: 'legacy-project' });
    }
    expect(await collect({ assistantId, filter: { kind: 'current-space', spaceId: null }, limit: 1 })).toEqual([]);
    expect(await collect({ assistantId, filter: { kind: 'current-space', spaceId: space.space.space_id }, limit: 1 }))
      .toEqual(items);
    expect(diskBytes()).toEqual(before);
  });

  it('retains identical legacy rows with stable absolute source positions and never backfills missing id/timestamp', async () => {
    const legacy = { from: 'user', to: ['commander'], text: 'same legacy body' };
    const rows: Array<Partial<MessageRecord>> = [
      message('native'),
      { ...message('deleted'), deleted_at: TS },
      legacy, { ...legacy },
      { id: 'id-without-time', from: 'commander', to: ['user'], text: 'no original timestamp' },
    ];
    await seed(UID, { conversationId: 'legacy-thread', agentId: assistantId, personalBotAgentId: assistantId }, rows);
    const before = diskBytes();
    const items = await collect({ assistantId, filter: allSpaces, limit: 1 });
    expect(items).toHaveLength(4);
    expect(new Set(items.map(item => item.key)).size).toBe(4);
    const old = items.filter(item => item.message.text === legacy.text);
    expect(old).toHaveLength(2);
    for (const item of old) {
      expect(item.message.id).toBeUndefined();
      expect(item.message.ts).toBeUndefined();
      expect(item.origin.messageId).toBeUndefined();
      expect(item.timestamp).toBeNull();
      expect(item.origin.sourceId).toBeTruthy();
    }
    // Tombstones retain their original source slot. Either original absolute
    // locator is valid; visible-row or page-relative indexes are not.
    if (old.every(item => Number.isInteger(item.origin.sourceIndex))) {
      expect(old.map(item => item.origin.sourceIndex).sort((a, b) => a! - b!)).toEqual([2, 3]);
    } else {
      const offsets = [2, 3].map(index => Buffer.byteLength(
        rows.slice(0, index).map(row => JSON.stringify(row)).join('\n') + '\n'));
      expect(old.map(item => item.origin.byteOffset).sort((a, b) => a! - b!)).toEqual(offsets);
    }
    expect(items.find(item => item.origin.messageId === 'id-without-time')?.timestamp).toBeNull();
    (await import('../../../src/main/features/chats')).invalidateConversationCaches(UID);
    expect(await collect({ assistantId, filter: allSpaces, limit: 3 })).toEqual(items);
    expect(diskBytes()).toEqual(before);
  });

  it('paginates 320+ multi-space history rows without loss, duplication or mutation (A78)', async () => {
    const spaces = await import('../../../src/main/features/spaces');
    const alpha = await spaces.createSpace(UID, { name: '合成甲公司', extra_agents: [assistantId] });
    const beta = await spaces.createSpace(UID, { name: '合成乙公司', extra_agents: [assistantId] });
    const makeRows = (prefix: string, count: number, baseMs: number) => Array.from({ length: count }, (_, idx) => ({
      id: `${prefix}-msg-${String(idx).padStart(3, '0')}`,
      from: idx % 2 === 0 ? 'user' : assistantId,
      to: [idx % 2 === 0 ? assistantId : 'user'],
      text: `${prefix} synthetic entry #${idx}`,
      // Deliberately repeat timestamps every 4 items to exercise deterministic tie-breaking.
      ts: new Date(baseMs + Math.floor(idx / 4) * 1000).toISOString(),
    }));
    await seed(UID, {
      conversationId: 'long-alpha', agentId: assistantId, personalBotAgentId: assistantId, spaceId: alpha.space.space_id,
    }, makeRows('alpha', 160, Date.parse('2026-12-01T00:00:00.000Z')));
    await seed(UID, {
      conversationId: 'long-beta', agentId: assistantId, personalBotAgentId: assistantId, spaceId: beta.space.space_id,
    }, makeRows('beta', 160, Date.parse('2026-12-01T00:00:00.000Z')));
    const before = diskBytes();
    const thread = await import('../../../src/main/features/personal_bot_thread');
    const started = Date.now();
    const seen: any[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await thread.readPersonalBotThreadPage(UID, { assistantId, filter: allSpaces, limit: 50, cursor });
      seen.push(...page.items);
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(10);
    } while (cursor);
    const elapsedMs = Date.now() - started;
    expect(pages).toBe(7);
    expect(seen).toHaveLength(320);
    expect(new Set(seen.map(item => item.key)).size).toBe(320);
    expect(new Set(seen.map(item => item.origin.messageId)).size).toBe(320);
    for (let i = 1; i < seen.length; i += 1) {
      expect(Date.parse(seen[i - 1].timestamp)).toBeGreaterThanOrEqual(Date.parse(seen[i].timestamp));
    }
    expect(elapsedMs).toBeLessThan(15_000);
    expect(diskBytes()).toEqual(before);
  });
});

it('reads the original timeline through the shared IPC contract and rejects a conflicting space filter', async () => {
  const source = await seed(UID, { agentId: assistantId, personalBotAgentId: assistantId }, [message('existing-message')]);
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const page = await invokeHandlers['personal_bot.thread_page']({
    assistantId, filter: { kind: 'all-readable-spaces' }, limit: 1,
  }, { userId: UID });
  expect(page).toMatchObject({
    items: [{
      origin: { conversationId: source.conversation_id, assistantId, messageId: 'existing-message' },
      message: { id: 'existing-message', text: 'existing-message' },
    }],
    nextCursor: null,
  });
  await expect(invokeHandlers['personal_bot.thread_page']({
    assistantId, filter: { kind: 'all-readable-spaces', spaceId: null },
  }, { userId: UID })).rejects.toThrow('invalid personal thread request');
});

describe('personal assistant spaceScope classification', () => {
  it('marks explicit default-space messages as explicit (spaceId=null) while keeping legacy unscoped rows as legacy-unscoped', async () => {
    const { createSpace } = await import('../../../src/main/features/spaces');
    const namedSpace = await createSpace(UID, { name: 'Named Workspace', extra_agents: [assistantId] });
    if (!namedSpace.ok) throw new Error('named space creation failed');

    const defaultConv = await seed(UID, {
      agentId: assistantId,
      personalBotAgentId: assistantId,
      personalBotDefaultScope: true,
    }, [message('default-msg', 'new default space message')]);

    const namedConv = await seed(UID, {
      agentId: assistantId,
      personalBotAgentId: assistantId,
      spaceId: namedSpace.space.space_id,
    }, [message('named-msg', 'named space message')]);

    const legacyConv = await seed(UID, {
      agentId: assistantId,
      personalBotAgentId: assistantId,
    }, [message('legacy-msg', 'legacy unscoped message')]);

    const items = await collect({ assistantId, filter: allSpaces, limit: 10 });
    const byMsgId = new Map(items.map(item => [item.origin.messageId, item]));

    expect(byMsgId.get('default-msg')?.origin).toMatchObject({
      conversationId: defaultConv.conversation_id,
      spaceId: null,
      spaceScope: 'explicit',
    });
    expect(byMsgId.get('named-msg')?.origin).toMatchObject({
      conversationId: namedConv.conversation_id,
      spaceId: namedSpace.space.space_id,
      spaceScope: 'explicit',
    });
    expect(byMsgId.get('legacy-msg')?.origin).toMatchObject({
      conversationId: legacyConv.conversation_id,
      spaceId: null,
      spaceScope: 'legacy-unscoped',
    });
  });

  it('marks new default-space conversations opened via openPersonalBotConversation(mode=new) as explicit default space', async () => {
    const personalBot = await import('../../../src/main/features/personal_bot');
    const opened = await personalBot.openPersonalBotConversation(UID, { agentId: assistantId, mode: 'new' });
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    fs.writeFileSync(
      conversationMessageFile(UID, opened.conversation_id, null),
      JSON.stringify(message('opened-default-msg', 'opened via personal_bot.open')) + '\n',
    );
    const items = await collect({ assistantId, filter: allSpaces, limit: 10 });
    expect(items[0]?.origin).toMatchObject({
      conversationId: opened.conversation_id,
      spaceId: null,
      spaceScope: 'explicit',
    });
  });
});
