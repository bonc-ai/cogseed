/** A2 actual stores and native controller. Only Runtime transport is inert. */
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import fsp from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const model=vi.hoisted(()=>({calls:[] as string[],hold:null as null|Promise<void>,release:null as null|(()=>void),waiting:false,controllers:[] as Array<{shutdown():Promise<void>}>}));
vi.mock('../../../src/main/logger',()=>({createLogger:()=>({debug(){},info(){},warn(){},error(){}})}));
vi.mock('../../../src/main/model/client',()=>({
 async *streamChatWithModel(opts:any){
  model.calls.push(opts.sessionId);
  if(model.hold)await model.hold;
  const text = model.waiting && model.calls.length === 1
   ? '<agent-input-form>\n{"fields":[{"id":"answer","label":"Confirm","type":"text","required":true}]}\n</agent-input-form>'
   : 'A2 synthetic original result.';
  yield {type:'final',text};
  yield {type:'done'};
 },
 async chatWithModel(){throw new Error('no business/title model allowed');},
 abortActiveSessionsForConversation:()=>0,hasActiveSession:()=>false,
}));
const UID='a2-fixture',AGENT='a2-owner';let root:string,previous:string|undefined;
beforeEach(async()=>{vi.resetModules();model.calls=[];model.hold=null;model.release=null;model.waiting=false;model.controllers=[];root=fs.mkdtempSync(path.join(os.tmpdir(),'a2-routine-'));previous=process.env.COGSEED_WORKSPACE_ROOT;process.env.COGSEED_WORKSPACE_ROOT=root;(await import('../../../src/main/features/users')).activateUser(UID);// Actual native ownership/lifecycle remains real. Only the Runtime transport is inert.
vi.doMock('../../../src/main/features/cogseed_backend/runtime-controller',async importOriginal=>{
 const actual=await importOriginal<typeof import('../../../src/main/features/cogseed_backend/runtime-controller')>();
 const runtime:import('../../../src/main/features/cogseed_runtime').CogSeedAgentRuntimeFacade={
  async *run(_uid,input){if(!input.request_id||!input.runtime_session_id)throw new Error('inert Runtime requires actual controller identity');model.calls.push(input.request_id);if(model.hold)await model.hold;yield {type:'result',request_id:input.request_id,runtime_session_id:input.runtime_session_id,status:'completed',text:model.waiting?'Please confirm.\n<agent-result status="waiting_input" />':'A2 inert native result.'};},async shutdown(){model.release?.();},
 };
 const controller=actual.createCogSeedRuntimeController({runtime,runtimeHealthWatchdog:false});model.controllers.push(controller);
 return {...actual,cogseedRuntimeController:controller};
});
const paths=await import('../../../src/main/paths');fs.mkdirSync(paths.agentDir(UID,AGENT),{recursive:true});fs.writeFileSync(paths.agentDefinitionFile(UID,AGENT),JSON.stringify({agent_id:AGENT,name:'A2 owner',workflow:'Return bounded synthetic text.',created_at:'t',updated_at:'t'}));});
afterEach(async()=>{model.release?.();await Promise.allSettled(model.controllers.map(c=>c.shutdown()));vi.doUnmock('../../../src/main/features/cogseed_backend/runtime-controller');const bus=await import('../../../src/main/features/group_chat/bus');const chats=await import('../../../src/main/features/chats');for(const c of await chats.listConversations(UID))await bus.dropConv(UID,c.conversation_id);if(process.env.COGSEED_A2_EVIDENCE){const dest=path.join(process.env.COGSEED_A2_EVIDENCE,String(expect.getState().currentTestName).replace(/[^a-z0-9]+/gi,'-').slice(-160));fs.mkdirSync(dest,{recursive:true});fs.cpSync(path.join(root,UID),path.join(dest,'user'),{recursive:true});fs.writeFileSync(path.join(dest,'model-calls.json'),JSON.stringify(model.calls));}if(previous===undefined)delete process.env.COGSEED_WORKSPACE_ROOT;else process.env.COGSEED_WORKSPACE_ROOT=previous;vi.restoreAllMocks();fs.rmSync(root,{recursive:true,force:true});});
async function idle(cid:string){const bus=await import('../../../src/main/features/group_chat/bus');const until=Date.now()+10000;while(Date.now()<until){if(bus.isQuiescent(UID,cid)){const rows=await (await import('../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(UID);if(!rows.some(t=>t.conversationId===cid&&['created','queued','running'].includes(t.status)))return;}await new Promise(r=>setTimeout(r,10));}throw new Error('A2 runtime did not quiesce');}
async function prepared(){
 const auto=await import('../../../src/main/features/auto_tasks'),dispatch=await import('../../../src/main/features/personal_bot_routine_dispatch'),ledger=await import('../../../src/main/features/personal_bot_routine_runs');
 const created=await auto.createTask(UID,{enabled:false,title:'A2 exact title',content:'first then second',recipient:{kind:'agent',id:AGENT,name:'A2 owner'},message_parts:[{type:'text',text:'first '},{type:'use',kind:'skill',id:'synthetic-skill',name:'Synthetic skill'},{type:'text',text:' second'}],schedule:{type:'one_time',at:new Date(Date.now()-60000).toISOString()},personal_bot:{agentId:AGENT,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone},attachments:['a2.txt']});
 if(!created.ok)throw new Error(created.error);const task=created.task,location=(await import('../../../src/main/util/project-layout')).globalAutoTaskLocation(UID,task.id);fs.mkdirSync(location.attachmentsDir,{recursive:true});fs.writeFileSync(path.join(location.attachmentsDir,'a2.txt'),'synthetic attachment');
 const persisted={...task,personal_bot:{...task.personal_bot!,control:{generation:1,configFingerprint:dispatch.personalBotRoutineConfigFingerprint(task)}}};fs.writeFileSync(location.configFile,JSON.stringify(persisted));
 const trigger={kind:'trial' as const,requestId:'req-a2-trial'},runKey=ledger.routineTriggerKey(trigger);const reserved=await ledger.reserveRoutineRunV2(UID,{schemaVersion:2,routineId:task.id,trigger,runKey,generation:1,configFingerprint:persisted.personal_bot.control.configFingerprint,source:'manual_trial',phase:'reserved',recordedAt:new Date().toISOString()});if(!reserved.ok)throw new Error(reserved.reason);
 const row=async()=> (await ledger.readRoutineRunV2(UID,task.id,runKey))!;
 return {auto,dispatch,ledger,task,location,reserved:reserved.run,runKey,row};
}
async function accepted(f:Awaited<ReturnType<typeof prepared>>){await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);return f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);}

describe('A2 personal routine dispatch',()=>{
 it('keeps live submission intact across list refresh, reconciliation and duplicate dispatch', async () => {
  const f = await prepared();
  const facade = await import('../../../src/main/features/group_chat');
  const original = facade.send;
  const submit = () => f.dispatch.dispatchPersonalBotRoutineRun(UID, f.task.id, f.runKey);
  const phases: string[] = [];
  const send = vi.spyOn(facade, 'send').mockImplementationOnce(async input => {
   await f.auto.listTasksForDisplay(UID, { agentId: AGENT });
   phases.push((await f.row()).phase);
   await f.auto.reconcilePersonalBotRoutineRuns(UID, f.task.id);
   phases.push((await f.row()).phase);
   await submit();
   phases.push((await f.row()).phase);
   return original(input);
  });
  const result = await submit();
  await idle(f.reserved.intendedConversationId);
  expect(phases).toEqual(['submitting', 'submitting', 'submitting']);
  expect(result).toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledTimes(1);
  expect(model.calls).toHaveLength(1);
  expect(await f.dispatch.reconcilePersonalBotRoutineRun(UID, f.task.id, f.runKey))
   .toMatchObject({ rootTaskId: expect.any(String), phase: 'completed' });
 });
 it('creates the reserved assistant/auto-origin CID, sends once implicitly and binds only the exact accepted root',async()=>{
  const f=await prepared(),chats=await import('../../../src/main/features/chats'),facade=await import('../../../src/main/features/group_chat'),tasks=await import('../../../src/main/features/cogseed_backend/task-store');
  const create=vi.spyOn(chats,'createConversation'),send=vi.spyOn(facade,'send');const receipt=await accepted(f);
  expect(create).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0][0]).toMatchObject({cid:f.reserved.intendedConversationId,submit_request_id:f.reserved.submitRequestId});expect(send.mock.calls[0][0].recipient_agent_id).toBeUndefined();
  const conv=await chats.getConversation(UID,f.reserved.intendedConversationId);expect(conv).toMatchObject({personal_bot_agent_id:AGENT,origin_auto_task_id:f.task.id,personal_bot_default_scope:true,title:'A2 exact title'});expect(conv?.permission_mode).not.toBe('full');
  const claim=await facade._readSubmitClaimStrict(UID,conv!.conversation_id,f.reserved.submitRequestId);expect(claim?.state).toBe('accepted');expect(receipt.acceptedRunId).toBe(claim!.run_id);expect(receipt.acceptedMessageId).toBe(claim!.message_id);expect(receipt.rootRequestId).toBe('req-followup-'+claim!.message_id);
  const exact=await tasks.readCogSeedTaskByRequestId(UID,receipt.rootRequestId!);expect(exact).toMatchObject({taskId:receipt.rootTaskId,ownerId:UID,conversationId:conv!.conversation_id,groupChatRunId:claim!.run_id,groupChatSourceMessageId:claim!.message_id});expect(exact?.parentTaskId).toBeUndefined();
  const projected=await (await import('../../../src/main/features/personal_bot')).projectRoutineReceipt(UID,receipt);
  expect(projected.executionStartedAt).toBeTruthy();
  expect(projected.executionStartedAt).toEqual(exact!.executionStartedAt);
  const messages=await chats.getMessages(UID,conv!.conversation_id);expect(messages.find(m=>m.id===claim!.message_id)).toMatchObject({attachments:['a2.txt']});expect(messages.find(m=>m.id===claim!.message_id)?.text).toContain('first');expect(messages.find(m=>m.id===claim!.message_id)?.text?.indexOf('Synthetic skill')).toBeLessThan(messages.find(m=>m.id===claim!.message_id)?.text?.lastIndexOf('second')!);
  const before=model.calls.length;await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(send).toHaveBeenCalledTimes(1);expect(create).toHaveBeenCalledTimes(1);expect(model.calls).toHaveLength(before);
  send.mockRestore();await facade.send({userId:UID,cid:conv!.conversation_id,text:'A2 separate normal request',submit_request_id:'req-a2-other'});await idle(conv!.conversation_id);
  expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBe(exact!.taskId);expect((await tasks.listCogSeedTasks(UID)).filter(t=>t.conversationId===conv!.conversation_id).length).toBeGreaterThan(1);
 });
 it.each(['assistant','origin','deleted'])('does not relabel/revive a colliding intended CID: %s',async collision=>{
  const f=await prepared(),chats=await import('../../../src/main/features/chats');await chats.createConversation(UID,{conversationId:f.reserved.intendedConversationId,personalBotAgentId:collision==='assistant'?'another-owner':AGENT,originAutoTaskId:collision==='origin'?'another-routine':f.task.id});if(collision==='deleted')await chats.deleteConversation(UID,f.reserved.intendedConversationId);
  const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');const result=await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(result.ok).toBe(false);expect(send).not.toHaveBeenCalled();expect(model.calls).toEqual([]);expect((await f.row()).intendedConversationId).toBe(f.reserved.intendedConversationId);
 });
 it('refuses legacy/unadopted or mismatched persisted control instead of trusting caller flags',async()=>{
  const f=await prepared(),config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));delete config.personal_bot.control;fs.writeFileSync(f.location.configFile,JSON.stringify(config));
  expect(await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey)).toMatchObject({ok:false});expect(await (await import('../../../src/main/features/chats')).getConversation(UID,f.reserved.intendedConversationId)).toBeNull();expect(model.calls).toEqual([]);
 });
 it.each(['creating-before-effect','create-after-effect','bound-before-submit','submitting-before-send','send-after-effect','accepted-before-receipt'])('uncertainty at %s only reads the original identity and never creates/sends again',async window=>{
  const f=await prepared(),chats=await import('../../../src/main/features/chats'),facade=await import('../../../src/main/features/group_chat');const createOriginal=chats.createConversation,sendOriginal=facade.send,transition=f.ledger.transitionRoutineRunV2;let injected=false;
  const create=vi.spyOn(chats,'createConversation').mockImplementation(async(...args)=>{const value=await createOriginal(...args);if(window==='create-after-effect'&&!injected){injected=true;throw new Error('A2 actual creation acknowledgment lost');}return value;});
  const send=vi.spyOn(facade,'send').mockImplementation(async input=>{const value=await sendOriginal(input);if(window==='send-after-effect'&&!injected){injected=true;throw new Error('A2 actual send acknowledgment lost');}return value;});
  const cas=vi.spyOn(f.ledger,'transitionRoutineRunV2').mockImplementation(async(...args)=>{
   const phase=args[4].phase;if(window==='accepted-before-receipt'&&['dispatched','completed','failed','cancelled'].includes(phase||'')&&!injected){injected=true;throw new Error('A2 receipt write unavailable');}
   const value=await transition(...args);if(!injected&&(window==='creating-before-effect'&&phase==='creating_conversation'||window==='bound-before-submit'&&phase==='conversation_bound'||window==='submitting-before-send'&&phase==='submitting')){injected=true;throw new Error('A2 after actual stage persistence');}return value;
  });
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);if(window==='accepted-before-receipt'&&!injected){await idle(f.reserved.intendedConversationId);await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey).catch(()=>{});}expect(injected).toBe(true);cas.mockRestore();const creates=create.mock.calls.length,sends=send.mock.calls.length;await idle(f.reserved.intendedConversationId);
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey).catch(()=>{});expect(create).toHaveBeenCalledTimes(creates);expect(send).toHaveBeenCalledTimes(sends);expect((await f.row()).intendedConversationId).toBe(f.reserved.intendedConversationId);expect((await f.row()).submitRequestId).toBe(f.reserved.submitRequestId);
 });
 it('only reads uncertain claims with exact native queued proof, never recovers or resends',async()=>{
  const f=await prepared(),facade=await import('../../../src/main/features/group_chat'),original=facade.send;
  const send=vi.spyOn(facade,'send').mockImplementation(async input=>{await original(input);throw new Error('lose accepted reply');});
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  const originalInput=send.mock.calls[0][0],claimFile=path.join(root,UID,'cloud/chats',f.reserved.intendedConversationId,'submit-claims',f.reserved.submitRequestId+'.json');
  const claimBytes=fs.readFileSync(claimFile),claim=JSON.parse(claimBytes.toString()),tasks=await import('../../../src/main/features/cogseed_backend/task-store');
  fs.writeFileSync(claimFile,'{bad');expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();fs.writeFileSync(claimFile,claimBytes);
  const lookup=vi.spyOn(tasks,'readCogSeedTaskByRequestIdStrict').mockResolvedValue(null);expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();lookup.mockImplementation(async()=>{throw new Error('lookup failed');});expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();lookup.mockRestore();
  const task=await tasks.readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+claim.message_id),paths=await import('../../../src/main/features/cogseed_backend/paths');
  const nativeClaimFile=paths.cogseedRequestClaimFile(UID,task!.requestId),nativeClaimBytes=fs.readFileSync(nativeClaimFile);
  fs.unlinkSync(nativeClaimFile);expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();expect(fs.existsSync(nativeClaimFile)).toBe(false);fs.writeFileSync(nativeClaimFile,nativeClaimBytes);
  const eventFile=paths.cogseedTaskEventsFile(UID,task!.taskId),events=fs.readFileSync(eventFile);fs.writeFileSync(eventFile,events.toString().split('\n').filter(l=>l&&!l.includes('task.queued')).join('\n')+'\n');
  expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();fs.writeFileSync(eventFile,events);
  const before=model.calls.length;send.mockRestore();
  for(const state of ['preparing','message_persisted','accepted']){
   fs.writeFileSync(claimFile,JSON.stringify({...claim,state}));
   const receipt=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(receipt.rootTaskId).toBe(task!.taskId);
   expect(await facade.send({...originalInput,isCurrent:()=>true})).toMatchObject({ok:state==='accepted'});
   expect((await facade._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId))?.state).toBe(state);expect(model.calls).toHaveLength(before);
  }
 });
 it('rejects wrong actual root/account/source/parent and conversation owner/origin even under the same CID',async()=>{
  const f=await prepared(),facade=await import('../../../src/main/features/group_chat'),original=facade.send;vi.spyOn(facade,'send').mockImplementation(async input=>{await original(input);throw new Error('lose reply');});await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  const claim=await facade._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId),store=await import('../../../src/main/features/cogseed_backend/task-store');const rootTask=await store.readCogSeedTaskByRequestId(UID,'req-followup-'+claim!.message_id);expect(rootTask).toBeTruthy();const paths=await import('../../../src/main/features/cogseed_backend/paths'),file=paths.cogseedTaskFile(UID,rootTask!.taskId),prior=fs.readFileSync(file);
  for(const patch of [{ownerId:'different-user'},{agentId:'wrong-agent'},{groupChatSourceMessageId:'wrong-message'},{parentTaskId:'cogseed-task-wrong-parent'}]){fs.writeFileSync(file,JSON.stringify({...rootTask,...patch}));await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey).catch(()=>{});expect((await f.row()).rootTaskId).toBeUndefined();fs.writeFileSync(file,prior);}
  const chats=await import('../../../src/main/features/chats');await chats.updateConversation(UID,f.reserved.intendedConversationId,{origin_auto_task_id:'other-routine'});await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey).catch(()=>{});expect((await f.row()).rootTaskId).toBeUndefined();
 });
 it('keeps an exact cancelled root terminal when a later lookup is unknown',async()=>{
  const f=await prepared();model.hold=new Promise<void>(r=>model.release=r);await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);for(let i=0;i<300&&!model.calls.length;i++)await new Promise(r=>setTimeout(r,10));expect(model.calls.length).toBeGreaterThan(0);const linked=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(linked.phase).toBe('dispatched');expect(linked.rootTaskId).toBeTruthy();
  await (await import('../../../src/main/features/cogseed_backend/lifecycle')).transitionCogSeedTask(UID,linked.rootTaskId!,'cancelled',{source:'A2 actual cancellation'});expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).phase).toBe('cancelled');
  vi.spyOn(await import('../../../src/main/features/cogseed_backend/task-store'),'readCogSeedTaskByRequestIdStrict').mockImplementation(async()=>{throw new Error('late unknown');});expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).phase).toBe('cancelled');model.release?.();
 });
});


