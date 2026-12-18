import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// index.ts wraps indexer + BM25 scoring + snippet extraction. Each test sets
// COGSEED_WORKSPACE_ROOT then resetModules so the module graph (paths +
// indexer's _cache) is re-created per test.

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-search-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const i18n = await import('../../../../src/main/i18n');
  i18n.setCurrentUiLang('en');
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadSearch() {
  return import('../../../../src/main/features/search');
}

function writeContext(rel: string, body: string): void {
  const full = path.join(tmpDir, TEST_UID, 'cloud', 'contexts', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function writeChat(uid: string, cid: string, messages: unknown[]): void {
  const dir = path.join(tmpDir, uid, 'cloud', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${cid}.jsonl`), messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
}

describe('search › searchAll', () => {
  it('returns empty for blank query', async () => {
    const s = await loadSearch();
    const result = await s.searchAll('u1', '');
    expect(result).toEqual({ results: [] });
  });

  it('surfaces a context doc by filename', async () => {
    writeContext('pangolins.md', '# Guide\nThis document discusses pangolins in depth.');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'pangolins');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].kind).toBe('context');
    expect(results[0].path).toBe('pangolins.md');
    expect(results[0].snippet).toBe('pangolins.md');
  });

  it('does not match on body content (filename-only search)', async () => {
    writeContext('guide.md', '# Guide\npangolins everywhere in the body');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'pangolins', { scope: 'context' });
    expect(results.length).toBe(0);
  });

  it('respects scope=chat (no context results)', async () => {
    writeContext('pangolins.md', '# Guide\nunrelated body');
    writeChat('u1', 'c1', [{ role: 'user', content: 'pangolins everywhere', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    await ix.reconcileChatsIndex('u1');
    const { results } = await s.searchAll('u1', 'pangolins', { scope: 'chat' });
    expect(results.every((r) => r.kind === 'chat')).toBe(true);
    expect(results.length).toBeGreaterThan(0);
  });

  it('limits results to the given limit', async () => {
    for (let i = 0; i < 5; i++) writeContext(`keyword-${i}.md`, `# D${i}\nbody`);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'keyword', { limit: 2 });
    expect(results.length).toBe(2);
  });
});

describe('search › searchContexts', () => {
  it('returns empty when no contexts indexed', async () => {
    const s = await loadSearch();
    const r = await s.searchContexts('anything');
    expect(r).toEqual([]);
  });

  it('ranks a direct filename match (body no longer matters)', async () => {
    writeContext('rhubarb.md', '# Tight\nunrelated body');
    writeContext('noisy.md', '# Noisy\n' + 'lorem '.repeat(500) + 'rhubarb ' + 'ipsum '.repeat(500));
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('rhubarb');
    // Only the file whose name contains "rhubarb" should surface.
    expect(results.length).toBe(1);
    expect(results[0].path).toBe('rhubarb.md');
  });

  it('matches on directory segment', async () => {
    writeContext('notes/2024/meeting.md', 'body');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('notes');
    expect(results[0].path).toBe('notes/2024/meeting.md');
  });

  it('reuses the reconciled context snapshot across query keystrokes', async () => {
    writeContext('stable-name.md', 'body');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    fs.rmSync(path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'stable-name.md'));

    expect((await s.searchContexts('stable')).length).toBe(1);
    ix.invalidateContextsIndex(TEST_UID);
    expect(await s.searchContexts('stable')).toEqual([]);
  });
});

describe('search › searchChats — group-chat shape end-to-end', () => {
  it('finds a query token in current group-chat jsonl shape and returns a snippet', async () => {
    // Pin the bug-fix path: bus refactor changed `<cid>.jsonl` from
    // `{role, content, time}` to `{id, ts, from, to, mentions, text}`.
    // `searchChats` must (a) read text via `text` field for snippet, and
    // (b) `searchAll` with scope=chat must surface the result.
    writeChat('u1', 'cgroup', [
      { id: 'm0', ts: '2026-01-01T00:00:00Z', from: 'user', to: ['commander'], mentions: [], text: 'discussing pangolin habitat' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'pangolin');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].cid).toBe('cgroup');
    expect(results[0].msg_id).toBe('m0');
    expect(results[0].role).toBe('user');
    // Snippet must include the matched token (proves `text` field is being
    // read, not the absent `content`).
    expect(results[0].snippet).toMatch(/pangolin/);
  });
});

