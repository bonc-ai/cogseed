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

it('replays only the original workspace and never recreates a deleted space or a revoked grant', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const owner = (await agents.createPersonalAssistantForUser(UID, { name: 'Owner' }))!.agent_id;
  const peer = (await agents.createPersonalAssistantForUser(UID, { name: 'Peer' }))!.agent_id;
  const input = { name: 'Studio', requestId: crypto.randomUUID(), assistantId: owner, extra_agents: [peer] };
  const create = async (payload = input) => {
    const result = await invokeHandlers['personal_bot.workspace_create'](payload, { userId: UID });
    return (result as { space: { space_id: string; extra_agents: string[] } }).space;
  };
  const [first, second] = await Promise.all([create(), create()]);
  expect(first.space_id).toEqual(second.space_id);
  expect(await spaces.listSpaces(UID)).toHaveLength(1);
  await expect(create({ ...input, name: 'Changed' })).rejects.toThrow('workspace request conflict');
  await spaces.removeSpaceResource(UID, first.space_id, 'agent', peer);
  expect((await create()).extra_agents).toEqual([owner]);
  await spaces.removeSpaceResource(UID, first.space_id, 'agent', owner);
  await expect(create()).rejects.toThrow('workspace unavailable');
  const retry = { ...input, requestId: crypto.randomUUID() };
  await expect(create(retry)).rejects.toThrow('name_dup');
  await spaces.deleteSpace(UID, first.space_id);
  await expect(create()).rejects.toThrow('workspace unavailable');
  expect(await spaces.listSpaces(UID)).toHaveLength(0);
  expect((await create(retry)).space_id).not.toBe(first.space_id);
});

it('recovers a confirmed new member from the same id, but never restores a removed member', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const creator = await import('../../../src/main/features/personal_bot_creation');
  const shelf = await import('../../../src/main/features/personal_bot_shelf');
  const assistantId = (await agents.createPersonalAssistantForUser(UID, { name: 'Owner' }))!.agent_id;
  const created = await spaces.createSpace(UID, { name: 'Studio', extra_agents: [assistantId] });
  if (!created.ok) throw new Error('fixture workspace unavailable');
  const spaceId = created.space.space_id;
  const request = { assistantId, spaceId, name: 'Writer', requestId: crypto.randomUUID() };
  const create = () => invokeHandlers['personal_bot.workspace_create_member'](request, { userId: UID });
  const fault = vi.spyOn(spaces, 'addSpaceResource').mockRejectedValueOnce(new Error('interrupted'));
  const pending = await create() as { agentId: string; incomplete: boolean };
  fault.mockRestore();
  expect(pending.incomplete).toBe(true);
  expect((await spaces.getSpace(UID, spaceId))?.extra_agents).toEqual([assistantId]);
  expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);
  await Promise.all([creator.recoverPendingPersonalAssistantCreations(UID), create()]);
  expect((await spaces.getSpace(UID, spaceId))?.extra_agents).toEqual([assistantId, pending.agentId]);
  expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([pending.agentId]);
  await spaces.removeSpaceResource(UID, spaceId, 'agent', pending.agentId);
  await expect(create()).resolves.toMatchObject({ incomplete: true, agentId: pending.agentId });
  expect((await spaces.getSpace(UID, spaceId))?.extra_agents).toEqual([assistantId]);
  expect((await agents.listAgentSummariesForUser(UID)).filter(item => item.name === 'Writer')).toHaveLength(1);
});

