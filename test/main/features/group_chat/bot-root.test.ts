/** Host binding, root capability and required-vs-candidate contracts. No providers. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
const formFixture = vi.hoisted(() => ({ replies: [] as string[], calls: 0 }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { formFixture.calls += 1; yield { type: 'final', text: formFixture.replies.shift() ?? 'Root delivery <agent-result status="success" />' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
const uid = 'bot-root-user'; let root: string, previous: string | undefined, cid: string;
beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-root-'));
  process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); formFixture.replies = []; formFixture.calls = 0;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  for (const id of ['owner', 'policy', 'uninvited']) {
    const dir = path.join(root, uid, 'cloud/agents', id); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: id, name: id, workflow: 'Bound workflow ' + id }));
  }
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: 'owner' })).conversation_id;
});
afterEach(async () => {
  await drainMainRuntimeForTest();
  await (await import('../../../../src/main/features/group_chat')).dropConv(uid, cid);
  process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true });
});
it('resolves bound root without mentions and separates available members from required actors', async () => {
  const policy = await import('../../../../src/main/features/personal_bot_collaboration');
  expect(await policy.resolvePersonalBotCollaboration(uid, cid, 'owner', ['policy'], [])).toEqual({ ownerId: 'owner', memberIds: ['owner', 'policy'], requiredIds: ['owner'] });
  await expect(policy.resolvePersonalBotCollaboration(uid, cid, 'uninvited', ['policy'], [])).rejects.toThrow('binding');
});
it('routes the real root to the bound BOT and persists root mode without Commander delivery', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const sent = await facade.send({ userId: uid, cid, text: 'Synthetic root work', member_agent_ids: ['policy'], submit_request_id: 'root-once' });
  expect(sent.ok).toBe(true); expect(sent.msg?.to).toEqual(['owner']);
  expect(sent.msg?.member_snapshot).toMatchObject({ personal_bot_owner_id: 'owner', personal_bot_root: true });
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.readRun(uid, cid, (await store.listRunIds(uid, cid))[0]);
  expect(run?.input_snapshot).toMatchObject({ personal_bot_owner_id: 'owner', personal_bot_root: true, mention_agent_ids: ['owner'] });
  expect(run?.actors.map(a => a.agent_id)).toEqual(['owner']);
});
it('grants coordination only to the live host-bound top-level root, preserving historical mode', async () => {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const policy = await import('../../../../src/main/features/personal_bot_collaboration');
  const create = (personalBotRoot = true) => store.createRun({ uid, cid, submittedText: 'root', memberAgentIds: ['owner', 'policy'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot });
  const run = (await create())!;
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', false)).toBe(true);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', true)).toBe(false);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'policy', false)).toBe(false);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, (await create(false))!.run_id, 'owner', false)).toBe(false);
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { personal_bot_agent_id: 'policy' });
  await expect(policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', false)).rejects.toThrow('binding');
});
it('final delivery checks actually dispatched optional collaborators as well as mentions', async () => {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = (await store.createRun({ uid, cid, submittedText: 'root', memberAgentIds: ['owner', 'policy'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  await store.recordRunDispatch(uid, cid, run.run_id, 'policy', 'optional-turn');
  const { assertPersonalBotCollaborationDispatch: check } = await import('../../../../src/main/features/personal_bot_collaboration');
  await expect(check(uid, cid, run.run_id, 'owner', true)).rejects.toThrow('not settled');
  await store.recordRunActorTerminal(uid, cid, run.run_id, 'policy', { terminal: 'blocked', reason: 'waiting_user' });
  await expect(check(uid, cid, run.run_id, 'owner', true)).rejects.toThrow('not settled');
  await store.recordRunActorTerminal(uid, cid, run.run_id, 'policy', { terminal: 'failed', reason: 'unavailable' });
  await expect(check(uid, cid, run.run_id, 'owner', true)).resolves.toBeUndefined();
});

it.each(['disabled', 'space'])('stale historical candidate %s cannot lock the bound BOT; explicit selection still fails and authorization can recover', async kind => {
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.addMember(uid, cid, { kind: 'agent', id: 'policy', name: 'policy' });
  const enabled = await import('../../../../src/main/features/component_enabled');
  const chats = await import('../../../../src/main/features/chats');
  const spaces = await import('../../../../src/main/features/spaces');
  if (kind === 'disabled') enabled.setAgentEnabled(uid, 'policy', false);
  else {
    const space = await spaces.createSpace(uid, { name: 'owner only', extra_agents: ['owner'] });
    if (!space.ok) throw new Error('space fixture failed');
    await chats.updateConversation(uid, cid, { space_id: space.space.space_id });
  }
  const { resolvePersonalBotCollaboration: resolve } = await import('../../../../src/main/features/personal_bot_collaboration');
  expect(await resolve(uid, cid, 'owner', [], [])).toMatchObject({ memberIds: ['owner'], requiredIds: ['owner'] });
  await expect(resolve(uid, cid, 'owner', ['policy'], [])).rejects.toThrow();
  await expect(resolve(uid, cid, 'owner', [], ['policy'])).rejects.toThrow();
  if (kind === 'disabled') enabled.setAgentEnabled(uid, 'policy', true);
  else {
    const space = await spaces.createSpace(uid, { name: 'restored', extra_agents: ['owner', 'policy'] });
    if (!space.ok) throw new Error('space fixture failed');
    await chats.updateConversation(uid, cid, { space_id: space.space.space_id });
  }
  expect(await resolve(uid, cid, 'owner', [], [])).toMatchObject({ memberIds: ['owner', 'policy'], requiredIds: ['owner'] });
});

it('a waiting native execution keeps its existing executor instead of acquiring a new group root', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const created = await tasks.createCogSeedTask(uid, { requestId: 'req-older-native', task: 'Original native goal', conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native' });
  await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status: 'waiting_user' }));
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const admissions: any[] = [];
  bus._setInteractiveFollowupStarterForTest(async input => { admissions.push(input); return { taskId: created.task.taskId, status: 'waiting_user' }; });
  try {
    const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid, text: 'Continue the original waiting task', submit_request_id: 'native-continuation' });
    expect(sent.ok).toBe(true);expect(admissions).toHaveLength(1);
    expect(sent.msg?.member_snapshot?.personal_bot_root).toBeUndefined();
    expect((await tasks.readCogSeedTask(uid, created.task.taskId))?.status).toBe('waiting_user');
  } finally { bus._setInteractiveFollowupStarterForTest(null); }
});

it('retrying only unfinished collaborator work also resumes its waiting root BOT', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const sent = await facade.send({ userId: uid, cid, text: 'Root work with a required collaborator', member_agent_ids: ['policy'], mention_agent_ids: ['policy'], submit_request_id: 'root-retry-initial' });
  expect(sent.ok).toBe(true); const runId = sent.msg!.run_id!;
  await vi.waitFor(async () => expect((await store.readRun(uid, cid, runId))?.status).toBe('blocked'));
  const retry = await facade.retryRun({ userId: uid, cid, runId, agentIds: ['policy'], requestId: 'retry-policy-only' });
  expect(retry.ok).toBe(true);expect(retry.msg?.to).toEqual(['owner']);
  await vi.waitFor(async () => expect((await store.readRun(uid, cid, runId))?.actors.find(a => a.agent_id === 'owner')?.attempts).toBe(2));
});

it('editing a root-only message preserves the BOT root submission and authorized candidate scope', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const sent = await facade.send({ userId: uid, cid, text: 'Original goal', member_agent_ids: ['policy'], submit_request_id: 'root-before-edit' });
  expect(sent.ok, sent.error).toBe(true);
  // The actor queue can drain before the backend finishes publishing the root turn.
  await vi.waitFor(async () => {
    expect(await store.readRun(uid, cid, sent.msg!.run_id!)).toMatchObject({
      status: 'completed', summary_publication: { status: 'published' },
    });
    expect((await facade.runtimeStatus(uid, cid)).processing).toBe(false);
  });
  const edited = await facade.replaceUserMessage({ userId: uid, cid, messageId: sent.msg!.id, text: 'Revised goal' });
  expect(edited.ok, edited.error).toBe(true);
  expect(edited.msg?.to).toEqual(['owner']);
  expect(edited.msg?.member_snapshot).toMatchObject({ personal_bot_root: true, personal_bot_owner_id: 'owner', member_agent_ids: ['owner', 'policy'] });
});

it.each(['cli', 'p3394-gateway'] as const)('single external %s conversation retains its execution actor without platform root authority', async kind => {
  const externalCid = 'single-' + kind;
  const dir = path.join(root, uid, 'cloud/agents', 'external');fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: 'external', name: 'external', workflow: 'External work', runtime: { kind, cli: 'codex' } }));
  (await import('../../../../src/main/features/agents')).invalidateAgentListCacheForUser(uid);
  await (await import('../../../../src/main/features/chats')).createConversation(uid, { conversationId: externalCid });
  const bus = await import('../../../../src/main/features/group_chat/bus');const seen: string[] = [];
  bus._setActorTurnPreBodyHookForTest(async (_state, actor) => { seen.push(actor.id); throw new Error('Synthetic external execution boundary: never launch a CLI or remote transport'); });
  try {
    const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid: externalCid, text: 'External standalone goal', recipient_agent_id: 'external', recipient_origin: 'user_selection', submit_request_id: 'external-once' });
    expect(sent.ok).toBe(true);expect(sent.msg?.to).toEqual(['external']);
    expect(sent.msg?.member_snapshot?.personal_bot_root).toBeUndefined();
    await vi.waitFor(() => expect(seen).toEqual(['external']));
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const run = (await store.readRun(uid, externalCid, sent.msg!.run_id!))!;
    expect(run.input_snapshot.personal_bot_owner_id).toBeUndefined();expect(run.input_snapshot.personal_bot_root).toBeUndefined();
    expect(await (await import('../../../../src/main/features/personal_bot_collaboration')).resolvePersonalBotRootRole(uid, externalCid, run.run_id, 'external', false)).toBe(false);
    expect(run.actors.some(a => a.reason === 'owner_final_delivery_missing')).toBe(false);
  } finally { bus._setActorTurnPreBodyHookForTest(null);await bus.dropConv(uid, externalCid); }
});


it('hides ordinary group observation rows from task cards while retaining original form work', async () => {
  formFixture.replies = [
    'A plain reply. <agent-result status="success" />',
    '<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>',
  ];
  const api=await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const {readPersonalBotThreadTasks}=await import('../../../../src/main/features/personal_bot_thread_tasks');
  const first=await api.send({userId:uid,cid,text:'What is one plus one?',submit_request_id:'thread-card-plain'});
  expect(first.ok,first.error).toBe(true);
  await vi.waitFor(async()=>expect((await tasks.listCogSeedTasks(uid)).find(task=>task.groupChatRunId===first.msg?.run_id && task.parentTaskId)?.status).toBe('completed'));
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const request={assistantId:'owner',filter:{kind:'all-readable-spaces' as const}};
  expect((await readPersonalBotThreadTasks(uid,request)).items).toEqual([]);
  expect((await readPersonalBotThreadTasks(uid,{...request,includeConversationRuns:true})).items)
    .toEqual([expect.objectContaining({cid,runId:first.msg?.run_id,conversationRun:true})]);

  const next=await api.send({userId:uid,cid,text:'Need one explicit confirmation',submit_request_id:'thread-card-work'});
  expect(next.ok,next.error).toBe(true);
  const original=await vi.waitFor(async()=>{
    const observed=(await tasks.listCogSeedTasks(uid)).find(task=>task.groupChatRunId===next.msg?.run_id && task.parentTaskId);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const items=(await readPersonalBotThreadTasks(uid,request)).items;
  expect(items.some(task=>task.runId===first.msg?.run_id)).toBe(false);
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({
    id:original.taskId,cid,runId:next.msg?.run_id,status:'waiting_user',
    waitingFor:expect.objectContaining({what:'form',messageId:original.groupChatMessageId}),
  })]));
  const oneCard = (await readPersonalBotThreadTasks(uid, { ...request, limit: 1 })).items;
  expect(oneCard.filter(task => !task.parentTaskId).map(task => task.id)).toEqual([original.parentTaskId]);
  expect(oneCard).toContainEqual(expect.objectContaining({
    id: original.taskId, parentTaskId: original.parentTaskId,
    waitingFor: expect.objectContaining({ what: 'form', messageId: original.groupChatMessageId }),
  }));
});

it('reads the original group form from a fresh snapshot when the root finishes its concurrent write', async () => {
  formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const sent = await api.send({ userId: uid, cid, text: 'Ask once', submit_request_id: 'thread-form-read-overlap' });
  expect(sent.ok, sent.error).toBe(true);
  const child = await vi.waitFor(async () => {
    expect(bus.isQuiescent(uid, cid)).toBe(true);
    // Bus quiescence can precede the detached run-summary publication. Wait
    // for that writer so this test controls the one deliberate snapshot race.
    expect((await readRun(uid, cid, sent.msg!.run_id!))?.summary_publication?.status).toBe('published');
    const observed = (await tasks.listCogSeedTasks(uid)).find(task => task.groupChatRunId === sent.msg?.run_id && task.parentTaskId);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  const readRows = tasks.readCogSeedTaskProjectionRows;
  const updatedAt = new Date(Date.now() + 1000).toISOString();
  const race = vi.spyOn(tasks, 'readCogSeedTaskProjectionRows').mockImplementationOnce(async (...args) => {
    const snapshot = await readRows(...args);
    await tasks.updateCogSeedTask(uid, child.parentTaskId!, rootTask => ({ ...rootTask, updatedAt }));
    return snapshot;
  });
  try {
    const { items } = await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } });
    expect(race).toHaveBeenCalledTimes(2);
    expect(items).toContainEqual(expect.objectContaining({ id: child.parentTaskId, updatedAt }));
    expect(items).toContainEqual(expect.objectContaining({ id: child.taskId, parentTaskId: child.parentTaskId,
      waitingFor: expect.objectContaining({ what: 'form', messageId: child.groupChatMessageId }),
    }));
  } finally {
    race.mockRestore();
  }
});


it('continues the exact bus-owned form without entering native resume or creating a new task', async () => {
  formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api=await import('../../../../src/main/features/group_chat');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const sent=await api.send({userId:uid,cid,text:'Ask one bounded question',submit_request_id:'thread-original-bus-form'});
  expect(sent.ok,sent.error).toBe(true);
  const source=await vi.waitFor(async()=>{
    const row=(await api.readMessages(uid,cid)).find(message=>message.form);
    expect(row?.form).toBeTruthy();
    return row!;
  });
  const original=await vi.waitFor(async()=>{
    const observed=(await tasks.listCogSeedTasks(uid)).find(task=>task.parentTaskId && task.groupChatMessageId===source.id);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  const bus=await import('../../../../src/main/features/group_chat/bus');
  const runStore=await import('../../../../src/main/features/group_chat/run_store');
  await vi.waitFor(async()=>{
    expect(bus.isQuiescent(uid,cid)).toBe(true);
    expect((await runStore.readRun(uid,cid,source.run_id!))?.status).toBe('blocked');
  });
  const {continuePersonalBotThreadTask}=await import('../../../../src/main/features/personal_bot_thread_continuation');
  const runtime=await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const resume=vi.spyOn(runtime.cogseedRuntimeController,'resumeCogSeedTask');
  const input={taskId:original.taskId,runId:source.run_id,requestId:'thread-bus-confirm'};
  expect(await continuePersonalBotThreadTask(uid,{...input,content:'Generic response'})).toMatchObject({action:'unavailable',reason:'confirmation_required'});
  const ids=(await tasks.listCogSeedTasks(uid)).map(task=>task.taskId).sort();
  const confirmation={messageId:source.id,formId:source.form!.form_id,values:{answer:'Bound answer'}};
  expect(await continuePersonalBotThreadTask(uid,{...input,confirmation})).toMatchObject({accepted:true,action:'group-form',taskId:original.taskId,cid});
  await vi.waitFor(async()=>expect((await tasks.readCogSeedTask(uid,original.taskId))?.status).toBe('completed'));
  expect(await continuePersonalBotThreadTask(uid,{...input,confirmation})).toMatchObject({accepted:true,action:'group-form',replayed:true,taskId:original.taskId});
  expect(resume).not.toHaveBeenCalled();
  resume.mockRestore();
  expect((await tasks.listCogSeedTasks(uid)).map(task=>task.taskId).sort()).toEqual(ids);
  expect(formFixture.calls).toBe(2);
});


it('confirms successive root forms on the same observed task while rejecting the older form', async () => {
  const form = (id:string) => '<agent-input-form>\n'+JSON.stringify({fields:[{id,type:'text',label:id,required:true}]})+'\n</agent-input-form>';
  formFixture.replies = [form('first'),form('second'),'Root delivery <agent-result status="success" />'];
  const api=await import('../../../../src/main/features/group_chat');
  const store=await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs=await import('../../../../src/main/features/group_chat/run_store');
  const sent=await api.send({userId:uid,cid,text:'Two progressive questions',submit_request_id:'root-form-first'});
  expect(sent.ok,sent.error).toBe(true);
  const readForm=async(id:string)=> (await api.readMessages(uid,cid)).find(m=>m.form?.fields[0]?.id===id);
  const first=await vi.waitFor(async()=>{const m=await readForm('first');expect(m?.form).toBeTruthy();return m!;});
  await vi.waitFor(async()=>expect((await store.listCogSeedTasks(uid)).find(t=>t.parentTaskId)?.status).toBe('waiting_user'));
  const original=(await store.listCogSeedTasks(uid)).find(t=>t.parentTaskId)!;
  const c1=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:first.id,formId:first.form!.form_id,values:{first:'one'}});
  expect(c1.ok,c1.error).toBe(true);
  const submit=(c:typeof c1)=>({userId:uid,cid,text:c.submission!.text,recipient_agent_id:'owner',submit_request_id:c.submission!.submit_request_id});
  expect((await api.send(submit(c1))).ok).toBe(true);
  const second=await vi.waitFor(async()=>{const m=await readForm('second');expect(m?.form).toBeTruthy();return m!;});
  await vi.waitFor(async()=>expect((await store.readCogSeedTask(uid,original.taskId))?.status).toBe('waiting_user'));
  expect((await store.readCogSeedTask(uid,original.taskId))?.groupChatTurnId).toBe(second.turn_id);
  expect((await store.readCogSeedTask(uid,original.taskId))?.requestId).toBe(original.requestId);
  expect((await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:first.id,formId:first.form!.form_id,values:{first:'one'}})).ok).toBe(false);
  const c2=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:second.id,formId:second.form!.form_id,values:{second:'two'}});
  expect(c2.ok,c2.error).toBe(true);
  const [accepted,replayed]=await Promise.all([api.send(submit(c2)),api.send(submit(c2))]);
  expect(accepted.ok,accepted.error).toBe(true);expect(replayed.ok,replayed.error).toBe(true);
  await vi.waitFor(async()=>expect((await runs.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('completed'));
  expect((await store.readCogSeedTask(uid,original.taskId))?.status).toBe('completed');
  expect(formFixture.calls).toBe(3);
});


it.each(['ambiguous','message','turn','root-terminal'])('rejects an invalid root-form observed owner: %s', async fault => {
  formFixture.replies=['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api=await import('../../../../src/main/features/group_chat');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const sent=await api.send({userId:uid,cid,text:'One bounded question',submit_request_id:'root-form-owner'});
  expect(sent.ok,sent.error).toBe(true);
  const source=await vi.waitFor(async()=>{const m=(await api.readMessages(uid,cid)).find(m=>m.form);expect(m).toBeTruthy();return m!;});
  const task=await vi.waitFor(async()=>{const t=(await tasks.listCogSeedTasks(uid)).find(t=>t.parentTaskId);expect(t?.status).toBe('waiting_user');return t!;});
  if(fault==='ambiguous') {
    const duplicate=await tasks.createCogSeedTask(uid,{requestId:'req-root-form-duplicate',task:'Ambiguous observed tuple',conversationId:cid,agentId:'owner',executionKind:'group-chat',
      parentTaskId:task.parentTaskId,groupChatRunId:task.groupChatRunId,groupChatTurnId:task.groupChatTurnId,groupChatActorKind:'agent'});
    await tasks.updateCogSeedTask(uid,duplicate.task.taskId,t=>({...t,status:'waiting_user',groupChatMessageId:source.id}));
  }
  if(fault==='message')await tasks.updateCogSeedTask(uid,task.taskId,t=>({...t,groupChatMessageId:'another-form-message'}));
  if(fault==='turn')await tasks.updateCogSeedTask(uid,task.taskId,t=>({...t,groupChatTurnId:'another-observed-turn'}));
  if(fault==='root-terminal')await tasks.updateCogSeedTask(uid,task.parentTaskId!,t=>({...t,status:'cancelled'}));
  const result=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{answer:'must not dispatch'}});
  expect(result.ok).toBe(false);expect(formFixture.calls).toBe(1);
  expect((await api.readMessages(uid,cid)).find(m=>m.id===source.id)?.form?.submitted).toBe(false);
});


it('recovers a confirmed root form after retry reservation before dispatch without another execution', async () => {
  formFixture.replies=['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>','Root delivery <agent-result status="success" />'];
  const api=await import('../../../../src/main/features/group_chat');
  const bus=await import('../../../../src/main/features/group_chat/bus');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const runStore=await import('../../../../src/main/features/group_chat/run_store');
  const sent=await api.send({userId:uid,cid,text:'Answer one question',submit_request_id:'root-form-gap'});
  expect(sent.ok).toBe(true);
  const source=await vi.waitFor(async()=>{const m=(await api.readMessages(uid,cid)).find(m=>m.form);expect(m).toBeTruthy();return m!;});
  const task=await vi.waitFor(async()=>{const t=(await tasks.listCogSeedTasks(uid)).find(t=>t.parentTaskId);expect(t?.status).toBe('waiting_user');return t!;});
  await vi.waitFor(async()=>{
    expect(bus.isQuiescent(uid,cid)).toBe(true);
    expect((await runStore.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('blocked');
  });
  const values={answer:'confirmed'};
  const confirmed=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values});
  expect(confirmed.ok,confirmed.error).toBe(true);
  const input={userId:uid,cid,text:confirmed.submission!.text,recipient_agent_id:'owner',submit_request_id:confirmed.submission!.submit_request_id};
  const prepare=runStore.prepareRunRetry;
  const fault=vi.spyOn(runStore,'prepareRunRetry').mockImplementationOnce(async (...args) => {
    await prepare(...args);
    throw new Error('synthetic interruption after durable retry reservation');
  });
  try { expect((await api.send(input)).ok).toBe(false); } finally { fault.mockRestore(); }
  expect(formFixture.calls).toBe(1);
  const pending=await runStore.readRun(uid,cid,sent.msg!.run_id!);
  expect(pending?.actors[0]).toMatchObject({terminal:'pending',retry_operation_id:input.submit_request_id});
  expect(pending?.actors[0].dispatched.at(-1)).toBe(source.turn_id);
  const retry=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values});
  expect(retry.ok,retry.error).toBe(true);expect(retry.submission?.submit_request_id).toBe(input.submit_request_id);
  expect((await api.send(input)).ok).toBe(true);
  await vi.waitFor(async()=>expect((await runStore.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('completed'));
  expect((await tasks.readCogSeedTask(uid,task.taskId))?.status).toBe('completed');
  expect(formFixture.calls).toBe(2);
});

it('projects a real workflow review gate onto the personal thread task card', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const storage = await import('../../../../src/main/storage');
  const sent = await api.send({ userId: uid, cid, text: 'Run gated review check', submit_request_id: 'thread-gate-work' });
  expect(sent.ok, sent.error).toBe(true);
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const rootTask = await vi.waitFor(async () => {
    const row = (await tasks.listCogSeedTasks(uid)).find(t => t.groupChatRunId === sent.msg?.run_id && !t.parentTaskId);
    // An empty actor queue precedes the durable summary write. Let the
    // original run finish before installing a simulated subsequent gate.
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    expect((await runs.readRun(uid, cid, sent.msg!.run_id!))?.summary_publication?.status).toBe('published');
    expect(row?.status).toBe('completed');
    expect(row).toBeTruthy();
    return row!;
  });
  const wfRunId = 'wf-run-gate-1';
  const ctxId = 'wf-ctx-gate-1';
  const now = new Date().toISOString();
  const paths = collaboration.collaborationPaths(uid, cid);
  await storage.writeJson(paths.runFile(wfRunId), {
    version: 1, id: wfRunId, cid, goal: 'Gated check', status: 'running', phase: 'review',
    context_id: ctxId, created_at: now, updated_at: now,
    steps: [{ id: 'step-1', run_id: wfRunId, title: 'Review', actor_id: 'owner', type: 'review',
      status: 'running', depends_on: [], created_at: now, updated_at: now }],
  });
  await storage.writeJson(paths.contextFile(ctxId), {
    version: 1, id: ctxId, cid, run_id: wfRunId, objective: 'Gated check', phase: 'review', revision: 1,
    constraints: [], facts: [], decisions: [], open_questions: [], risks: [], artifacts: [], agent_outputs: {},
    gates: [{ id: 'gate-approval-1', step_id: 'step-1', reviewer_id: 'user', status: 'needs_review',
      blocks_workflow: true, summary: 'Approve expense settlement', findings: [], created_at: now, updated_at: now }],
    proposals: [], conflicts: [], updated_at: now,
  });
  const { bindDelegation, markDelegationAwaitingReconciliation } = await import('../../../../src/main/features/personal_bot_delegation');
  const bound = await bindDelegation(uid, {
    parentTaskId: rootTask.taskId, peerId: 'workbuddy', protocolTaskId: 'tsk-p3394-gate-1', purpose: 'Verify external policy',
  });
  expect(bound.ok).toBe(true);
  await markDelegationAwaitingReconciliation(uid, rootTask.taskId, 'network_timeout');
  await tasks.updateCogSeedTask(uid, rootTask.taskId, current => ({
    ...current, status: 'running', groupChatWorkflowRunId: wfRunId, updatedAt: now,
    milestones: [{
      id: 'ms-1', goal: 'Audit output', requiredEvidence: ['audit-summary.md'], status: 'verified',
      receipts: [{ evidenceId: '/tmp/private/audit-summary.md', taskId: rootTask.taskId,
        runtimeSessionId: current.runtimeSessionId, workingDir: '/tmp/private', kind: 'file', version: 'v1' }],
    }],
  }));
  const items = (await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } })).items;
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({
    id: rootTask.taskId, cid, blockedBy: 'gate', executionKind: 'group-chat',
    waitingFor: expect.objectContaining({ who: 'user', what: 'approval', entry: 'review-gate', taskId: rootTask.taskId, gateId: 'gate-approval-1' }),
    steps: [expect.objectContaining({ id: 'step-1', title: 'Review', status: 'running', actorId: 'owner' })],
    artifacts: ['audit-summary.md'],
    delegation: expect.objectContaining({ peerId: 'workbuddy', protocolTaskId: 'tsk-p3394-gate-1', state: 'awaiting_reconciliation' }),
  })]));
});

it('projects an uncertain external run after reload without clearing the original dispatch barrier', async () => {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const run = (await runs.createRun({ uid, cid, submittedText: 'Audit', personalBotOwnerId: 'owner', personalBotRoot: true,
    memberAgentIds: ['owner', 'external'], mentionAgentIds: ['owner', 'external'], externalAgentIds: ['external'] }))!;
  const runId = run.run_id;
  const { task } = await tasks.createCogSeedTask(uid, { requestId: 'req-peer-uncertain', task: 'Audit',
    conversationId: cid, agentId: 'owner', executionKind: 'group-chat', groupChatRunId: runId });
  await runs.recordRunDispatch(uid, cid, runId, 'owner', 'parent-turn');
  await runs.recordRunDispatch(uid, cid, runId, 'external', 'external-turn');
  await runs.recordRunActorTerminal(uid, cid, runId, 'external', { terminal: 'failed', reason: 'p3394_execution_uncertain' });
  await runs.recordRunActorTerminal(uid, cid, runId, 'owner', { terminal: 'failed', reason: 'model_stream_error' });
  await tasks.updateCogSeedTask(uid, task.taskId, row => ({ ...row, status: 'failed' }));
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const request = { assistantId: 'owner', filter: { kind: 'all-readable-spaces' as const } };
  const { items } = await readPersonalBotThreadTasks(uid, request);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: task.taskId, runId, status: 'awaiting_reconciliation',
    presentedState: 'awaiting_reconciliation', resultDeliveryState: 'unknown',
    collaborators: [{ agentId: 'external', status: 'awaiting_reconciliation' }] });
  expect(items[0].steps?.map(step => step.status)).toEqual(['awaiting_reconciliation', 'awaiting_reconciliation']);
  const reopened = await import('../../../../src/main/features/group_chat/run_store');
  const blocked = await reopened.recordRunDispatch(uid, cid, runId, 'external', 'unexpected-retry');
  expect(blocked?.actors.find(row => row.agent_id === 'external')).toMatchObject({
    reason: 'p3394_execution_uncertain', attempts: 1, dispatched: ['external-turn'],
  });
});

it('settles a plain solo clarification without leaving an unanswerable task after a follow-up', async () => {
  formFixture.replies = [
    '有票合计 174 元，打车费金额未提供。<agent-result status="waiting_input" />',
    '有票 174 元，无票 26 元，暂估 200 元。<agent-result status="success" />',
  ];
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const runIds = new Set<string>();
  for (const [index, text] of ['核对 128 元、46 元和一笔无票打车费', '打车费 26 元，算暂估'].entries()) {
    const sent = await api.send({ userId: uid, cid, text, submit_request_id: 'plain-clarification-' + index });
    expect(sent.ok, sent.error).toBe(true);
    runIds.add(sent.msg!.run_id!);
    await vi.waitFor(async () => {
      expect(bus.isQuiescent(uid, cid)).toBe(true);
      const rootTask = (await tasks.listCogSeedTasks(uid)).find(t => !t.parentTaskId && t.groupChatRunId === sent.msg!.run_id);
      expect(rootTask?.status).toMatch(/^(completed|failed|waiting_user|cancelled)$/);
    });
  }
  expect(runIds.size).toBe(2);
  const answers = (await api.readMessages(uid, cid)).filter(m => m.from === 'owner' && m.turn_end);
  expect(answers.map(m => m.text)).toEqual(['有票合计 174 元，打车费金额未提供。', '有票 174 元，无票 26 元，暂估 200 元。']);
  expect(answers.some(m => m.form || m.terminal_status === 'waiting_input')).toBe(false);
  for (const runId of runIds) {
    expect((await runs.readRun(uid, cid, runId))?.status).toBe('completed');
    const rows = (await tasks.listCogSeedTasks(uid)).filter(t => t.groupChatRunId === runId);
    expect(rows.map(row => row.status)).toEqual(['completed', 'completed']);
  }
  expect((await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } })).items).toEqual([]);
});

it('reviews the bound BOT root but never the same agent’s observed turn', async () => {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { groupChatTaskBridge: bridge, recordGroupChatReview } = await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge');
  const { cogseedIpcService: service } = await import('../../../../src/main/features/cogseed_backend/ipc-service');
  const run = (await runs.createRun({ uid, cid, submittedText: 'Review synthetic output', memberAgentIds: ['owner'],
    mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  const scope = { userId: uid, conversationId: cid, runId: run.run_id, sourceMessageId: 'msg-review' };
  const task = (await bridge.startRun(scope))!;
  expect(task).toMatchObject({ agentId: 'owner', groupChatActorKind: 'agent' });
  const turn = (await bridge.startTurn({ ...scope, parentTaskId: task.taskId, actorId: 'owner', actorKind: 'agent', turnId: 'turn-review' }))!;
  await expect(recordGroupChatReview(uid, cid, run.run_id, turn.taskId, 'unverified_output')).rejects.toThrow('scope changed');
  await recordGroupChatReview(uid, cid, run.run_id, task.taskId, 'unverified_output');
  for (const taskId of [turn.taskId, task.taskId]) await bridge.finishTask({ userId: uid, taskId, status: 'completed' });
  expect(await service.read(uid, { taskId: turn.taskId })).not.toHaveProperty('reviewStatus');
  expect(await service.read(uid, { taskId: task.taskId })).toMatchObject({ canAcknowledgeReview: true,
    reviewStatus: 'waiting_confirmation', reviewReason: 'unverified_output', reviewVersion: 1 });
  const action = { action: 'acknowledge-review', requestId: 'req-bot-review', reviewVersion: 1 };
  expect((await service.action(uid, { ...action, taskId: turn.taskId })).reviewOutcome).toBe('conflict');
  expect(await service.action(uid, { ...action, taskId: task.taskId })).toMatchObject({
    reviewOutcome: 'applied', task: { reviewStatus: 'acknowledged', reviewVersion: 2 },
  });
});