describe('search › searchChats', () => {
  it('finds a newly synced conversation on the first zero-hit query, sharing one repair across concurrent requests', async () => {
    writeChat(TEST_UID, 'old', [{ role: 'user', content: 'previous subject', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    writeChat(TEST_UID, 'new', [{ role: 'user', content: 'quartzmarker', time: 't' }]);
    fs.writeFileSync(path.join(tmpDir, TEST_UID, 'cloud/chats/_index.json'), JSON.stringify([
      { conversation_id: 'old', title: 'Old' }, { conversation_id: 'new', title: 'New' },
    ]));
    s.invalidateChatsIndex(TEST_UID);
    const repair = vi.spyOn(ix, 'reconcileChatsIndex');
    try {
      const results = await Promise.all([
        s.searchAll(TEST_UID, 'quartzmarker', { scope: 'chat' }),
        s.searchAll(TEST_UID, 'quartzmarker', { scope: 'chat' }),
      ]);
      for (const result of results) expect(result.results.map((r) => r.cid)).toContain('new');
      expect(repair).toHaveBeenCalledTimes(1);
      expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(false);
      expect(await s.searchChats(TEST_UID, 'absentmarker')).toEqual([]);
      expect(repair).toHaveBeenCalledTimes(1); // A genuine miss on a current index is cheap.
    } finally { repair.mockRestore(); }
  });

  it('waits for a missing index and surfaces repair failure instead of a misleading empty result', async () => {
    writeChat(TEST_UID, 'cold', [{ role: 'user', content: 'quartzmarker', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    const repair = vi.spyOn(ix, 'reconcileChatsIndex').mockRejectedValueOnce(new Error('READ_FAILED'));
    try {
      await expect(s.searchChats(TEST_UID, 'quartzmarker')).rejects.toThrow('READ_FAILED');
      expect((await s.searchChats(TEST_UID, 'quartzmarker')).map((r) => r.cid)).toContain('cold');
      expect(repair).toHaveBeenCalledTimes(2);
    } finally { repair.mockRestore(); }
  });

  it('fills conv_title from _index.json when present', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'widget question', time: 't' }]);
    const indexFile = path.join(tmpDir, 'u1', 'cloud', 'chats', '_index.json');
    fs.writeFileSync(indexFile, JSON.stringify([
      { conversation_id: 'c1', title: 'About widgets' },
    ]));
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'widget');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].conv_title).toBe('About widgets');
  });

  it('falls back to default title when _index.json is missing', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'thingamajig', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'thingamajig');
    expect(results[0].conv_title).toBe('New conversation');
  });

  it('serves a usable invalidated snapshot and schedules one idle repair', async () => {
    writeChat(TEST_UID, 'c1', [{ role: 'user', content: 'stale snapshot token', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const compactIndex = path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json');
    fs.writeFileSync(compactIndex, JSON.stringify([
      { conversation_id: 'c1', title: 'Synced title' },
    ]));
    ix.invalidateChatsIndex(TEST_UID);

    const results = await s.searchChats(TEST_UID, 'snapshot token');
    expect(results.some((result) => result.cid === 'c1')).toBe(true);
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);

    await s.searchChats(TEST_UID, 'snapshot token');
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);
    s.__searchTestHooks.cancelChatRepair(TEST_UID);
  });

  it('scopes personal thread hits and their count to the exact assistant and selected original space', async () => {
    const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { createSpace, removeSpaceResource } = await import('../../../../src/main/features/spaces');
    const assistant = await createPersonalAssistantForUser(TEST_UID, {
      name: 'Scoped search owner', description: 'Synthetic original assistant',
    });
    const other = await createPersonalAssistantForUser(TEST_UID, {
      name: 'Scoped search contrast', description: 'Synthetic neighboring assistant',
    });
    if (!assistant || !other) throw new Error('Original search assistants unavailable');
    const one = await createSpace(TEST_UID, { name: 'Scoped search one',
      extra_agents: [assistant.agent_id, other.agent_id] });
    const two = await createSpace(TEST_UID, { name: 'Scoped search two',
      extra_agents: [assistant.agent_id] });
    if (!one.ok || !two.ok) throw new Error('Original search spaces unavailable');

    const chat = async (text: string, assistantId?: string, spaceId?: string) => {
      const { conversation_id: cid } = await createConversation(TEST_UID, {
        title: text, ...(assistantId ? { personalBotAgentId: assistantId } : {}), ...(spaceId ? { spaceId } : {}),
      });
      writeChat(TEST_UID, cid, [{ id: text, from: 'user', text: 'scopekeyword ' + text }]);
      return cid;
    };
    const first = await chat('first', assistant.agent_id, one.space.space_id);
    const second = await chat('second', assistant.agent_id, two.space.space_id);
    const unscoped = await chat('unscoped', assistant.agent_id);
    await chat('neighbor', other.agent_id, one.space.space_id);
    await chat('ordinary', undefined, one.space.space_id);
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const search = await loadSearch();

    const assertHits = async (wanted: string[], spaceId?: string | null) => {
      const response = await search.searchPersonalBotThreadMessages(TEST_UID, assistant.agent_id, 'scopekeyword', spaceId);
      expect(response.total).toBe(wanted.length);
      expect(response.results.map(hit => hit.cid).sort()).toEqual(wanted.sort());
    };
    await assertHits([first, second, unscoped]);
    await assertHits([first], one.space.space_id);
    await assertHits([unscoped], null);
    expect((await removeSpaceResource(TEST_UID, one.space.space_id, 'agent', assistant.agent_id)).ok).toBe(true);
    await assertHits([], one.space.space_id);
    await assertHits([second, unscoped]);
  });

  it('omits indexed personal history and its count after the original owner loses space access', async () => {
    const { agentDefinitionFile, spaceMetaFile } = await import('../../../../src/main/paths');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { removeSpaceResource } = await import('../../../../src/main/features/spaces');
    const ix = await import('../../../../src/main/features/search/indexer');
    const assistantId = 'search-personal-owner';
    const spaceId = 'sp_search_personal';
    const timestamp = '2026-12-03T00:00:00.000Z';
    const agentFile = agentDefinitionFile(TEST_UID, assistantId);
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, JSON.stringify({
      agent_id: assistantId, name: 'Personal search fixture', workflow: '',
      created_at: timestamp, updated_at: timestamp,
    }));
    const spaceFile = spaceMetaFile(TEST_UID, spaceId);
    fs.mkdirSync(path.dirname(spaceFile), { recursive: true });
    fs.writeFileSync(spaceFile, JSON.stringify({
      space_id: spaceId, name: 'Personal search space',
      extra_agents: [assistantId], extra_skills: [], base_agents: [], secondary_template_ids: [],
      created_at: timestamp, updated_at: timestamp,
    }));
    const personal = await createConversation(TEST_UID, {
      title: 'Restricted original title', spaceId, personalBotAgentId: assistantId,
    });
    const ordinary = await createConversation(TEST_UID, { title: 'Ordinary history', spaceId });
    writeChat(TEST_UID, personal.conversation_id, [
      { id: 'private-message', from: 'user', ts: timestamp, text: 'quartzmarker secret message' },
    ]);
    writeChat(TEST_UID, ordinary.conversation_id, [
      { id: 'ordinary-message', from: 'user', ts: timestamp, text: 'quartzmarker ordinary message' },
    ]);

    const search = await loadSearch();
    await ix.reconcileChatsIndex(TEST_UID);
    const before = await search.searchAll(TEST_UID, 'quartzmarker', { scope: 'chat' });
    expect(before.total).toBe(2);
    expect(before.results).toContainEqual(expect.objectContaining({
      cid: personal.conversation_id, space_id: spaceId, msg_id: 'private-message',
      conv_title: 'Restricted original title', snippet: 'quartzmarker secret message',
    }));

    expect(await removeSpaceResource(TEST_UID, spaceId, 'agent', assistantId)).toMatchObject({ ok: true });
    const after = await search.searchAll(TEST_UID, 'quartzmarker', { scope: 'chat' });
    expect(after.total).toBe(1);
    expect(after.results.map(hit => hit.cid)).toEqual([ordinary.conversation_id]);
    expect(await search.searchChats(TEST_UID, 'quartzmarker', {
      scope: 'space', spaceId, excludeCid: ordinary.conversation_id,
    })).toEqual([]);
  });

  it('omits a personal snippet replaced while searchAll waits for another bucket', async () => {
    const { agentDefinitionFile } = await import('../../../../src/main/paths');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const agents = await import('../../../../src/main/features/agents');
    const ix = await import('../../../../src/main/features/search/indexer');
    const assistantId = 'search-source-owner';
    const agentFile = agentDefinitionFile(TEST_UID, assistantId);
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, JSON.stringify({ agent_id: assistantId, name: 'Personal source fixture' }));
    const { conversation_id: cid } = await createConversation(TEST_UID, { personalBotAgentId: assistantId });
    writeChat(TEST_UID, cid, [{ id: 'old', from: 'user', text: 'replacementmarker original message' }]);

    const search = await loadSearch();
    await ix.reconcileChatsIndex(TEST_UID);
    expect((await search.searchChats(TEST_UID, 'replacementmarker')).map(hit => hit.msg_id)).toEqual(['old']);

    const source = path.join(tmpDir, TEST_UID, 'cloud', 'chats', `${cid}.jsonl`);
    const replacement = path.join(tmpDir, 'replacement.jsonl');
    fs.writeFileSync(replacement, JSON.stringify({ id: 'new', from: 'user', text: 'new contents' }) + '\n');
    const stat = vi.spyOn(fs, 'lstatSync');
    syncBuiltinESMExports();
    const otherBucket = vi.spyOn(agents, 'listAgentSearchListings').mockImplementation(async () => {
      await vi.waitFor(() => {
        // Both the pre-read and post-read revisions used the real source.
        expect(stat.mock.calls.filter(([file]) => file === source)).toHaveLength(2);
      });
      fs.renameSync(replacement, source);
      return [];
    });
    try {
      expect(await search.searchAll(TEST_UID, 'replacementmarker')).toEqual({ results: [], total: 0 });
    } finally {
      stat.mockRestore();
      syncBuiltinESMExports();
      otherBucket.mockRestore();
    }
  });

  it('caches display metadata and invalidates it on conversation/space rename', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const created = await spaces.createSpace(TEST_UID, { name: 'Original space' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const spaceId = created.space.space_id;
    const conversation = await chats.createConversation(TEST_UID, {
      title: 'Original conversation',
      spaceId,
    });
    const jsonl = path.join(
      tmpDir, TEST_UID, 'cloud', 'chats',
      `${conversation.conversation_id}.jsonl`,
    );
    fs.writeFileSync(jsonl, `${JSON.stringify({
      role: 'user', content: 'display catalog keyword', time: 't',
    })}\n`);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);

    let results = await s.searchChats(TEST_UID, 'catalog keyword');
    expect(results[0]).toMatchObject({
      conv_title: 'Original conversation',
      space_name: 'Original space',
    });

    await chats.renameConversation(
      TEST_UID, conversation.conversation_id, 'Renamed conversation', spaceId);
    await spaces.updateSpace(TEST_UID, spaceId, { name: 'Renamed space' });
    results = await s.searchChats(TEST_UID, 'catalog keyword');
    expect(results[0]).toMatchObject({
      conv_title: 'Renamed conversation',
      space_name: 'Renamed space',
    });

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      await s.searchChats(TEST_UID, 'catalog keyword');
      const metadataReads = readSpy.mock.calls.filter(([file]) => (
        String(file).endsWith('_index.json') || String(file).endsWith('.json')
      ));
      expect(metadataReads).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }
  });
});