it('refuses a pending new membership after its owner was removed and readmitted', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const creator = await import('../../../src/main/features/personal_bot_creation');
  const assistantId = (await agents.createPersonalAssistantForUser(UID, { name: 'Owner' }))!.agent_id;
  const created = await spaces.createSpace(UID, { name: 'Studio', extra_agents: [assistantId] });
  if (!created.ok) throw new Error('fixture workspace unavailable');
  const spaceId = created.space.space_id;
  const request = { assistantId, spaceId, name: 'Reader', requestId: crypto.randomUUID() };
  const create = () => invokeHandlers['personal_bot.workspace_create_member'](request, { userId: UID });
  const fault = vi.spyOn(spaces, 'addSpaceResource').mockRejectedValueOnce(new Error('interrupted'));
  await expect(create()).resolves.toMatchObject({ incomplete: true });
  fault.mockRestore();
  await spaces.removeSpaceResource(UID, spaceId, 'agent', assistantId);
  await spaces.addSpaceResource(UID, spaceId, 'agent', assistantId);
  await creator.recoverPendingPersonalAssistantCreations(UID);
  await expect(create()).resolves.toMatchObject({ incomplete: true });
  expect((await spaces.getSpace(UID, spaceId))?.extra_agents).toEqual([assistantId]);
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

it('recovers a confirmed workspace creation interrupted before its durable space write', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const workspace = await import('../../../src/main/features/personal_bot_workspace');
  const owner = (await agents.createPersonalAssistantForUser(UID, { name: 'Workspace recovery owner' }))!.agent_id;
  const input = { name: 'Recovered studio', requestId: crypto.randomUUID(), assistantId: owner };
  const fault = vi.spyOn(spaces, 'createSpace').mockRejectedValueOnce(new Error('interrupted'));
  try {
    await expect(invokeHandlers['personal_bot.workspace_create'](input, { userId: UID })).rejects.toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  expect((await spaces.listSpaces(UID)).filter(space => space.name === input.name)).toHaveLength(0);

  await workspace.recoverPendingWorkspaces(UID);
  const recovered = (await spaces.listSpaces(UID)).filter(space => space.name === input.name);
  expect(recovered).toHaveLength(1);
  expect(recovered[0].extra_agents).toContain(owner);
  const replay = await invokeHandlers['personal_bot.workspace_create'](input, { userId: UID }) as { space: { space_id: string } };
  expect(replay.space.space_id).toBe(recovered[0].space_id);
  await expect(invokeHandlers['personal_bot.workspace_create']({ ...input, name: 'Changed studio' }, { userId: UID }))
    .rejects.toThrow('workspace request conflict');

  // A completed request never recreates an object the user deleted later.
  expect((await spaces.deleteSpace(UID, recovered[0].space_id)).ok).toBe(true);
  await workspace.recoverPendingWorkspaces(UID);
  expect((await spaces.listSpaces(UID)).filter(space => space.name === input.name)).toHaveLength(0);
});

it('revalidates a revoked collaborator before replaying an interrupted workspace creation', async () => {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const agents = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const workspace = await import('../../../src/main/features/personal_bot_workspace');
  const { setAgentEnabled } = await import('../../../src/main/features/component_enabled');
  const owner = (await agents.createPersonalAssistantForUser(UID, { name: 'Recovery owner' }))!.agent_id;
  const peer = (await agents.createPersonalAssistantForUser(UID, { name: 'Recovery peer' }))!.agent_id;
  const input = { name: 'Revoked studio', requestId: crypto.randomUUID(), assistantId: owner, extra_agents: [peer] };
  const fault = vi.spyOn(spaces, 'createSpace').mockRejectedValueOnce(new Error('interrupted'));
  try {
    await expect(invokeHandlers['personal_bot.workspace_create'](input, { userId: UID })).rejects.toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  await setAgentEnabled(UID, peer, false);
  await workspace.recoverPendingWorkspaces(UID);
  expect((await spaces.listSpaces(UID)).filter(space => space.name === input.name)).toHaveLength(0);

  await setAgentEnabled(UID, peer, true);
  await workspace.recoverPendingWorkspaces(UID);
  const recovered = (await spaces.listSpaces(UID)).filter(space => space.name === input.name);
  expect(recovered).toHaveLength(1);
  expect(recovered[0].extra_agents).toEqual(expect.arrayContaining([owner, peer]));
});

it('never restores a deleted workspace after interruption between the space write and receipt completion', async () => {
  const workspace = await import('../../../src/main/features/personal_bot_workspace');
  const spaces = await import('../../../src/main/features/spaces');
  const input = { name: 'Deleted after write', requestId: crypto.randomUUID() };
  const create = spaces.createSpace;
  const fault = vi.spyOn(spaces, 'createSpace').mockImplementationOnce(async (...args) => {
    const result = await create(...args);
    if (result.ok === false) throw new Error(result.error);
    throw new Error('interrupted after creation');
  });
  try {
    await expect(workspace.createConfiguredWorkspace(UID, input)).rejects.toThrow('interrupted after creation');
  } finally {
    fault.mockRestore();
  }
  const created = (await spaces.listSpaces(UID)).find(space => space.name === input.name)!;
  expect((await spaces.deleteSpace(UID, created.space_id)).ok).toBe(true);
  await workspace.recoverPendingWorkspaces(UID);
  expect(await spaces.getSpace(UID, created.space_id)).toBeFalsy();
  await expect(workspace.createConfiguredWorkspace(UID, input)).rejects.toThrow(/unavailable|deleted/);
});

it('closes a pending workspace receipt when the space exists after an interrupted completion write', async () => {
  const workspace = await import('../../../src/main/features/personal_bot_workspace');
  const spaces = await import('../../../src/main/features/spaces');
  const input = { name: 'Existing after write', requestId: crypto.randomUUID() };
  const create = spaces.createSpace;
  const fault = vi.spyOn(spaces, 'createSpace').mockImplementationOnce(async (...args) => {
    const result = await create(...args);
    if (result.ok === false) throw new Error(result.error);
    throw new Error('interrupted after creation');
  });
  try {
    await expect(workspace.createConfiguredWorkspace(UID, input)).rejects.toThrow('interrupted after creation');
  } finally {
    fault.mockRestore();
  }
  const file = workspace.workspaceRequestFile(UID, input.requestId);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).pending).toBeTruthy();
  await workspace.recoverPendingWorkspaces(UID);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).pending).toBeUndefined();
  expect((await spaces.listSpaces(UID)).filter(space => space.name === input.name)).toHaveLength(1);
});
