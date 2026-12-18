import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'personal-bot-workspace';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-bot-workspaces-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

it('round-trips canonical workspace membership and rejects an owner outside the requested space', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const { createPersonalAssistantForUser } = await import('../../../src/main/features/agents');
  const { getSpace } = await import('../../../src/main/features/spaces');
  const owner = (await createPersonalAssistantForUser(UID, { name: '项目助手' }))!.agent_id;
  const colleague = (await createPersonalAssistantForUser(UID, { name: '研究助手' }))!.agent_id;
  const invoke = async (channel: string, input: Record<string, unknown>) => {
    expect(invokeHandlers[channel], channel).toBeTypeOf('function');
    return invokeHandlers[channel](input, { userId: UID }) as Promise<any>;
  };
  const privateSpace = (await invoke('personal_bot.workspace_create', { assistantId: owner, name: '产品工作室' })).space;
  const sharedSpace = (await invoke('personal_bot.workspace_create', { assistantId: colleague, name: '客户交互' })).space;
  await expect(invoke('personal_bot.workspace_add_member', {
    assistantId: colleague, spaceId: privateSpace.space_id, agentId: owner,
  })).rejects.toThrow('outside the space');
  await invoke('personal_bot.workspace_link', { assistantId: owner, spaceId: sharedSpace.space_id });

  const ownerSpaces = await invoke('personal_bot.workspaces_list', { assistantId: owner });
  const colleagueSpaces = await invoke('personal_bot.workspaces_list', { assistantId: colleague });
  expect(ownerSpaces.spaces.map(space => space.space_id).sort()).toEqual([privateSpace.space_id, sharedSpace.space_id].sort());
  expect(colleagueSpaces.spaces.map(space => space.space_id)).toEqual([sharedSpace.space_id]);

  await invoke('personal_bot.workspace_add_member', {
    assistantId: owner, spaceId: privateSpace.space_id, agentId: colleague,
  });
  await invoke('personal_bot.workspace_add_member', {
    assistantId: owner, spaceId: privateSpace.space_id, agentId: colleague,
  });
  expect((await getSpace(UID, privateSpace.space_id))?.extra_agents).toEqual([owner, colleague]);
  await expect(invoke('personal_bot.workspace_add_member', {
    assistantId: owner, spaceId: privateSpace.space_id, agentId: 'unknown-agent',
  })).rejects.toThrow();
  expect((await getSpace(UID, privateSpace.space_id))?.extra_agents).toEqual([owner, colleague]);
});

it('saves workspace configuration and ownership together and rejects invalid selections before creation', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const { listSpaces, getSpace } = await import('../../../src/main/features/spaces');
  const { createPersonalAssistantForUser } = await import('../../../src/main/features/agents');
  const owner = (await createPersonalAssistantForUser(UID, { name: '日报助手' }))!.agent_id;
  const assistant = (await createPersonalAssistantForUser(UID, { name: '校对助手' }))!.agent_id;
  const create = (payload: Record<string, unknown>) => invokeHandlers['personal_bot.workspace_create'](payload, { userId: UID });
  const draft = { assistantId: owner, name: '日报', space_type: 'recurring_routine', instructions: '先核对工时',
    sustained_outcome: '每天留一份草稿', extra_agents: [assistant], primary_template_id: 'project_manager' };
  await expect(create({ ...draft, primary_template_id: undefined, projectDir: '/invalid-missing-directory-workspace-fixture' })).rejects.toThrow('project_dir_not_found');
  await expect(create({ ...draft, primary_template_id: undefined, extra_skills: ['not-an-installed-skill'] })).rejects.toThrow('workspace skill unavailable');
  await expect(create({ ...draft, primary_template_id: 'not-a-role' })).rejects.toThrow('invalid workspace template');
  await expect(create(draft)).rejects.toThrow('workspace_template_resources_unavailable');
  expect((await listSpaces(UID)).some(space => space.name === draft.name)).toBe(false);
  const result = await create({ ...draft, primary_template_id: undefined }) as { space: { space_id: string } };
  expect(await getSpace(UID, result.space.space_id)).toMatchObject({
    name: draft.name, space_type: draft.space_type, instructions: draft.instructions,
    sustained_outcome: draft.sustained_outcome, extra_agents: [assistant, owner],
  });
});

it('records an external gateway in the space while keeping personal workspace dispatch scoped', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const { createPersonalAssistantForUser } = await import('../../../src/main/features/agents');
  const { agentDir } = await import('../../../src/main/paths');
  const owner = (await createPersonalAssistantForUser(UID, { name: '项目助手' }))!.agent_id;
  const id = 'fixture-codex';
  const dir = agentDir(UID, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: id, name: 'Fixture Codex', description: 'Fixture gateway',
    runtime: { kind: 'p3394-gateway', cli: 'codex' },
  }));

  const { space } = await invokeHandlers['personal_bot.workspace_create'](
    { assistantId: owner, name: '外接协作空间' }, { userId: UID },
  ) as any;
  const unlinked = await invokeHandlers['personal_bot.collaboration_availability'](
    { ownerAgentId: owner, spaceId: space.space_id }, { userId: UID },
  );
  expect(unlinked).toMatchObject({ candidates: expect.arrayContaining([
    expect.objectContaining({ agentId: id, kind: 'external', workspaceAssociable: true, selectable: false }),
  ]) });
  const saved = await invokeHandlers['personal_bot.workspace_add_member'](
    { assistantId: owner, spaceId: space.space_id, agentId: id }, { userId: UID },
  );
  expect(saved).toMatchObject({ agentId: id, space: { extra_agents: [owner, id] } });

  const availability = await invokeHandlers['personal_bot.collaboration_availability'](
    { ownerAgentId: owner, spaceId: space.space_id }, { userId: UID },
  );
  expect(availability).toMatchObject({ candidates: expect.arrayContaining([
    expect.objectContaining({ agentId: id, kind: 'external', selectable: false }),
  ]) });
});