describe('A2 native amendment',()=>{
 it('persists first source and the actual native root from real controller/inert Runtime',async()=>{
  const f=await prepared();await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  const facade=await import('../../../src/main/features/group_chat'),claim=await facade._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId);
  const store=await import('../../../src/main/features/cogseed_backend/task-store'),task=await store.readCogSeedTaskByRequestId(UID,'req-followup-'+claim!.message_id);
  expect(model.calls).toHaveLength(1);expect(task).toMatchObject({status:'completed',executionKind:'cogseed-native',groupChatSourceMessageId:claim!.message_id});
  const receipt=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(receipt).toMatchObject({acceptedMessageId:claim!.message_id,rootTaskId:task!.taskId,rootRequestId:task!.requestId,phase:'completed'});
 });
 it.each(['created','queued'])('revokes at real %s temp write before rename; no Runtime call',async status=>{
  const f=await prepared(),write=fsp.writeFile;let reached=false;
  const spy=vi.spyOn(fsp,'writeFile').mockImplementation(async(...args)=>{
   const result=await write(...args);let row;try{row=JSON.parse(String(args[1]));}catch{return result;}
   if(!reached&&String(args[0]).replace(/\\/g,'/').includes('/cogseed/tasks/')&&row.status===status){reached=true;const config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));config.personal_bot.control.generation++;fs.writeFileSync(f.location.configFile,JSON.stringify(config));}
   return result;
  });
  syncBuiltinESMExports();
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);spy.mockRestore();syncBuiltinESMExports();await new Promise<void>(r=>setImmediate(r));
  expect(reached).toBe(true);expect(model.calls).toHaveLength(0);
 });
 it('keeps accepted work and history readable after config disable, generation edit and deletion',async()=>{
  const f=await prepared();model.hold=new Promise<void>(r=>model.release=r);await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);
  const linked=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(linked.rootTaskId).toBeTruthy();expect(linked.phase).toBe('dispatched');
  const config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));config.enabled=false;config.personal_bot.control.generation++;fs.writeFileSync(f.location.configFile,JSON.stringify(config));
  expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBe(linked.rootTaskId);fs.unlinkSync(f.location.configFile);
  model.release?.();await idle(f.reserved.intendedConversationId);
  expect(await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).toMatchObject({rootTaskId:linked.rootTaskId,phase:'completed'});expect(model.calls).toHaveLength(1);
 });
 it('preserves original receipt/source after waiting resumes the same task under a new Run',async()=>{
  const f=await prepared();model.waiting=true;const original=await accepted(f);expect(original.executionStatus).toBe('waiting_user');
  model.waiting=false;const facade=await import('../../../src/main/features/group_chat');const sent=await facade.send({userId:UID,cid:f.reserved.intendedConversationId,text:'A2 answer once',submit_request_id:'req-a2-native-answer'});expect(sent.ok).toBe(true);await idle(f.reserved.intendedConversationId);
  const task=await (await import('../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(UID,original.rootTaskId!);
  expect(task?.groupChatRunId).not.toBe(original.acceptedRunId);expect(task?.groupChatSourceMessageId).toBe(original.acceptedMessageId);
  const receipt=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(receipt).toMatchObject({rootTaskId:original.rootTaskId,acceptedRunId:original.acceptedRunId,acceptedMessageId:original.acceptedMessageId,phase:'completed'});expect(model.calls).toHaveLength(2);
 });
 it('does not treat concurrent receipt revision progress as admission revocation',async()=>{
  const f=await prepared(),write=fsp.writeFile;let reached=false;
  const spy=vi.spyOn(fsp,'writeFile').mockImplementation(async(...args)=>{
   const result=await write(...args);let row;try{row=JSON.parse(String(args[1]));}catch{return result;}
   if(!reached&&String(args[0]).replace(/\\/g,'/').includes('/cogseed/tasks/')&&row.status==='created'){
    reached=true;const current=await f.row();await f.ledger.transitionRoutineRunV2(UID,f.task.id,f.runKey,current.revision,{phase:'awaiting_reconciliation'});
   }return result;
  });syncBuiltinESMExports();
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);spy.mockRestore();syncBuiltinESMExports();await idle(f.reserved.intendedConversationId);
  expect(reached).toBe(true);expect(model.calls).toHaveLength(1);expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeTruthy();
 });

 it('lets only the reserved CAS winner advance effects under simultaneous dispatch',async()=>{
  const f=await prepared(),create=vi.spyOn(await import('../../../src/main/features/chats'),'createConversation'),send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
  await Promise.all([f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey),f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey)]);
  await idle(f.reserved.intendedConversationId);expect(create).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);expect(model.calls).toHaveLength(1);
 });
 it('recognizes actual queued acceptance after facade crash without acknowledging or replaying the preparing submit',async()=>{
  const f=await prepared(),facade=await import('../../../src/main/features/group_chat'),send=vi.spyOn(facade,'send');
  facade._setSubmitPersistenceHooksForTest({afterMessageAppend:async()=>{throw Object.assign(new Error('actual post-enqueue crash'),{code:'TEST_CRASH_AFTER_MESSAGE_APPEND'});}});
  try{await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);}finally{facade._setSubmitPersistenceHooksForTest(null);}
  await idle(f.reserved.intendedConversationId);const cid=f.reserved.intendedConversationId,claim=await facade._readSubmitClaimStrict(UID,cid,f.reserved.submitRequestId);expect(claim?.state).toBe('preparing');
  const receipt=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(receipt).toMatchObject({phase:'completed',acceptedMessageId:claim!.message_id});
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(send).toHaveBeenCalledTimes(1);expect(model.calls).toHaveLength(1);expect((await facade._readSubmitClaimStrict(UID,cid,f.reserved.submitRequestId))?.state).toBe('preparing');
 });

 it('native proof rejects changed claim fingerprint and earliest queued source without repairing either',async()=>{
  const f=await prepared(),facade=await import('../../../src/main/features/group_chat'),send=facade.send;
  vi.spyOn(facade,'send').mockImplementation(async input=>{await send(input);throw new Error('retain receipt gap');});
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  const claim=await facade._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId),store=await import('../../../src/main/features/cogseed_backend/task-store');
  const task=await store.readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+claim!.message_id),paths=await import('../../../src/main/features/cogseed_backend/paths');
  const claimFile=paths.cogseedRequestClaimFile(UID,task!.requestId),before=fs.readFileSync(claimFile),raw=JSON.parse(before.toString());
  const bad=JSON.stringify({...raw,requestFingerprint:'0'.repeat(64)});fs.writeFileSync(claimFile,bad);
  expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();expect(fs.readFileSync(claimFile,'utf8')).toBe(bad);fs.writeFileSync(claimFile,before);
  const eventFile=paths.cogseedTaskEventsFile(UID,task!.taskId),events=fs.readFileSync(eventFile);let changed=false;
  const altered=events.toString().split('\n').filter(Boolean).map(l=>{const e=JSON.parse(l);if(!changed&&e.type==='task.queued'){changed=true;e.runId='run-wrong-first';}return JSON.stringify(e);}).join('\n')+'\n';
  fs.writeFileSync(eventFile,altered);expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBeUndefined();expect(fs.readFileSync(eventFile,'utf8')).toBe(altered);fs.writeFileSync(eventFile,events);
  expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rootTaskId).toBe(task!.taskId);expect(model.calls).toHaveLength(1);
 });
 it('checks receipt readable scope even after terminal settlement',async()=>{
  const f=await prepared(),receipt=await accepted(f);expect(receipt.phase).toBe('completed');
  await (await import('../../../src/main/features/chats')).updateConversation(UID,f.reserved.intendedConversationId,{origin_auto_task_id:'other-routine'});
  await expect(f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rejects.toThrow();expect((await f.row()).phase).toBe('completed');expect(model.calls).toHaveLength(1);
 });
 it('rejects a known terminal receipt when its original scope changes during root lookup',async()=>{
  const f=await prepared(),receipt=await accepted(f);
  expect(receipt.phase).toBe('completed');
  const chats=await import('../../../src/main/features/chats');
  const store=await import('../../../src/main/features/cogseed_backend/task-store');
  const ledgerFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID);
  const before=fs.readFileSync(ledgerFile);
  const readRoot=store.readCogSeedTaskByRequestIdStrict;
  const lookup=vi.spyOn(store,'readCogSeedTaskByRequestIdStrict').mockImplementationOnce(async (...args)=>{
   const root=await readRoot(...args);
   await chats.updateConversation(UID,f.reserved.intendedConversationId,{origin_auto_task_id:'different-routine'});
   return root;
  });

  await expect(f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rejects.toThrow('routine_original_conversation_conflict');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(ledgerFile)).toEqual(before);
  expect(model.calls).toHaveLength(1);
 });

});

