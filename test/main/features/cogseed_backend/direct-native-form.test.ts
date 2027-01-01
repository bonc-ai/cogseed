import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('no embedding in native form fixture'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('unexpected model call'); }, async chatWithModel() { throw new Error('unexpected model call'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
const faults=vi.hoisted(()=>({afterWrite:null as null|((file:string)=>void)}));
vi.mock('node:fs/promises',async actual=>{const real=await actual<typeof import('node:fs/promises')>();return {...real,writeFile:async(...args:Parameters<typeof real.writeFile>)=>{const result=await real.writeFile(...args);faults.afterWrite?.(String(args[0]));return result;}};});
const uid = 'direct-form-user', agentId = 'form-owner';
const xml = '<agent-input-form>\n{"fields":[{"id":"note","label":"Note","type":"text","required":true}]}\n</agent-input-form>';
let root: string, previous: string | undefined, cid: string;
let controller: any, inputs: any[], replies: string[], holdProjection: boolean;
let projectionErrors: string[];
beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-native-form-'));
  process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); faults.afterWrite=null; inputs = []; replies = [xml, 'Confirmed fixed result.']; holdProjection = false; projectionErrors = [];
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud/agents', agentId); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: agentId, name: agentId, description_en: 'Synthetic assistant', workflow: 'Ask for a note.' }));
  const other=path.join(root,uid,'cloud/agents/different-owner');fs.mkdirSync(other,{recursive:true});fs.writeFileSync(path.join(other,'agent.json'),JSON.stringify({agent_id:'different-owner',name:'Other synthetic',description_en:'Synthetic scope member',workflow:'Do not execute.'}));
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId })).conversation_id;
  const runtime = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  controller = runtime.createCogSeedRuntimeController({ runtime: { async *run(_uid: string, input: any) {
    inputs.push(input);
    yield { type: 'result', status: 'completed', request_id: input.request_id, runtime_session_id: input.runtime_session_id, text: replies.shift() ?? 'Confirmed fixed result.' };
  }, async shutdown() {} } as any, projectTaskEvent: async input => { if (holdProjection) return 'dropped'; try { return await (await import('../../../../src/main/features/cogseed_backend/group-chat-projection')).cogseedGroupChatProjection.project(input); } catch(error) { projectionErrors.push(String(error)); throw error; } } });
  vi.spyOn(runtime.cogseedRuntimeController, 'startCogSeedTask').mockImplementation((u, input) => controller.startCogSeedTask(u, input));
  vi.spyOn(runtime.cogseedRuntimeController, 'resumeCogSeedTask').mockImplementation((u, id, input) => controller.resumeCogSeedTask(u, id, input));
});
afterEach(async () => {
  faults.afterWrite=null; await controller?.shutdown(); vi.restoreAllMocks();
  await drainMainRuntimeForTest(uid);
  process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true });
});
async function initial() {
  // The first-time personal facade now chooses collaboration. Exercise the
  // retained direct-native floor entry through its original bus owner;
  // confirmation/continuation still use the public chat facade below.
  const api = await import('../../../../src/main/features/group_chat');
  const run = await (await import('../../../../src/main/features/group_chat/run_store')).createRun({
    uid,cid,submittedText:'Ask only for a required note.',memberAgentIds:[agentId],mentionAgentIds:[agentId],
  });
  expect(run).toBeTruthy();
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.ensureAgentMember(uid,cid,agentId,agentId);
  await state.setActiveRecipient(uid,cid,agentId);
  const msg = await (await import('../../../../src/main/features/group_chat/bus')).enqueue({
    uid,cid,fromActorId:'user',text:'Ask only for a required note.',runId:run!.run_id,
  });
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = await store.readLatestCogSeedTaskForAgent(uid,cid,agentId);
  expect(task).toBeTruthy();
  await controller.waitForTaskTurn(uid,task!.taskId);
  expect(projectionErrors).toEqual([]);
  return {api,store,task:(await store.readCogSeedTask(uid,task!.taskId))!,sent:{ok:true,msg}};
}

