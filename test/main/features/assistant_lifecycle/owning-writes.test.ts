import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'owning-writes-user';
let tmp: string;
let previous: string | undefined;
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-owning-writes-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(async () => {
  (await import('../../../../src/main/features/auto_tasks')).stopScheduler();
  vi.doUnmock('../../../../src/main/model/client');
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});
async function assistant() {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, { name: '写入 边界' });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}
async function pending(agentId: string) {
  const store = await import('../../../../src/main/features/assistant_lifecycle/store');
  await store.writeAssistantLifecycleGate(UID, {
    schemaVersion: 1, ownerId: UID, agentId, state: 'deletion_pending',
    revision: 'd'.repeat(64), operationId: 'op-owning', updatedAt: new Date().toISOString(),
  });
}
const blocked = { code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' };
const draft = (agentId: string) => ({ content: '合成任务', enabled: false,
  recipient: { kind: 'agent' as const, id: agentId, name: '写入 边界' },
  schedule: { type: 'daily' as const, hour: 9, minute: 0 },
});

describe('assistant lifecycle owning writes', () => {
  it('rejects memory replacement under pending without changing existing memory', async () => {
    const id = await assistant();
    const agents = await import('../../../../src/main/features/agents');
    await agents.addCustomAgentMemory(id, '原始记忆');
    const paths = await import('../../../../src/main/paths');
    const before = fs.readFileSync(paths.agentMemoryFile(UID, id));
    await pending(id);
    await expect(agents.updateCustomAgentMemory(id, '原始记忆', '越界记忆')).rejects.toMatchObject(blocked);
    expect(fs.readFileSync(paths.agentMemoryFile(UID, id))).toEqual(before);
  });

  it('rejects direct enabled owner and public wrapper while retaining disable/Stop', async () => {
    const id = await assistant();
    const enabled = await import('../../../../src/main/features/component_enabled');
    const agents = await import('../../../../src/main/features/agents');
    await enabled.setAgentEnabled(UID, id, false);
    await pending(id);
    await expect(Promise.resolve().then(() => enabled.setAgentEnabled(UID, id, true))).rejects.toMatchObject(blocked);
    await expect(Promise.resolve().then(() => agents.setAgentEnabledForUser(UID, id, true))).rejects.toMatchObject(blocked);
    expect(enabled.isAgentEnabled(UID, id)).toBe(false);
    await expect(Promise.resolve().then(() => enabled.setAgentEnabled(UID, id, false))).resolves.toBeUndefined();
  });

  it('blocks space create/add/draft new bindings without swallowing rejection', async () => {
    const id = await assistant();
    const spaces = await import('../../../../src/main/features/spaces');
    const existing = await spaces.createSpace(UID, { name: '已有空间' });
    expect(existing.ok).toBe(true);
    if (!existing.ok) throw new Error('fixture');
    await pending(id);
    await expect(spaces.createSpace(UID, { name: '禁止新绑定', extra_agents: [id] })).rejects.toMatchObject(blocked);
    await expect(spaces.addSpaceResource(UID, existing.space.space_id, 'agent', id)).rejects.toMatchObject(blocked);
    await expect(spaces.createSpaceFromDraft(UID, { name: '禁止草稿绑定', extra_agent_ids: [id] })).rejects.toMatchObject(blocked);
    expect((await spaces.getSpace(UID, existing.space.space_id))?.extra_agents).toEqual([]);
    expect((await spaces.listReceptionSpacesReadOnly(UID)).map(s => s.name)).toEqual(['已有空间']);
  });

  it('blocks routine create/retarget/enable and preserves pause under pending', async () => {
    const id = await assistant();
    const tasks = await import('../../../../src/main/features/auto_tasks');
    const created = await tasks.createTask(UID, draft(id));
    const unrelated = await tasks.createTask(UID, { ...draft(id), recipient: { kind: 'commander' } });
    expect(created.ok && unrelated.ok).toBe(true);
    if (!created.ok || !unrelated.ok) throw new Error('fixture');
    await pending(id);
    await expect(tasks.createTask(UID, draft(id))).rejects.toMatchObject(blocked);
    await expect(tasks.updateTask(UID, unrelated.task.id, { recipient: draft(id).recipient })).rejects.toMatchObject(blocked);
    await expect(tasks.setTaskEnabled(UID, created.task.id, true)).rejects.toMatchObject(blocked);
    await expect(tasks.updateTask(UID, created.task.id, { enabled: true })).rejects.toMatchObject(blocked);
    await expect(tasks.setTaskEnabled(UID, created.task.id, false)).resolves.toMatchObject({ ok: true });
    expect((await tasks.getTask(UID, created.task.id))?.enabled).toBe(false);
    expect((await tasks.getTask(UID, unrelated.task.id))?.recipient).toEqual({ kind: 'commander' });
  });

  it('gates late edit append/meta without holding lifecycle over a model turn', async () => {
    const id = await assistant();
    const release = Promise.withResolvers<void>();
    vi.doMock('../../../../src/main/model/client', () => ({
      async *streamChatWithModel() {
        yield { type: 'delta', text: '未完成' };
        await release.promise;
        yield { type: 'final', text: '迟到回复' };
      },
    }));
    const agents = await import('../../../../src/main/features/agents');
    const stream = agents.streamSendToAgentEditChat(UID, id, '合成编辑');
    expect((await stream.next()).value).toMatchObject({ type: 'delta' });
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    // Reaching this lock while the model is suspended proves the owner has
    // released its short user-message admission before waiting for output.
    await admission.withAssistantLifecycleGateLock(UID, id, () => pending(id));
    const paths = await import('../../../../src/main/paths');
    const dir = paths.userAgentChatDir(UID, id);
    fs.rmSync(dir, { recursive: true, force: true });
    release.resolve();
    for await (const _ of stream) { /* drain synthetic stream, no model/network */ }
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('blocks adding personal binding in canonical updates while allowing historical title edits', async () => {
    const id = await assistant();
    const chats = await import('../../../../src/main/features/chats');
    const conv = await chats.createConversation(UID, { title: '既有历史' });
    await pending(id);
    await expect(chats.updateConversation(UID, conv.conversation_id, { personal_bot_agent_id: id })).rejects.toMatchObject(blocked);
    await expect(chats.updateConversationAtomic(UID, conv.conversation_id, () => ({ personal_bot_agent_id: id }))).rejects.toMatchObject(blocked);
    await expect(chats.updateConversation(UID, conv.conversation_id, { title: '历史仍可结算' })).resolves.toMatchObject({ title: '历史仍可结算' });
  });

  it('opens one conversation through the admitted private entry without recursive public admission', async () => {
    const id = await assistant();
    const chats = await import('../../../../src/main/features/chats');
    const [a, b] = await Promise.all([
      chats.ensurePersonalBotConversation(UID, id), chats.ensurePersonalBotConversation(UID, id),
    ]);
    expect(a.conversation.conversation_id).toBe(b.conversation.conversation_id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
  });
});
