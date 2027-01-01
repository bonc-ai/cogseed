import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

// The Agent registry is the only external fact this module trusts. These
// stubs reproduce its admission answers (enabled / self-built / native
// runtime) without loading agent disk state or the runtime.
type StubAgent = {
  agent_id: string;
  name: string;
  description_zh: string;
  description_en: string;
  source: 'custom' | 'marketplace';
  enabled: boolean;
  hub_disabled?: boolean;
  dependency_state?: { status: 'ready' | 'deps_blocked' | 'deps_missing'; ids: string[] };
  workflow?: string; skill_list?: string[]; default_model?: {provider:string;model:string};
  creator_binding?: object;
  interaction_mode?: 'management_only';
  runtime?: { kind: 'in_process' | 'cli' | 'p3394-gateway' };
};
let stubAgents: StubAgent[] = [];
let stubDispatchable = true;
let stubDispatchCalls = 0;
let stubOnDispatch: (() => void) | null = null;

vi.mock('../../../src/main/features/agents', () => ({
  getPersonalAssistantDirectory: () => undefined,
  async getAgentForChatDispatch(_userId: string, agentId: string) {
    stubDispatchCalls += 1;
    stubOnDispatch?.();
    const agent = stubAgents.find((item) => item.agent_id === agentId);
    if (!agent || !stubDispatchable || agent.enabled === false) return null;
    return agent;
  },
  async listAgentsForUser() { return stubAgents; },
  async listAgentAvailabilitySpecsForUser(_uid: string, opts?: { agentIds?: ReadonlySet<string> }) {
    const ids = opts?.agentIds;
    return stubAgents
      .filter(agent => !ids || ids.has(agent.agent_id))
      .map(agent => ({
        agent: { ...agent, enabled: stubDispatchable && agent.enabled !== false },
        enable_state: 'known' as const,
      }));
  },
  isAgentChatDispatchable: (policy: {enabled?:boolean;interaction_mode?:string} | null) => !!policy && policy.enabled !== false && policy.interaction_mode !== 'management_only',
  async getAgentDispatchPolicy(_uid: string, id: string) {
    const agent = stubAgents.find(item => item.agent_id === id);
    return agent ? { enabled: stubDispatchable && agent.enabled !== false, interaction_mode: agent.interaction_mode } : null;
  },
  isCliAgent: (agent: StubAgent | null | undefined) => agent?.runtime?.kind === 'p3394-gateway',
  isP3394GatewayAgent: (agent: StubAgent | null | undefined) => agent?.runtime?.kind === 'p3394-gateway',
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

function bot(over: Partial<StubAgent> = {}): StubAgent {
  return {
    agent_id: 'dev-progress',
    name: '研发进度 Bot',
    description_zh: '整理合入与验收结果',
    description_en: 'Release progress bot',
    source: 'custom',
    enabled: true,
    ...over,
  };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-personal-bot-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  stubAgents = [bot()];
  stubDispatchable = true;
  stubDispatchCalls = 0;
  stubOnDispatch = null;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadPersonalBot() {
  return import('../../../src/main/features/personal_bot');
}

async function loadChats() {
  return import('../../../src/main/features/chats');
}

async function createTestSpace(name: string, extraAgents = ['dev-progress']) {
  const { createSpace } = await import('../../../src/main/features/spaces');
  const result = await createSpace(TEST_UID, { name, extra_agents: extraAgents });
  if (!result.ok) throw new Error('test space creation failed');
  return result.space.space_id;
}

describe('personal bot: space-scoped conversations', () => {
  it('offers an eligible empty space for its first chat but excludes other assistants’ restricted spaces', async () => {
    stubAgents.push(bot({ agent_id: 'other-bot' }));
    const permitted = await createTestSpace('Permitted');
    const restricted = await createTestSpace('Restricted', ['other-bot']);
    const personalBot = await loadPersonalBot();
    const groups = await personalBot.listPersonalBotSessionGroups(TEST_UID, 'dev-progress');
    expect(groups.map(group => group.space_id)).toEqual([null, permitted]);
    expect(groups.find(group => group.space_id === permitted)).toMatchObject({ total: 0, sessions: [], next_offset: null });
    expect(groups.map(group => group.space_id)).not.toContain(restricted);
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, {
      agentId: 'dev-progress', mode: 'new', spaceId: permitted,
    });
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({ spaceId: permitted });
  });

  it('serializes latest per space without borrowing another space or the default history', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const marketing = await createTestSpace('Marketing');
    const engineering = await createTestSpace('Engineering');
    const open = (spaceId: string | null) => personalBot.openPersonalBotConversation(TEST_UID, {
      agentId: 'dev-progress', spaceId,
    });
    const [first, repeated, second, unscoped] = await Promise.all([
      open(marketing), open(marketing), open(engineering), open(null),
    ]);
    expect(first.conversation_id).toBe(repeated.conversation_id);
    expect(new Set([first, second, unscoped].map(row => row.conversation_id)).size).toBe(3);
    expect((await open(engineering)).created).toBe(false);
    expect((await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' })).conversation_id)
      .toBe(unscoped.conversation_id);
    for (const [opened, spaceId] of [[first, marketing], [second, engineering], [unscoped, null]] as const) {
      expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({ spaceId });
      expect(await chats.getMessages(TEST_UID, opened.conversation_id)).toEqual([]);
    }
    const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
    const { spaceWorkspaceDir } = await import('../../../src/main/paths');
    const { canonicalizePath } = await import('../../../src/main/util/path-sandbox');
    const scopedPath = await getConversationWorkspacePath(TEST_UID, first.conversation_id);
    expect(scopedPath.startsWith(canonicalizePath(spaceWorkspaceDir(TEST_UID, marketing)) + path.sep)).toBe(true);
    expect(await getConversationWorkspacePath(TEST_UID, second.conversation_id)).not.toBe(scopedPath);
    expect((await open(marketing)).conversation_id).toBe(first.conversation_id);
    expect(await getConversationWorkspacePath(TEST_UID, first.conversation_id)).toBe(scopedPath);
  });

  it('groups before limiting and pages within a space through the IPC contract', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const marketing = await createTestSpace('Marketing');
    const engineering = await createTestSpace('Engineering');
    const old = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId: marketing });
    const other = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId: engineering });
    for (let index = 0; index < 8; index++) {
      await chats.createConversation(TEST_UID, { agentId: 'dev-progress', personalBotAgentId: 'dev-progress', personalBotDefaultScope: true });
    }
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress', spaceId: marketing });
    const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
    const result = await invokeHandlers['personal_bot.list_sessions']({
      agentId: 'dev-progress', grouped: true, limit: 2,
    }, { userId: TEST_UID }) as { groups: import('../../../src/main/features/personal_bot').PersonalBotSessionGroup[] };
    expect(result.groups).toHaveLength(3);
    expect(result.groups.find(group => group.space_id === marketing)).toMatchObject({
      space_name: 'Marketing', total: 1, next_offset: null,
      sessions: [{ conversation_id: old.conversation_id, space_id: marketing }],
    });
    expect(result.groups.find(group => group.space_id === engineering)?.sessions[0].conversation_id).toBe(other.conversation_id);
    expect(result.groups[0]).toMatchObject({ space_id: null, total: 8, next_offset: 2 });
    const page = await invokeHandlers['personal_bot.list_sessions']({
      agentId: 'dev-progress', spaceId: null, limit: 2, offset: 2,
    }, { userId: TEST_UID }) as { sessions: { conversation_id: string; space_id: string | null }[] };
    expect(page.sessions).toHaveLength(2);
    expect(page.sessions.every(row => row.space_id === null)).toBe(true);
    expect(page.sessions.map(row => row.conversation_id)).not.toContain(result.groups[0].sessions[0].conversation_id);
    expect(result.groups.flatMap(group => group.sessions).map(row => row.conversation_id)).not.toContain(plain.conversation_id);
  });

  it('rejects malformed, missing and out-of-scope spaces without creating a conversation', async () => {
    stubAgents.push(bot({ agent_id: 'other-bot' }));
    const restricted = await createTestSpace('Restricted', ['other-bot']);
    const personalBot = await loadPersonalBot();
    for (const [spaceId, code] of [[{}, 'invalid_space_id'], ['../private', 'invalid_space_id'],
      ['sp_missing', 'space_unavailable'], [restricted, 'agent_outside_space']] as const) {
      await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId }))
        .rejects.toMatchObject({ code });
    }
    expect(await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress')).toEqual([]);
  });

  it('rechecks space scope on send while retaining readable history and a distinct missing-space group', async () => {
    stubAgents.push(bot({ agent_id: 'other-bot' }));
    const spaceId = await createTestSpace('Marketing');
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId });
    const { spaceMetaFile } = await import('../../../src/main/paths');
    const spaceFile = spaceMetaFile(TEST_UID, spaceId);
    const metadata = JSON.parse(fs.readFileSync(spaceFile, 'utf8'));
    const lookup = (agent: string, ids = [opened.conversation_id]) =>
      personalBot.listPersonalBotSessions(TEST_UID, agent, 100, undefined, 0, ids);
    expect(await lookup('dev-progress')).toHaveLength(1);
    expect(await lookup('other-bot')).toEqual([]);
    await expect(lookup('dev-progress', ['../bad'])).rejects.toThrow('invalid history selection');
    fs.writeFileSync(spaceFile, JSON.stringify({ ...metadata, extra_agents: ['other-bot'] }));
    expect(await lookup('dev-progress')).toEqual([]);
    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
    fs.unlinkSync(spaceFile);
    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toMatchObject({ code: 'space_unavailable' });
    const groups = await personalBot.listPersonalBotSessionGroups(TEST_UID, 'dev-progress');
    expect(groups.find(group => group.space_id === spaceId)).toMatchObject({ space_name: null, total: 1 });
    expect(groups[0]).toMatchObject({ space_id: null, total: 0 });
    expect(await chats.getConversation(TEST_UID, opened.conversation_id)).toMatchObject({ space_id: spaceId });
  });
});