it('A2 native amendment rejects invalid explicit space instead of dropping its scope',async()=>{
 const auto=await import('../../../src/main/features/auto_tasks');
 const result=await auto.createTask(UID,{enabled:false,content:'bounded scope',recipient:{kind:'agent',id:AGENT,name:'A2 owner'},schedule:{type:'one_time',at:new Date().toISOString()},personal_bot:{agentId:AGENT,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,space_id:'../invalid-space'}});
 expect(result).toMatchObject({ok:false,error:'invalid_personal_bot'});expect(await auto.listTasks(UID)).toEqual([]);expect(model.calls).toEqual([]);
});

/** SPEC regressions: prior tasks are produced by real canonical sends/controller
 * or the owning group task bridge linked to the actual accepted source. */
describe('A2 SPEC revision',()=>{
 async function priorNative(cid:string,state:'waiting_user'|'recoverable'|'completed'){
  model.waiting=state!=='completed';
  // The first-time personal facade now chooses collaboration; seed the direct-native
  // prior through its original run/state/bus owner to test native lineage rejection.
  const run=await (await import('../../../src/main/features/group_chat/run_store')).createRun({
   uid:UID,cid,submittedText:'Unrelated original user task.',memberAgentIds:[AGENT],mentionAgentIds:[AGENT],
  });
  expect(run).toBeTruthy();
  const groupState=await import('../../../src/main/features/group_chat/state');
  await groupState.ensureAgentMember(UID,cid,AGENT,AGENT);
  await groupState.setActiveRecipient(UID,cid,AGENT);
  const msg=await (await import('../../../src/main/features/group_chat/bus')).enqueue({
   uid:UID,cid,fromActorId:'user',text:'Unrelated original user task.',runId:run!.run_id,
  });
  await idle(cid);
  const store=await import('../../../src/main/features/cogseed_backend/task-store');
  let task=await store.readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+msg.id);expect(task).toBeTruthy();
  await (await import('../../../src/main/features/cogseed_backend/runtime-controller')).cogseedRuntimeController.waitForTaskTurn(UID,task!.taskId);
  task=await store.readCogSeedTask(UID,task!.taskId);
  if(state==='recoverable')task=await (await import('../../../src/main/features/cogseed_backend/lifecycle')).markCogSeedTaskRecoverable(UID,task!.taskId,'synthetic_transport_unavailable');
  expect(task!.status).toBe(state);model.waiting=false;return task!;
 }
 async function assertPriorUnchanged(task:import('../../../src/main/features/cogseed_backend/types').CogSeedTaskRecord,body:()=>Promise<unknown>){
  const paths=await import('../../../src/main/features/cogseed_backend/paths'),file=paths.cogseedTaskFile(UID,task.taskId),events=paths.cogseedTaskEventsFile(UID,task.taskId);
  const bytes=fs.readFileSync(file),eventBytes=fs.readFileSync(events),calls=model.calls.length;
  await body();const bus=await import('../../../src/main/features/group_chat/bus');for(let n=0;n<500&&!bus.isQuiescent(UID,task.conversationId!);n++)await new Promise(r=>setTimeout(r,10));expect(bus.isQuiescent(UID,task.conversationId!)).toBe(true);
  expect(model.calls).toHaveLength(calls);expect(fs.readFileSync(file).equals(bytes)).toBe(true);expect(fs.readFileSync(events).equals(eventBytes)).toBe(true);
 }
 it.each(['waiting_user','recoverable','completed'] as const)('rejects actual %s lineage in visible reserved CID without resuming or creating child',async state=>{
  const f=await prepared(),personal=await import('../../../src/main/features/personal_bot'),original=personal.createPersonalBotRoutineConversation;
  let prior:Awaited<ReturnType<typeof priorNative>>|undefined,bytes:Buffer|undefined,events:Buffer|undefined,calls=0;
  const paths=await import('../../../src/main/features/cogseed_backend/paths');
  vi.spyOn(personal,'createPersonalBotRoutineConversation').mockImplementation(async(...args)=>{
   const conv=await original(...args);prior=await priorNative(conv.conversation_id,state);bytes=fs.readFileSync(paths.cogseedTaskFile(UID,prior.taskId));events=fs.readFileSync(paths.cogseedTaskEventsFile(UID,prior.taskId));calls=model.calls.length;const evidence=path.join(root,UID,'local/a2-spec-before');fs.mkdirSync(evidence,{recursive:true});fs.writeFileSync(path.join(evidence,'prior-task.json'),bytes);fs.writeFileSync(path.join(evidence,'prior-events.jsonl'),events);return conv;
  });
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  expect(prior).toBeTruthy();expect(model.calls).toHaveLength(calls);expect(fs.readFileSync(paths.cogseedTaskFile(UID,prior!.taskId)).equals(bytes!)).toBe(true);expect(fs.readFileSync(paths.cogseedTaskEventsFile(UID,prior!.taskId)).equals(events!)).toBe(true);
  expect((await f.row()).rootTaskId).toBeUndefined();
  const claim=await (await import('../../../src/main/features/group_chat'))._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId);
  expect(await (await import('../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+claim!.message_id)).toBeNull();
 });
 it('rechecks fresh lineage under controller admission after the interactive reader saw no parent',async()=>{
  const f=await prepared(),context=await import('../../../src/main/features/cogseed_backend/agent-execution-context'),original=context.resolveCogSeedAgentExecutionContext;
  let injected=false,prior:Awaited<ReturnType<typeof priorNative>>|undefined,before:Buffer|undefined;
  const paths=await import('../../../src/main/features/cogseed_backend/paths');
  vi.spyOn(context,'resolveCogSeedAgentExecutionContext').mockImplementation(async(...args)=>{
   const result=await original(...args);if(!injected){
    injected=true;
    const session=await (await import('../../../src/main/features/cogseed_backend/session-store')).getOrCreateCogSeedAgentSession(UID,args[2],AGENT);
    prior=await (await import('../../../src/main/features/cogseed_backend/runtime-controller')).cogseedRuntimeController.startCogSeedTask(UID,{requestId:'req-unrelated-late-controller',task:'Unrelated task-center admission.',conversationId:args[2],agentId:AGENT,sessionId:session.sessionId,executionKind:'cogseed-native'});
    const store=await import('../../../src/main/features/cogseed_backend/task-store');for(let n=0;n<500&&['created','queued','running'].includes(prior.status);n++){await new Promise(r=>setTimeout(r,10));prior=(await store.readCogSeedTask(UID,prior.taskId))!;}
    await (await import('../../../src/main/features/cogseed_backend/runtime-controller')).cogseedRuntimeController.waitForTaskTurn(UID,prior.taskId);
    prior=(await store.readCogSeedTask(UID,prior.taskId))!;expect(prior.status).toBe('completed');before=fs.readFileSync(paths.cogseedTaskFile(UID,prior.taskId));const evidence=path.join(root,UID,'local/a2-spec-before');fs.mkdirSync(evidence,{recursive:true});fs.writeFileSync(path.join(evidence,'prior-task.json'),before);
   }return result;
  });
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);await idle(f.reserved.intendedConversationId);
  expect(injected).toBe(true);expect(model.calls).toHaveLength(1);expect(fs.readFileSync(paths.cogseedTaskFile(UID,prior!.taskId)).equals(before!)).toBe(true);expect((await f.row()).rootTaskId).toBeUndefined();
 });
 async function oldGroup(waitForInput = false){
  // Direct delivery finishes plain replies. A pending receipt needs a real unanswered form.
  model.waiting = waitForInput;
  const f=await prepared(),cid=f.reserved.intendedConversationId,personal=await import('../../../src/main/features/personal_bot');
  await personal.createPersonalBotRoutineConversation(UID,{agentId:AGENT,spaceId:null,conversationId:cid,routineId:f.task.id,title:'Old group routine',isCurrent:()=>true});
  const paths=await import('../../../src/main/paths'),other='a2-group-peer';fs.mkdirSync(paths.agentDir(UID,other),{recursive:true});fs.writeFileSync(paths.agentDefinitionFile(UID,other),JSON.stringify({agent_id:other,name:'Synthetic group peer',workflow:'Return bounded synthetic text.',created_at:'t',updated_at:'t'}));
  await f.auto.copyAutoTaskAttachmentsForFire(UID,f.task,cid);
  const facade=await import('../../../src/main/features/group_chat');
  const sent=await facade.send({userId:UID,cid,text:f.auto.buildAutoTaskSeedText(f.task),attachments:['a2.txt'],submit_request_id:f.reserved.submitRequestId,member_agent_ids:[AGENT,other],mention_agent_ids:[AGENT,other]});expect(sent.ok).toBe(true);
  const bus=await import('../../../src/main/features/group_chat/bus');for(let n=0;n<500&&!bus.isQuiescent(UID,cid);n++)await new Promise(r=>setTimeout(r,10));expect(bus.isQuiescent(UID,cid)).toBe(true);
  const claim=await facade._readSubmitClaimStrict(UID,cid,f.reserved.submitRequestId),runs=await import('../../../src/main/features/group_chat/run_store'),run=await runs.readRun(UID,cid,claim!.run_id);
  expect(run!.input_snapshot.routine_submission).toBeUndefined();expect(run!.input_snapshot.personal_bot_owner_id).toBe(AGENT);
  const store=await import('../../../src/main/features/cogseed_backend/task-store'),task=await store.readCogSeedTaskByRequestIdStrict(UID,'req-groupchat-run-'+claim!.run_id);
  expect(task).toMatchObject({executionKind:'group-chat',groupChatSourceMessageId:claim!.message_id});expect(task!.parentTaskId).toBeUndefined();
  let row=await f.row();for(const phase of ['creating_conversation','conversation_bound','submitting'] as const)row=await f.ledger.transitionRoutineRunV2(UID,f.task.id,f.runKey,row.revision,{phase});
  row=await f.ledger.transitionRoutineRunV2(UID,f.task.id,f.runKey,row.revision,{phase:'dispatched',conversationId:cid,acceptedRunId:claim!.run_id,rootRequestId:task!.requestId,rootTaskId:task!.taskId});
  return {...f,cid,facade,claim:claim!,run:run!,taskRecord:task!,row};
 }
 it('reads a real old group-v2 receipt with Commander session after disable/metadata/generation changes',async()=>{
  const {groupChatTaskBridge}=await import('../../../src/main/features/cogseed_backend/group-chat-task-bridge');
  const {readCogSeedTask}=await import('../../../src/main/features/cogseed_backend/task-store');
  const {readCogSeedTaskEvents}=await import('../../../src/main/features/cogseed_backend/event-store');
  const {readPersonalBotRoutineRuns}=await import('../../../src/main/features/personal_bot');
  const finish=groupChatTaskBridge.finishTask;
  let release!:()=>void;
  const mayFinish=new Promise<void>(resolve=>{release=resolve;});
  let pendingRootFinish:Parameters<typeof finish>[0]|undefined;
  const heldFinish=vi.spyOn(groupChatTaskBridge,'finishTask').mockImplementation(async input=>{
    const task=await readCogSeedTask(input.userId,input.taskId);
    if(task&&task.requestId===`req-groupchat-run-${task.groupChatRunId}`&&!task.parentTaskId){
      pendingRootFinish=input;
      await mayFinish;
    }
    return finish(input);
  });
  try {
    const f=await oldGroup(true);
    const taskId=f.taskRecord.taskId;
    const taskEvents=()=>readCogSeedTaskEvents(UID,taskId);
    const before=await taskEvents();
    expect(f.taskRecord.status).toBe('running');
    expect(before.map(event=>event.type)).toContain('task.started');
    expect(before.map(event=>event.type)).not.toContain('task.waiting_user');
    await vi.waitFor(()=>expect(pendingRootFinish).toMatchObject({userId:UID,taskId,status:'waiting_input'}));

    const config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));
    config.enabled=false;
    config.title='renamed metadata';
    config.personal_bot.control.generation++;
    config.personal_bot.control.configFingerprint='0'.repeat(64);
    fs.writeFileSync(f.location.configFile,JSON.stringify(config));
    const send=vi.spyOn(f.facade,'send');
    const create=vi.spyOn(await import('../../../src/main/features/chats'),'createConversation');
    const calls=model.calls.length;
    const readReceipt=()=>readPersonalBotRoutineRuns(UID,f.task.id);
    const identity={routineId:f.task.id,runKey:f.runKey,conversationId:f.cid,rootTaskId:taskId,phase:'dispatched'};
    const ledgerFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID);
    const ledgerBytes=fs.readFileSync(ledgerFile);
    expect((await readReceipt()).runs).toMatchObject([{...identity,executionStatus:'running'}]);

    release();
    await vi.waitFor(async()=>{
      expect(await readCogSeedTask(UID,taskId)).toMatchObject({taskId,status:'waiting_user'});
      expect((await taskEvents()).slice(before.length).map(event=>event.type)).toEqual(['task.waiting_user']);
    });
    const settledEvents=await taskEvents();
    const settled=await readReceipt();
    expect(settled.runs).toMatchObject([{...identity,executionStatus:'waiting_user'}]);
    expect(await readReceipt()).toEqual(settled);
    expect(fs.readFileSync(ledgerFile)).toEqual(ledgerBytes);

    const receipt=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);
    expect(receipt).toMatchObject({...identity,acceptedRunId:f.claim.run_id,executionStatus:'waiting_user'});
    expect(receipt.acceptedMessageId).toBeUndefined();
    expect(await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).toEqual(receipt);
    expect(await readCogSeedTask(UID,taskId)).toMatchObject({taskId,status:'waiting_user'});
    expect(await taskEvents()).toEqual(settledEvents);
    expect(send).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(model.calls).toHaveLength(calls);
  } finally {
    release();
    heldFinish.mockRestore();
  }
 });
 it('keeps the original terminal old group receipt when its task is explicitly retried',async()=>{
  const f=await oldGroup(true);
  const taskId=f.taskRecord.taskId;
  const {readCogSeedTask}=await import('../../../src/main/features/cogseed_backend/task-store');
  const {transitionCogSeedTask}=await import('../../../src/main/features/cogseed_backend/lifecycle');
  const {groupChatTaskBridge}=await import('../../../src/main/features/cogseed_backend/group-chat-task-bridge');
  const {readPersonalBotRoutineRuns}=await import('../../../src/main/features/personal_bot');
  const readOriginal=()=>f.ledger.readRoutineRunV2(UID,f.task.id,f.runKey);
  await vi.waitFor(async()=>expect(await readCogSeedTask(UID,taskId)).toMatchObject({status:'waiting_user'}));
  const resume=()=>groupChatTaskBridge.startRun({userId:UID,conversationId:f.cid,runId:f.claim.run_id,
    sourceMessageId:f.claim.message_id,resumeWaiting:true});
  expect(await resume()).toMatchObject({taskId,status:'running'});
  await transitionCogSeedTask(UID,taskId,'failed',{source:'group-chat',errorCode:'group_chat_run_failed'});
  const failed=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);
  expect(failed).toMatchObject({rootTaskId:taskId,phase:'failed',executionStatus:'failed'});

  expect(await resume()).toMatchObject({taskId,status:'running'});
  expect(await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).toEqual(failed);
  const visible=await readPersonalBotRoutineRuns(UID,f.task.id);
  expect(visible.runs).toMatchObject([{routineId:f.task.id,runKey:f.runKey,rootTaskId:taskId,phase:'failed',executionStatus:'failed'}]);
  expect(await readOriginal()).toEqual(failed);

  const {cogseedTaskEventsFile}=await import('../../../src/main/features/cogseed_backend/paths');
  const eventsFile=cogseedTaskEventsFile(UID,taskId);
  const eventsBefore=fs.readFileSync(eventsFile);
  const changed=eventsBefore.toString().replace('"type":"task.failed"','"type":"task.recoverable"');
  expect(changed).not.toEqual(eventsBefore.toString());
  fs.writeFileSync(eventsFile,changed);
  const unknown=await readPersonalBotRoutineRuns(UID,f.task.id);
  expect(unknown.runs).toMatchObject([{routineId:f.task.id,runKey:f.runKey,phase:'awaiting_reconciliation',lastKnownPhase:'failed'}]);
  expect(unknown.runs[0]).not.toHaveProperty('executionStatus');
  expect(fs.readFileSync(eventsFile,'utf8')).toBe(changed);
  expect(await readOriginal()).toEqual(failed);
 });
 it('rejects group proof mismatches without native fallback, ledger writes, repair or resend',async()=>{
  const f=await oldGroup(),paths=await import('../../../src/main/features/cogseed_backend/paths'),file=paths.cogseedTaskFile(UID,f.taskRecord.taskId),bytes=fs.readFileSync(file),ledgerFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),ledgerBytes=fs.readFileSync(ledgerFile);
  const store=await import('../../../src/main/features/cogseed_backend/task-store'),read=vi.spyOn(store,'readCogSeedTaskByRequestIdStrict'),send=vi.spyOn(f.facade,'send'),calls=model.calls.length;
  for(const patch of [{ownerId:'different-user'},{groupChatSourceMessageId:'wrong-source'},{groupChatRunId:'wrong-run'},{parentTaskId:'cogseed-task-not-root'},{executionKind:'cogseed-native'},{requestId:'req-wrong-root'}]){
   fs.writeFileSync(file,JSON.stringify({...f.taskRecord,...patch}));await expect(f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rejects.toThrow();expect(fs.readFileSync(ledgerFile).equals(ledgerBytes)).toBe(true);fs.writeFileSync(file,bytes);
  }
  const claimFile=paths.cogseedRequestClaimFile(UID,f.taskRecord.requestId),claimBytes=fs.readFileSync(claimFile),raw=JSON.parse(claimBytes.toString());fs.writeFileSync(claimFile,JSON.stringify({...raw,requestFingerprint:'0'.repeat(64)}));await expect(f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rejects.toThrow();fs.writeFileSync(claimFile,claimBytes);
  expect(read.mock.calls.length).toBeGreaterThan(0);expect(read.mock.calls.every(c=>c[1]===f.taskRecord.requestId)).toBe(true);expect(fs.readFileSync(ledgerFile).equals(ledgerBytes)).toBe(true);expect(send).not.toHaveBeenCalled();expect(model.calls).toHaveLength(calls);
 });
 it.each(['changed','deleted'] as const)('reports unverified old group origin when config is %s, keeping exact row bytes/status',async mode=>{
  const f=await oldGroup(),ledgerFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),bytes=fs.readFileSync(ledgerFile),send=vi.spyOn(f.facade,'send'),calls=model.calls.length;
  if(mode==='deleted')fs.unlinkSync(f.location.configFile);else{const config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));config.content+=' executable change';fs.writeFileSync(f.location.configFile,JSON.stringify(config));}
  await expect(f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).rejects.toThrow('routine_historical_origin_unverified');
  const {readPersonalBotRoutineRuns}=await import('../../../src/main/features/personal_bot');
  const visible=await readPersonalBotRoutineRuns(UID,f.task.id);
  expect(visible.runs).toMatchObject([{routineId:f.task.id,runKey:f.runKey,phase:'awaiting_reconciliation',lastKnownPhase:'dispatched'}]);
  expect(visible.runs[0]).not.toHaveProperty('rootTaskId');
  expect(fs.readFileSync(ledgerFile).equals(bytes)).toBe(true);expect(send).not.toHaveBeenCalled();expect(model.calls).toHaveLength(calls);
 });
 it('rejects a real group-owned prior before ordinary fallback to its executor',async()=>{
  const f=await oldGroup(),bridge=(await import('../../../src/main/features/cogseed_backend/group-chat-task-bridge')).createGroupChatTaskBridge();
  // Existing owning bridge creates the running projection for this accepted
  // group source; no prebuilt task/claim/result or success event is fabricated.
  const prior=await bridge.startTurn({userId:UID,conversationId:f.cid,runId:f.claim.run_id,turnId:'turn-unrelated-group-owner',sourceMessageId:f.claim.message_id,parentTaskId:f.taskRecord.taskId,actorId:AGENT,actorKind:'agent'});expect(prior?.executionKind).toBe('group-chat');
  // A separate fresh trial reserves the SAME visible CID through the ledger's
  // supported initial reservation, rather than mutating any frozen identity.
  const trigger={kind:'trial' as const,requestId:'req-new-colliding-group'},runKey=f.ledger.routineTriggerKey(trigger),r=await f.ledger.reserveRoutineRunV2(UID,{schemaVersion:2,routineId:f.task.id,trigger,runKey,generation:1,configFingerprint:f.reserved.configFingerprint,source:'manual_trial',phase:'reserved',recordedAt:new Date().toISOString(),intendedConversationId:f.cid});if(!r.ok)throw new Error(r.reason);
  await assertPriorUnchanged(prior!,()=>f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,runKey));
  expect((await f.ledger.readRoutineRunV2(UID,f.task.id,runKey))!.rootTaskId).toBeUndefined();
 });
});