describe('search › context snippet', () => {
  it('uses the relPath as snippet (body is not read)', async () => {
    writeContext('deep/sub/distinctivemarker.md', 'body has a different word');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('distinctivemarker');
    expect(results[0].snippet).toBe('deep/sub/distinctivemarker.md');
  });
});

describe('search › CJK bigram anchor (noise-doc rejection)', () => {
  // The bug shape that motivated the anchor filter: a user searches
  // `苏格拉底` (a 4-char term whose individual chars `苏`/`格`/`拉`/`底`
  // appear all over the corpus). Without anchoring, BM25 accumulates
  // unigram contributions for every doc that contains any of those chars
  // — and the noise docs flood the result list while the actual term
  // appears nowhere. With anchoring, the result list is empty whenever
  // no doc contains an adjacent-pair anchor (`苏格` / `格拉` / `拉底`).
  it('rejects docs that contain only individual CJK chars from a multi-char query', async () => {
    // None of these chats contains the full bigram `苏格` / `格拉` / `拉底`,
    // but every one contains at least one of `拉` / `底` (very common chars).
    writeChat('u1', 'noise1', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '把这些候选拉成清单' },
    ]);
    writeChat('u1', 'noise2', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '底层日志已经写好了' },
    ]);
    writeChat('u1', 'noise3', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '关于学习教育的整理' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '苏格拉底');
    expect(results).toEqual([]);
  });

  it('keeps a doc that contains an adjacent-pair anchor from the query', async () => {
    writeChat('u1', 'hit', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '苏格拉底的对话风格' },
    ]);
    writeChat('u1', 'noise', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '把候选拉到底层' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '苏格拉底');
    expect(results.length).toBe(1);
    expect(results[0].cid).toBe('hit');
  });

  it('single-char CJK query still works (no bigram in tokens → no anchor filter)', async () => {
    writeChat('u1', 'c1', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '今天聊水的处理' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '水');
    expect(results.length).toBe(1);
    expect(results[0].cid).toBe('c1');
  });
});

