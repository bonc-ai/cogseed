/** W04: topic request identity, parent-scoped access and shared board revisions. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const uid = 'w04-topic-board-user';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'w04-topic-board-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  for (const id of ['owner', 'policy']) {
    const dir = path.join(root, uid, 'cloud/agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: id, name: id, description_zh: 'W04 fixture', workflow: 'W04 fixture workflow ' + id,
    }));
  }
});

afterEach(async () => {
  await drainMainRuntimeForTest(uid);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function liveTopicIds(parentCid: string): Promise<string[]> {
  const chats = await import('../../../../src/main/features/chats');
  const ids: string[] = [];
  for (const cid of await chats.listActiveConversationIds(uid)) {
    if (chats.readConversationSourceSync(uid, cid)?.group_parent_id === parentCid) ids.push(cid);
  }
  return ids;
}

async function boardRun(cid: string, agentId = 'policy', turnId = 'turn-w04-board') {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.createRun({
    uid, cid, submittedText: 'W04 board fixture', memberAgentIds: ['owner', 'policy'],
    mentionAgentIds: [agentId], directDelivery: true,
  });
  expect(run).not.toBeNull();
  await store.recordRunDispatch(uid, cid, run!.run_id, agentId, turnId);
  const live = { value: true };
  return {
    run: run!,
    live,
    actor: { actorId: agentId, runId: run!.run_id, turnId, current: () => live.value },
  };
}

async function boardFile(cid: string): Promise<string> {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  return path.join(conversationLayout(uid, cid).groupDir, 'shared-board.json');
}

// W04-01: one topic per request, with title/parent variants rejected.
it('keeps one topic per request and rejects changed title or parent replays', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const chats = await import('../../../../src/main/features/chats');
  const { readMembers } = await import('../../../../src/main/features/group_chat/state');

  const parent = await createGroup(uid, {
    title: 'W04 研发群', requestId: 'w04-parent', memberAgentIds: ['owner', 'policy'],
  });
  const input = {
    title: 'W04 上线话题', parentCid: parent.conversation_id, requestId: 'w04-topic', memberAgentIds: [],
  };
  const [first, replay] = await Promise.all([createGroup(uid, input), createGroup(uid, input)]);
  expect(replay.conversation_id).toBe(first.conversation_id);
  expect(await liveTopicIds(parent.conversation_id)).toEqual([first.conversation_id]);

  await expect(createGroup(uid, { ...input, title: 'W04 改标题' })).rejects.toThrow();
  const anotherParent = await createGroup(uid, {
    title: 'W04 市场群', requestId: 'w04-other-parent', memberAgentIds: ['owner'],
  });
  await expect(createGroup(uid, { ...input, parentCid: anotherParent.conversation_id })).rejects.toThrow();

  expect(await liveTopicIds(parent.conversation_id)).toEqual([first.conversation_id]);
  expect(await liveTopicIds(anotherParent.conversation_id)).toEqual([]);
  expect(chats.readConversationSourceSync(uid, first.conversation_id)).toMatchObject({
    kind: 'group', title: input.title, space_id: parent.space_id, group_parent_id: parent.conversation_id,
  });
  expect(chats.readConversationSourceSync(uid, parent.conversation_id)).toMatchObject({
    kind: 'group', title: 'W04 研发群', space_id: parent.space_id,
  });
  expect((await readMembers(uid, parent.conversation_id)).actors
    .filter(actor => actor.kind === 'agent').map(actor => actor.id).sort()).toEqual(['owner', 'policy']);
  expect((await readMembers(uid, first.conversation_id)).actors
    .filter(actor => actor.kind === 'agent').map(actor => actor.id).sort()).toEqual(['owner', 'policy']);
});

// W04-01/W04-02: old topic ids remain reusable, but a replay cannot restore tombstoned access.
it('replays an in-progress legacy topic without duplicating it or resurrecting deleted/revoked access', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const chats = await import('../../../../src/main/features/chats');
  const { initializeGroupMembers } = await import('../../../../src/main/features/group_chat/state');
  const { cogSeedRequestFingerprint } = await import(
    '../../../../src/main/features/cogseed_backend/request-fingerprint'
  );
  const spaces = await import('../../../../src/main/features/spaces');
  const { groupCandidates } = await import('../../../../src/main/features/group_chat/message-routing');

  const parent = await createGroup(uid, {
    title: 'W04 legacy parent', requestId: 'w04-legacy-parent', memberAgentIds: ['owner', 'policy'],
  });
  const otherParent = await createGroup(uid, {
    title: 'W04 legacy other', requestId: 'w04-legacy-other', memberAgentIds: ['owner'],
  });
  const input = {
    title: 'W04 legacy topic', parentCid: parent.conversation_id, requestId: 'w04-legacy-topic', memberAgentIds: [],
  };
  const legacyCid = `topic-${cogSeedRequestFingerprint('submit', {
    requestId: input.requestId, parent: input.parentCid, title: input.title,
  }).slice(0, 24)}`;
  await chats.createConversation(uid, {
    kind: 'group', title: input.title, conversationId: legacyCid, spaceId: parent.space_id,
    groupParentId: parent.conversation_id,
  });
  await initializeGroupMembers(uid, legacyCid, [
    { id: 'owner', name: 'owner' }, { id: 'policy', name: 'policy' },
  ], () => true);

  const replay = await createGroup(uid, input);
  expect(replay.conversation_id).toBe(legacyCid);
  expect(await liveTopicIds(parent.conversation_id)).toEqual([legacyCid]);
  await expect(createGroup(uid, { ...input, title: 'W04 legacy renamed' })).rejects.toThrow();
  await expect(createGroup(uid, { ...input, parentCid: otherParent.conversation_id })).rejects.toThrow();
  expect(await liveTopicIds(parent.conversation_id)).toEqual([legacyCid]);

  expect((await spaces.removeSpaceResource(uid, parent.space_id!, 'agent', 'policy')).ok).toBe(true);
  expect((await createGroup(uid, input)).conversation_id).toBe(legacyCid);
  expect((await groupCandidates(uid, legacyCid)).map(agent => agent.agent_id)).toEqual(['owner']);

  expect(await chats.deleteConversation(uid, legacyCid)).toBe(true);
  await expect(createGroup(uid, input)).rejects.toThrow();
  expect(await liveTopicIds(parent.conversation_id)).toEqual([]);
});

it('allows only the same confirmed group to retry a rejected name after the conflict clears', async () => {
  const groups = await import('../../../../src/main/features/group_chat/create-group');
  const spaces = await import('../../../../src/main/features/spaces');
  const input = { requestId: 'retry-same-name', memberAgentIds: ['policy', 'owner'], title: '项目讨论' };
  const blocker = await spaces.createSpace(uid, { name: input.title });
  if (!blocker.ok) throw new Error('fixture failed');
  await expect(groups.createGroup(uid, input)).rejects.toThrow('name_dup');
  await expect(groups.createGroup(uid, { ...input, title: '其他讨论' })).rejects.toThrow('group request conflict');
  expect((await spaces.updateSpace(uid, blocker.space.space_id, { name: '已归档' })).ok).toBe(true);
  await groups.recoverPendingGroups(uid);
  const matching = async () => (await spaces.listSpaces(uid)).filter(row => row.name === input.title);
  expect(await matching()).toHaveLength(0);
  const [a, b] = await Promise.all([groups.createGroup(uid, input), groups.createGroup(uid, input)]);
  expect(a.conversation_id).toBe(b.conversation_id);
  expect(await matching()).toHaveLength(1);
  expect((await spaces.deleteSpace(uid, a.space_id!)).ok).toBe(true);
  await expect(groups.createGroup(uid, input)).rejects.toThrow();
  expect(await matching()).toHaveLength(0);
});

it('does not automatically retry an unknown space write even after a previous name rejection', async () => {
  const groups = await import('../../../../src/main/features/group_chat/create-group');
  const spaces = await import('../../../../src/main/features/spaces');
  const input = { requestId: 'unknown-space-write', memberAgentIds: ['policy', 'owner'], title: '事故复盘' };
  const fault = vi.spyOn(spaces, 'createSpace')
    .mockResolvedValueOnce({ ok: false, error: 'name_dup' })
    .mockRejectedValueOnce(new Error('unknown write'));
  try {
    await expect(groups.createGroup(uid, input)).rejects.toThrow('name_dup');
    await expect(groups.createGroup(uid, input)).rejects.toThrow('unknown write');
    await groups.recoverPendingGroups(uid);
    await expect(groups.createGroup(uid, input)).rejects.toThrow('group unavailable');
    expect(fault).toHaveBeenCalledTimes(2);
  } finally {
    fault.mockRestore();
  }
});

it.each(['space', 'conversation'])('resumes confirmed group creation after writing only the %s', async stage => {
  const groups = await import('../../../../src/main/features/group_chat/create-group');
  const state = await import('../../../../src/main/features/group_chat/state');
  const chats = await import('../../../../src/main/features/chats');
  const spaces = await import('../../../../src/main/features/spaces');
  const input = { requestId: 'create-once', memberAgentIds: ['policy', 'owner'], title: '同一个群' };
  const stop = new Error('simulated exit');
  const fault = stage === 'space' ? vi.spyOn(chats, 'createConversation').mockRejectedValueOnce(stop)
    : vi.spyOn(state, 'initializeGroupMembers').mockRejectedValueOnce(stop);
  try {
    await expect(groups.createGroup(uid, input)).rejects.toThrow('simulated exit');
  } finally {
    fault.mockRestore();
  }
  const isolated = (await spaces.listSpaces(uid)).filter(item => item.name === input.title);
  expect(isolated).toHaveLength(1);
  await expect(groups.createGroup(uid, { ...input, title: '改过的群' })).rejects.toThrow('group request conflict');
  await Promise.all([groups.recoverPendingGroups(uid), groups.recoverPendingGroups(uid)]);
  const active = (await chats.listConversations(uid)).filter(item => item.kind === 'group');
  expect(active).toHaveLength(1);
  const group = active[0];
  expect(group.space_id).toBe(isolated[0].space_id);
  const members = (await state.readMembers(uid, group.conversation_id)).actors.filter(row => row.kind === 'agent');
  expect(members.map(row => row.id).sort()).toEqual(['owner', 'policy']);
  await expect(groups.createGroup(uid, { ...input, memberAgentIds: [], parentCid: group.conversation_id }))
    .rejects.toThrow('group request conflict');
  await chats.deleteConversation(uid, group.conversation_id);
  await expect(groups.createGroup(uid, input)).rejects.toThrow();
  await groups.recoverPendingGroups(uid);
  expect((await chats.listConversations(uid)).filter(item => item.kind === 'group')).toHaveLength(0);
});

it('keeps a completed group replay stable when a member is later disabled, while new work omits it', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { setAgentEnabled } = await import('../../../../src/main/features/component_enabled');
  const { groupCandidates } = await import('../../../../src/main/features/group_chat/message-routing');
  const { readMembers } = await import('../../../../src/main/features/group_chat/state');

  const input = { title: 'W04 disabled group', requestId: 'w04-disabled', memberAgentIds: ['owner', 'policy'] };
  const group = await createGroup(uid, input);
  setAgentEnabled(uid, 'policy', false);
  expect((await createGroup(uid, input)).conversation_id).toBe(group.conversation_id);
  expect((await groupCandidates(uid, group.conversation_id)).map(agent => agent.agent_id)).toEqual(['owner']);

  const topic = await createGroup(uid, {
    title: 'W04 disabled topic', requestId: 'w04-disabled-topic',
    parentCid: group.conversation_id, memberAgentIds: [],
  });
  expect((await readMembers(uid, topic.conversation_id)).actors
    .filter(actor => actor.kind === 'agent').map(actor => actor.id)).toEqual(['owner']);
  await expect(createGroup(uid, {
    title: 'W04 disabled new group', requestId: 'w04-disabled-new', memberAgentIds: ['owner', 'policy'],
  })).rejects.toThrow('group member unavailable');
});

// W04-02: parent membership/deletion is the topic ceiling and other groups stay isolated.
it('enforces the parent ceiling on old board tools after revocation and parent deletion', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { accessGroupBoard, groupBoardTool } = await import(
    '../../../../src/main/features/group_chat/group-board'
  );
  const spaces = await import('../../../../src/main/features/spaces');
  const chats = await import('../../../../src/main/features/chats');
  const { groupCandidates, routeGroupMessage } = await import(
    '../../../../src/main/features/group_chat/message-routing'
  );

  const parent = await createGroup(uid, {
    title: 'W04 ceiling parent', requestId: 'w04-ceiling-parent', memberAgentIds: ['owner', 'policy'],
  });
  const one = await createGroup(uid, {
    title: 'W04 topic one', requestId: 'w04-topic-one', parentCid: parent.conversation_id, memberAgentIds: [],
  });
  const two = await createGroup(uid, {
    title: 'W04 topic two', requestId: 'w04-topic-two', parentCid: parent.conversation_id, memberAgentIds: [],
  });
  const other = await createGroup(uid, {
    title: 'W04 unrelated group', requestId: 'w04-unrelated', memberAgentIds: ['owner', 'policy'],
  });
  expect((await accessGroupBoard(uid, { cid: two.conversation_id, update: { revision: 0, text: 'two' } })).board)
    .toEqual({ revision: 1, text: 'two' });
  expect((await accessGroupBoard(uid, { cid: other.conversation_id, update: { revision: 0, text: 'other' } })).board)
    .toEqual({ revision: 1, text: 'other' });

  const { actor } = await boardRun(one.conversation_id);
  const tool = groupBoardTool(uid, one.conversation_id, actor);
  expect((await tool.execute({})).isError).toBeFalsy();
  expect((await tool.execute({ revision: 0, text: 'one' })).isError).toBe(false);
  const file = await boardFile(one.conversation_id);
  const before = fs.readFileSync(file, 'utf8');

  expect((await spaces.removeSpaceResource(uid, parent.space_id!, 'agent', 'policy')).ok).toBe(true);
  await expect(tool.execute({ revision: 1, text: 'revoked write' })).rejects.toThrow();
  await expect(tool.execute({})).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect((await groupCandidates(uid, one.conversation_id)).map(agent => agent.agent_id)).toEqual(['owner']);
  await expect(routeGroupMessage(uid, one.conversation_id, '核对', ['policy'], [], false)).rejects.toThrow();
  expect((await accessGroupBoard(uid, { cid: one.conversation_id })).board).toEqual({ revision: 1, text: 'one' });
  expect((await accessGroupBoard(uid, { cid: two.conversation_id })).board).toEqual({ revision: 1, text: 'two' });
  expect((await accessGroupBoard(uid, { cid: other.conversation_id })).board).toEqual({ revision: 1, text: 'other' });

  expect(await chats.deleteConversation(uid, parent.conversation_id)).toBe(true);
  await expect(tool.execute({})).rejects.toThrow();
  await expect(tool.execute({ revision: 1, text: 'orphan write' })).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  await expect(groupCandidates(uid, one.conversation_id)).rejects.toThrow();
  expect((await accessGroupBoard(uid, { cid: other.conversation_id })).board).toEqual({ revision: 1, text: 'other' });
});

// W04-03: v0 readers race; one v1 wins, the conflict sees v1, then an explicit merge is v2.
it('serializes competing board writers, returns the winner on conflict and persists an explicit merge', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { accessGroupBoard } = await import('../../../../src/main/features/group_chat/group-board');
  const parent = await createGroup(uid, {
    title: 'W04 merge parent', requestId: 'w04-merge-parent', memberAgentIds: ['owner'],
  });
  const one = await createGroup(uid, {
    title: 'W04 merge one', requestId: 'w04-merge-one', parentCid: parent.conversation_id, memberAgentIds: [],
  });
  const two = await createGroup(uid, {
    title: 'W04 merge two', requestId: 'w04-merge-two', parentCid: parent.conversation_id, memberAgentIds: [],
  });

  const [windowA, windowB] = await Promise.all([
    accessGroupBoard(uid, { cid: one.conversation_id }),
    accessGroupBoard(uid, { cid: one.conversation_id }),
  ]);
  expect(windowA.board).toEqual({ revision: 0, text: '' });
  expect(windowB.board).toEqual({ revision: 0, text: '' });
  expect((await accessGroupBoard(uid, { cid: two.conversation_id })).board).toEqual({ revision: 0, text: '' });

  const writes = await Promise.all(['alpha', 'beta'].map(text =>
    accessGroupBoard(uid, { cid: one.conversation_id, update: { revision: 0, text } })));
  expect(writes.filter(row => row.conflict)).toHaveLength(1);
  expect(writes.filter(row => !row.conflict)).toHaveLength(1);
  const winner = writes.find(row => !row.conflict)!;
  const loser = writes.find(row => row.conflict)!;
  expect(['alpha', 'beta']).toContain(winner.board.text);
  expect(winner.board.revision).toBe(1);
  expect(loser.board).toEqual(winner.board);

  const reread = await accessGroupBoard(uid, { cid: one.conversation_id });
  expect(reread.board).toEqual(winner.board);
  const merged = `${winner.board.text}\n合并`;
  const saved = await accessGroupBoard(uid, {
    cid: one.conversation_id, update: { revision: reread.board.revision, text: merged },
  });
  expect(saved).toEqual({ board: { revision: 2, text: merged }, conflict: false });
  expect((await accessGroupBoard(uid, { cid: one.conversation_id })).board).toEqual(saved.board);
  expect(JSON.parse(fs.readFileSync(await boardFile(one.conversation_id), 'utf8'))).toEqual(saved.board);

  expect((await accessGroupBoard(uid, { cid: two.conversation_id })).board).toEqual({ revision: 0, text: '' });
  expect((await accessGroupBoard(uid, {
    cid: two.conversation_id, update: { revision: 0, text: 'beta' },
  })).board).toEqual({ revision: 1, text: 'beta' });
  expect((await accessGroupBoard(uid, { cid: one.conversation_id })).board).toEqual(saved.board);
});

// W04-04: no read credential, forged run, ended turn or switched account cannot add a version.
it('rejects unread, forged, ended and switched-account writes without changing the board', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { accessGroupBoard, groupBoardTool } = await import(
    '../../../../src/main/features/group_chat/group-board'
  );
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const users = await import('../../../../src/main/features/users');
  const group = await createGroup(uid, {
    title: 'W04 guard group', requestId: 'w04-guard', memberAgentIds: ['owner', 'policy'],
  });
  const cid = group.conversation_id;
  expect((await accessGroupBoard(uid, { cid, update: { revision: 0, text: 'seed' } })).board)
    .toEqual({ revision: 1, text: 'seed' });
  const file = await boardFile(cid);
  const baseline = fs.readFileSync(file, 'utf8');

  const run = await store.createRun({
    uid, cid, submittedText: 'W04 guards', memberAgentIds: ['owner', 'policy'],
    mentionAgentIds: ['policy'], directDelivery: true,
  });
  expect(run).not.toBeNull();
  const turnId = 'turn-w04-guards';
  await store.recordRunDispatch(uid, cid, run!.run_id, 'policy', turnId);
  const live = { value: true };
  const actor = { actorId: 'policy', runId: run!.run_id, turnId, current: () => live.value };
  const tool = groupBoardTool(uid, cid, actor);

  expect((await tool.execute({ revision: 1, text: 'unread write' })).isError).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(baseline);
  expect((await tool.execute({})).isError).toBeFalsy();

  await expect(accessGroupBoard(uid, {
    cid, update: { revision: 1, text: 'forged' },
  }, { ...actor, runId: 'run_forged' })).rejects.toThrow('group participant unavailable');
  expect(fs.readFileSync(file, 'utf8')).toBe(baseline);

  live.value = false;
  await expect(tool.execute({ revision: 1, text: 'ended turn' })).rejects.toThrow('turn ended');
  live.value = true;
  expect(fs.readFileSync(file, 'utf8')).toBe(baseline);
  await store.recordRunActorTerminal(uid, cid, run!.run_id, 'policy', {
    terminal: 'done', messages: 0, artifacts: [],
  });
  await expect(tool.execute({ revision: 1, text: 'finished actor' })).rejects.toThrow('group participant unavailable');
  expect(fs.readFileSync(file, 'utf8')).toBe(baseline);

  const second = await store.createRun({
    uid, cid, submittedText: 'W04 switch', memberAgentIds: ['owner', 'policy'],
    mentionAgentIds: ['policy'], directDelivery: true,
  });
  expect(second).not.toBeNull();
  await store.recordRunDispatch(uid, cid, second!.run_id, 'policy', 'turn-w04-switch');
  const switchedTool = groupBoardTool(uid, cid, {
    actorId: 'policy', runId: second!.run_id, turnId: 'turn-w04-switch', current: () => true,
  });
  expect((await switchedTool.execute({})).isError).toBeFalsy();
  users.activateUser('w04-next-account');
  try {
    await expect(switchedTool.execute({ revision: 1, text: 'switched account' })).rejects.toThrow();
  } finally {
    users.activateUser(uid);
  }
  expect(fs.readFileSync(file, 'utf8')).toBe(baseline);
  expect((await accessGroupBoard(uid, { cid })).board).toEqual({ revision: 1, text: 'seed' });
});

it('separates a blank board from a corrupt record and keeps personal spaces closed', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { accessGroupBoard } = await import('../../../../src/main/features/group_chat/group-board');
  const { openPersonalBotConversation } = await import('../../../../src/main/features/personal_bot');
  const group = await createGroup(uid, {
    title: 'W04 corrupt group', requestId: 'w04-corrupt', memberAgentIds: ['owner'],
  });
  const cid = group.conversation_id;
  expect((await accessGroupBoard(uid, { cid })).board).toEqual({ revision: 0, text: '' });
  const file = await boardFile(cid);
  fs.writeFileSync(file, '{}');
  await expect(accessGroupBoard(uid, { cid })).rejects.toThrow();
  await expect(accessGroupBoard(uid, { cid, update: { revision: 0, text: 'should not overwrite' } }))
    .rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('{}');
  fs.writeFileSync(file, '{broken');
  await expect(accessGroupBoard(uid, { cid })).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('{broken');

  const personal = await openPersonalBotConversation(uid, { agentId: 'owner' });
  await expect(accessGroupBoard(uid, { cid: personal.conversation_id })).rejects.toThrow();
  await expect(accessGroupBoard(uid, {
    cid: personal.conversation_id, update: { revision: 0, text: 'personal' },
  })).rejects.toThrow();
});

it('recovers a confirmed topic whose conversation was never written', async () => {
  const { createGroup, recoverPendingGroups } = await import('../../../../src/main/features/group_chat/create-group');
  const chats = await import('../../../../src/main/features/chats');
  const { readMembers } = await import('../../../../src/main/features/group_chat/state');
  const parent = await createGroup(uid, {
    title: 'W04 recovery parent', requestId: 'w04-recovery-parent', memberAgentIds: ['owner', 'policy'],
  });
  const input = {
    title: 'W04 recovered topic', requestId: 'w04-recovery-topic',
    parentCid: parent.conversation_id, memberAgentIds: [],
  };
  const fault = vi.spyOn(chats, 'createConversation').mockRejectedValueOnce(new Error('interrupted'));
  try {
    await expect(createGroup(uid, input)).rejects.toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  expect(await liveTopicIds(parent.conversation_id)).toEqual([]);

  await recoverPendingGroups(uid);
  const ids = await liveTopicIds(parent.conversation_id);
  expect(ids).toHaveLength(1);
  expect(chats.readConversationSourceSync(uid, ids[0])).toMatchObject({
    kind: 'group', title: input.title, group_parent_id: parent.conversation_id, space_id: parent.space_id,
  });
  expect((await readMembers(uid, ids[0])).actors.filter(actor => actor.kind === 'agent').map(actor => actor.id).sort())
    .toEqual(['owner', 'policy']);
  expect((await createGroup(uid, input)).conversation_id).toBe(ids[0]);
});

it('does not resurrect a deleted topic whose pending creation never initialized its roster', async () => {
  const { createGroup, recoverPendingGroups } = await import('../../../../src/main/features/group_chat/create-group');
  const chats = await import('../../../../src/main/features/chats');
  const state = await import('../../../../src/main/features/group_chat/state');
  const parent = await createGroup(uid, {
    title: 'W04 tombstone parent', requestId: 'w04-tombstone-parent', memberAgentIds: ['owner', 'policy'],
  });
  const input = {
    title: 'W04 tombstone topic', requestId: 'w04-tombstone-topic',
    parentCid: parent.conversation_id, memberAgentIds: [],
  };
  const fault = vi.spyOn(state, 'initializeGroupMembers').mockRejectedValueOnce(new Error('interrupted'));
  try {
    await expect(createGroup(uid, input)).rejects.toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  const [topic] = await liveTopicIds(parent.conversation_id);
  expect(topic).toBeTruthy();
  expect(await chats.deleteConversation(uid, topic)).toBe(true);
  await recoverPendingGroups(uid);
  expect(await liveTopicIds(parent.conversation_id)).toEqual([]);
});

it('uses the current parent roster when recovering a topic after a member is revoked', async () => {
  const { createGroup, recoverPendingGroups } = await import('../../../../src/main/features/group_chat/create-group');
  const chats = await import('../../../../src/main/features/chats');
  const { readMembers } = await import('../../../../src/main/features/group_chat/state');
  const { setAgentEnabled } = await import('../../../../src/main/features/component_enabled');
  const parent = await createGroup(uid, {
    title: 'W04 revoked parent', requestId: 'w04-revoked-parent', memberAgentIds: ['owner', 'policy'],
  });
  const input = {
    title: 'W04 revoked topic', requestId: 'w04-revoked-topic',
    parentCid: parent.conversation_id, memberAgentIds: [],
  };
  const fault = vi.spyOn(chats, 'createConversation').mockRejectedValueOnce(new Error('interrupted'));
  try {
    await expect(createGroup(uid, input)).rejects.toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  await setAgentEnabled(uid, 'policy', false);
  await recoverPendingGroups(uid);
  const [topic] = await liveTopicIds(parent.conversation_id);
  expect(topic).toBeTruthy();
  expect((await readMembers(uid, topic)).actors.filter(actor => actor.kind === 'agent').map(actor => actor.id))
    .toEqual(['owner']);
});