describe('A3 routine control and missed policy',()=>{
 async function routine(policy:'run_once'|'ask'='run_once',background=true){
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(2026,10,23,8));
  const auto=await import('../../../src/main/features/auto_tasks'),ledger=await import('../../../src/main/features/personal_bot_routine_runs');
  const at=new Date(2026,10,23,9).toISOString();
  const made=await auto.createTask(UID,{enabled:true,content:'A3 bounded native admission',recipient:{kind:'agent',id:AGENT,name:'Owner'},schedule:{type:'one_time',at},personal_bot:{agentId:AGENT,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,missed_run_policy:policy,background_confirmed:background}});
  if(!made.ok)throw new Error(made.error);expect(made.task.enabled).toBe(false);
  const enabled=await auto.setTaskEnabled(UID,made.task.id,true);if(!enabled.ok)throw new Error(enabled.error);
  auto.startScheduler();await auto.rescheduleAllForActiveUser();
  return {auto,ledger,id:made.task.id,at,key:ledger.routineTriggerKey({kind:'time',plannedAtUtc:at})};
 }
 afterEach(async()=>{(await import('../../../src/main/features/auto_tasks')).stopScheduler();vi.useRealTimers();});
 // A send acknowledgement alone cannot prove dispatch. Hold the native
 // runtime after admission so these scheduler tests observe the exact root.
 it.each(['normal_schedule', 'manual_replay'] as const)('dispatches a %s trigger once across restart', async source => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 4, 18, 9));
  const auto = await import('../../../src/main/features/auto_tasks');
  const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
  const send = vi.spyOn(await import('../../../src/main/features/group_chat'), 'send');
  const at = new Date(2026, 4, 18, 10).toISOString();
  const created = await auto.createTask(UID, {
   content: 'Personal routine', recipient: { kind: 'agent', id: AGENT, name: 'Owner' },
   schedule: source === 'normal_schedule' ? { type: 'one_time', at } : { type: 'weekly', weekday: 1, hour: 10, minute: 0 },
   personal_bot: { agentId: AGENT, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    missed_run_policy: 'run_once', background_confirmed: true },
  });
  if (!created.ok) throw new Error(created.error);
  const id = created.task.id;
  expect(created.task.enabled).toBe(false);
  expect(await auto.setTaskEnabled(UID, id, true)).toMatchObject({ ok: true, task: { enabled: true } });
  model.hold = new Promise<void>(resolve => { model.release = resolve; });
  if (source === 'normal_schedule') {
   auto.startScheduler();
   await auto.rescheduleAllForActiveUser();
   vi.setSystemTime(new Date(at));
   await auto._onTimerFireForTest(UID, id);
  } else {
   vi.setSystemTime(new Date(2026, 4, 18, 11));
   expect(await auto.replayMissedRoutineRun(UID, id, at)).toMatchObject({ ok: true });
  }
  expect(send).toHaveBeenCalledTimes(1);
  const key = ledger.routineTriggerKey({ kind: 'time', plannedAtUtc: at });
  await auto.reconcilePersonalBotRoutineRuns(UID, id);
  const row = await ledger.readRoutineRunV2(UID, id, key);
  expect(row).toMatchObject({ phase: 'dispatched', source, rootTaskId: expect.any(String),
   submitRequestId: send.mock.calls[0][0].submit_request_id, intendedConversationId: send.mock.calls[0][0].cid });
  expect(await ledger.listRoutineRuns(UID, id)).toMatchObject([{ status: 'dispatched', plannedAtUtc: at, source }]);
  expect((await auto.getTask(UID, id))?.last_run_at).toBe(at);
  auto.stopScheduler();
  auto.startScheduler();
  await auto.rescheduleAllForActiveUser();
  if (source === 'manual_replay') {
   expect(await auto.replayMissedRoutineRun(UID, id, at)).toMatchObject({ ok: false, error: 'already_dispatched' });
  } else {
   expect(await ledger.reserveRoutineRun(UID, { routineId: id, plannedAtUtc: at, source }))
    .toMatchObject({ ok: false, reason: 'already_reserved' });
  }
  expect(await ledger.listRoutineRuns(UID, id)).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
  model.release!();
  await idle(row!.intendedConversationId);
  expect(model.calls).toHaveLength(1);
 });
 it('consumes a one-time trigger only from the actual exact queued native root',async()=>{
  const f=await routine();vi.setSystemTime(new Date(f.at));await f.auto._onTimerFireForTest(UID,f.id);
  const row=await f.ledger.readRoutineRunV2(UID,f.id,f.key);expect(row?.rootTaskId).toBeTruthy();await idle(row!.intendedConversationId);
  expect(model.calls).toHaveLength(1);expect(await f.auto.getTask(UID,f.id)).toMatchObject({enabled:false,last_run_at:f.at});
 });
 it('does not consume canonical ok/cid when actual native admission rejected a prior lineage',async()=>{
  const f=await routine(),personal=await import('../../../src/main/features/personal_bot'),original=personal.createPersonalBotRoutineConversation;
  vi.spyOn(personal,'createPersonalBotRoutineConversation').mockImplementation(async(...args)=>{
   const conv=await original(...args);model.waiting=true;const facade=await import('../../../src/main/features/group_chat');
   await facade.send({userId:UID,cid:conv.conversation_id,text:'Unrelated pending task',submit_request_id:'req-a3-unrelated'});await idle(conv.conversation_id);model.waiting=false;return conv;
  });
  vi.setSystemTime(new Date(f.at));await f.auto._onTimerFireForTest(UID,f.id);
  expect((await f.ledger.readRoutineRunV2(UID,f.id,f.key))?.rootTaskId).toBeUndefined();const task=await f.auto.getTask(UID,f.id);expect(task?.last_run_at).toBeUndefined();expect(task?.enabled).toBe(true);expect(model.calls).toHaveLength(1);
 });
 it('confirms same-cursor ask with background false once, retaining auto source and narrow receipt',async()=>{
  const f=await routine('ask',false);vi.setSystemTime(new Date(2026,10,23,10));await f.auto.rescheduleAllForActiveUser();
  const waiting=await f.ledger.readRoutineRunV2(UID,f.id,f.key);expect(waiting?.phase).toBe('waiting_decision');expect(model.calls).toEqual([]);
  expect((await f.auto.getTask(UID,f.id))?.personal_bot?.control?.handledThroughUtc).toBe(f.at);
  const results=await Promise.all([f.auto.replayMissedRoutineRun(UID,f.id,f.at),f.auto.replayMissedRoutineRun(UID,f.id,f.at)]);
  expect(results.filter(r=>r.ok)).toHaveLength(1);const row=(await f.ledger.readRoutineRunV2(UID,f.id,f.key))!;await idle(row.intendedConversationId);
  expect(row).toMatchObject({source:'resume_catchup',decisionConfirmation:{kind:'ask_once',waitingRevision:waiting!.revision}});expect(row.rootTaskId).toBeTruthy();expect(model.calls).toHaveLength(1);
  const task=await (await import('../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(UID,row.rootTaskId!);expect(task?.requestId).toBe('req-followup-'+row.acceptedMessageId);
  await expect(f.ledger.transitionRoutineRunV2(UID,f.id,f.key,row.revision,{decisionConfirmation:undefined})).rejects.toThrow();await f.auto.rescheduleAllForActiveUser();expect(model.calls).toHaveLength(1);
 });
 it.each(['disabled','generation'] as const)('revokes explicit ask at actual queued write on %s before Runtime/consumption',async revoke=>{
  const f=await routine('ask',false);vi.setSystemTime(new Date(2026,10,23,10));await f.auto.rescheduleAllForActiveUser();
  const file=(await import('../../../src/main/util/project-layout')).globalAutoTaskLocation(UID,f.id).configFile,write=fsp.writeFile;let reached=false;
  const spy=vi.spyOn(fsp,'writeFile').mockImplementation(async(...args)=>{const result=await write(...args);let task;try{task=JSON.parse(String(args[1]));}catch{return result;}
   if(!reached&&String(args[0]).replace(/\\/g,'/').includes('/cogseed/tasks/')&&task.status==='queued'){reached=true;const config=JSON.parse(fs.readFileSync(file,'utf8'));if(revoke==='disabled')config.enabled=false;else config.personal_bot.control.generation++;fs.writeFileSync(file,JSON.stringify(config));}return result;
  });syncBuiltinESMExports();try{await f.auto.replayMissedRoutineRun(UID,f.id,f.at);}finally{spy.mockRestore();syncBuiltinESMExports();}
  expect(reached).toBe(true);expect(model.calls).toEqual([]);expect((await f.auto.getTask(UID,f.id))?.last_run_at).toBeUndefined();expect((await f.ledger.readRoutineRunV2(UID,f.id,f.key))?.rootTaskId).toBeUndefined();
 });
 it('admits run_once when wake lands exactly at the planned boundary',async()=>{
  const f=await routine();vi.setSystemTime(new Date(f.at));await f.auto.rescheduleAllForActiveUser();
  const row=await f.ledger.readRoutineRunV2(UID,f.id,f.key);expect(row?.rootTaskId).toBeTruthy();await idle(row!.intendedConversationId);
  expect(row?.source).toBe('resume_catchup');expect(model.calls).toHaveLength(1);expect(await f.auto.getTask(UID,f.id)).toMatchObject({enabled:false,last_run_at:f.at});
 });

 describe('A3 admission consumption recovery revision',()=>{
  // Reproduce the durable-cursor / missing-config-consumption window through
  // real timer admission. Only its first strict proof read is unavailable;
  // the actual controller, submit/root/session/queued records remain real.
  async function missedConsumption(recurring=false){
   const f=await routine(),dispatch=await import('../../../src/main/features/personal_bot_routine_dispatch');
   if(recurring)expect((await f.auto.updateTask(UID,f.id,{schedule:{type:'daily',hour:9,minute:0}})).ok).toBe(true);
   const snapshot=(stage:string,detail:Record<string,unknown>)=>{
    const evidence=process.env.COGSEED_A2_EVIDENCE;if(!evidence)return;
    const name=String(expect.getState().currentTestName).replace(/[^a-z0-9]+/gi,'-').slice(-160),dest=path.join(evidence,name,'fixture-'+stage);
    fs.mkdirSync(dest,{recursive:true});fs.cpSync(path.join(root,UID),path.join(dest,'user'),{recursive:true});
    fs.writeFileSync(path.join(dest,'preparation.json'),JSON.stringify({routineId:f.id,runKey:f.key,...detail},null,2));fs.writeFileSync(path.join(dest,'model-calls.json'),JSON.stringify(model.calls));
   };
   try{
    const readOriginalProof=dispatch.readPersonalBotRoutineAdmission;
    const unavailable=vi.spyOn(dispatch,'readPersonalBotRoutineAdmission').mockResolvedValue(null);
    vi.setSystemTime(new Date(f.at));
    // Keep the consumption read unavailable across both admission and the new event observer.
    // This preserves the original crash-window business precondition rather than counting readers.
    await f.auto._onTimerFireForTest(UID,f.id);
    const original=(await f.ledger.readRoutineRunV2(UID,f.id,f.key))!;expect(original).toBeTruthy();
    const store=await import('../../../src/main/features/cogseed_backend/task-store'),bus=await import('../../../src/main/features/group_chat/bus'),facade=await import('../../../src/main/features/group_chat');
    const eventStore=await import('../../../src/main/features/cogseed_backend/event-store'),sessionStore=await import('../../../src/main/features/cogseed_backend/session-store');
    let rootTask:Awaited<ReturnType<typeof store.readCogSeedTaskByRequestIdStrict>>=null,settled=false,lastReadError:string|undefined;
    // Date alone is fake. Settle the ORIGINAL submit identity and real queued
    // evidence before asking dispatcher reconciliation to associate the row.
    // No auto/unified recovery or send is allowed during fixture preparation.
    for(let n=0;n<300;n++){
     try{
      const claim=await facade._readSubmitClaimStrict(UID,original.intendedConversationId,original.submitRequestId);
      if(claim?.state==='accepted'&&claim.request_id===original.submitRequestId){
       rootTask=await store.readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+claim.message_id);
       if(rootTask){
        const events=await eventStore.readCogSeedTaskEvents(UID,rootTask.taskId,0,500),queued=events.find(e=>e.type==='task.queued');
        const session=await sessionStore.readCogSeedSession(UID,rootTask.sessionId);
        const exact=rootTask.ownerId===UID&&rootTask.conversationId===original.intendedConversationId&&rootTask.agentId===AGENT
         &&rootTask.executionKind==='cogseed-native'&&!rootTask.parentTaskId&&rootTask.groupChatSourceMessageId===claim.message_id
         &&queued?.taskId===rootTask.taskId&&queued.sessionId===rootTask.sessionId&&queued.runId===claim.run_id
         &&session?.ownerId===UID&&session.conversationId===original.intendedConversationId&&session.agentId===AGENT&&session.runtimeSessionId===rootTask.runtimeSessionId;
        if(exact&&!['created','queued','running'].includes(rootTask.status)&&bus.isQuiescent(UID,original.intendedConversationId)){
         const proof=await readOriginalProof(UID,f.id,f.key);
         if(proof?.row.rootTaskId===rootTask.taskId){proof.isCurrent();settled=true;break;}
        }
       }
      }
     }catch(error){lastReadError=error instanceof Error?error.message:String(error);}
     await new Promise<void>(resolve=>setTimeout(resolve,10));
    }
    snapshot('settled',{settled,lastReadError,original,rootTask});expect(settled).toBe(true);
    f.auto.stopScheduler();unavailable.mockRestore();
    const row=await dispatch.reconcilePersonalBotRoutineRun(UID,f.id,f.key);
    expect(row.rootTaskId).toBe(rootTask!.taskId);expect(row.acceptedMessageId).toBeTruthy();
    const proof=await dispatch.readPersonalBotRoutineAdmission(UID,f.id,f.key);expect(proof?.row.rootTaskId).toBe(rootTask!.taskId);proof!.isCurrent();
    f.auto.stopScheduler();
    expect(await f.auto.getTask(UID,f.id)).toMatchObject({enabled:true,personal_bot:{control:{handledThroughUtc:f.at}}});
    expect((await f.auto.getTask(UID,f.id))?.last_run_at).toBeUndefined();snapshot('ready',{row,rootTask});
    const file=(await import('../../../src/main/util/project-layout')).globalAutoTaskLocation(UID,f.id).configFile;
    const send=vi.spyOn(facade,'send'),create=vi.spyOn(await import('../../../src/main/features/chats'),'createConversation'),calls=model.calls.length;
    return {...f,dispatch,row,rootTask:rootTask!,file,send,create,calls};
   }catch(error){snapshot('failed',{error:error instanceof Error?error.stack:String(error)});throw error;}
  }
  function noNewAdmission(f:Awaited<ReturnType<typeof missedConsumption>>){expect(f.send).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled();expect(model.calls).toHaveLength(f.calls);}
  it('backfills one-time consumption after queued proof recovers on restart wake without redispatch',async()=>{
   const f=await missedConsumption();expect((await f.dispatch.readPersonalBotRoutineAdmission(UID,f.id,f.key))?.row.rootTaskId).toBe(f.row.rootTaskId);
   f.auto.startScheduler();await f.auto.rescheduleAllForActiveUser();
   expect(await f.auto.getTask(UID,f.id)).toMatchObject({enabled:false,last_run_at:f.at});noNewAdmission(f);
   const consumed=fs.readFileSync(f.file);vi.setSystemTime(new Date(Date.parse(f.at)+60000));
   await f.auto.reconcilePersonalBotRoutineRuns(UID);await f.auto.rescheduleAllForActiveUser();
   expect(fs.readFileSync(f.file).equals(consumed)).toBe(true);noNewAdmission(f);
  });
  it('requires fresh queued evidence despite a stored terminal receipt and repairs only when readable again',async()=>{
   const f=await missedConsumption(),terminal=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.id,f.key);expect(terminal.phase).toBe('completed');
   const eventFile=(await import('../../../src/main/features/cogseed_backend/paths')).cogseedTaskEventsFile(UID,f.row.rootTaskId!),events=fs.readFileSync(eventFile),before=fs.readFileSync(f.file);
   fs.writeFileSync(eventFile,events.toString().split('\n').filter(line=>line&&!line.includes('task.queued')).join('\n')+'\n');
   try{
    expect(await f.dispatch.readPersonalBotRoutineAdmission(UID,f.id,f.key)).toBeNull();
    await f.auto.reconcilePersonalBotRoutineRuns(UID);expect(fs.readFileSync(f.file).equals(before)).toBe(true);noNewAdmission(f);
   }finally{fs.writeFileSync(eventFile,events);}
   await f.auto.reconcilePersonalBotRoutineRuns(UID);
   expect(await f.auto.getTask(UID,f.id)).toMatchObject({enabled:false,last_run_at:f.at});noNewAdmission(f);
  });
  it.each(['generation','fingerprint'] as const)('does not consume an old admitted receipt after current %s changes',async change=>{
   const f=await missedConsumption(),config=JSON.parse(fs.readFileSync(f.file,'utf8'));
   if(change==='generation'){
    expect((await f.auto.setTaskEnabled(UID,f.id,false)).ok).toBe(true);expect((await f.auto.setTaskEnabled(UID,f.id,true)).ok).toBe(true);
    const current=await f.auto.getTask(UID,f.id);expect(current?.personal_bot?.control?.generation).not.toBe(f.row.generation);expect(current?.personal_bot?.control?.configFingerprint).toBe(f.row.configFingerprint);
   }else{
    // Materialized config with a new valid executable fingerprint; the native
    // queued proof still attests only its immutable original fingerprint.
    config.content+=' changed executable input';config.personal_bot.control.configFingerprint=f.dispatch.personalBotRoutineConfigFingerprint(config);fs.writeFileSync(f.file,JSON.stringify(config));
    expect(config.personal_bot.control.generation).toBe(f.row.generation);expect(config.personal_bot.control.configFingerprint).not.toBe(f.row.configFingerprint);
   }
   expect((await f.dispatch.readPersonalBotRoutineAdmission(UID,f.id,f.key))?.row.rootTaskId).toBe(f.row.rootTaskId);
   const before=fs.readFileSync(f.file);await f.auto.reconcilePersonalBotRoutineRuns(UID);
   expect(fs.readFileSync(f.file).equals(before)).toBe(true);expect((await f.auto.getTask(UID,f.id))?.last_run_at).toBeUndefined();noNewAdmission(f);
  });
  it('never rolls a newer recurring last_run_at back to an older exact admitted receipt',async()=>{
   const f=await missedConsumption(true),config=JSON.parse(fs.readFileSync(f.file,'utf8')),newer=new Date(Date.parse(f.at)+60000).toISOString();
   config.last_run_at=newer;fs.writeFileSync(f.file,JSON.stringify(config));vi.setSystemTime(new Date(Date.parse(newer)+60000));
   const before=fs.readFileSync(f.file);await f.auto.reconcilePersonalBotRoutineRuns(UID);await f.auto.reconcilePersonalBotRoutineRuns(UID);
   expect((await f.auto.getTask(UID,f.id))?.last_run_at).toBe(newer);expect(fs.readFileSync(f.file).equals(before)).toBe(true);noNewAdmission(f);
  });
  it('does not consume canonical ok/cid or a same-CID prior when the routine has no exact native root',async()=>{
   const f=await routine(),personal=await import('../../../src/main/features/personal_bot'),original=personal.createPersonalBotRoutineConversation;
   vi.spyOn(personal,'createPersonalBotRoutineConversation').mockImplementation(async(...args)=>{
    const conv=await original(...args);model.waiting=true;
    await(await import('../../../src/main/features/group_chat')).send({userId:UID,cid:conv.conversation_id,text:'Unrelated blocking native source',submit_request_id:'req-consumption-unrelated'});await idle(conv.conversation_id);model.waiting=false;return conv;
   });
   const facade=await import('../../../src/main/features/group_chat'),send=vi.spyOn(facade,'send');
   vi.setSystemTime(new Date(f.at));await f.auto._onTimerFireForTest(UID,f.id);f.auto.stopScheduler();
   const row=await f.ledger.readRoutineRunV2(UID,f.id,f.key);expect(row?.rootTaskId).toBeUndefined();
   const routineSend=send.mock.calls.findIndex(args=>args[0].submit_request_id===row!.submitRequestId);expect(routineSend).toBeGreaterThanOrEqual(0);expect(await send.mock.results[routineSend].value).toMatchObject({ok:true});
   const dispatch=await import('../../../src/main/features/personal_bot_routine_dispatch');expect(await dispatch.readPersonalBotRoutineAdmission(UID,f.id,f.key)).toBeNull();
   const file=(await import('../../../src/main/util/project-layout')).globalAutoTaskLocation(UID,f.id).configFile,before=fs.readFileSync(file),calls=model.calls.length;
   send.mockClear();
   await f.auto.reconcilePersonalBotRoutineRuns(UID);expect(fs.readFileSync(file).equals(before)).toBe(true);expect((await f.auto.getTask(UID,f.id))?.enabled).toBe(true);expect((await f.auto.getTask(UID,f.id))?.last_run_at).toBeUndefined();expect(send).not.toHaveBeenCalled();expect(model.calls).toHaveLength(calls);
  });
 });

 describe('A3 fast terminal recovery revision',()=>{
  async function fast(lostBridgeAck=false){
   const f=await prepared(),facade=await import('../../../src/main/features/group_chat'),originalSend=facade.send,transition=f.ledger.transitionRoutineRunV2;
   const store=await import('../../../src/main/features/cogseed_backend/task-store'),controller=(await import('../../../src/main/features/cogseed_backend/runtime-controller')).cogseedRuntimeController;
   const bus=await import('../../../src/main/features/group_chat/bus'),steps:Array<import('../../../src/main/features/personal_bot_routine_runs').RoutineRunV2>=[];
   let bridged=false,beforeFirstReceipt:Record<string,unknown>|undefined;
   const cas=vi.spyOn(f.ledger,'transitionRoutineRunV2').mockImplementation(async(...args)=>{
    const row=await transition(...args);steps.push(row);
    if(lostBridgeAck&&!bridged&&args[4].phase==='awaiting_reconciliation'){bridged=true;throw new Error('actual bridge write acknowledged only on readback');}
    return row;
   });
   const send=vi.spyOn(facade,'send').mockImplementation(async input=>{
    const result=await originalSend(input);
    if(input.submit_request_id===f.reserved.submitRequestId){
     const claim=await facade._readSubmitClaimStrict(UID,f.reserved.intendedConversationId,f.reserved.submitRequestId);expect(claim?.state).toBe('accepted');
     const rootTask=await store.readCogSeedTaskByRequestIdStrict(UID,'req-followup-'+claim!.message_id);expect(rootTask?.executionKind).toBe('cogseed-native');
     await controller.waitForTaskTurn(UID,rootTask!.taskId);
     let completed=false;
     for(let n=0;n<300;n++){
      if((await store.readCogSeedTask(UID,rootTask!.taskId))?.status==='completed'&&bus.isQuiescent(UID,f.reserved.intendedConversationId)){completed=true;break;}
      await new Promise<void>(resolve=>setTimeout(resolve,10));
     }
     expect(completed).toBe(true);const row=await f.row();expect(row.phase).toBe('submitting');
     const proof=await f.dispatch.readPersonalBotRoutineAdmission(UID,f.task.id,f.runKey);expect(proof?.row.rootTaskId).toBe(rootTask!.taskId);expect(proof?.row.executionStatus).toBe('completed');proof!.isCurrent();
     beforeFirstReceipt={row,rootTask:await store.readCogSeedTask(UID,rootTask!.taskId),claim};
     if(process.env.COGSEED_A2_EVIDENCE){
      const name=String(expect.getState().currentTestName).replace(/[^a-z0-9]+/gi,'-').slice(-160),dest=path.join(process.env.COGSEED_A2_EVIDENCE,name,'before-first-reconciliation');fs.mkdirSync(dest,{recursive:true});
      fs.cpSync(path.join(root,UID),path.join(dest,'user'),{recursive:true});fs.writeFileSync(path.join(dest,'proof.json'),JSON.stringify(beforeFirstReceipt,null,2));
     }
    }
    return result;
   });
   const create=vi.spyOn(await import('../../../src/main/features/chats'),'createConversation');
   await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);
   expect(beforeFirstReceipt).toBeTruthy();const calls=model.calls.length,creates=create.mock.calls.length,sends=send.mock.calls.length;
   const noEffects=()=>{expect(model.calls).toHaveLength(calls);expect(create).toHaveBeenCalledTimes(creates);expect(send).toHaveBeenCalledTimes(sends);};
   return {...f,store,steps,cas,transition,bridged,noEffects};
  }
  it('recovers an already completed native root through a real awaiting bridge before the first receipt',async()=>{
   const f=await fast(),row=await f.row();
   expect(row).toMatchObject({phase:'completed',executionStatus:'completed',rootRequestId:expect.stringMatching(/^req-followup-/)});expect(row.rootTaskId).toBeTruthy();
   const bridge=f.steps.find(r=>r.phase==='awaiting_reconciliation');expect(bridge).toBeTruthy();expect(bridge?.reason).not.toBe('exact_receipt_unavailable');
   expect(f.steps.some(r=>r.phase==='dispatched')).toBe(false);expect(f.steps.findIndex(r=>r.phase==='completed')).toBeGreaterThan(f.steps.findIndex(r=>r.phase==='awaiting_reconciliation'));
   expect((await f.store.readCogSeedTask(UID,row.rootTaskId!))?.status).toBe('completed');f.noEffects();
  });
  it('retains a durable bridge after lost acknowledgement and completes by read-only recovery',async()=>{
   const f=await fast(true);expect(f.bridged).toBe(true);expect((await f.row()).phase).toBe('awaiting_reconciliation');f.cas.mockRestore();
   const row=await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(row).toMatchObject({phase:'completed',executionStatus:'completed'});expect(row.rootTaskId).toBeTruthy();f.noEffects();
  });
  it('lets a terminal CAS winner stand and never rewrites it during competition or later unknown proof',async()=>{
   const f=await fast(true);expect(f.bridged).toBe(true);f.cas.mockRestore();
   let entered=0,release!:()=>void;const both=new Promise<void>(resolve=>release=resolve);
   const cas=vi.spyOn(f.ledger,'transitionRoutineRunV2').mockImplementation(async(...args)=>{
    if(args[4].phase==='completed'){if(++entered===2)release();let timer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([both,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('two terminal CAS calls did not enter')),2000);})]);}finally{if(timer)clearTimeout(timer);}}
    return f.transition(...args);
   });
   const results=await Promise.all([f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey),f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)]);expect(entered).toBe(2);cas.mockRestore();
   const row=await f.row();expect(results.every(r=>r.revision===row.revision&&r.phase==='completed')).toBe(true);
   const file=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),bytes=fs.readFileSync(file);
   vi.spyOn(f.store,'readCogSeedTaskByRequestIdStrict').mockImplementation(async()=>{throw new Error('original root currently unreadable');});
   expect((await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey)).phase).toBe('completed');expect(fs.readFileSync(file).equals(bytes)).toBe(true);f.noEffects();
  });
  it('rechecks historical scope after ledger IO under the CAS lock and refuses a revoked terminal write',async()=>{
   const f=await fast(true);expect(f.bridged).toBe(true);f.cas.mockRestore();
   const ledgerFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),bytes=fs.readFileSync(ledgerFile),layout=(await import('../../../src/main/util/project-layout')).conversationLayout(UID,f.reserved.intendedConversationId);
   const meta=fs.readFileSync(layout.metaFile),read=fsp.readFile;let revoked=false;
   const cas=vi.spyOn(f.ledger,'transitionRoutineRunV2').mockImplementation(async(...args)=>{
    if(args[4].phase!=='completed')return f.transition(...args);
    const hook=vi.spyOn(fsp,'readFile').mockImplementation(async(...input)=>{
     const result=await read(...input);
     if(!revoked&&String(input[0])===ledgerFile){revoked=true;const conv=JSON.parse(meta.toString());conv.origin_auto_task_id='different-routine';fs.writeFileSync(layout.metaFile,JSON.stringify(conv));}
     return result;
    });syncBuiltinESMExports();try{return await f.transition(...args);}finally{hook.mockRestore();syncBuiltinESMExports();}
   });
   try{await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);expect(revoked).toBe(true);expect(fs.readFileSync(ledgerFile).equals(bytes)).toBe(true);}
   finally{cas.mockRestore();fs.writeFileSync(layout.metaFile,meta);}f.noEffects();
  });
 });

});