describe('personal bot: opening a conversation', () => {
  it('creates exactly one default conversation when two opens race', async () => {
    const personalBot = await loadPersonalBot();
    const [first, second] = await Promise.all([
      personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', mode: 'latest' }),
      personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', mode: 'latest' }),
    ]);
    expect(first.conversation_id).toBe(second.conversation_id);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);

    const sessions = await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress');
    expect(sessions).toHaveLength(1);
  });

  it('adopts the last active eligible history once and keeps it across later edits and restart', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const agentId = 'dev-progress';
    const options = { agentId, personalBotAgentId: agentId, personalBotDefaultScope: true };
    const first = await chats.createConversation(TEST_UID, options);
    const second = await chats.createConversation(TEST_UID, options);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const active = await chats.updateConversation(TEST_UID, first.conversation_id, { title: '正在处理' });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      await chats.createConversation(TEST_UID, { agentId, personalBotAgentId: agentId });
      const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId });
      expect(opened).toMatchObject({ conversation_id: first.conversation_id, created: false });
      expect(await chats.getConversation(TEST_UID, first.conversation_id)).toMatchObject({ updated_at: active!.updated_at });
      await chats.renameConversation(TEST_UID, second.conversation_id, '旧任务补办');
    } finally {
      vi.useRealTimers();
    }
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const reloaded = await loadPersonalBot();
    expect(await reloaded.openPersonalBotConversation(TEST_UID, { agentId, mode: 'new' }))
      .toMatchObject({ conversation_id: first.conversation_id, created: false });
    expect(await reloaded.listPersonalBotSessions(TEST_UID, agentId)).toHaveLength(3);
  });

  it('breaks a legacy activity tie by id and accepts old new requests without forking', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const agentId = 'dev-progress';
    const options = { agentId, personalBotAgentId: agentId, personalBotDefaultScope: true };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const a = await chats.createConversation(TEST_UID, options);
      const b = await chats.createConversation(TEST_UID, options);
      const expected = [a.conversation_id, b.conversation_id].sort()[0];
      for (const mode of ['latest', 'new']) {
        expect(await personalBot.openPersonalBotConversation(TEST_UID, { agentId, mode }))
          .toMatchObject({ conversation_id: expected, created: false });
      }
      expect(await personalBot.listPersonalBotSessions(TEST_UID, agentId)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes routine, messaging, imported and checkpoint records even when they are the only sources', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const agentId = 'dev-progress';
    const spaceId = await createTestSpace('隔离项目');
    const excluded = [];
    for (const origin of [{ originAutoTaskId: 'scheduled' }, { channelPlatform: 'im' }, { imported: true }, { kind: 'checkpoint-branch' }]) {
      const row = await chats.createConversation(TEST_UID, { agentId, personalBotAgentId: agentId, spaceId, ...origin });
      excluded.push(row.conversation_id);
    }
    const main = await personalBot.openPersonalBotConversation(TEST_UID, { agentId, spaceId });
    expect(main.created).toBe(true);
    expect(excluded).not.toContain(main.conversation_id);
    await chats.renameConversation(TEST_UID, excluded[0], '补跑完成');
    expect(await personalBot.openPersonalBotConversation(TEST_UID, { agentId, spaceId, mode: 'new' }))
      .toMatchObject({ conversation_id: main.conversation_id, created: false });
  });

  it('opening writes no message and makes no model request', async () => {
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const chats = await loadChats();
    const messages = await chats.getMessages(TEST_UID, opened.conversation_id);
    expect(messages).toHaveLength(0);
  });

  it('keeps the binding across a Bot rename and restart', async () => {
    const personalBot = await loadPersonalBot();
    const first = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });

    stubAgents = [bot({ name: '发版审计 Bot' })];
    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const reloaded = await loadPersonalBot();

    const again = await reloaded.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(again.conversation_id).toBe(first.conversation_id);
    expect(again.bot.name).toBe('发版审计 Bot');
  });

  it('still opens history for a Bot that was disabled again', async () => {
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    stubAgents = [bot({ enabled: false })];
    stubDispatchable = false;
    const reopened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(reopened.conversation_id).toBe(opened.conversation_id);
    expect(reopened.bot.enabled).toBe(false);
  });
});

