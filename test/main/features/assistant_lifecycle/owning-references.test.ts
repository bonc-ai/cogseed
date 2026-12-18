import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'owning-references-user';
const ID = 'owning-reference-agent';
let tmp: string;
let previous: string | undefined;
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-owning-references-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(async () => {
  (await import('../../../../src/main/features/auto_tasks')).stopScheduler();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});
function put(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function tree(dir = tmp): Record<string, string> {
  const out: Record<string, string> = {};
  function walk(current: string) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      out[path.relative(tmp, file)] = entry.isDirectory() ? 'directory' : fs.readFileSync(file).toString('base64');
      if (entry.isDirectory()) walk(file);
    }
  }
  walk(dir); return out;
}
async function readers() {
  const chats = await import('../../../../src/main/features/chats');
  const spaces = await import('../../../../src/main/features/spaces');
  const tasks = await import('../../../../src/main/features/auto_tasks');
  // API absence is an explicit RED assertion, rather than an incidental
  // TypeError that could conceal fixture errors.
  const conversation = (chats as any).listAssistantConversationReferencesStrict;
  const space = (spaces as any).listAssistantSpaceReferencesStrict;
  const routine = (tasks as any).listAssistantRoutineReferencesStrict;
  expect(typeof conversation).toBe('function');
  expect(typeof space).toBe('function');
  expect(typeof routine).toBe('function');
  return { conversation, space, routine };
}

describe('assistant lifecycle strict owning reference queries', () => {
  it('reads missing roots as empty without provisioning directories or caches', async () => {
    const read = await readers();
    const before = tree();
    expect(await read.conversation(UID, ID)).toEqual([]);
    expect(await read.space(UID, ID)).toEqual([]);
    expect(await read.routine(UID, ID)).toEqual([]);
    expect(tree()).toEqual(before);
  });

  it('includes personal bindings and existing member references without reading legacy bodies', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const a = await chats.createConversation(UID, { personalBotAgentId: ID, title: '绑定' });
    const b = await chats.createConversation(UID, { title: '成员引用' });
    const layout = await import('../../../../src/main/util/project-layout');
    put(layout.conversationLayout(UID, b.conversation_id).membersFile, {
      version: 1, actors: [{ id: ID, kind: 'agent', joined_at: '2026-12-01T00:00:00Z', name: '合成成员' }],
    });
    // A body directory is unreadable as a JSONL file on every supported OS.
    // Strict metadata lookup must never open it for participant enrichment.
    const body = layout.conversationLayout(UID, b.conversation_id).messageFile;
    if (fs.existsSync(body)) fs.rmSync(body);
    fs.mkdirSync(body, { recursive: true });
    const read = await readers();
    const before = tree();
    expect(await read.conversation(UID, ID)).toEqual([a.conversation_id, b.conversation_id].sort());
    expect(tree()).toEqual(before);
  });

  it('rejects actual malformed conversation index and member files rather than skipping them', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const c = await chats.createConversation(UID, {});
    const layout = (await import('../../../../src/main/util/project-layout')).conversationLayout(UID, c.conversation_id);
    const read = await readers();
    put(layout.membersFile, { version: 1, actors: 'broken' });
    await expect(read.conversation(UID, ID)).rejects.toThrow();
    fs.rmSync(layout.membersFile);
    fs.writeFileSync(layout.indexFile, '[{"conversation_id":');
    await expect(read.conversation(UID, ID)).rejects.toThrow();
  });

  it('retains disabled direct and template space references without display catalog enrichment', async () => {
    const paths = await import('../../../../src/main/paths');
    const base = { name: '合成空间', secondary_template_ids: [], extra_skills: [], base_agents: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
    put(paths.spaceMetaFile(UID, 'sp_direct'), { ...base, space_id: 'sp_direct', extra_agents: [ID] });
    // This catalog identity is absent on disk. The reference still exists in
    // the template's raw bundle and must survive display availability filters.
    put(paths.spaceMetaFile(UID, 'sp_template'), { ...base, space_id: 'sp_template', primary_template_id: 'student', extra_agents: [] });
    const read = await readers();
    const before = tree();
    expect(await read.space(UID, ID)).toEqual([{ spaceId: 'sp_direct', name: '合成空间', kind: 'direct' }]);
    expect(await read.space(UID, '3bf780cd23be')).toEqual([{ spaceId: 'sp_template', name: '合成空间', kind: 'template' }]);
    expect(tree()).toEqual(before);
  });

  it.each(['malformed', 'unreadable'] as const)('rejects %s real space metadata', async (kind) => {
    const paths = await import('../../../../src/main/paths');
    const file = paths.spaceMetaFile(UID, 'sp_broken');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (kind === 'malformed') fs.writeFileSync(file, '{');
    else fs.mkdirSync(file);
    const read = await readers();
    await expect(read.space(UID, ID)).rejects.toThrow();
  });

  it('finds both routine ownership fields across global/project roots without scheduling or writes', async () => {
    const paths = await import('../../../../src/main/paths');
    const base = { enabled: false, content: '合成例程', schedule: { type: 'daily', hour: 9, minute: 0 }, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
    put(paths.autoTaskConfigFile(UID, 'at_11111111'), { ...base, id: 'at_11111111', recipient: { kind: 'agent', id: ID, name: '合成助手' } });
    put(paths.projectMetaFile(UID, 'project-owning'), { project_id: 'project-owning', name: '合成项目' });
    put(paths.projectAutoTaskConfigFile(UID, 'project-owning', 'at_22222222'), { ...base, id: 'at_22222222', enabled: true, personal_bot: { agentId: ID, timezone: 'UTC' } });
    const read = await readers();
    const before = tree();
    expect(await read.routine(UID, ID)).toEqual([{ id: 'at_11111111', enabled: false }, { id: 'at_22222222', enabled: true }]);
    expect(tree()).toEqual(before);
  });

  it.each(['malformed', 'unreadable'] as const)('rejects %s actual routine config instead of turning it into no references', async (kind) => {
    const paths = await import('../../../../src/main/paths');
    const file = paths.autoTaskConfigFile(UID, 'at_33333333');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (kind === 'malformed') fs.writeFileSync(file, '{');
    else fs.mkdirSync(file);
    const read = await readers();
    await expect(read.routine(UID, ID)).rejects.toThrow();
  });
});