describe('search › reconcileAll', () => {
  it('runs without throwing on an empty workspace', async () => {
    const s = await loadSearch();
    await expect(s.reconcileAll()).resolves.toBeUndefined();
  });

  it('skips reserved top-level dirs (users/, logs/, shared/, search/, openclaw/)', async () => {
    // Create one real user dir with chats, plus some reserved dirs
    writeChat('real_user', 'c1', [{ role: 'user', content: 'target', time: 't' }]);
    fs.mkdirSync(path.join(tmpDir, 'users'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'openclaw'), { recursive: true });

    const s = await loadSearch();
    await s.reconcileAll();

    const paths = await import('../../../../src/main/paths');
    // Index for real_user exists, but none for the reserved dirs
    const ix = await import('../../../../src/main/features/search/indexer');
    const entry = await ix.getEntry(paths.userChatsIndexPath('real_user'), 'chat');
    expect(Object.keys(entry.idx.files)).toContain('c1');
  });
});

describe('search › startup reconcile', () => {
  it('reuses an existing active-user snapshot and defers validation until the first query', async () => {
    writeChat(TEST_UID, 'active-chat', [
      { role: 'user', content: 'startup fallback token', time: 't' },
    ]);
    writeChat('inactive-user', 'inactive-chat', [
      { role: 'user', content: 'should not be scanned at startup', time: 't' },
    ]);
    const paths = await import('../../../../src/main/paths');
    const activeIndex = paths.userChatsIndexPath(TEST_UID);
    const inactiveIndex = paths.userChatsIndexPath('inactive-user');
    fs.mkdirSync(path.dirname(activeIndex), { recursive: true });
    // Deliberately invalid but non-empty: startup must not parse a large
    // persisted snapshot. Query-time reconcile remains the repair boundary.
    fs.writeFileSync(activeIndex, 'persisted-snapshot');

    const s = await loadSearch();
    await s.reconcileActive();

    expect(fs.readFileSync(activeIndex, 'utf-8')).toBe('persisted-snapshot');
    expect(fs.existsSync(inactiveIndex)).toBe(false);
    const results = await s.searchChats(TEST_UID, 'fallback token');
    expect(results.some((result) => result.cid === 'active-chat')).toBe(true);
  });

  it('bounds chat source stats instead of awaiting every JSONL serially', async () => {
    for (let i = 0; i < 96; i++) {
      writeChat(TEST_UID, `chat-${i}`, [{ role: 'user', content: `message ${i}`, time: 't' }]);
    }
    const indexer = await import('../../../../src/main/features/search/indexer');
    let active = 0;
    let maxActive = 0;
    const files = await indexer.__searchIndexerTestHooks.listUserChats(TEST_UID, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return { mtimeMs: 1, size: 1 };
    });

    expect(files).toHaveLength(96);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(indexer.__searchIndexerTestHooks.chatStatConcurrency);
  });
});

describe('search › re-exports from indexer', () => {
  it('re-exports the mutator hooks so callers can use one module', async () => {
    const s = await loadSearch();
    expect(typeof s.upsertContext).toBe('function');
    expect(typeof s.dropContext).toBe('function');
    expect(typeof s.indexChatMessage).toBe('function');
    expect(typeof s.dropChatConversation).toBe('function');
    expect(typeof s.flushAll).toBe('function');
    // skill / agent chat-message indexers were removed alongside the
    // skill_chats / agent_chats search scopes (see `_unlinkLegacyIndexes`).
    // Don't add assertions for them back — those scopes are intentionally
    // out of search.
  });
});