describe('personal bot: attribution and isolation', () => {
  it('ignores ordinary conversations that merely share the Agent', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    await chats.createConversation(TEST_UID, { agentId: 'dev-progress', title: '普通会话' });

    const sessions = await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress');
    expect(sessions).toHaveLength(0);

    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(opened.created).toBe(true);
    expect((await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress'))).toHaveLength(1);
  });

  it('keeps two Bots on separate histories', async () => {
    stubAgents = [bot(), bot({ agent_id: 'qa-bot', name: '质量 Bot' })];
    const personalBot = await loadPersonalBot();
    const a = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const b = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'qa-bot' });
    expect(a.conversation_id).not.toBe(b.conversation_id);

    expect((await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress')).map((s) => s.conversation_id))
      .toEqual([a.conversation_id]);
    expect((await personalBot.listPersonalBotSessions(TEST_UID, 'qa-bot')).map((s) => s.conversation_id))
      .toEqual([b.conversation_id]);
  });

  it('drops deleted conversations from the latest pick', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const old = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    await chats.deleteConversation(TEST_UID, old.conversation_id);

    const reopened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(reopened.conversation_id).not.toBe(old.conversation_id);
    expect(reopened.created).toBe(true);
  });
});

describe('personal bot: agent admission', () => {
  it('keeps unused installed and custom Agents out of the shelf until explicitly used', async () => {
    stubAgents = [bot(), bot({ agent_id: 'unused-market', source: 'marketplace' })];
    const personalBot = await loadPersonalBot();
    expect(await personalBot.listPersonalBotBots(TEST_UID)).toEqual([]);
    await personalBot.addPersonalBotToShelf(TEST_UID, 'dev-progress');
    await personalBot.addPersonalBotToShelf(TEST_UID, 'dev-progress');
    expect((await personalBot.listPersonalBotBots(TEST_UID)).map(row => row.agent_id)).toEqual(['dev-progress']);
    expect(await personalBot.listPersonalBotBots('u2')).toEqual([]);
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    expect((await (await loadPersonalBot()).listPersonalBotBots(TEST_UID)).map(row => row.agent_id)).toEqual(['dev-progress']);
  });

  it('derives prior direct use from conversation metadata without absorbing ordinary history', async () => {
    stubAgents = [bot(), bot({ agent_id: 'group-only' }), bot({ agent_id: 'unused' })];
    const chats = await loadChats();
    const ordinary = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });
    const group = await chats.createConversation(TEST_UID, {});
    const { addMember } = await import('../../../src/main/features/group_chat/state');
    await addMember(TEST_UID, group.conversation_id, { kind: 'agent', id: 'group-only', name: 'Group member' });
    const personalBot = await loadPersonalBot();
    expect((await personalBot.listPersonalBotBots(TEST_UID)).map(row => row.agent_id)).toEqual(['dev-progress']);
    expect(await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress')).toEqual([]);
    expect((await chats.getConversation(TEST_UID, ordinary.conversation_id))?.personal_bot_agent_id).toBeUndefined();
  });

  it('validates explicit additions and preserves concurrent first uses without enabling agents', async () => {
    stubAgents = [bot(), bot({ agent_id: 'other' }), bot({ agent_id: 'external', runtime: {kind:'p3394-gateway'} }), bot({ agent_id:'disabled', enabled:false })];
    const personalBot = await loadPersonalBot();
    await Promise.all(['dev-progress', 'other', 'disabled'].map(id => personalBot.addPersonalBotToShelf(TEST_UID, id)));
    expect((await personalBot.listPersonalBotBots(TEST_UID)).map(row=>row.agent_id).sort()).toEqual(['dev-progress','disabled','other']);
    expect((await personalBot.listPersonalBotBots(TEST_UID)).find(row=>row.agent_id==='disabled')?.enabled).toBe(false);
    await expect(personalBot.addPersonalBotToShelf(TEST_UID, 'external')).rejects.toMatchObject({code:'agent_not_native_runtime'});
    await expect(personalBot.addPersonalBotToShelf(TEST_UID, 'missing')).rejects.toMatchObject({code:'agent_not_found'});
  });

  it.each(['custom', 'marketplace'] as const)('uses the same %s native identity and configuration without copying it', async (source) => {
    const original = bot({source, runtime:{kind:'in_process'}, workflow:'Use the existing procedure',
      skill_list:['existing-skill'], default_model:{provider:'p',model:'m'}});
    stubAgents = [original];
    const personalBot = await loadPersonalBot();
    expect(await personalBot.resolvePersonalBotAgent(TEST_UID, original.agent_id)).toBe(original);
    expect(await personalBot.resolvePersonalBotAgent(TEST_UID, original.agent_id, {submit:true})).toEqual(original);
    await personalBot.addPersonalBotToShelf(TEST_UID, original.agent_id);
    expect(await personalBot.listPersonalBotBots(TEST_UID)).toMatchObject([{agent_id:original.agent_id,enabled:true,model_policy:'agent_default'}]);
    expect(stubAgents).toEqual([original]);
  });

  it('marks creator-bound models as locked without sharing the binding or model settings', async () => {
    const original = bot({ creator_binding: { private: true }, default_model: { provider: 'p', model: 'm' } });
    stubAgents = [original];
    const personalBot = await loadPersonalBot();
    const summary = await personalBot.addPersonalBotToShelf(TEST_UID, original.agent_id);
    expect(summary.model_policy).toBe('locked');
    expect(summary).not.toHaveProperty('creator_binding');
    expect(summary).not.toHaveProperty('default_model');
  });

  it('keeps reads local and rechecks current restrictions after dispatch refresh', async () => {
    stubAgents = [bot({source:'marketplace',hub_disabled:true})];
    const personalBot = await loadPersonalBot();
    await personalBot.listPersonalBotBots(TEST_UID);
    await personalBot.resolvePersonalBotAgent(TEST_UID,'dev-progress');
    expect(stubDispatchCalls).toBe(0);
    stubOnDispatch = () => { stubAgents = [bot({source:'marketplace'})]; };
    await expect(personalBot.resolvePersonalBotAgent(TEST_UID,'dev-progress',{submit:true}))
      .resolves.toMatchObject({agent_id:'dev-progress'});
    expect(stubDispatchCalls).toBe(1);
    stubOnDispatch = () => { stubAgents = [bot({source:'marketplace',hub_disabled:true})]; };
    await expect(personalBot.resolvePersonalBotAgent(TEST_UID,'dev-progress',{submit:true}))
      .rejects.toMatchObject({code:'agent_disabled'});
  });

  it('excludes commander by stable id without treating its display name as identity', async () => {
    stubAgents = [bot({agent_id:'commander'}), bot({agent_id:'real-agent', name:'Commander'})];
    const personalBot = await loadPersonalBot();
    await personalBot.addPersonalBotToShelf(TEST_UID, 'real-agent');
    expect((await personalBot.listPersonalBotBots(TEST_UID)).map(row=>row.agent_id)).toEqual(['real-agent']);
    await expect(personalBot.resolvePersonalBotAgent(TEST_UID,'commander')).rejects.toMatchObject({code:'agent_commander_reserved'});
  });

  it.each([
    {enabled:false}, {hub_disabled:true}, {dependency_state:{status:'deps_blocked' as const,ids:['skill']}},
  ])('keeps restricted native history readable while deriving enabled=false: %j', async restriction => {
    stubAgents = [bot({source:'marketplace'})];
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID,{agentId:'dev-progress'});
    stubAgents = [bot({source:'marketplace',...restriction})];
    expect(await personalBot.listPersonalBotBots(TEST_UID)).toMatchObject([{agent_id:'dev-progress',enabled:false}]);
    expect(await personalBot.listPersonalBotSessions(TEST_UID,'dev-progress')).toMatchObject([{conversation_id:opened.conversation_id}]);
    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID,opened.conversation_id)).rejects.toMatchObject({code:'agent_disabled'});
  });

  it('projects dispatch denial as unavailable and keeps missing dependencies advisory', async () => {
    stubAgents = [bot({dependency_state:{status:'deps_missing',ids:['legacy-missing']}})];
    const personalBot = await loadPersonalBot();
    await personalBot.addPersonalBotToShelf(TEST_UID, 'dev-progress');
    expect(await personalBot.listPersonalBotBots(TEST_UID)).toMatchObject([{enabled:true}]);
    stubDispatchable = false;
    expect(await personalBot.listPersonalBotBots(TEST_UID)).toMatchObject([{enabled:false}]);
    expect(await personalBot.resolvePersonalBotAgent(TEST_UID,'dev-progress')).toBe(stubAgents[0]);
    await expect(personalBot.resolvePersonalBotAgent(TEST_UID,'dev-progress',{submit:true})).rejects.toMatchObject({code:'agent_disabled'});
  });

  it('rejects external gateway runtimes', async () => {
    stubAgents = [bot({ runtime: { kind: 'p3394-gateway' } })];
    const personalBot = await loadPersonalBot();
    await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' }))
      .rejects.toMatchObject({ code: 'agent_not_native_runtime' });
  });

  it('rejects a management-only agent (it has its own management surface)', async () => {
    stubAgents = [bot({ interaction_mode: 'management_only' })];
    const personalBot = await loadPersonalBot();
    await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' }))
      .rejects.toMatchObject({ code: 'agent_management_only' });
  });

  it('rejects an unknown agent and an unsupported mode', async () => {
    const personalBot = await loadPersonalBot();
    await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'nope' }))
      .rejects.toMatchObject({ code: 'agent_not_found' });
    await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', mode: 'sometimes' }))
      .rejects.toMatchObject({ code: 'invalid_mode' });
    await expect(personalBot.openPersonalBotConversation(TEST_UID, { agentId: '../etc' }))
      .rejects.toMatchObject({ code: 'invalid_agent_id' });
  });

  it('lists added custom and installed native Bots, enabled first', async () => {
    stubAgents = [
      bot({ agent_id: 'only-manage', name: 'Only Manage', interaction_mode: 'management_only' }),
      bot({ agent_id: 'b-off', name: 'B', enabled: false }),
      bot({ agent_id: 'a-on', name: 'A' }),
      bot({ agent_id: 'market', name: 'Market', source: 'marketplace' }),
      bot({ agent_id: 'cli', name: 'Cli', runtime: { kind: 'cli' } }),
      bot({ agent_id: 'gateway', runtime: { kind: 'p3394-gateway' } }),
      bot({ agent_id: 'commander' }),
    ];
    const personalBot = await loadPersonalBot();
    for (const id of ['a-on', 'market', 'b-off']) await personalBot.addPersonalBotToShelf(TEST_UID, id);
    const bots = await personalBot.listPersonalBotBots(TEST_UID);
    expect(bots.map((item) => item.agent_id)).toEqual(['a-on', 'market', 'b-off']);
  });
});

