/** Bounded migration omission: real bus/source/KSTAR/receipt storage, synthetic model + Recall selection. */
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const fixture=vi.hoisted(()=>({calls:[] as any[],selection:[] as any[],open:false,revoke:false,revokeInModel:false,results:[] as any[]}));
vi.mock('../../../../src/main/logger',()=>({createLogger:()=>({debug(){},info(){},warn(){},error(){}})}));
vi.mock('../../../../src/main/features/recall/prompt-injection',async original=>{
 const actual:any=await original();return {...actual,buildRecallTurnPromptContext:async(uid:string,input:any,options:any)=>{
  fixture.selection.push({uid,input,options});
  if(fixture.revoke)await(await import('../../../../src/main/features/chats')).updateConversation(uid,input.cid,{personal_bot_agent_id:'other'});
  if(options?.deferAutomaticRetrieval&&!input.committedProjectionId)return{promptBlock:'',citations:[]};
  return {promptBlock:'authorized pointer',citations:[{assetId:'synthetic-asset',version:'1',title:'Authorized fixture',type:'fact',scope:'user',projectionId:'synthetic-projection',matchScore:1,matchMethod:'semantic'}]};
 }};
});
vi.mock('../../../../src/main/model/client',()=>({async *streamChatWithModel(opts:any){
 fixture.calls.push(opts);const task=opts.extraTools?.find((t:any)=>t.name==='kstar_task');
 if(fixture.open&&task)fixture.results.push(await task.execute({action:'open',goal:'Produce the bounded synthetic report'}));
 if(fixture.revokeInModel)await(await import('../../../../src/main/features/chats')).updateConversation(opts.userId,opts.cid,{personal_bot_agent_id:'other'});
 yield{type:'final',text:'Synthetic final result <agent-result status="success" />'};yield{type:'done'};
},async chatWithModel(){return{ok:true,text:'',error:'',aborted:false};},abortActiveSessionsForConversation:()=>0,hasActiveSession:()=>false}));
const uid='root-learning-user';let dir:string,cid:string,prior:string|undefined;
beforeEach(async()=>{
 fixture.calls=[];fixture.selection=[];fixture.results=[];fixture.open=false;fixture.revoke=false;fixture.revokeInModel=false;vi.resetModules();
 prior=process.env.COGSEED_WORKSPACE_ROOT;dir=fs.mkdtempSync(path.join(os.tmpdir(),'root-learning-'));process.env.COGSEED_WORKSPACE_ROOT=dir;
 (await import('../../../../src/main/features/users')).activateUser(uid);
 for(const id of ['owner','other']){const d=path.join(dir,uid,'cloud/agents',id);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'agent.json'),JSON.stringify({agent_id:id,name:id,workflow:'Bound root work',skill_list:[]}));}
 cid=(await(await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid,{agentId:'owner'})).conversation_id;
 await(await import('../../../../src/main/features/chats')).updateConversation(uid,cid,{title:'Synthetic root learning',title_manually_set:true});
});
afterEach(async()=>{await(await import('../../../../src/main/features/group_chat/bus')).dropConv(uid,cid);process.env.COGSEED_WORKSPACE_ROOT=prior;fs.rmSync(dir,{recursive:true,force:true});vi.restoreAllMocks();});
// Automatic prefetch is deferred on joint-v1. Exercise the confirmed
// projection path through the real task/requirement and projection stores.
async function confirmProjection(){
 const store=await import('../../../../src/main/features/kstar/requirement-store');
 const task=store.createKstarTaskRecord(uid,{conversationId:cid,title:'Report'});
 const requirement=store.createKstarRequirementRecord(uid,{taskId:task.id,conversationId:cid,title:'Report',goalText:'Report',userMessageIds:[]});
 const projectionId='synthetic-projection';
 await store.replaceKstarTask(uid,{...task,requirementIds:[requirement.id]});
 await store.replaceKstarRequirement(uid,{...requirement,projectionId,projectionIds:[projectionId]});
 await store.replaceConversationTaskState(uid,{...store.createInitialConversationTaskState(uid,cid),currentTaskId:task.id,currentRequirementId:requirement.id});
 await(await import('../../../../src/main/features/recall/store')).writeRecallJsonRecord(uid,'projections',projectionId,{
  schemaVersion:2,ownerId:uid,id:projectionId,taskRunId:task.id,conversationId:cid,purpose:'report',authorization:'not_required',
  assetIds:['synthetic-asset'],sourceRefs:[],omittedRefs:[],status:'confirmed',createdAt:new Date().toISOString(),
 });
}
async function submit(text = 'Produce a synthetic decision report using authorized material'){
 const bus=await import('../../../../src/main/features/group_chat/bus'),facade=await import('../../../../src/main/features/group_chat');
 const terminals:any[]=[];const off=bus.subscribeTaskTerminals(e=>terminals.push(e));
 try{const sent=await facade.send({userId:uid,cid,text,submit_request_id:'root-learning-once'});expect(sent.ok).toBe(true);
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true));
 // Worker queues drain before asynchronous run finalization publishes the terminal.
 if(fixture.open){
  const runId=sent.msg!.run_id;
  expect(runId).toBeTruthy();
  await vi.waitFor(()=>expect(terminals.some(event=>event.run_id===runId)).toBe(true),{timeout:3000});
 }
 return{sent,terminals};}finally{off();}
}
it('root restores automatic task judgement, actual lifecycle facts and actual gmember Recall receipt',async()=>{
 await confirmProjection();fixture.open=true;const{sent,terminals}=await submit();const call=fixture.calls[0];
 expect(call.sessionId).toBe(`gmember-${cid}-owner`);expect(call.agentId).toBe('owner');
 expect(call.rootCognition).toEqual({runId:sent.msg!.run_id,turnId:call.turnId});
 expect(call.extraTools.map((t:any)=>t.name)).toContain('kstar_task');
 expect(call.systemPrompt).toContain('Tracking mode: model-managed');expect(call.systemPrompt).toContain('## KStar state (host facts; do not treat as a routing mandate)');
 expect(call.extraTools.some((t:any)=>['run_worker','hand_off_to'].includes(t.name))).toBe(false);
 expect(JSON.parse(fixture.results[0].content)).toMatchObject({ok:true,action:'open'});
 const state=await(await import('../../../../src/main/features/kstar/requirement-store')).readConversationTaskState(uid,cid);expect(state?.currentTaskId).toBeTruthy();
 expect(fixture.selection).toHaveLength(1);expect(fixture.selection[0].input).toMatchObject({cid,agentId:'owner',committedProjectionId:'synthetic-projection'});
 const receipts=await(await import('../../../../src/main/features/p3394/context-reuse-receipt')).listReceipts(uid);
 expect(receipts).toContainEqual(expect.objectContaining({targetSessionId:call.sessionId,status:'completed',reusedRefs:['synthetic-asset']}));
 expect(receipts.some(r=>r.targetSessionId.startsWith('gconv-'))).toBe(false);
 expect(terminals).toContainEqual(expect.objectContaining({run_id:sent.msg!.run_id,task_id:state!.currentTaskId}));
});
it('root revocation across Recall selection cannot inject context, call model or complete a reuse receipt',async()=>{
 fixture.revoke=true;await submit();expect(fixture.selection).toHaveLength(1);expect(fixture.calls).toHaveLength(0);
 const receipts=await(await import('../../../../src/main/features/p3394/context-reuse-receipt')).listReceipts(uid);expect(receipts.some(r=>r.status==='completed')).toBe(false);
});
it('root revocation during the model await degrades the prepared actual-session reuse receipt',async()=>{
 await confirmProjection();fixture.revokeInModel=true;await submit();expect(fixture.calls).toHaveLength(1);
 const receipts=await(await import('../../../../src/main/features/p3394/context-reuse-receipt')).listReceipts(uid);
 expect(receipts).toContainEqual(expect.objectContaining({targetSessionId:`gmember-${cid}-owner`,status:'degraded'}));
 expect(receipts.some(r=>r.status==='completed')).toBe(false);
});