describe('direct native form closure', () => {

  it('projects only original readable tasks and shows an unknown native status without healing it', async () => {
    const {task}=await initial();
    const {readPersonalBotThreadTasks}=await import('../../../../src/main/features/personal_bot_thread_tasks');
    const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const request={assistantId:agentId,filter:{kind:'current-space' as const,spaceId:null}};
    const file=paths.cogseedTaskFile(uid,task.taskId);
    const original=fs.readFileSync(file,'utf8');
    const supplied=JSON.stringify({...JSON.parse(original),status:'future_unknown_status'});
    fs.writeFileSync(file,supplied);
    try {
      expect((await readPersonalBotThreadTasks(uid,request)).items).toEqual([expect.objectContaining({
        id:task.taskId,cid,runId:task.groupChatRunId,spaceId:null,status:'unknown',
      })]);
      expect(fs.readFileSync(file,'utf8')).toBe(supplied);
      const chats=await import('../../../../src/main/features/chats');
      await chats.updateConversation(uid,cid,{personal_bot_agent_id:'different-owner'});
      expect((await readPersonalBotThreadTasks(uid,request)).items).toEqual([]);
    } finally {fs.writeFileSync(file,original);}
  });


  it('continues the exact original native wait once even when it opens another wait', async () => {
    const waiting = 'Please send an explicit answer. <agent-result status="waiting_input" />';
    replies = [waiting, waiting];
    const {task, store} = await initial();
    const {continuePersonalBotThreadTask} = await import('../../../../src/main/features/personal_bot_thread_continuation');
    const input = {taskId:task.taskId, runId:task.groupChatRunId, requestId:'thread-native-answer', content:'My original answer'};
    expect(task.status).toBe('waiting_user');
    expect(await continuePersonalBotThreadTask(uid,{...input,spaceId:'other-space'})).toMatchObject({action:'unavailable',reason:'scope_conflict'});
    expect(inputs).toHaveLength(1);

    const accepted=await continuePersonalBotThreadTask(uid,input);
    expect(accepted).toMatchObject({accepted:true,replayed:false,action:'native-resume',taskId:task.taskId,cid,runId:task.groupChatRunId,spaceId:null});
    await controller.waitForTaskTurn(uid,task.taskId);
    expect(await store.readCogSeedTask(uid,task.taskId)).toMatchObject({status:'waiting_user',runtimeSessionId:task.runtimeSessionId});
    expect(await continuePersonalBotThreadTask(uid,input)).toMatchObject({accepted:true,replayed:true,taskId:task.taskId});
    expect(await continuePersonalBotThreadTask(uid,{...input,content:'Changed answer'})).toMatchObject({action:'unavailable',reason:'request_conflict'});
    expect(inputs).toHaveLength(2);
    expect((await store.listCogSeedTasks(uid)).map(t=>t.taskId)).toEqual([task.taskId]);
  });

  it('queries before resuming a recoverable native task and leaves a stopped task stopped', async () => {
    replies = ['Await input. <agent-result status="waiting_input" />','Fixed result.'];
    const {task,store}=await initial();
    const lifecycle=await import('../../../../src/main/features/cogseed_backend/lifecycle');
    await lifecycle.markCogSeedTaskRecoverable(uid,task.taskId,'fixture_runtime_interrupted');
    const {continuePersonalBotThreadTask,readPersonalBotThreadContinuationReceipt}=await import('../../../../src/main/features/personal_bot_thread_continuation');
    const input={taskId:task.taskId,runId:task.groupChatRunId,requestId:'thread-native-recover',content:'Resume only this task'};
    expect(await readPersonalBotThreadContinuationReceipt(uid,input)).toMatchObject({action:'unavailable',reason:'receipt_unavailable'});
    expect(inputs).toHaveLength(1);
    expect(await continuePersonalBotThreadTask(uid,input)).toMatchObject({accepted:true,replayed:false,taskId:task.taskId});
    await controller.waitForTaskTurn(uid,task.taskId);
    expect(await store.readCogSeedTask(uid,task.taskId)).toMatchObject({status:'completed',runtimeSessionId:task.runtimeSessionId});
    expect(await readPersonalBotThreadContinuationReceipt(uid,input)).toMatchObject({accepted:true,replayed:true,taskId:task.taskId});
    const stopCid=(await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid,{agentId,mode:'new'})).conversation_id;
    const firstCid=cid;
    replies=['Await explicit input. <agent-result status="waiting_input" />'];
    cid=stopCid;
    const stopped=await initial();
    cid=firstCid;
    await controller.cancelCogSeedTask(uid,stopped.task.taskId);
    const calls=inputs.length;
    expect(await continuePersonalBotThreadTask(uid,{...input,requestId:'thread-not-revive',taskId:stopped.task.taskId,runId:stopped.task.groupChatRunId})).toMatchObject({action:'unavailable'});
    expect(await store.readCogSeedTask(uid,stopped.task.taskId)).toMatchObject({status:'cancelled'});
    expect(inputs).toHaveLength(calls);
  });

  it('leaves a retained native result on its original recovery path', async () => {
    replies = ['Await input. <agent-result status="waiting_input" />'];
    const {task,store}=await initial();
    const lifecycle=await import('../../../../src/main/features/cogseed_backend/lifecycle');
    await lifecycle.markCogSeedTaskRecoverable(uid,task.taskId,'fixture_runtime_interrupted');
    const chats=await import('../../../../src/main/features/chats');
    const binding=await chats.readCogSeedConversationDeliveryBinding(uid,cid);
    expect(binding.state).toBe('active');
    if (binding.state!=='active') throw new Error('fixture destination unavailable');
    const {cogseedResultDeliveryStore}=await import('../../../../src/main/features/cogseed_backend/result-delivery-store');
    await cogseedResultDeliveryStore.save(uid,{
      taskId:task.taskId,executionId:task.executionId!,conversationId:cid,agentId,sessionId:task.sessionId,
      destinationGeneration:binding.generation!,
      event:{eventId:'cogseed-event-retained-thread-fixture',type:'task.completed',payload:{text:'An original result already exists.'}},
    });
    const {continuePersonalBotThreadTask}=await import('../../../../src/main/features/personal_bot_thread_continuation');
    const input={taskId:task.taskId,runId:task.groupChatRunId,requestId:'thread-native-retained',content:'Do not execute again'};
    expect(await continuePersonalBotThreadTask(uid,input)).toMatchObject({action:'unavailable',reason:'receipt_unavailable'});
    expect(await store.readCogSeedTask(uid,task.taskId)).toMatchObject({status:'recoverable'});
    expect(await cogseedResultDeliveryStore.read(uid,task.executionId!)).toMatchObject({taskId:task.taskId});
    expect(inputs).toHaveLength(1);
  });

  it('answers a cold original direct form only with its matching confirmation identity', async () => {
    const {api,store,task}=await initial();
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const {continuePersonalBotThreadTask}=await import('../../../../src/main/features/personal_bot_thread_continuation');
    const input={taskId:task.taskId,runId:task.groupChatRunId,requestId:'thread-direct-confirm'};
    expect(await continuePersonalBotThreadTask(uid,{...input,content:'Skip approval'})).toMatchObject({action:'unavailable',reason:'confirmation_required'});
    expect(await continuePersonalBotThreadTask(uid,{...input,confirmation:{messageId:source.id,formId:'other-form',values:{note:'Wrong'}}})).toMatchObject({action:'unavailable'});
    expect((await api.readMessages(uid,cid)).find(m=>m.id===source.id)?.form?.submitted).toBe(false);
    expect(inputs).toHaveLength(1);

    const exact={...input,confirmation:{messageId:source.id,formId:source.form!.form_id,values:{note:'Original confirmation'}}};
    expect(await continuePersonalBotThreadTask(uid,exact)).toMatchObject({accepted:true,replayed:false,action:'direct-native-form',taskId:task.taskId,cid});
    await controller.waitForTaskTurn(uid,task.taskId);
    expect(await store.readCogSeedTask(uid,task.taskId)).toMatchObject({status:'completed',runtimeSessionId:task.runtimeSessionId});
    expect(await continuePersonalBotThreadTask(uid,exact)).toMatchObject({accepted:true,replayed:true,taskId:task.taskId});
    expect(inputs).toHaveLength(2);
  });

  it('persists and resumes case-preserving runtime fields without turning an unknown amount into zero', async () => {
    replies = ['<agent-input-form>\n'+JSON.stringify({fields:[
      {id:'A104_purpose',label:'用途',type:'text',required:true},
      {id:'A105_amount',label:'金额',type:'number',required:true},
    ]})+'\n</agent-input-form>', 'Confirmed fixed result.'];
    const {api,store,task}=await initial();
    expect(task.status).toBe('waiting_user');
    expect(task.nativeFormWait?.fields.map((f:any)=>f.id)).toEqual(['A104_purpose','A105_amount']);
    const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    expect(source.form?.fields[1].default).toBe('');
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    expect((await store.readCogSeedTask(uid,task.taskId))?.status).toBe('waiting_user');
    expect((await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{A104_purpose:'购买文件夹',A105_amount:''}})).ok).toBe(false);
    const accepted=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{A104_purpose:'购买文件夹',A105_amount:60}});
    expect(accepted.ok,accepted.error).toBe(true);
    const sent=await api.send({userId:uid,cid,text:accepted.submission!.text,recipient_agent_id:agentId,submit_request_id:accepted.submission!.submit_request_id});
    expect(sent.ok,sent.error).toBe(true);await controller.waitForTaskTurn(uid,task.taskId);
    expect((await store.readCogSeedTask(uid,task.taskId))?.status).toBe('completed');
    expect(inputs).toHaveLength(2);
  });

  it('fails an invalid runtime form explicitly without leaving an unanswerable waiting task', async () => {
    replies = ['<agent-input-form>\n'+JSON.stringify({fields:[{id:'bad-id',type:'text'},{id:'note',type:'textarea'}]})+'\n</agent-input-form>\n<agent-result status="waiting_input" />'];
    const {api,task}=await initial();
    expect(task.status).toBe('failed');expect(task.errorCode).toBe('invalid_runtime_input_form');
    expect(task.nativeFormWait).toBeUndefined();
    expect((await api.readMessages(uid,cid)).some(m=>m.form)).toBe(false);
  });

  it.each(['clean', 'deleted', 'conflicting-event'])('repairs queued JSON before its event only with original confirmed evidence: %s', async mode => {
    const { api, store, task } = await initial();
    const source = (await api.readMessages(uid, cid)).find(m => m.form)!;
    const confirmed = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { note: 'durable queued gap' } });
    const input = { userId: uid, cid, text: confirmed.submission!.text, recipient_agent_id: agentId, submit_request_id: confirmed.submission!.submit_request_id };
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const append = events.appendCogSeedTaskEvent;
    vi.spyOn(events, 'appendCogSeedTaskEvent').mockImplementation(async (...args) => {
      if (args[3] === 'task.queued' && args[4].nativeFormMessageId) throw new events.CogSeedTaskEventAppendUncertainError(new Error('process ended before queued event'));
      return append(...args);
    });
    const runtime = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    vi.mocked(runtime.cogseedRuntimeController.resumeCogSeedTask).mockImplementationOnce(async (u, id, resume) => {
      await store.updateCogSeedTask(u, id, t => ({ ...t, lastResumeRequestId: resume.requestId, resumeRequestIds: [...t.resumeRequestIds, resume.requestId] }));
      return (await import('../../../../src/main/features/cogseed_backend/lifecycle')).transitionCogSeedTask(u, id, 'queued', { continuationRequestId: resume.requestId, nativeFormMessageId: resume.nativeFormMessageId }, resume.isCurrent);
    });
    expect((await api.send(input)).ok).toBe(false);
    expect(await store.readCogSeedTask(uid, task.taskId)).toMatchObject({ status: 'queued', nativeFormWait: { closedByRequestId: expect.stringMatching(/^req-followup-/) } });
    vi.mocked(events.appendCogSeedTaskEvent).mockRestore();
    await controller.shutdown();
    if (mode === 'deleted') {
      const file = (await import('../../../../src/main/util/project-layout')).conversationLayout(uid, cid).messageFile;
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
        const row = JSON.parse(line); if (row.id === source.id) row.deleted_at = 'synthetic-deletion'; return JSON.stringify(row);
      }).join('\n') + '\n');
    }
    if (mode === 'conflicting-event') await events.appendCogSeedTaskEvent(uid, task.taskId, task.sessionId, 'task.queued', {}, { conversationId: cid, agentId, runId: task.groupChatRunId });
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    if (mode !== 'clean') {
      expect(await store.readCogSeedTask(uid, task.taskId)).toMatchObject({ status: 'queued' });
      expect((await events.readCogSeedTaskEvents(uid, task.taskId)).some(e => e.type === 'task.queued' && e.payload.nativeFormMessageId === source.id)).toBe(false);
      expect((await api._readSubmitClaimStrict(uid, cid, input.submit_request_id!))?.state).not.toBe('accepted');
      expect(inputs).toHaveLength(1); return;
    }
    const replay = await api.send(input);
    expect(replay.ok, replay.error).toBe(true);
    expect((await api._readSubmitClaimStrict(uid, cid, input.submit_request_id!))?.state).toBe('accepted');
    expect(inputs).toHaveLength(1);
  });

  it('finds a form admission beyond the first 200 events without replaying the accepted answer', async () => {
    replies = [xml, xml]; const { api, task } = await initial();
    const source = (await api.readMessages(uid, cid)).find(m => m.form)!;
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    for (let n = 0; n < 505; n++) await events.appendCogSeedTaskEvent(uid, task.taskId, task.sessionId, 'model.delta', { text: 'synthetic' });
    const c = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { note: 'long history' } });
    const input = { userId: uid, cid, text: c.submission!.text, recipient_agent_id: agentId, submit_request_id: c.submission!.submit_request_id };
    api._setSubmitPersistenceHooksForTest({ afterMessageAppend: () => { throw Object.assign(new Error('claim acknowledgment lost'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' }); } });
    try { expect((await api.send(input)).ok).toBe(false); } finally { api._setSubmitPersistenceHooksForTest(null); }
    await controller.waitForTaskTurn(uid, task.taskId);
    const replay = await api.send(input); expect(replay.ok, replay.error).toBe(true);
    expect((await api._readSubmitClaimStrict(uid, cid, input.submit_request_id!))?.state).toBe('accepted');
    const runtime = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const originalResume = vi.mocked(runtime.cogseedRuntimeController.resumeCogSeedTask).mock.calls[0];
    await controller.resumeCogSeedTask(...originalResume);
    expect(inputs).toHaveLength(2);
  });

  it('persists a form-only Runtime result as the original waiting task, source form and blocked Run', async () => {
    const { api, task, sent } = await initial();
    expect(task.status).toBe('waiting_user');
    const messages = await api.readMessages(uid, cid);
    const source = messages.find(m => m.from === agentId && m.form);
    expect(source?.form).toMatchObject({ agent_id: agentId, fields: [{ id: 'note', required: true }] });
    expect(source?.run_id).toBe(sent.msg?.run_id);
    expect(source?.task_learning_deny_refs).toEqual(sent.msg?.task_learning_deny_refs);
    expect(source?.terminal_status).toBe('waiting_input');
    expect((task as any).nativeFormWait).toMatchObject({ messageId: source!.id, formId: source!.form!.form_id });
    const run = await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, source!.run_id!);
    expect(run?.input_snapshot.personal_bot_owner_id).toBeUndefined();
    expect(run?.actors.find(a => a.agent_id === agentId)).toMatchObject({ terminal: 'blocked', reason: 'waiting_user' });
    expect(inputs).toHaveLength(1);
  });
  it('rejects required blank values at the host confirmation owner', async () => {
    const { api } = await initial(); const source = (await api.readMessages(uid, cid)).find(m => m.form)!;
    const result = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { note: '  ' } });
    expect(result.ok).toBe(false);
    expect((await api.readMessages(uid, cid)).find(m => m.id === source.id)?.form?.submitted).toBe(false);
    expect(inputs).toHaveLength(1);
  });
  it('confirms and resumes the exact original task/Run despite a newer task for the same assistant', async () => {
    const { api, store, task } = await initial();
    const source = (await api.readMessages(uid, cid)).find(m => m.form)!;
    const confirmed = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { note: 'Synthetic note' } });
    expect(confirmed.ok, confirmed.error).toBe(true);
    const newer = await store.createCogSeedTask(uid, { requestId: 'req-newer-native-task', task: 'Newer task must not receive old form', sessionId: task.sessionId, conversationId: cid, agentId, executionKind: 'cogseed-native' });
    await store.updateCogSeedTask(uid, newer.task.taskId, t => ({ ...t, status: 'waiting_user' }));
    const answer = confirmed.submission!;
    const sent = await api.send({ userId: uid, cid, text: answer.text, recipient_agent_id: agentId, submit_request_id: answer.submit_request_id });
    expect(sent.ok, sent.error).toBe(true); await controller.waitForTaskTurn(uid, task.taskId);
    expect(sent.msg?.run_id).toBe(task.groupChatRunId);
    expect((await store.readCogSeedTask(uid, task.taskId))?.status).toBe('completed');
    expect((await store.readCogSeedTask(uid, newer.task.taskId))?.status).toBe('waiting_user');
    expect(inputs).toHaveLength(2); expect(inputs[1].runtime_session_id).toBe(task.runtimeSessionId);
    const resumed = await store.readCogSeedTask(uid, task.taskId);
    expect(resumed?.executionId).toBe(task.executionId);
    expect(resumed?.task_learning_deny_refs).toEqual(task.task_learning_deny_refs);
  });
  it('never executes an already queued form request again when its continuation asks a second form', async () => {
    replies = [xml, xml]; const { api, task } = await initial();
    const source = (await api.readMessages(uid, cid)).find(m => m.form)!;
    const c = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { note: 'first' } });
    expect(c.ok, c.error).toBe(true);
    const input = { userId: uid, cid, text: c.submission!.text, recipient_agent_id: agentId, submit_request_id: c.submission!.submit_request_id };
    expect((await api.send(input)).ok).toBe(true); await controller.waitForTaskTurn(uid, task.taskId);
    const replay = await api.send(input); expect(replay.ok, replay.error).toBe(true);
    await controller.waitForTaskTurn(uid, task.taskId);
    expect(inputs).toHaveLength(2);
    const forms = (await api.readMessages(uid, cid)).filter(m => m.form);
    expect(forms).toHaveLength(2); expect(forms[1].form!.form_id).not.toBe(forms[0].form!.form_id);
  });

  it('cold boot replays the stored wait after both waiting event and projection were interrupted, without Runtime', async () => {
    holdProjection = true; const { api, task } = await initial(); await controller.shutdown();
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    const file = paths.cogseedTaskEventsFile(uid,task.taskId);
    fs.writeFileSync(file, fs.readFileSync(file,'utf8').split('\n').filter(Boolean).filter(line=>JSON.parse(line).type!=='task.waiting_user').join('\n')+'\n');
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    const restored = (await api.readMessages(uid,cid)).filter(m=>m.form);
    expect(restored).toHaveLength(1); expect(restored[0].id).toBe((task as any).nativeFormWait.messageId);
    const events = await (await import('../../../../src/main/features/cogseed_backend/event-store')).readCogSeedTaskEvents(uid,task.taskId);
    expect(events.filter(e=>e.type==='task.waiting_user')).toEqual([expect.objectContaining({payload:expect.objectContaining({nativeFormMessageId:restored[0].id})})]);
    expect(inputs).toHaveLength(1);
  });
  it('cold confirmed-unsent read restores pending without creating a preparing claim or model turn', async () => {
    const { api, store, task } = await initial(); const source = (await api.readMessages(uid,cid)).find(m=>m.form)!;
    const c = await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'confirmed before restart'}});
    expect(c.ok,c.error).toBe(true); await controller.shutdown();
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    const refreshed = (await api.readMessages(uid,cid)).find(m=>m.id===source.id)!;
    const projected = await (await import('../../../../src/main/features/group_chat/form-continuation')).projectFormContinuation(uid,cid,refreshed);
    expect(projected.form?.continuation_pending).toBe(true);
    expect(await api._readSubmitClaimStrict(uid,cid,c.submission!.submit_request_id!)).toBeNull();
    expect((await store.readCogSeedTask(uid,task.taskId))?.status).toBe('waiting_user');expect(inputs).toHaveLength(1);
  });
  it('cold queued-but-unacknowledged answer repairs its original claim even after a second wait, without rerun', async () => {
    replies=[xml,xml]; const {api,store,task}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'queued before crash'}});
    const input={userId:uid,cid,text:c.submission!.text,recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id};
    api._setSubmitPersistenceHooksForTest({afterMessageAppend:()=>{throw Object.assign(new Error('simulated queued claim gap'),{code:'TEST_CRASH_AFTER_MESSAGE_APPEND'});}});
    try{expect((await api.send(input)).ok).toBe(false);}finally{api._setSubmitPersistenceHooksForTest(null);}
    await controller.waitForTaskTurn(uid,task.taskId);await controller.shutdown();
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    const replay=await api.send(input);expect(replay.ok,replay.error).toBe(true);
    expect((await api._readSubmitClaimStrict(uid,cid,input.submit_request_id!))?.state).toBe('accepted');
    expect(inputs).toHaveLength(2);expect((await store.readCogSeedTask(uid,task.taskId))?.status).toBe('waiting_user');
  });

  it('rechecks original binding at the confirmation source final rename', async () => {
    const {api}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);
    faults.afterWrite=file=>{if(file.includes(path.basename(layout.messageFile))&&file!==layout.messageFile){
      faults.afterWrite=null;const meta=JSON.parse(fs.readFileSync(layout.metaFile,'utf8'));meta.personal_bot_agent_id='rebound';fs.writeFileSync(layout.metaFile,JSON.stringify(meta));
    }};
    const result=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'must not persist after revoke'}});
    expect(result.ok).toBe(false);
    expect((await api.readMessages(uid,cid)).find(m=>m.id===source.id)?.form?.submitted).toBe(false);
    expect(inputs).toHaveLength(1);
  });

  it.each(['spoof','malformed'] as const)('does not mint a submit owner for %s model markup', async kind => {
    replies=[kind==='spoof'?xml.replace('{"fields":','{"agent_id":"another-agent","fields":'):'<agent-input-form>\nnot json\n</agent-input-form>'];
    const {api,task}=await initial();expect((task as any).nativeFormWait).toBeUndefined();
    expect((await api.readMessages(uid,cid)).some(m=>m.form)).toBe(false);expect(inputs).toHaveLength(1);
  });
  it.each(['binding','stopped','removed','deleted','scope','cancelled'] as const)('rejects %s original-owner change before confirming or resuming',async change=>{
    const {api,store,task}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'owner guards'}});expect(c.ok,c.error).toBe(true);
    const chats=await import('../../../../src/main/features/chats');
    if(change==='cancelled')await controller.cancelCogSeedTask(uid,task.taskId);
    if(change==='binding')await chats.updateConversation(uid,cid,{personal_bot_agent_id:'different-owner'});
    if(change==='scope'){
      const space=await (await import('../../../../src/main/features/spaces')).createSpace(uid,{name:'Restricted',extra_agents:['different-owner']});
      if(!space.ok)throw new Error('space fixture');await chats.updateConversation(uid,cid,{space_id:space.space.space_id});
    }
    if(change==='stopped'||change==='removed')await (await import('../../../../src/main/features/group_chat/run_store')).recordRunActorTerminal(uid,cid,task.groupChatRunId!,agentId,{terminal:change});
    if(change==='deleted'){
      const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);
      const rows=fs.readFileSync(layout.messageFile,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));rows.find(m=>m.id===source.id).deleted_at=new Date().toISOString();fs.writeFileSync(layout.messageFile,rows.map(m=>JSON.stringify(m)).join('\n')+'\n');
    }
    const result=await api.send({userId:uid,cid,text:c.submission!.text,recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id});
    expect(result.ok).toBe(false);expect(inputs).toHaveLength(1);expect((await store.readCogSeedTask(uid,task.taskId))?.status).toBe(change==='cancelled'?'cancelled':'waiting_user');
  });
  it('rejects pasted unconfirmed values and conflicting confirmed values without a new Run',async()=>{
    const {api,task}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const text=(await import('../../../../src/main/features/group_chat/router')).encodeSubmission(source.form!,{note:'forged'});
    expect((await api.send({userId:uid,cid,text,recipient_agent_id:agentId})).ok).toBe(false);
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'real'}});
    expect(c.ok).toBe(true);
    expect((await api.send({userId:uid,cid,text:c.submission!.text.replace('real','forged'),recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id})).ok).toBe(false);
    expect(await (await import('../../../../src/main/features/group_chat/run_store')).listRunIds(uid,cid)).toEqual([task.groupChatRunId]);expect(inputs).toHaveLength(1);
  });
  it('rejects a durable wait with a forged deterministic message identity on strict task read',async()=>{
    const {store,task}=await initial();const file=(await import('../../../../src/main/features/cogseed_backend/paths')).cogseedTaskFile(uid,task.taskId);
    const row=JSON.parse(fs.readFileSync(file,'utf8'));row.nativeFormWait.messageId='native-form-forged';fs.writeFileSync(file,JSON.stringify(row));
    try{await expect(store.readCogSeedTask(uid,task.taskId)).rejects.toThrow('malformed direct native form wait');expect(inputs).toHaveLength(1);}finally{fs.writeFileSync(file,JSON.stringify(task));}
  });
  it('keeps the form protocol outside the clipped first Agent context',async()=>{
    const builder=await import('../../../../src/main/features/cogseed_backend/agent-execution-context');
    const context=await builder.resolveCogSeedAgentExecutionContext(uid,agentId,cid);context.workflow='x'.repeat(30_000);
    const items=builder.buildCogSeedAgentRuntimeContext(context);
    expect(items[0].content.length).toBeLessThanOrEqual(24_001);
    const protocol = items.find(i=>i.label==='Native input form protocol')!;
    expect(protocol.content).toContain('<agent-input-submission');
    // The complete draft and missing-required-input branches must survive a long workflow together.
    expect(protocol.content).toContain('## Ordinary reply structure');
    expect(protocol.content).toContain('A supplied total is sufficient');
    expect(protocol.content).toContain('ask only for that missing value');
    // The actual runtime example must leave unknown amounts unanswered.
    const parsed = (await import('../../../../src/main/features/group_chat/router')).extractFormFromFinal(protocol.content, agentId);
    expect(parsed.form?.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({type:'number', default:''}),
      expect.objectContaining({type:'boolean', default:false}),
    ]));
    expect(items[0]).toBe(protocol);
    await initial();expect(inputs[0].context.some((i:any)=>i.content?.includes('<agent-input-form>'))).toBe(true);
  });

  it('rechecks the original owner at queued final rename, leaving an unaccepted reservation resumable',async()=>{
    const {api,store,task}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'queue guard'}});
    const paths=await import('../../../../src/main/features/cogseed_backend/paths'),layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);
    const meta=fs.readFileSync(layout.metaFile,'utf8');
    faults.afterWrite=file=>{if(file.includes(task.taskId)&&file!==paths.cogseedTaskFile(uid,task.taskId)){
      let row:any;try{row=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return;}if(row.status!=='queued')return;
      faults.afterWrite=null;fs.writeFileSync(layout.metaFile,JSON.stringify({...JSON.parse(meta),personal_bot_agent_id:'different-owner'}));
    }};
    const input={userId:uid,cid,text:c.submission!.text,recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id};
    expect((await api.send(input)).ok).toBe(false);expect(inputs).toHaveLength(1);
    expect((await store.readCogSeedTask(uid,task.taskId))?.nativeFormWait?.closedByRequestId).toBeUndefined();
    const events=await (await import('../../../../src/main/features/cogseed_backend/event-store')).readCogSeedTaskEvents(uid,task.taskId);
    expect(events.some(e=>e.type==='task.queued'&&e.payload.nativeFormMessageId===source.id)).toBe(false);
    fs.writeFileSync(layout.metaFile,meta);
    const retry=await api.send(input);expect(retry.ok,retry.error).toBe(true);await controller.waitForTaskTurn(uid,task.taskId);expect(inputs).toHaveLength(2);
  });
  it('cold replays a second wait when its started and waiting projections were both lost',async()=>{
    replies=[xml,xml];const {api,task}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'second wait'}});
    holdProjection=true;
    const sent=await api.send({userId:uid,cid,text:c.submission!.text,recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id});expect(sent.ok,sent.error).toBe(true);
    await controller.waitForTaskTurn(uid,task.taskId);await controller.shutdown();
    await (await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
    const forms=(await api.readMessages(uid,cid)).filter(m=>m.form);expect(forms).toHaveLength(2);
    expect(forms[1].id).not.toBe(source.id);expect(inputs).toHaveLength(2);
  });
  it('preserves unresolved learning metadata through direct wait projection and the same-task resume',async()=>{
    holdProjection=true;const {api,store,task}=await initial();
    await store.updateCogSeedTask(uid,task.taskId,t=>({...t,task_learning_unresolved:true}));
    await (await import('../../../../src/main/features/cogseed_backend/direct-native-form')).recoverDirectNativeFormWaits(uid,cid);
    const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;expect(source.task_learning_unresolved).toBe(true);
    const c=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{note:'unresolved retained'}});expect(c.ok,c.error).toBe(true);
    holdProjection=false;const sent=await api.send({userId:uid,cid,text:c.submission!.text,recipient_agent_id:agentId,submit_request_id:c.submission!.submit_request_id});expect(sent.ok,sent.error).toBe(true);
    await controller.waitForTaskTurn(uid,task.taskId);
    expect((await store.readCogSeedTask(uid,task.taskId))?.task_learning_unresolved).toBe(true);
    expect((await api.readMessages(uid,cid)).find(m=>m.from===agentId&&!m.form)?.task_learning_unresolved).toBe(true);expect(inputs).toHaveLength(2);
  });

  it.each(['option','number','boolean','unknown'] as const)('rejects invalid %s values through real confirmation',async kind=>{
    replies=['<agent-input-form>\n'+JSON.stringify({fields:[{id:'choice',label:'Choice',type:'select',required:true,options:[{value:'one',label:'One'}]},
      {id:'count',label:'Count',type:'number',required:true,default:1,min:0,max:3},{id:'flag',label:'Flag',type:'boolean',default:false}]})+'\n</agent-input-form>'];
    const {api}=await initial();const source=(await api.readMessages(uid,cid)).find(m=>m.form)!;
    const values:Record<string,unknown>={choice:'one',count:1,flag:false};
    if(kind==='option')values.choice='unlisted';if(kind==='number')values.count=4;if(kind==='boolean')values.flag='true';if(kind==='unknown')values.extra='not a field';
    const result=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values});expect(result.ok).toBe(false);expect(inputs).toHaveLength(1);
  });

});