describe('personal bot: binding lookup', () => {
  it('reads marketplace history bindings locally and refreshes dispatch only on send', async () => {
    stubAgents = [bot({ source: 'marketplace' })];
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(stubDispatchCalls).toBe(0);
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      bot: { agent_id: 'dev-progress', enabled: true }, availability: { canSend: true },
    });
    expect(stubDispatchCalls).toBe(0);
    stubDispatchable = false;
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      bot: { enabled: false }, availability: { canSend: false, reason: 'agent_disabled' },
    });
    expect(await personalBot.listPersonalBotSessions(TEST_UID, 'dev-progress')).toHaveLength(1);
    expect(stubDispatchCalls).toBe(0);
    stubOnDispatch = () => { stubDispatchable = true; };
    expect(await personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .toEqual({ agentId: 'dev-progress' });
    expect(stubDispatchCalls).toBe(1);
    stubOnDispatch = () => { stubDispatchable = false; };
    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toMatchObject({ code: 'agent_disabled' });
    expect(stubDispatchCalls).toBe(2);
  });

  it('projects current space and availability without changing the fixed binding', async () => {
    stubAgents.push(bot({ agent_id: 'other-bot' }));
    const personalBot = await loadPersonalBot();
    const spaceId = await createTestSpace('Marketing');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId });
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      spaceId, spaceName: 'Marketing', availability: { canSend: true },
    });
    stubDispatchable = false;
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      agentId: 'dev-progress', spaceId, availability: { canSend: false, reason: 'agent_disabled' },
    });
    stubDispatchable = true;
    const { spaceMetaFile } = await import('../../../src/main/paths');
    const file = spaceMetaFile(TEST_UID, spaceId);
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...metadata, extra_agents: ['other-bot'] }));
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      spaceId, availability: { canSend: false, reason: 'agent_outside_space' },
    });
    fs.unlinkSync(file);
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      spaceId, spaceName: null, availability: { canSend: false, reason: 'space_unavailable' },
    });
  });

  it('retains personal history and files when the owning space is deleted instead of granting default scope', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const spaceId = await createTestSpace('Marketing');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress', spaceId });
    const plain = await chats.createConversation(TEST_UID, { spaceId });
    const { spaceContentDir, chatAttachmentDir } = await import('../../../src/main/paths');
    const saved = path.join(spaceContentDir(TEST_UID, spaceId), 'retained.txt');
    const attachment = path.join(chatAttachmentDir(TEST_UID, opened.conversation_id), 'evidence.txt');
    for (const file of [saved, attachment]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'user evidence');
    }
    const { deleteSpace } = await import('../../../src/main/features/spaces');
    expect(await deleteSpace(TEST_UID, spaceId)).toMatchObject({ ok: true });
    expect(await chats.getConversation(TEST_UID, opened.conversation_id)).toMatchObject({ space_id: spaceId });
    expect((await chats.getConversation(TEST_UID, plain.conversation_id))?.space_id).toBeFalsy();
    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id)).toMatchObject({
      spaceId, availability: { canSend: false, reason: 'space_unavailable' },
    });
    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toMatchObject({ code: 'space_unavailable' });
    for (const file of [saved, attachment]) expect(fs.readFileSync(file, 'utf8')).toBe('user evidence');
  });

  it('resolves the Bot for a bound conversation and nothing for a plain one', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });

    expect(await personalBot.getPersonalBotBinding(TEST_UID, opened.conversation_id))
      .toMatchObject({ agentId: 'dev-progress', bot: { name: '研发进度 Bot' } });
    expect(await personalBot.getPersonalBotBinding(TEST_UID, plain.conversation_id)).toBeNull();
    expect(await personalBot.getPersonalBotBinding(TEST_UID, '../etc')).toBeNull();
  });

  it('keeps the ownership when the Bot itself is gone', async () => {
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    stubAgents = [];
    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const reloaded = await loadPersonalBot();

    // The conversation does not silently become an ordinary one.
    expect(await reloaded.getPersonalBotBinding(TEST_UID, opened.conversation_id))
      .toEqual({ agentId: 'dev-progress', bot: null, spaceId: null, spaceName: null,
        availability: { canSend: false, reason: 'agent_not_found' } });
  });
});