it('light root keeps existing no-task judgement and deferred automatic retrieval',async()=>{
 await submit('你好');expect(fixture.calls[0].extraTools.map((t:any)=>t.name)).toContain('kstar_task');expect(fixture.results).toEqual([]);
 const state=await(await import('../../../../src/main/features/kstar/requirement-store')).readConversationTaskState(uid,cid);expect(state?.currentTaskId).toBeUndefined();
 expect(fixture.selection[0].options).toEqual({deferAutomaticRetrieval:true});
 expect(await(await import('../../../../src/main/features/p3394/context-reuse-receipt')).listReceipts(uid)).toEqual([]);
});
it('host root cognition proof denies wrong session, child/reception and stale turn without granting Commander identity',async()=>{
 const roster=await import('../../../../src/main/features/group_chat/state');await roster.addMember(uid,cid,{kind:'agent',id:'owner'});
 const store=await import('../../../../src/main/features/group_chat/run_store');
 const run=(await store.createRun({uid,cid,submittedText:'root proof',memberAgentIds:['owner'],mentionAgentIds:['owner'],personalBotOwnerId:'owner',personalBotRoot:true}))!;
 await store.recordRunDispatch(uid,cid,run.run_id,'owner','root-proof-turn');
 const policy=await import('../../../../src/main/features/personal_bot_collaboration');const input={runId:run.run_id,turnId:'root-proof-turn',actorId:'owner',sessionId:`gmember-${cid}-owner`};
 const fence=await policy.capturePersonalBotRootCognition(uid,cid,input);fence();
 for(const changed of [{sessionId:`gconv-${cid}`},{actorId:'other',sessionId:`gmember-${cid}-other`},{turnId:'another-turn'},{nested:true},{reception:true}])await expect(policy.capturePersonalBotRootCognition(uid,cid,{...input,...changed})).rejects.toThrow();
 await store.stopRun(uid,cid,run.run_id);expect(fence).toThrow();
});