it('rejects an unavailable secondary role before creating an assistant workspace', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const { listSpaces } = await import('../../../src/main/features/spaces');
  await expect(invokeHandlers['personal_bot.workspace_create']({
    name: 'Secondary role fixture', secondary_template_ids: ['project_manager'],
  }, { userId: UID })).rejects.toThrow('workspace_template_resources_unavailable');
  expect(await listSpaces(UID)).toEqual([]);
});

it('restores per-assistant local positions in write order, revalidating conversation and membership', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const chats = await import('../../../src/main/features/chats');
  const { userPersonalBotPositionsFile } = await import('../../../src/main/paths');
  const owner = (await agents.createPersonalAssistantForUser(UID, { name: 'Owner' }))!.agent_id;
  const peer = (await agents.createPersonalAssistantForUser(UID, { name: 'Peer' }))!.agent_id;
  const invoke = async (channel: string, input: Record<string, unknown>) =>
    invokeHandlers[channel](input, { userId: UID }) as Promise<any>;
  const restore = (assistantId: string) => invoke('personal_bot.workspaces_list', { assistantId, restore: true });
  const save = (assistantId: string, spaceId: string | null, conversationId?: string) =>
    invoke('personal_bot.remember_assistant', { assistantId, spaceId, conversationId });
  const create = async (name: string) => (await invoke('personal_bot.workspace_create', { assistantId: owner, name })).space.space_id;
  const first = await create('Workspace A');
  const second = await create('Workspace B');
  const { conversation_id: cid } = await chats.createConversation(UID, {
    agentId: owner, personalBotAgentId: owner, spaceId: second, title: 'Private title',
  });
  expect(await restore(owner)).not.toHaveProperty('position');
  await Promise.all([save(owner, first), save(owner, second, cid), save(peer, null)]);
  expect(await save(owner, first, cid)).toEqual({ saved: false });
  expect(await save(peer, second)).toEqual({ saved: false });
  expect(await restore(peer)).toMatchObject({ position: { spaceId: null } });
  expect(await restore(owner)).toMatchObject({ position: { spaceId: second, anchorId: cid } });
  const file = userPersonalBotPositionsFile(UID);
  expect(file).toContain(path.join(UID, 'local'));
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    [owner]: { spaceId: second, conversationId: cid }, [peer]: { spaceId: null },
  });
  await invoke('personal_bot.remember_assistant', {
    assistantId: owner, spaceId: first, conversationId: cid, previewSpaceId: second, allHistory: true,
  });
  expect(await restore(owner)).toMatchObject({ position: {
    spaceId: first, allHistory: true, preview: true, history: { conversation_id: cid, space_id: second },
  } });
  expect(await save(owner, second, cid)).toEqual({ saved: true });
  expect(await chats.deleteConversation(UID, cid)).toBe(true);
  expect((await restore(owner)).position).toEqual({ spaceId: second, taskUnavailable: true });
  expect((await spaces.removeSpaceResource(UID, second, 'agent', owner)).ok).toBe(true);
  expect(await restore(owner)).toMatchObject({ unavailable: true });
  expect(await save(owner, second)).toEqual({ saved: false });
  expect(await save(owner, first)).toEqual({ saved: true });
  expect((await spaces.deleteSpace(UID, first)).ok).toBe(true);
  const deleted = await restore(owner);
  expect(deleted.unavailable).toBe(true);
  expect(deleted.position).toBeUndefined();
  expect(await save(owner, null)).toEqual({ saved: true });
  expect((await restore(owner)).position).toEqual({ spaceId: null });
});

it('invalidates queued position changes across account switches including a return to the same ID', async () => {
  const { activateUser } = await import('../../../src/main/features/users');
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const { createPersonalAssistantForUser } = await import('../../../src/main/features/agents');
  const { userPersonalBotPositionsFile } = await import('../../../src/main/paths');
  const assistantId = (await createPersonalAssistantForUser(UID, { name: 'Owner' }))!.agent_id;
  const pending = invokeHandlers['personal_bot.remember_assistant']({ assistantId, spaceId: null }, { userId: UID });
  activateUser('second-workspace-user');
  activateUser(UID);
  await expect(pending).rejects.toThrow(/account/);
  expect(fs.existsSync(userPersonalBotPositionsFile(UID))).toBe(false);
  expect(fs.existsSync(userPersonalBotPositionsFile('second-workspace-user'))).toBe(false);
});