describe('personal bot: routine projection', () => {
  const routine = (over: Record<string, unknown> = {}) => ({
    id: 'at_ab000001',
    title: '周报',
    content: '整理本周合入',
    enabled: true,
    schedule: { type: 'weekly' },
    personal_bot: { agentId: 'dev-progress', timezone: 'Asia/Shanghai' },
    ...over,
  });

  it('only projects routines that belong to this Bot', async () => {
    const personalBot = await loadPersonalBot();
    const rows = personalBot.projectPersonalBotRoutines([
      routine(),
      routine({ id: 'at_ab000002', personal_bot: { agentId: 'other-bot', timezone: 'UTC' } }),
      routine({ id: 'at_ab000003', personal_bot: undefined }),
    ] as any, 'dev-progress');
    expect(rows.map((row) => row.routineId)).toEqual(['at_ab000001']);
  });

  it('defaults the missed-run policy to skip and falls back to content for a title', async () => {
    const personalBot = await loadPersonalBot();
    const [row] = personalBot.projectPersonalBotRoutines([
      routine({ title: '   ', personal_bot: { agentId: 'dev-progress', timezone: 'Asia/Shanghai', missed_run_policy: 'whatever' } }),
    ] as any, 'dev-progress');
    expect(row).toMatchObject({
      title: '整理本周合入',
      missedRunPolicy: 'skip',
      backgroundConfirmed: false,
      scheduleType: 'weekly',
    });
  });

  it('keeps an explicit policy and background confirmation', async () => {
    const personalBot = await loadPersonalBot();
    const [row] = personalBot.projectPersonalBotRoutines([
      routine({ personal_bot: { agentId: 'dev-progress', timezone: 'Asia/Shanghai', missed_run_policy: 'run_once', background_confirmed: true } }),
    ] as any, 'dev-progress');
    expect(row).toMatchObject({ missedRunPolicy: 'run_once', backgroundConfirmed: true });
  });

  it('marks a routine paused when the device or timezone moved away', async () => {
    const personalBot = await loadPersonalBot();
    const rows = personalBot.projectPersonalBotRoutines([
      routine({ id: 'at_ab000011', device_id: 'device-old' }),
      routine({ id: 'at_ab000012', personal_bot: { agentId: 'dev-progress', timezone: 'UTC' } }),
      routine({ id: 'at_ab000013', device_id: 'device-now', personal_bot: { agentId: 'dev-progress', timezone: 'Asia/Shanghai' } }),
    ] as any, 'dev-progress', { currentDeviceId: 'device-now', currentTimezone: 'Asia/Shanghai' });
    const byId = new Map(rows.map((row) => [row.routineId, row]));
    expect(byId.get('at_ab000011')?.pausedReason).toBe('device_changed');
    expect(byId.get('at_ab000012')?.pausedReason).toBe('timezone_changed');
    expect(byId.get('at_ab000013')?.pausedReason).toBeUndefined();
  });

  it('rejects an invalid Bot id', async () => {
    const personalBot = await loadPersonalBot();
    expect(personalBot.projectPersonalBotRoutines([routine()] as any, '../x')).toEqual([]);
  });
});