describe('repair05 routine terminal synchronization',()=>{
 afterEach(async()=>{(await import('../../../src/main/features/auto_tasks')).stopScheduler();vi.useRealTimers();});
 async function held(start=true){
  const f=await prepared();model.hold=new Promise<void>(resolve=>{model.release=resolve;});
  if(start){f.auto.startScheduler();await f.auto.rescheduleAllForActiveUser();}
  await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);
  await vi.waitFor(()=>expect(model.calls).toHaveLength(1));
  await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);
  expect(await f.row()).toMatchObject({phase:'dispatched',executionStatus:'running'});
  return f;
 }
 function assertNoNewExecution(f:Awaited<ReturnType<typeof prepared>>){
  expect(model.calls).toHaveLength(1);
  return (async()=>{expect((await f.ledger.readRoutineLedger(UID)).runs.filter(r=>r.routineId===f.task.id)).toHaveLength(1);})();
 }
 it('settles a late native completed root automatically without a page read or another send',async()=>{
  const f=await held();const before=await f.row();
  const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
  const create=vi.spyOn(await import('../../../src/main/features/chats'),'createConversation');
  model.release!();await idle(f.reserved.intendedConversationId);
  await vi.waitFor(async()=>expect(await f.row()).toMatchObject({phase:'completed',executionStatus:'completed',rootTaskId:before.rootTaskId}),{timeout:900});
  expect(send).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();await assertNoNewExecution(f);
 });
 it('keeps an identical running receipt byte-for-byte and at the same revision',async()=>{
  const f=await held(false),file=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID);
  const before=fs.readFileSync(file);await f.dispatch.reconcilePersonalBotRoutineRun(UID,f.task.id,f.runKey);
  expect(fs.readFileSync(file).equals(before)).toBe(true);
 });
 it('repairs a missed terminal notification on display read without persisting its DTO or executing again',async()=>{
  const f=await held(false);model.release!();await idle(f.reserved.intendedConversationId);
  expect((await f.row()).phase).toBe('dispatched');
  const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
  const list=await (f.auto as any).listTasksForDisplay(UID);
  expect(list.find((t:any)=>t.id===f.task.id)?.routineStatus).toMatchObject({phase:'completed',executionStatus:'completed',rootTaskId:(await f.row()).rootTaskId});
  expect((await f.row()).phase).toBe('completed');expect(await f.auto.getTask(UID,f.task.id)).not.toHaveProperty('routineStatus');
  expect(send).not.toHaveBeenCalled();await assertNoNewExecution(f);
 });
 it('synchronizes original history after an executable edit while preserving all current config bytes',async()=>{
  const f=await held();expect((await f.auto.updateTask(UID,f.task.id,{content:'new independent input'})).ok).toBe(true);
  const config=fs.readFileSync(f.location.configFile);model.release!();await idle(f.reserved.intendedConversationId);
  await vi.waitFor(async()=>expect((await f.row()).phase).toBe('completed'),{timeout:900});
  expect(fs.readFileSync(f.location.configFile).equals(config)).toBe(true);await assertNoNewExecution(f);
 });
 it('attaches one account listener and unsubscribes on stop without old-account effects',async()=>{
  const auto=await import('../../../src/main/features/auto_tasks'),events=await import('../../../src/main/features/cogseed_backend/event-store');
  const original=events.subscribeCogSeedDashboardChanges,removals=vi.fn();
  const subscribe=vi.spyOn(events,'subscribeCogSeedDashboardChanges').mockImplementation((uid,fn)=>{const remove=original(uid,fn);return()=>{removals(uid);remove();};});
  auto.startScheduler();await auto.rescheduleAllForActiveUser();auto.startScheduler();await auto.rescheduleAllForActiveUser();
  expect(subscribe).toHaveBeenCalledTimes(1);
  (await import('../../../src/main/features/users')).activateUser('repair05-other');await auto.rescheduleAllForActiveUser();
  expect(subscribe).toHaveBeenCalledTimes(2);expect(removals).toHaveBeenCalledWith(UID);
  auto.stopScheduler();expect(removals).toHaveBeenCalledWith('repair05-other');
  (await import('../../../src/main/features/users')).activateUser(UID);
 });
 it('records the exact background block reason and never consumes or executes that time point',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(2026,11,1,8));
  const auto=await import('../../../src/main/features/auto_tasks'),ledger=await import('../../../src/main/features/personal_bot_routine_runs');
  const at=new Date(2026,11,1,9).toISOString();
  const made=await auto.createTask(UID,{content:'blocked fixture',schedule:{type:'one_time',at},recipient:{kind:'agent',id:AGENT,name:'Owner'},personal_bot:{agentId:AGENT,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,background_confirmed:false}});
  if(!made.ok)throw new Error(made.error);await auto.setTaskEnabled(UID,made.task.id,true);
  auto.startScheduler();await auto.rescheduleAllForActiveUser();vi.setSystemTime(new Date(at));await auto._onTimerFireForTest(UID,made.task.id);
  const row=await ledger.readRoutineRunV2(UID,made.task.id,ledger.routineTriggerKey({kind:'time',plannedAtUtc:at}));
  expect(row).toMatchObject({phase:'blocked',reason:'routine_background_unconfirmed'});
  expect((await auto.getTask(UID,made.task.id))?.last_run_at).toBeUndefined();expect(model.calls).toEqual([]);
 });
 it.each(['failed','cancelled'] as const)('settles exact %s without inferring successful completion',async status=>{
  const f=await held();const original=await f.row();
  await (await import('../../../src/main/features/cogseed_backend/lifecycle')).transitionCogSeedTask(UID,original.rootTaskId!,status);
  await vi.waitFor(async()=>expect(await f.row()).toMatchObject({phase:status,executionStatus:status,rootTaskId:original.rootTaskId}),{timeout:900});
  model.release!();await assertNoNewExecution(f);
 });
 it('keeps cached terminals unchanged and projects unknown when original proof disappears',async()=>{
  const f=await held(false);model.release!();await idle(f.reserved.intendedConversationId);
  await (f.auto as any).listTasksForDisplay(UID);const file=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),before=fs.readFileSync(file);
  const claim=path.join((await import('../../../src/main/util/project-layout')).conversationLayout(UID,f.reserved.intendedConversationId).groupDir,'submit-claims',f.reserved.submitRequestId+'.json');
  fs.renameSync(claim,claim+'.held');
  try{
   const list=await (f.auto as any).listTasksForDisplay(UID);const row=list.find((t:any)=>t.id===f.task.id).routineStatus;
   expect(row.phase).toBe('awaiting_reconciliation');expect(row.executionStatus).toBeUndefined();expect(row.rootTaskId).toBeUndefined();
   expect(fs.readFileSync(file).equals(before)).toBe(true);await assertNoNewExecution(f);
  }finally{fs.renameSync(claim+'.held',claim);}
 });
 it.each(['stop','account'] as const)('cancels in-flight receipt work on %s before its ledger write',async change=>{
  const f=await held(false);f.auto.startScheduler();await f.auto.rescheduleAllForActiveUser();
  const facade=await import('../../../src/main/features/group_chat'),read=facade._readSubmitClaimStrict;
  let enter!:()=>void,release!:()=>void,finish!:()=>void;const entered=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r),finished=new Promise<void>(r=>finish=r);
  let paused=false;vi.spyOn(facade,'_readSubmitClaimStrict').mockImplementation(async(...args)=>{const result=await read(...args);if(!paused){paused=true;enter();await gate;}return result;});
  const reconcile=f.dispatch.reconcilePersonalBotRoutineRun;
  vi.spyOn(f.dispatch,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{try{return await reconcile(...args);}finally{finish();}});
  model.release!();await entered;const file=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(UID),before=fs.readFileSync(file);
  if(change==='stop')f.auto.stopScheduler();else (await import('../../../src/main/features/users')).activateUser('repair05-new-account');
  release();await finished;expect(fs.readFileSync(file).equals(before)).toBe(true);
  (await import('../../../src/main/features/users')).activateUser(UID);await idle(f.reserved.intendedConversationId);await assertNoNewExecution(f);
 });
 it('coalesces a burst of real root events while its first receipt read is held',async()=>{
  const f=await held(false);f.auto.startScheduler();await f.auto.rescheduleAllForActiveUser();
  const row=await f.row(),task=await (await import('../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(UID,row.rootTaskId!);
  const events=await import('../../../src/main/features/cogseed_backend/event-store'),actual=f.dispatch.reconcilePersonalBotRoutineRun;
  let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r);
  let count=0;const reconcile=vi.spyOn(f.dispatch,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{if(++count===1){enter();await gate;}return actual(...args);});
  const readTask=vi.spyOn(await import('../../../src/main/features/cogseed_backend/task-store'),'readCogSeedTask');
  await events.appendCogSeedTaskEvent(UID,task!.taskId,task!.sessionId,'model.delta',{text:'repair05 streamed text'});
  await new Promise<void>(resolve=>setImmediate(resolve));expect(readTask).not.toHaveBeenCalled();
  await events.appendCogSeedTaskEvent(UID,task!.taskId,task!.sessionId,'task.started',{repair05:'first'});await entered;
  for(let i=0;i<4;i++)await events.appendCogSeedTaskEvent(UID,task!.taskId,task!.sessionId,'task.started',{repair05:i});
  release();await vi.waitFor(()=>expect(reconcile).toHaveBeenCalledTimes(2));
  expect((await f.row()).phase).toBe('dispatched');model.release!();await idle(f.reserved.intendedConversationId);await assertNoNewExecution(f);
 });

});