describe('personal bot: send routing', () => {
  it('hands the conversation floor to the Bot when opened', async () => {
    const personalBot = await loadPersonalBot();
    const { readState } = await import('../../../src/main/features/group_chat/state');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    expect((await readState(TEST_UID, opened.conversation_id)).active_recipient).toBe('dev-progress');
  });

  it('resolves the bound Bot and repairs a floor that drifted away', async () => {
    const personalBot = await loadPersonalBot();
    const { readState, setActiveRecipient } = await import('../../../src/main/features/group_chat/state');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });

    await setActiveRecipient(TEST_UID, opened.conversation_id, 'someone-else');
    const route = await personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id);
    expect(route).toEqual({ agentId: 'dev-progress' });
    expect((await readState(TEST_UID, opened.conversation_id)).active_recipient).toBe('dev-progress');
  });

  it('personal Bot acceptance: checks current dispatch permission for an existing conversation', async () => {
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    stubAgents = [bot({ enabled: false })];

    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toMatchObject({ code: 'agent_disabled' });
  });

  it('rejects a missing explicit workspace for a personal Bot, while ordinary conversations still fall back', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const { setCodingProjectDir } = await import('../../../src/main/features/group_chat/state');
    const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });
    const missing = path.join(tmpDir, 'missing-directory');

    await setCodingProjectDir(TEST_UID, opened.conversation_id, missing, { explicit: true });
    await setCodingProjectDir(TEST_UID, plain.conversation_id, missing, { explicit: true });

    await expect(personalBot.resolvePersonalBotSendRoute(TEST_UID, opened.conversation_id))
      .rejects.toThrow('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
    await expect(getConversationWorkspacePath(TEST_UID, opened.conversation_id))
      .rejects.toThrow('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE');
    await expect(getConversationWorkspacePath(TEST_UID, plain.conversation_id))
      .resolves.not.toBe(missing);
  });

  it('returns no route for ordinary conversations', async () => {
    const chats = await loadChats();
    const personalBot = await loadPersonalBot();
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(await personalBot.resolvePersonalBotSendRoute(TEST_UID, plain.conversation_id)).toBeNull();
  });
});