describe('repair05 final commit fence',()=>{
 afterEach(async()=>{(await import('../../../src/main/features/auto_tasks')).stopScheduler();vi.useRealTimers();});
 it('does not announce an intended CID when the trial authority fails before conversation creation',async()=>{
  const f=await prepared(),events:unknown[]=[];
  const original=f.ledger.reserveRoutineRunV2;
  vi.spyOn(f.ledger,'reserveRoutineRunV2').mockImplementation(async(...args)=>{
   const value=await original(...args);
   if(args[1].trigger.kind==='trial'&&args[1].trigger.requestId==='req-repair05-no-create'){
    const config=JSON.parse(fs.readFileSync(f.location.configFile,'utf8'));config.personal_bot.control.generation++;
    fs.writeFileSync(f.location.configFile,JSON.stringify(config));
   }
   return value;
  });
  const remove=f.auto.subscribeFires(event=>events.push(event));
  try{
   expect(await f.auto.runTaskNow(UID,f.task.id,{requestId:'req-repair05-no-create'})).toMatchObject({ok:false});
   expect(await (await import('../../../src/main/features/chats')).listConversations(UID)).toHaveLength(0);
   expect(events).not.toContainEqual(expect.objectContaining({type:'conv_created'}));expect(model.calls).toHaveLength(0);
  }finally{remove();}
 });
 it.each(['stop','account'] as const)('does not rename configuration or emit dirty after %s during the actual temporary write',async change=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(2026,11,1,8));
  const auto=await import('../../../src/main/features/auto_tasks');
  const at=new Date(2026,11,1,9).toISOString();
  const made=await auto.createTask(UID,{content:'repair05 final write',title:'repair05 final write',schedule:{type:'one_time',at},recipient:{kind:'agent',id:AGENT,name:'Owner'},personal_bot:{agentId:AGENT,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,background_confirmed:true}});
  if(!made.ok)throw new Error(made.error);await auto.setTaskEnabled(UID,made.task.id,true);
  auto.startScheduler();await auto.rescheduleAllForActiveUser();
  const configFile=(await import('../../../src/main/util/project-layout')).globalAutoTaskLocation(UID,made.task.id).configFile;
  const dirty:unknown[]=[];auto._setSyncDirtyNotifierForTest((...args)=>dirty.push(args));
  const write=fsp.writeFile;let reached=false,before:Buffer|undefined;let dirtyAtBoundary=0;
  vi.spyOn(fsp,'writeFile').mockImplementation(async(...args)=>{
   const result=await write(...args);let candidate:any;try{candidate=JSON.parse(String(args[1]));}catch{return result;}
   if(!reached&&String(args[0]).includes(made.task.id)&&candidate.last_run_at===at&&candidate.enabled===false){
    reached=true;before=fs.readFileSync(configFile);dirtyAtBoundary=dirty.length;
    if(change==='stop')auto.stopScheduler();else (await import('../../../src/main/features/users')).activateUser('repair05-during-write');
   }
   return result;
  });syncBuiltinESMExports();
  try{
   vi.setSystemTime(new Date(at));await auto._onTimerFireForTest(UID,made.task.id).catch(()=>{});
   expect(reached,'real consumption configuration temporary write reached').toBe(true);
   expect(fs.readFileSync(configFile).equals(before!),'revoked callback cannot commit config rename').toBe(true);
   expect(dirty.length,'aborted consumption cannot notify sync dirty').toBe(dirtyAtBoundary);
  }finally{auto._setSyncDirtyNotifierForTest(null);vi.restoreAllMocks();syncBuiltinESMExports();(await import('../../../src/main/features/users')).activateUser(UID);}
 });
});


describe('DS04 execution routine final source', () => {
 it('invalidates the captured native submission fence when the lifecycle gate closes before dispatch', async () => {
  const f=await prepared(),facade=await import('../../../src/main/features/group_chat');
  const gate=await import('../../../src/main/features/assistant_lifecycle/store');
  const admission=await import('../../../src/main/features/assistant_lifecycle/admission');
  let current:(()=>boolean)|undefined;
  vi.spyOn(facade,'send').mockImplementation(async input=>{
   current=input.isCurrent;
   await admission.withAssistantLifecycleGateLock(UID,AGENT,()=>gate.writeAssistantLifecycleGate(UID,{
    schemaVersion:1,ownerId:UID,agentId:AGENT,state:'deletion_pending',revision:'e'.repeat(64),
    operationId:'op-execution-routine',updatedAt:new Date().toISOString(),
   }));
   return {ok:false,error:'synthetic final dispatch retained for inspection'} as any;
  });
  try {
   await f.dispatch.dispatchPersonalBotRoutineRun(UID,f.task.id,f.runKey);
   expect(current).toBeTypeOf('function');
   expect(()=>current!()).toThrow();
   expect(model.calls).toEqual([]);
  } finally {await gate.clearAssistantLifecycleGate(UID,AGENT);}
 });
});