describe('personal bot: conversation record persistence', () => {
  it('keeps the binding across a cold read of the persisted index', async () => {
    const personalBot = await loadPersonalBot();
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });

    // Simulate a fresh process: nothing cached, everything re-read from disk.
    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const chats = await loadChats();
    const conversation = await chats.getConversation(TEST_UID, opened.conversation_id);
    expect(conversation?.personal_bot_agent_id).toBe('dev-progress');
  });

  it('survives a whole-root index rewrite caused by unrelated activity', async () => {
    const personalBot = await loadPersonalBot();
    const chats = await loadChats();
    const bound = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const sibling = await chats.createConversation(TEST_UID, {
      agentId: 'dev-progress',
      personalBotAgentId: 'dev-progress',
    });

    // Every root commit rewrites all rows from the normalised read path, so a
    // single message-activity bump used to be enough to erase the attribution.
    await chats.bumpConversationActivity(TEST_UID, sibling.conversation_id, new Date().toISOString());
    await chats.renameConversation(TEST_UID, bound.conversation_id, '第二批材料');

    const index = JSON.parse(fs.readFileSync(
      path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json'),
      'utf8',
    )) as Array<Record<string, unknown>>;
    expect(index.find((row) => row.conversation_id === bound.conversation_id)?.personal_bot_agent_id)
      .toBe('dev-progress');
    expect(index.find((row) => row.conversation_id === sibling.conversation_id)?.personal_bot_agent_id)
      .toBe('dev-progress');
  });

  it('does not bind ordinary conversations', async () => {
    const chats = await loadChats();
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });
    expect(plain.personal_bot_agent_id).toBeUndefined();
  });
});

describe('A2 personal routine dispatch conversation', () => {
  it('creates one explicit assistant-bound auto-origin CID and rejects a revoked creation fence', async () => {
    const module = await loadPersonalBot();
    const input = { agentId: 'dev-progress', spaceId: null, conversationId: 'a2-owned-cid', routineId: 'auto-a2-owned', title: 'A2 exact title', isCurrent: () => true };
    const c = await module.createPersonalBotRoutineConversation(TEST_UID, input);
    expect(c).toMatchObject({ conversation_id: input.conversationId, personal_bot_agent_id: input.agentId, origin_auto_task_id: input.routineId, title: input.title });
    await expect(module.createPersonalBotRoutineConversation(TEST_UID, { ...input, conversationId: 'a2-revoked-cid', isCurrent: () => false })).rejects.toThrow();
    expect(await (await loadChats()).getConversation(TEST_UID, 'a2-revoked-cid')).toBeNull();
  });
});
