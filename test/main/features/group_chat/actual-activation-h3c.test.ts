/** H3c actual installed production composition. Main, runner, SDK, bus,
 * Gateway, Hub, app-wiring and HTTP executor are real. Only provider transport
 * and auth-entry discovery/launch consent use isolated fixture replacements. */
import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import http from 'node:http';import net from 'node:net';
vi.mock('electron',()=>({app:{isPackaged:false},BrowserWindow:vi.fn(),dialog:{},shell:{}}));
vi.mock('../../../../src/main/features/local_agents/launch_confirm',()=>({requestLaunchConfirm:async()=>true}));
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return{promise,resolve};}
let uid:string,cid:string,nativeForm:boolean,handoffMode:boolean,externalHandoff:boolean,editCommander:boolean,draftCommander:boolean,serial=0;const fixtureRoot=fs.mkdtempSync(path.join(os.tmpdir(),'h3c-actual-'));
let lastHttpBody='',consumerErrors:string[]=[];
let dir:string,env:Record<string,string|undefined>,bus:any,store:any,sessions:any,wiring:any,handle:any,run:any;
let wireRequests:any[];
let peers:http.Server[],requests:Map<string,any>,builds:any[],streams:string[],nativeGate:ReturnType<typeof deferred>,finalGate:ReturnType<typeof deferred>;
const keys=['COGSEED_WORKSPACE_ROOT','COGSEED_VARIANT_BASE_DIR','COGSEED_RUNTIME_VARIANT','COGSEED_P3394_WAKE_GATE','COGSEED_P3394_PORT','COGSEED_P3394_TOKEN'];
async function port(){const s=net.createServer();await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));const n=(s.address() as any).port;await new Promise<void>(r=>s.close(()=>r()));return n;}
async function post(envelope:any){return new Promise<number>((resolve,reject)=>{const u=new URL(handle.endpoint);const req=http.request({hostname:u.hostname,port:u.port,path:'/p3394/envelope',method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>{lastHttpBody=body;resolve(res.statusCode!);});});req.on('error',reject);req.end(JSON.stringify({envelope}));});}
function terminal(actor:string,nonce='first'){const original=requests.get(actor),peer=actor+'-node';return{...original,message_id:`msg-bg-finished-${nonce}-${actor}`,idempotency_key:`idem-bg-finished-bg-${peer}-${original.task_id}`,reply_to:original.message_id,kind:'message',performative:'inform',sender:{agent_id:peer},recipients:[original.sender],payload:{parts:[{type:'text',text:actor+' actual result'}]},extensions:{background:{phase:'finished',job_id:`bg-${peer}-${original.task_id}`,outcome:'completed',summary:actor+' actual result'}}};}
beforeEach(async()=>{
 uid='h3c-actual-'+(++serial);dir=fixtureRoot;fs.mkdirSync(dir,{recursive:true});env=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 process.env.COGSEED_WORKSPACE_ROOT=dir;process.env.COGSEED_VARIANT_BASE_DIR=dir;process.env.COGSEED_RUNTIME_VARIANT='cogseed';process.env.COGSEED_P3394_WAKE_GATE='0';process.env.COGSEED_P3394_PORT=String(await port());process.env.COGSEED_P3394_TOKEN='fixture-token';
 cid='h3c-actual-conversation';nativeForm=false;handoffMode=false;externalHandoff=false;editCommander=false;draftCommander=false;peers=[];requests=new Map();wireRequests=[];builds=[];streams=[];nativeGate=deferred();finalGate=deferred();
 (await import('../../../../src/main/features/users')).activateUser(uid);
 vi.spyOn(await import('../../../../src/main/features/auth'),'pickChatEntryGroupForUser').mockResolvedValue([{entryId:'fixture',profileId:'fixture',provider:'openai',model:'gpt-4o',apiKey:'synthetic-not-a-key'}]);
 const paths=await import('../../../../src/main/paths');
 for(const id of ['owner','first','second']){const d=paths.agentDir(uid,id);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'agent.json'),JSON.stringify({agent_id:id,name:id,workflow:'fixture',created_at:'t',updated_at:'t',...(id==='owner'?{}:{runtime:{kind:'p3394-gateway',cli:id+'-node'}})}));}
 await(await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
 const state=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','first','second'])await state.addMember(uid,cid,{kind:'agent',id,name:id});
 sessions=await import('../../../../src/main/model/core-agent/session-store');bus=await import('../../../../src/main/features/group_chat/bus');store=await import('../../../../src/main/features/group_chat/run_store');wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');
 handle=await wiring.maybeStartP3394Bridge();expect(handle).not.toBeNull();
 consumerErrors=[];const hub=wiring.getP3394OutboundHub(),installed=hub.ownedBackgroundConsumer;hub.ownedBackgroundConsumer=async(...args:any[])=>{try{return await installed(...args);}catch(error){consumerErrors.push(error instanceof Error ? error.stack||String(error) : String(error));throw error;}};
 const {buildP3394BridgeManifest}=await import('../../../../src/main/features/p3394_bridge/manifest');
 for(const id of ['first','second']){const node=id+'-node';const manifest=buildP3394BridgeManifest({agent_id:node,name:node,workflow:'',category:'general',description_zh:'',description_en:''} as any);expect(manifest.ok).toBe(true);
  const server=http.createServer((req,res)=>{if(req.method==='GET'){res.end(JSON.stringify({ok:true,manifest:(manifest as any).manifest}));return;}let body='';req.on('data',c=>body+=c);req.on('end',()=>{const original=JSON.parse(body).envelope;wireRequests.push(original);requests.set(id,original);res.end(JSON.stringify({ok:true}));void post({...original,message_id:original.message_id+'-accept',idempotency_key:original.idempotency_key+'-accept',reply_to:original.message_id,kind:'message',performative:'inform',sender:{agent_id:node},recipients:[original.sender],payload:{parts:[{type:'text',text:id+' accepted progress'}]},extensions:{background:{phase:'accepted',job_id:`bg-${node}-${original.task_id}`}}});});});peers.push(server);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  expect(handle.registry.register({identity:{agent_id:node,display_name:node},manifest:(manifest as any).manifest,endpoints:['http://127.0.0.1:'+(server.address() as any).port]}).ok).toBe(true);
 }
 const module=await import('../../../../src/main/model/core-agent/runner'),original=module.buildRunner;
 vi.spyOn(module,'buildRunner').mockImplementation(async(options:any)=>{builds.push(options);const built=await original(options);let round=0;
  vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'fixture transport',validateAuth:async()=>true,async *stream(){streams.push(options.agentId||'commander');
   if(options.agentId==='owner' && options.completionPolicy && editCommander) {
    const call=!draftCommander && round++===0;
    yield{type:'message_end',model:built.modelId,usage:{},stopReason:call?'tool_use':'end_turn',
      content:call?['first','second'].map(id=>({type:'tool_use',id:'edited-'+id,name:'dispatch_to',input:{to:id,message:id+' work',kstar:'skip',access_mode:'read'}}))
        :[{type:'text',text:(draftCommander?'initial draft':'edited personal result')+' <agent-result status="success" />'}]};
    return;
   }
   if(options.agentId){await nativeGate.promise;yield{type:'message_end',model:built.modelId,usage:{},stopReason:'end_turn',content:[{type:'text',text:nativeForm?'<agent-input-form>\n'+JSON.stringify({fields:[{id:'period',label:'Period',type:'text',required:true}]})+'\n</agent-input-form>':'native actual result'}]};return;}
   if(editCommander){if(draftCommander){yield{type:'message_end',model:built.modelId,usage:{},stopReason:'end_turn',content:[{type:'text',text:'original ordinary commander draft'}]};return;}
    yield{type:'message_end',model:built.modelId,usage:{},stopReason:round++===0?'tool_use':'end_turn',content:round===1?[{type:'tool_use',id:'edited-dispatch',name:'dispatch_to',input:{to:'first',message:'edited ordinary work',kstar:'skip',access_mode:'read'}}]:[{type:'text',text:'edited ordinary final'}]};return;}
   if(externalHandoff){yield{type:'message_end',model:built.modelId,usage:{},stopReason:'tool_use',content:[{type:'tool_use',id:'external-final',name:'hand_off_to',input:{to:'first',message:'ordinary final',kstar:'skip',access_mode:'read'}}]};return;}
   if(round++===0){yield{type:'message_end',model:built.modelId,usage:{},stopReason:'tool_use',content:['owner','first','second'].map(id=>({type:'tool_use',id:id+'-call',name:'dispatch_to',input:{to:id,message:id+' work',kstar:'skip',access_mode:'read'}}))};return;}
   if(handoffMode){yield{type:'message_end',model:built.modelId,usage:{},stopReason:'tool_use',content:[{type:'tool_use',id:'final-owner',name:'hand_off_to',input:{to:'owner',message:'deliver final',kstar:'skip',access_mode:'read'}}]};return;}
   await finalGate.promise;yield{type:'message_end',model:built.modelId,usage:{},stopReason:'end_turn',content:[{type:'text',text:'actual parent final'}]};
  }} as any));return built;});
 run=await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'actual request',memberAgentIds:['owner','first','second'],externalAgentIds:['first','second'],mentionAgentIds:['owner','first','second']});
});
afterEach(async()=>{nativeGate.resolve();finalGate.resolve();const retiring=bus?._cidStateForTest(uid,cid);await bus?.dropConv(uid,cid);await wiring?.stopP3394Bridge();if(retiring)await vi.waitFor(()=>{expect(retiring.nestedWorkers.size).toBe(0);expect(retiring.nestedTurns.size).toBe(0);},{timeout:5000,interval:10});for(const p of peers){p.closeAllConnections();await new Promise<void>(r=>p.close(()=>r()));}sessions?._evictAll();vi.restoreAllMocks();for(const k of keys){if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];}fs.rmSync(dir,{recursive:true,force:true});});
async function start(){await bus.enqueue({uid,cid,fromActorId:'user',text:'actual request',forceTo:['commander'],runId:run.run_id,member_snapshot:{...(run.input_snapshot.personal_bot_owner_id?{personal_bot_owner_id:'owner'}:{}),member_agent_ids:['owner','first','second'],external_agent_ids:['first','second'],mention_agent_ids:['owner','first','second']}});await vi.waitFor(()=>expect(builds.some(b=>!b.agentId)).toBe(true),{timeout:10000,interval:10});expect(builds.find(b=>!b.agentId).completionPolicy).toBeDefined();await vi.waitFor(()=>expect(requests.size).toBe(2),{timeout:10000,interval:10});await vi.waitFor(async()=>{const r=await store.readRun(uid,cid,run.run_id);expect(r.execution_ledger.executions.filter((e:any)=>e.kind==='external'&&e.progress)).toHaveLength(2);},{timeout:10000,interval:10});}
it('H3c installed actual callbacks and consumer ACK own call before native/other external and parent model',async()=>{
 await start();expect(builds.find(b=>!b.agentId).completionPolicy).toBeDefined();const loads=vi.spyOn(sessions,'getSession');
 let saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.policyBatches[0].captures).toHaveLength(3);
 expect(saved.execution_ledger.executions.filter((e:any)=>e.kind==='external').every((e:any)=>e.policy&&!e.settlement)).toBe(true);
 const ack=await post(terminal('first'));expect(ack).toBe(200);
 saved=await store.readRun(uid,cid,run.run_id);const first=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');expect(first.settlement).toMatchObject({terminal:'done'});
 expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')).toBe(true);
 expect(saved.actors.find((a:any)=>a.agent_id==='second').terminal).toBe('pending');expect(saved.actors.find((a:any)=>a.agent_id==='owner').terminal).toBe('pending');expect(streams.filter(x=>x==='commander')).toHaveLength(1);expect(loads.mock.calls.filter(([sid])=>sid===builds.find(b=>!b.agentId).sessionId)).toEqual([]);
 expect(await post(terminal('first','retry'))).toBe(200);
 nativeGate.resolve();expect(await post(terminal('second'))).toBe(200);finalGate.resolve();
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
 saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions.every((e:any)=>e.settlement)).toBe(true);expect(saved.actors.filter((a:any)=>a.produced?.messages===1)).toHaveLength(3);
 expect(requests.size).toBe(2);expect(streams.filter(x=>x==='commander')).toHaveLength(2);expect(saved.execution_ledger.continuations).toHaveLength(1);expect(saved.execution_ledger.continuations[0].state).toBe('settled');expect(saved.execution_ledger.continuations.some((c:any)=>c.state==='owed')).toBe(false);expect(loads.mock.calls.filter(([sid])=>sid===builds.find(b=>!b.agentId).sessionId)).toEqual([]);
},20000);

async function ordinary(targets=['owner','first','second']){cid='h3c-ordinary';await(await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid});const state=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','first','second'])await state.addMember(uid,cid,{kind:'agent',id,name:id});run=await store.createRun({uid,cid,submittedText:'actual request',memberAgentIds:targets,externalAgentIds:targets.filter(id=>id!=='owner'),mentionAgentIds:targets});}
it('H3c actual ordinary nested declared parents use their installed policy and preserve native behavior',async()=>{
 await ordinary();await start();expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);nativeGate.resolve();expect(await post(terminal('second'))).toBe(200);finalGate.resolve();await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions.every((e:any)=>e.policy&&e.settlement)).toBe(true);
},20000);
it('H3c actual native form retains waiting_user obligation without holding external ACK or resuming it',async()=>{
 nativeForm=true;nativeGate.resolve();await start();await vi.waitFor(async()=>{const r=await store.readRun(uid,cid,run.run_id);expect(r.actors.find((a:any)=>a.agent_id==='owner').reason).toBe('waiting_user');},{timeout:10000,interval:10});
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);expect(await post(terminal('second'))).toBe(200);
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.parentResults).toHaveLength(3);expect(saved.execution_ledger.continuations).toEqual([]);expect(saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='owner').settlement).toBeUndefined();
 const task=await(await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='owner').owner.observedTaskId);expect(task.status).toBe('waiting_user');finalGate.resolve();
},20000);
it('H3c actual direct flat binding preserves original legacy phase2 delivery without strong admission',async()=>{
 await ordinary(['first']);await bus.enqueue({uid,cid,fromActorId:'user',text:'actual direct external request',forceTo:['first'],runId:run.run_id,member_snapshot:{member_agent_ids:['first'],external_agent_ids:['first'],mention_agent_ids:['first']}});await vi.waitFor(()=>expect(requests.has('first')).toBe(true),{timeout:10000,interval:10});await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');const job=jobs.loadBackgroundJobs(uid).find(j=>j.conversation_id===cid);expect(job.hostBinding.executionId).toBe('turn-'+job.hostBinding.turnId);expect(job.hostBinding.parentInvocation).toBeUndefined();
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);expect(jobs.getBackgroundJob(uid,job.job_id).state).toBe('delivered');expect(builds).toHaveLength(0);
},20000);
it.each(['completed','legacy','mismatched-terminal-time','failed','rebound'])('H3c direct result arriving during foreground root completion checks %s',async variant=>{
 const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
 const pending=deferred(),release=deferred(),completed=deferred();
 const converge=tasks.convergeCogSeedTaskForRun;
 let verified=false,afterTask:any;
 vi.spyOn(tasks,'convergeCogSeedTaskForRun').mockImplementation(async(user,input)=>{
  pending.resolve();await release.promise;
  try{
   const result=await converge(user,variant==='failed'?{...input,outcome:'failed'}:input);
   if(result&&variant==='legacy')await tasks.updateCogSeedTask(user,result.taskId,row=>{
    const legacy={...row};delete legacy.terminalAt;return legacy;
   });
   if(result&&variant==='mismatched-terminal-time')await tasks.updateCogSeedTask(user,result.taskId,row=>({
    ...row,terminalAt:new Date(Date.parse(row.updatedAt)-1).toISOString(),
   }));
   if(result&&variant==='rebound')await tasks.updateCogSeedTask(user,result.taskId,row=>({...row,groupChatRunId:'other-run'}));
   return result;
  }finally{completed.resolve();}
 });
 try{
  await ordinary(['first']);
  await bus.enqueue({uid,cid,fromActorId:'user',text:'root completing',forceTo:['first'],runId:run.run_id,
   member_snapshot:{member_agent_ids:['first'],external_agent_ids:['first'],mention_agent_ids:['first']}});
  await pending.promise;
  const read=tasks.readCogSeedTask;
  vi.spyOn(tasks,'readCogSeedTask').mockImplementation(async(user,id)=>{
   const before=await read(user,id);
   if(before?.groupChatRunId===run.run_id&&!before.parentTaskId&&!verified){
    verified=true;release.resolve();await completed.promise;
    afterTask=await read(user,id);
    expect(before.status).toBe('running');
   }
   return before;
  });
  expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(variant==='completed'||variant==='legacy'?200:400);
  expect(verified).toBe(true);
  expect(afterTask.status).toBe(variant==='failed'?'failed':'completed');
  if(variant==='completed')expect(afterTask.terminalAt).toBe(afterTask.updatedAt);
  if(variant==='legacy')expect(afterTask.terminalAt).toBeUndefined();
  if(variant==='mismatched-terminal-time')expect(afterTask.terminalAt).not.toBe(afterTask.updatedAt);
  expect(afterTask.groupChatRunId).toBe(variant==='rebound'?'other-run':run.run_id);
  expect(builds).toHaveLength(0);
 }finally{release.resolve();}
},20000);
it('H3c delivered replay revalidates actual current permission instead of transport-only dedupe',async()=>{
 await start();expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'first',false);expect(await post(terminal('first','revoked'))).toBe(400);
},20000);

it.each(['stop','wrong-uid','generation-away-back','latest-attempt','permission','source','unknown','write-failure'])('H3c installed consumer denies %s using actual local state',async variant=>{
 await start();
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),receipts=await import('../../../../src/main/features/group_chat/execution-receipts');
 const saved=await store.readRun(uid,cid,run.run_id),e=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');
 const storage=await import('../../../../src/main/storage');let mutation=false,hold:ReturnType<typeof deferred>|undefined;
 if(variant==='stop')await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});
 if(variant==='wrong-uid'){
  const previous=handle;
  (await import('../../../../src/main/features/users')).activateUser(uid+'-foreign');
  expect(previous.assertCurrentAccount).toThrow(/account/);
  // Wait for serialized retirement and publication before testing HTTP rejection.
  handle=await wiring.maybeStartP3394Bridge();
  expect(handle).toBe(wiring.getP3394BridgeHandle());
  expect(handle.ownerUserId).toBe(uid+'-foreign');
  handle.assertCurrentAccount();
 }
 if(variant==='latest-attempt'){const f=(await import('../../../../src/main/features/group_chat/collaboration')).collaborationPaths(uid,cid).runFile(e.owner.workflowRunId),r=JSON.parse(fs.readFileSync(f,'utf8'));const step=r.steps.find((s:any)=>s.id===e.owner.workflowStepId);step.attempts.push({...step.attempts.at(-1),attempt:step.attempts.at(-1).attempt+1});fs.writeFileSync(f,JSON.stringify(r));}
 if(variant==='permission')(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'first',false);
 if(variant==='source'){const f=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile;const rows=fs.readFileSync(f,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(r=>r.id===e.owner.parentInvocation.sourceMessageId).deleted_at='fixture deletion';fs.writeFileSync(f,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
 if(variant==='unknown')await store.updateRun(uid,cid,run.run_id,(r:any)=>{r.actors.find((a:any)=>a.agent_id==='first').reason='p3394_execution_uncertain';return r;});
 if(variant==='write-failure'){const original=storage.writeJson;vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any,...rest:any[])=>{if(file===store.runFileOf(uid,cid,run.run_id)&&value.execution_ledger?.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')){mutation=true;throw new Error('fixture definite canonical write failure');}return original(file,value,...rest);});}
 if(variant==='generation-away-back'){const original=receipts.readOriginalExternalDelivery;hold=deferred();vi.spyOn(receipts,'readOriginalExternalDelivery').mockImplementation(async(...args:any[])=>{const result=await original(...args);mutation=true;(await import('../../../../src/main/features/users')).activateUser(uid+'-away');sessions._evictAll();(await import('../../../../src/main/features/users')).activateUser(uid);return result;});}
 try{
  expect(await post(terminal('first')),lastHttpBody).toBe(400);
  if(variant==='write-failure'||variant==='generation-away-back')expect(mutation,lastHttpBody+' '+JSON.stringify(consumerErrors)).toBe(true);
  const original=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===e.owner.executionId);
  expect(original?.state).not.toBe('delivered');
  if(variant==='wrong-uid'){
   expect(original).toBeDefined();
   expect(jobs.loadBackgroundJobs(uid+'-foreign')).toEqual([]);
   const after=await store.readRun(uid,cid,run.run_id);
   expect(after.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')).toBe(false);
   expect(after.execution_ledger.continuations).toEqual([]);
   expect(streams.filter(x=>x==='commander')).toHaveLength(1);
   expect(wireRequests.filter(r=>r.kind==='task')).toHaveLength(2);
  }
 }
 finally{(await import('../../../../src/main/features/users')).activateUser(uid);hold?.resolve();}
},20000);
it('H3c installed replay rejects stale source readback at the final authority fence',async()=>{
 await start();expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 const storage=await import('../../../../src/main/storage'),layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid),original=storage.readJsonl;
 const rows=await original(layout.messageFile,0);const saved=await store.readRun(uid,cid,run.run_id),e=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');let injected=false;
 vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{if(file!==layout.messageFile)return original(file,...args);if(!injected){injected=true;const changed=rows.map((r:any)=>r.id===e.owner.parentInvocation.sourceMessageId?{...r,deleted_at:'fixture source deleted after async snapshot'}:r);fs.writeFileSync(file,changed.map((r:any)=>JSON.stringify(r)).join('\n')+'\n');}return structuredClone(rows);});
 expect(await post(terminal('first','stale-read'))).toBe(400);expect(injected).toBe(true);
},20000);

it('H3c actual silent native owner-final retires both exact original plans without owed duplicate',async()=>{
 handoffMode=true;nativeGate.resolve();await start();expect(await post(terminal('first')),JSON.stringify(consumerErrors)).toBe(200);expect(await post(terminal('second')),JSON.stringify(consumerErrors)).toBe(200);
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
 await vi.waitFor(()=>{const state=bus._cidStateForTest(uid,cid);expect(state.backgroundWrites.size).toBe(0);expect(state.finalizingMemberRuns.size).toBe(0);},{timeout:10000,interval:10});
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.owner_final_delivery_step_id).toBeTruthy();expect(saved.execution_ledger.policyBatches).toHaveLength(2);
 expect(saved.execution_ledger.continuations).toHaveLength(2);expect(saved.execution_ledger.continuations.every((c:any)=>c.state==='settled')).toBe(true);
 for(const c of saved.execution_ledger.continuations)expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,c.id)).toBe('settled');
 expect(requests.size).toBe(2);expect(streams.filter(x=>x==='commander')).toHaveLength(2);
},20000);
it('H3c missing declared strong parent cannot enter flat legacy wire',async()=>{
 const result=await(await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn')).runP3394GatewayTurn({uid,cid,agent:{agent_id:'first',name:'first'},executionId:'turn-unsupported',turnId:'unsupported',runId:run.run_id,workflowStepId:'declared-step',workflowRunId:'declared-workflow',workflowAttempt:1,cli:'first-node',prompt:'no original parent proof'});
 expect(result.error).toBe('p3394_parent_invocation_invalid');expect(requests.size).toBe(0);
},20000);
it('H3c fresh native-primary proof rejects warmed catalog after actual owner runtime change',async()=>{
 await start();const agents=await import('../../../../src/main/features/agents');await agents.listAgentsForUser(uid);
 const file=path.join((await import('../../../../src/main/paths')).agentDir(uid,'owner'),'agent.json'),raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.runtime={kind:'p3394-gateway',cli:'first-node'};fs.writeFileSync(file,JSON.stringify(raw));
 expect(await post(terminal('first'))).toBe(400);
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')).toBe(false);
},20000);

async function explicitRetryStart(){
 const retryId='retry-h3c-original';
 await store.stopRun(uid,cid,run.run_id,{agentIds:['first'],reason:'user_stopped'});
 const reopened=await store.prepareRunRetry(uid,cid,run.run_id,['first'],retryId);expect(reopened.retry_agent_ids).toEqual(['first']);
 await bus.enqueue({uid,cid,fromActorId:'user',text:'actual request',forceTo:['commander'],runId:run.run_id,member_snapshot:{personal_bot_owner_id:'owner',member_agent_ids:['owner','first','second'],external_agent_ids:['first','second'],mention_agent_ids:['owner','first','second']}});
 await vi.waitFor(()=>expect(requests.has('first')).toBe(true),{timeout:10000,interval:10});
 await vi.waitFor(async()=>{const saved=await store.readRun(uid,cid,run.run_id),e=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');expect(e.owner.retryOperationId).toBe(retryId);expect(e.progress).toBeDefined();},{timeout:2000,interval:10});
 await vi.waitFor(()=>expect(requests.size).toBe(2),{timeout:10000,interval:10});
 const saved=await store.readRun(uid,cid,run.run_id);return saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');
}
it('H3c retry revision actual strong explicit retry retains full LOCAL owner then canonical ACK and nonce replay without another wire',async()=>{
 const e=await explicitRetryStart();expect(e.owner.retryOperationId).toBe('retry-h3c-original');
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===e.owner.executionId);
 expect(job.hostBinding.retryOperationId).toBeUndefined();
 const receipts=await import('../../../../src/main/features/group_chat/execution-receipts');
 await expect(receipts.retainOriginalExternalAcceptance(uid,{...e.owner,retryOperationId:'retry-conflict'},e.progress.text,job.job_id)).rejects.toThrow();
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 const first=await store.readRun(uid,cid,run.run_id);expect(first.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')).toBe(true);expect(first.actors.find((a:any)=>a.agent_id==='first').produced.messages).toBe(1);
 expect(await post(terminal('first','explicit-retry-replay'))).toBe(200);const replay=await store.readRun(uid,cid,run.run_id);
 expect(replay.execution_ledger.executions.find((x:any)=>x.owner.executionId===e.owner.executionId)).toEqual(first.execution_ledger.executions.find((x:any)=>x.owner.executionId===e.owner.executionId));
 expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(2);expect(replay.actors.find((a:any)=>a.agent_id==='first').produced.messages).toBe(1);
},20000);
it('H3c retry revision stale original retry cannot adopt a newer LOCAL retry or ACK its retained terminal',async()=>{
 const e=await explicitRetryStart();
 await store.stopRun(uid,cid,run.run_id,{agentIds:['first'],reason:'user_stopped'});
 const reopened=await store.prepareRunRetry(uid,cid,run.run_id,['first'],'retry-h3c-new-owner');expect(reopened.run.actors.find((a:any)=>a.agent_id==='first').retry_operation_id).toBe('retry-h3c-new-owner');
 expect(await post(terminal('first'))).toBe(400);expect(await post(terminal('first','stale-original-replay'))).toBe(400);
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');expect(jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===e.owner.executionId).state).not.toBe('delivered');
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='first-call')).toBe(false);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(2);
},20000);

async function specNoRunFlat(edit=false){
 cid='h3c-spec-no-run';await(await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid});await(await import('../../../../src/main/features/group_chat/state')).addMember(uid,cid,{kind:'agent',id:'first',name:'first'});
 let source=await bus.enqueue({uid,cid,fromActorId:'user',text:'original no Run direct request',forceTo:['first']});
 await vi.waitFor(()=>expect(requests.has('first')).toBe(true),{timeout:10000,interval:10});await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
 if(edit){
   // FIFO quiescence precedes the durable foreground completion. Editing
   // during that gap must remain forbidden, just as it is in the renderer.
   const group = await import('../../../../src/main/features/group_chat/index');
   await vi.waitFor(async () => expect((await group.runtimeStatus(uid, cid)).processing).toBe(false),
     { timeout: 5000, interval: 20 });
   const old=requests.get('first').message_id;const changed=await group.replaceUserMessage({userId:uid,cid,messageId:source.id,text:'edited actual direct request'});expect(changed.ok,changed.error).toBe(true);source=changed.msg;await vi.waitFor(()=>expect(requests.get('first').message_id).not.toBe(old),{timeout:10000,interval:10});await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});}
 await vi.waitFor(()=>{const state=bus._cidStateForTest(uid,cid);expect(state.backgroundWrites.size).toBe(0);expect(state.finalizingMemberRuns.size).toBe(0);},{timeout:5000,interval:10});
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.sourceMessageId===source.id);expect(source.run_id).toBeUndefined();expect(job.hostBinding.parentInvocation).toBeUndefined();expect(await store.readRun(uid,cid,job.hostBinding.runId)).toBeNull();return{source,job,jobs};
}
it.each([false,true])('H3c SPEC actual no-Run flat edit-resend=%s delivers without creating a persistent Run',async edit=>{
 const {job,jobs}=await specNoRunFlat(edit);expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);expect(jobs.getBackgroundJob(uid,job.job_id).state).toBe('delivered');expect(await store.readRun(uid,cid,job.hostBinding.runId)).toBeNull();expect(builds).toHaveLength(0);
},20000);
it.each(['task-turn','source-run'])('H3c SPEC actual no-Run flat rejects changed original identity %s',async variant=>{
 const {source,job,jobs}=await specNoRunFlat();
 if(variant==='task-turn'){const file=(await import('../../../../src/main/features/cogseed_backend/paths')).cogseedTaskFile(uid,job.hostBinding.observedTaskId),raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.groupChatTurnId='different-current-turn';fs.writeFileSync(file,JSON.stringify(raw));}
 else{const file=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile,rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(r=>r.id===source.id).run_id=job.hostBinding.runId;fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}expect(await post(terminal('first'))).toBe(400);expect(jobs.getBackgroundJob(uid,job.job_id).state).not.toBe('delivered');
},20000);
it.each(['source-delete','run-stop','space-change','index-delete','member-removed','invalid-summary','participant-summary','unrelated-sibling'])('H3c SPEC actual flat held final readback validates %s',async variant=>{
 await ordinary(['first']);const source=await bus.enqueue({uid,cid,fromActorId:'user',text:'flat race original',forceTo:['first'],runId:run.run_id,member_snapshot:{member_agent_ids:['first'],external_agent_ids:['first'],mention_agent_ids:['first']}});await vi.waitFor(()=>expect(requests.has('first')).toBe(true),{timeout:10000,interval:10});await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
 await vi.waitFor(()=>{const state=bus._cidStateForTest(uid,cid);expect(state.backgroundWrites.size).toBe(0);expect(state.finalizingMemberRuns.size).toBe(0);},{timeout:5000,interval:10});
 const entered=deferred(),release=deferred(),storage=await import('../../../../src/main/storage'),layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid),projection=bus.appendProjectedAgentMessage,read=storage.readJsonl;let projected=false,injected=false;
 vi.spyOn(bus,'appendProjectedAgentMessage').mockImplementation(async(input:any)=>{const result=await projection(input);projected=true;return result;});
 vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{const rows=await read(file,...args);if(projected&&!injected&&file===layout.messageFile){injected=true;entered.resolve();await release.promise;}return rows;});
 const ack=post(terminal('first'));await Promise.race([entered.promise,ack.then(status=>{throw new Error('final read boundary not reached; ACK='+status+' errors='+JSON.stringify(consumerErrors)+' projected='+projected);})]);
 if(variant==='unrelated-sibling'){await store.recordRunActorTerminal(uid,cid,run.run_id,'second',{terminal:'done',messages:1});fs.appendFileSync(layout.messageFile,JSON.stringify({id:'unrelated-sibling-result',from:'second',to:['user'],text:'sibling result',turn_end:true})+'\n');}
 else if(variant==='run-stop'){
  // Inject the durable stopped snapshot at readback. stopRun deliberately
  // ignores a user click once the foreground summary has been published.
  const stopped=await store.updateRun(uid,cid,run.run_id,(r:any)=>({...r,status:'stopped'}));
  expect(stopped?.status).toBe('stopped');
 }else if(variant==='member-removed'){
  const members=JSON.parse(fs.readFileSync(layout.membersFile,'utf8'));
  members.actors=members.actors.filter((a:any)=>a.id!=='first');
  fs.writeFileSync(layout.membersFile,JSON.stringify(members));
 }else if(variant==='index-delete'){
  const index=JSON.parse(fs.readFileSync(layout.indexFile,'utf8'));
  const row=(Array.isArray(index)?index:index.items).find((item:any)=>item.conversation_id===cid);
  row.deleted_at=new Date().toISOString();
  fs.writeFileSync(layout.indexFile,JSON.stringify(index));
 }else if(variant==='space-change'||variant==='participant-summary'||variant==='invalid-summary'){
  const meta=JSON.parse(fs.readFileSync(layout.metaFile,'utf8'));
  if(variant==='space-change')meta.space_id='sp_changed';
  else if(variant==='invalid-summary')meta.commander_in_chat='invalid';
  else meta.commander_in_chat=!meta.commander_in_chat;
  fs.writeFileSync(layout.metaFile,JSON.stringify(meta));
 }
 else{const rows=fs.readFileSync(layout.messageFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(r=>r.id===source.id).deleted_at='deleted during final read';fs.writeFileSync(layout.messageFile,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
 release.resolve();expect(await ack,lastHttpBody+JSON.stringify(consumerErrors)).toBe(variant==='unrelated-sibling'||variant==='participant-summary'?200:400);expect(injected).toBe(true);
},20000);
it('H3c SPEC live ordinary external hand_off_to completes original bus and P before HTTP ACK',async()=>{
 await ordinary(['first']);externalHandoff=true;await bus.enqueue({uid,cid,fromActorId:'user',text:'ordinary external final',forceTo:['commander'],runId:run.run_id,member_snapshot:{member_agent_ids:['owner','first','second'],external_agent_ids:['first','second'],mention_agent_ids:['first']}});
 await vi.waitFor(async()=>{const r=await store.readRun(uid,cid,run.run_id);expect(r.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first').progress).toBeDefined();},{timeout:10000,interval:10});
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 const r=await store.readRun(uid,cid,run.run_id),e=r.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');expect(e.owner.parentInvocation.toolName).toBe('hand_off_to');expect(e.owner.outputDelivery).toBe('final');expect(e.settlement.taskStatus).toBe('completed');expect(r.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId==='external-final')).toBeDefined();expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(1);
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:3000,interval:10});
 await vi.waitFor(async()=>{const done=await store.readRun(uid,cid,run.run_id);expect(done.execution_ledger.continuations).toHaveLength(1);expect(done.execution_ledger.continuations.every((c:any)=>c.state==='settled')).toBe(true);expect(done.status).not.toBe('failed');},{timeout:2000,interval:10});
},20000);

async function qualityEditedCommander(){
 cid='h3c-quality-edit';const chats=await import('../../../../src/main/features/chats');await chats.createConversation(uid,{conversationId:cid});await chats.updateConversation(uid,cid,{title:'fixture edit',title_manually_set:true});
 await(await import('../../../../src/main/features/group_chat/state')).addMember(uid,cid,{kind:'agent',id:'first',name:'first'});
 editCommander=true;draftCommander=true;const original=await bus.enqueue({uid,cid,fromActorId:'user',text:'original Commander request',forceTo:['commander']});
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)&&builds.length===1).toBe(true),{timeout:5000,interval:10});await vi.waitFor(()=>expect(bus._cidStateForTest(uid,cid).backgroundWrites.size).toBe(0),{timeout:5000,interval:10});expect(original.run_id).toBeUndefined();
 draftCommander=false;const edited=await(await import('../../../../src/main/features/group_chat/index')).replaceUserMessage({userId:uid,cid,messageId:original.id,text:'edited Commander external request'});expect(edited.ok,edited.error).toBe(true);
 await vi.waitFor(()=>expect(builds.length>=2&&(requests.has('first')||bus.isQuiescent(uid,cid))).toBe(true),{timeout:5000,interval:10});
 expect(requests.has('first'),'actual edited Commander produced no external task; installed policies='+JSON.stringify(builds.map(b=>!!b.completionPolicy))).toBe(true);
 expect(edited.msg.run_id).toBeDefined();run=await store.readRun(uid,cid,edited.msg.run_id);expect(run).not.toBeNull();expect(builds[1].completionPolicy).toBeDefined();
 await vi.waitFor(async()=>{const r=await store.readRun(uid,cid,run.run_id);expect(r.execution_ledger.executions[0].progress).toBeDefined();},{timeout:2000,interval:10});return{original,edited};
}
it.each(['valid','stale-turn'])('H3c QUALITY actual Commander edit-resend owns Run policy and original terminal %s',async variant=>{
 const {original,edited}=await qualityEditedCommander();const r=await store.readRun(uid,cid,run.run_id),e=r.execution_ledger.executions[0];expect(e.owner.parentInvocation.sourceMessageId).toBe(edited.msg.id);expect(e.owner.parentInvocation.sourceMessageId).not.toBe(original.id);
 const invalid=await(await import('../../../../src/main/features/p3394_bridge/p3394-gateway-turn')).runP3394GatewayTurn({...e.owner,agent:{agent_id:'first',name:'first'},cli:'first-node',prompt:'declared wrong original call',parentInvocation:{...e.owner.parentInvocation,toolUseId:'foreign-missing-call'}});
 expect(invalid.failureCode).toBe('p3394_parent_invocation_invalid');expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(1);
 if(variant==='stale-turn'){await store.recordRunDispatch(uid,cid,run.run_id,'first','newer-local-turn');expect(await post(terminal('first'))).toBe(400);return;}
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 expect(await post(terminal('first','edited-replay')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions[0].settlement.taskStatus).toBe('completed');expect(saved.execution_ledger.parentResults.find((x:any)=>x.invocation.toolUseId==='edited-dispatch')).toBeDefined();expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(1);
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:5000,interval:10});
},15000);
it.each(['delete-reset','result-row','sdk-canonical','sdk-progress'])('H3c QUALITY actual final permission readback fences own result and SDK %s',async variant=>{
 await ordinary();nativeGate.resolve();await start();expect(await post(terminal('first'))).toBe(200);expect(await post(terminal('second'))).toBe(200);
 if(variant!=='sdk-progress'){finalGate.resolve();await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:5000,interval:10});await vi.waitFor(()=>{const state=bus._cidStateForTest(uid,cid);expect(state.backgroundWrites.size).toBe(0);expect(state.finalizingMemberRuns.size).toBe(0);},{timeout:5000,interval:10});}
 const r=await store.readRun(uid,cid,run.run_id),e=r.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first'),layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid),file=sessions.resolveSessionPath(uid,e.owner.parentInvocation.sessionId);
 const access=await import('../../../../src/main/features/personal_bot_collaboration'),receipts=await import('../../../../src/main/features/group_chat/execution-receipts'),capture=access.capturePersonalBotCollaborationAccess,read=receipts.readOriginalExternalDelivery,entered=deferred(),release=deferred();let readNumber=0,captures=0,reached=false;
 vi.spyOn(receipts,'readOriginalExternalDelivery').mockImplementation(async(...args:any[])=>{readNumber++;captures=0;return read(...args);});
 vi.spyOn(access,'capturePersonalBotCollaborationAccess').mockImplementation(async(...args:any[])=>{const fence=await capture(...args);if(readNumber===1&&++captures===1&&!reached){reached=true;entered.resolve();await release.promise;}return fence;});
 const ack=post(terminal('first','held-'+variant));
 try{await Promise.race([entered.promise,ack.then(status=>{throw new Error('actual final permission boundary not reached: '+status+' read='+readNumber+' captures='+captures+' errors='+JSON.stringify(consumerErrors));})]);
  if(variant==='delete-reset'){const deleted=await(await import('../../../../src/main/features/group_chat/index')).deleteMessages(uid,cid,[e.settlement.messageId]);expect(deleted.ok,deleted.error).toBe(true);expect(deleted.deleted).toContain(e.settlement.messageId);expect(fs.existsSync(file)).toBe(false);}
  if(variant==='result-row'){const rows=fs.readFileSync(layout.messageFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(m=>m.id===e.settlement.messageId).text='changed own result while final permission readback held';fs.writeFileSync(layout.messageFile,rows.map(m=>JSON.stringify(m)).join('\n')+'\n');}
  if(variant==='sdk-canonical'){const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));const result=rows.flatMap(r=>r.content).find(b=>b.type==='tool_result'&&b.toolUseId===e.owner.parentInvocation.toolUseId);expect(result).toBeDefined();result.content='conflicting own SDK canonical';fs.writeFileSync(file,rows.map(m=>JSON.stringify(m)).join('\n')+'\n');}
  if(variant==='sdk-progress'){const before=sessions.readStoredSessionFrontier(uid,e.owner.parentInvocation.sessionId);finalGate.resolve();await vi.waitFor(()=>{const after=sessions.readStoredSessionFrontier(uid,e.owner.parentInvocation.sessionId);expect(after.completedTurnIds).toContain(e.owner.parentInvocation.turnId);expect(after.latestAssistantIndex).toBeGreaterThan(before.latestAssistantIndex);},{timeout:2000,interval:10});await bus.appendProjectedAgentMessage({uid,cid,agentId:'second',turnId:'unrelated-progress-fixture',text:'unrelated visible sibling progress'});}
 }finally{release.resolve();}
 expect(await ack,lastHttpBody+JSON.stringify(consumerErrors)).toBe(variant==='sdk-progress'?200:400);expect(reached).toBe(true);
},15000);

it.each(['valid','unscoped-external','revoked','removed-member','removed-space','rebound'])('H3c PERSONAL EDIT actual collaboration preserves bound owner and original pointed scope %s',async variant=>{
 const facade=await import('../../../../src/main/features/group_chat/index'),chats=await import('../../../../src/main/features/chats'),spaces=await import('../../../../src/main/features/spaces'),layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);
 const scoped=variant!=='unscoped-external';
 const space=await spaces.createSpace(uid,{name:'personal edit fixture',extra_agents:['owner','first','second']});expect(space.ok).toBe(true);await chats.updateConversation(uid,cid,{title:'personal edit fixture',title_manually_set:true,...(scoped?{space_id:space.space.space_id}:{})});
 if(scoped){
  const refused=await facade.send({userId:uid,cid,text:'cannot enforce scope',recipient_agent_id:'owner',member_agent_ids:['first'],mention_agent_ids:['first']});
  expect(refused.ok).toBe(false);expect(refused.error).toMatch(/cannot enforce workspace scope/);
  expect(wireRequests).toHaveLength(0);
  // Only native collaborators can enforce the selected workspace.
  const paths=await import('../../../../src/main/paths');
  for(const id of ['first','second']){
   const file=path.join(paths.agentDir(uid,id),'agent.json');
   const spec=JSON.parse(fs.readFileSync(file,'utf8'));delete spec.runtime;fs.writeFileSync(file,JSON.stringify(spec));
  }
 }
 editCommander=true;draftCommander=true;const original=await facade.send({userId:uid,cid,text:'original structured personal collaboration',recipient_agent_id:'owner',member_agent_ids:['first','second']});expect(original.ok,original.error).toBe(true);expect(original.msg.to).toEqual(['owner']);expect(original.msg.member_snapshot.mention_agent_ids).toEqual(['owner']);
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)&&builds.length===1).toBe(true),{timeout:5000,interval:10});await vi.waitFor(()=>{const state=bus._cidStateForTest(uid,cid);expect(state.backgroundWrites.size).toBe(0);expect(state.finalizingMemberRuns.size).toBe(0);},{timeout:5000,interval:10});
 const beforeIds=await store.listRunIds(uid,cid);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(0);await(await import('../../../../src/main/features/agents')).listAgentsForUser(uid);
 if(variant==='revoked')(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'first',false);
 if(variant==='removed-member'){const row=JSON.parse(fs.readFileSync(layout.membersFile,'utf8'));row.actors=row.actors.filter((a:any)=>a.id!=='first');fs.writeFileSync(layout.membersFile,JSON.stringify(row));}
 if(variant==='removed-space')expect((await spaces.removeSpaceResource(uid,space.space.space_id,'agent','first')).ok).toBe(true);
 if(variant==='rebound'){const d=(await import('../../../../src/main/paths')).agentDir(uid,'new-owner');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'agent.json'),JSON.stringify({agent_id:'new-owner',name:'new owner',workflow:'fixture',created_at:'t',updated_at:'t'}));expect((await spaces.addSpaceResource(uid,space.space.space_id,'agent','new-owner')).ok).toBe(true);await chats.updateConversation(uid,cid,{personal_bot_agent_id:'new-owner'});expect((await(await import('../../../../src/main/features/personal_bot')).getPersonalBotBinding(uid,cid)).availability.canSend).toBe(true);}
 draftCommander=false;nativeGate.resolve();
 const edited=await facade.replaceUserMessage({userId:uid,cid,messageId:original.msg.id,text:'edited structured collaboration without prose mentions'});
 if(variant!=='valid' && scoped){expect(edited.ok,edited.error).toBe(false);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(0);expect(await store.listRunIds(uid,cid)).toEqual(beforeIds);return;}
 expect(edited.ok,edited.error).toBe(true);expect(edited.msg.to).toEqual(['owner']);expect(edited.msg.member_snapshot.personal_bot_owner_id).toBe('owner');expect(edited.msg.member_snapshot.mention_agent_ids).toEqual(original.msg.member_snapshot.mention_agent_ids);expect(edited.msg.member_snapshot.member_agent_ids).toEqual(original.msg.member_snapshot.member_agent_ids);expect(edited.msg.member_snapshot.external_agent_ids).toEqual(original.msg.member_snapshot.external_agent_ids);
 run=await store.readRun(uid,cid,edited.msg.run_id);expect(run.input_snapshot.personal_bot_owner_id).toBe('owner');expect(run.input_snapshot.mention_agent_ids).toEqual(['owner']);expect(run.run_id).not.toBe(original.msg.run_id);
 if(!scoped){
 await vi.waitFor(()=>expect(requests.size).toBe(2),{timeout:3000,interval:10});await vi.waitFor(async()=>{const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions.filter((e:any)=>e.kind==='external'&&e.progress)).toHaveLength(2);},{timeout:2000,interval:10});expect(builds.find(b=>b.completionPolicy)).toBeDefined();
 expect(await post(terminal('first')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);expect(await post(terminal('second')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
 }
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:15000,interval:10});await vi.waitFor(async()=>{const saved=await store.readRun(uid,cid,run.run_id);expect(saved.owner_final_delivery_step_id).toBeTruthy();expect(saved.execution_ledger.continuations.every((c:any)=>c.state==='settled')).toBe(true);},{timeout:10000,interval:10});expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(scoped?0:2);
 const saved=await store.readRun(uid,cid,run.run_id);
 expect(saved.execution_ledger.executions.map((e:any)=>e.owner.actorId).sort()).toEqual(['first','second']);
 expect(saved.execution_ledger.executions.every((e:any)=>e.settlement?.terminal==='done'&&e.owner.parentInvocation.actorId==='owner')).toBe(true);
 expect(saved.execution_ledger.continuations).toHaveLength(1);
},45000);

it('H3c REPLAY actual original ACK precedes held parent final publication without retirement or rerun',async()=>{
 await ordinary();nativeGate.resolve();await start();expect(await post(terminal('first'))).toBe(200);expect(await post(terminal('second'))).toBe(200);
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),storage=await import('../../../../src/main/storage'),file=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile;
 const originalAppend=storage.appendJsonlAtomic,entered=deferred(),release=deferred();let held=false,parentReleased=false;
 vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(...args:any[])=>{if(args[0]===file&&args[1]?.run_summary?.run_id===run.run_id&&!held){held=true;entered.resolve();await release.promise;parentReleased=true;}return originalAppend(...args);});
 finalGate.resolve();await entered.promise;
 const before=await store.readRun(uid,cid,run.run_id),e=before.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first'),job=jobs.getBackgroundJob(uid,e.progress.backgroundJobId);expect(job.state).toBe('delivered');expect(bus.isOriginalExternalTurnLive(uid,e.owner)).toBe(false);
 const resultWire=structuredClone(job.resultWire),ownCanonical=structuredClone(before.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId===e.owner.parentInvocation.toolUseId)),counts={builds:builds.length,streams:streams.length,wires:wireRequests.filter(w=>w.kind==='task').length};
 const load=vi.spyOn(sessions,'getSession'),recover=vi.spyOn(bus,'recoverOwedRunContinuation');let status:number|undefined;
 const ack=post(terminal('first','replay-held-final')).then(value=>{status=value;return value;});
 try{await vi.waitFor(()=>expect(status,'own ACK is blocked by unrelated real parent publication').toBe(200),{timeout:750,interval:10});expect(parentReleased).toBe(false);
  const after=await store.readRun(uid,cid,run.run_id);expect(after.execution_ledger.executions.find((x:any)=>x.owner.executionId===e.owner.executionId)).toEqual(e);expect(after.actors.find((a:any)=>a.agent_id==='first')).toEqual(before.actors.find((a:any)=>a.agent_id==='first'));expect(after.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId===e.owner.parentInvocation.toolUseId)).toEqual(ownCanonical);expect(jobs.getBackgroundJob(uid,job.job_id).resultWire).toEqual(resultWire);
  expect(load).not.toHaveBeenCalled();expect(recover).not.toHaveBeenCalled();expect(builds).toHaveLength(counts.builds);expect(streams).toHaveLength(counts.streams);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(counts.wires);
 }finally{release.resolve();await ack;}
 expect(held).toBe(true);await vi.waitFor(()=>expect(bus._cidStateForTest(uid,cid).finalizingMemberRuns.size).toBe(0),{timeout:3000,interval:10});
},15000);

it.each(['stop','permission','latest-attempt'])('H3c REPLAY delivered full-ready original still rejects current %s',async variant=>{
 await ordinary();nativeGate.resolve();await start();expect(await post(terminal('first'))).toBe(200);expect(await post(terminal('second'))).toBe(200);
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),before=await store.readRun(uid,cid,run.run_id),e=before.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');expect(jobs.getBackgroundJob(uid,e.progress.backgroundJobId).state).toBe('delivered');
 if(variant==='stop')await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});
 if(variant==='permission')(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'first',false);
 if(variant==='latest-attempt'){
  const changed=await(await import('../../../../src/main/features/group_chat/collaboration')).beginWorkflowStepAttempt(uid,cid,e.owner.workflowStepId,{actor_id:'first',actor_kind:'agent'});
  expect(changed.attempts.at(-1).attempt).toBe(e.owner.workflowAttempt+1);
 }
 expect(await post(terminal('first','invalid-replay-'+variant))).toBe(400);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(2);
},15000);

it.each(['valid','sibling-sdk-conflict','sibling-P-conflict','own-result-change'])('H3c SIBLING actual permission interleave accepts only monotonic original P advance %s',async variant=>{
 await ordinary();nativeGate.resolve();await start();
 const access=await import('../../../../src/main/features/personal_bot_collaboration'),receipts=await import('../../../../src/main/features/group_chat/execution-receipts'),capture=access.capturePersonalBotCollaborationAccess,read=receipts.readOriginalExternalDelivery,entered=deferred(),release=deferred();let finalOwnRead=false,held=false,entry:any;
 vi.spyOn(receipts,'readOriginalExternalDelivery').mockImplementation(async(...args:any[])=>{if(args[1].actorId!=='first')return read(...args);finalOwnRead=true;try{return await read(...args);}finally{finalOwnRead=false;}});
 vi.spyOn(access,'capturePersonalBotCollaborationAccess').mockImplementation(async(...args:any[])=>{const fence=await capture(...args);if(finalOwnRead&&!held&&args[3].length===1&&args[3][0]==='first'){held=true;entry=structuredClone(args[2]);entered.resolve();await release.promise;}return fence;});
 const ack=post(terminal('first','sibling-first'));
 let before:any,afterB:any,own:any,job:any,wire:any,counts:any,loads:any;
 try{await Promise.race([entered.promise,ack.then(status=>{throw new Error('A final owning permission boundary not reached: '+status+' '+JSON.stringify(consumerErrors));})]);
  own=entry.execution_ledger.executions.find((e:any)=>e.owner.actorId==='first');const batch=entry.execution_ledger.policyBatches.find((b:any)=>b.plan.sha256===own.policy.planHash);
  expect(own.settlement).toBeDefined();expect(batch.chain.find((t:any)=>t.invocation.toolUseId==='first-call')).toBeDefined();expect(batch.chain.find((t:any)=>t.invocation.toolUseId==='second-call')).toBeUndefined();
  const sid=own.owner.parentInvocation.sessionId,sdk=sessions.resolveSessionPath(uid,sid);before=sessions.readStoredSessionFrontier(uid,sid);expect(before.assistants.find((a:any)=>a.messageIndex===batch.plan.cluster.messageIndex).calls.find((c:any)=>c.toolUseId==='second-call').result).toBeUndefined();
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');job=jobs.getBackgroundJob(uid,own.progress.backgroundJobId);wire=structuredClone(job.resultWire);
  expect(await post(terminal('second','sibling-second')),lastHttpBody+JSON.stringify(consumerErrors)).toBe(200);
  await vi.waitFor(()=>{const frontier=sessions.readStoredSessionFrontier(uid,sid);expect(frontier.assistants.find((a:any)=>a.messageIndex===batch.plan.cluster.messageIndex).calls.find((c:any)=>c.toolUseId==='second-call').result).toBeDefined();},{timeout:2000,interval:10});
  afterB=await store.readRun(uid,cid,run.run_id);const current=afterB.execution_ledger.policyBatches.find((b:any)=>b.plan.sha256===batch.plan.sha256);expect(current.chain.length).toBeGreaterThan(batch.chain.length);expect(current.chain.slice(0,batch.chain.length)).toEqual(batch.chain);expect(afterB.execution_ledger.executions.find((e:any)=>e.owner.actorId==='second').settlement.taskStatus).toBe('completed');
  await vi.waitFor(()=>expect(streams.filter(x=>x==='commander')).toHaveLength(2),{timeout:2000,interval:10});counts={builds:builds.length,streams:streams.length,wires:wireRequests.filter(w=>w.kind==='task').length};loads=vi.spyOn(sessions,'getSession');
  if(variant==='sibling-sdk-conflict'){const rows=fs.readFileSync(sdk,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.flatMap(r=>r.content).find(c=>c.type==='tool_result'&&c.toolUseId==='second-call').content='conflicting newly committed sibling SDK result';fs.writeFileSync(sdk,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
  if(variant==='sibling-P-conflict'){const file=store.runFileOf(uid,cid,run.run_id),row=JSON.parse(fs.readFileSync(file,'utf8'));row.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId==='second-call').result.content='conflicting new sibling durable projection';fs.writeFileSync(file,JSON.stringify(row));}
  if(variant==='own-result-change'){const file=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile,rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(m=>m.id===own.settlement.messageId).text='changed A result during valid sibling advance';fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
 }finally{release.resolve();}
 expect(await ack,lastHttpBody+JSON.stringify(consumerErrors)).toBe(variant==='valid'?200:400);expect(held).toBe(true);
 if(variant==='valid'){const saved=await store.readRun(uid,cid,run.run_id),jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');expect(saved.execution_ledger.executions.find((e:any)=>e.owner.executionId===own.owner.executionId)).toEqual(own);expect(saved.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId==='first-call')).toEqual(entry.execution_ledger.parentResults.find((p:any)=>p.invocation.toolUseId==='first-call'));expect(saved.actors.find((a:any)=>a.agent_id==='first')).toEqual(afterB.actors.find((a:any)=>a.agent_id==='first'));expect(saved.actors.find((a:any)=>a.agent_id==='first').produced.messages).toBe(1);expect(saved.actors.find((a:any)=>a.agent_id==='second').produced.messages).toBe(1);expect(jobs.getBackgroundJob(uid,job.job_id).resultWire).toEqual(wire);expect(loads).not.toHaveBeenCalled();expect(builds).toHaveLength(counts.builds);expect(streams).toHaveLength(counts.streams);expect(wireRequests.filter(w=>w.kind==='task')).toHaveLength(counts.wires);}
},15000);
it('C LIVE actual bound phase1 progress crosses original SDK/Main and both original child coordinator leases without actor completion',async()=>{
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery'),runtime=await import('../../../../src/main/features/group_chat/coordinator_runtime');
 const actualRead=recovery.readOriginalBackgroundProgressLease,reads:Array<{call:string;deadline:number;fromMain:boolean}>=[],events:any[]=[];
 // A sibling result may update conversation activity during LOCAL lease proof.
 // This is not a rebind/member/account change and must not fail accepted work.
 let minting=0,injected=false;const mint=recovery.createOriginalBackgroundProgress;
 vi.spyOn(recovery,'createOriginalBackgroundProgress').mockImplementation(async(...args:any[])=>{minting++;try{return await mint(...args as Parameters<typeof mint>);}finally{minting--;}});
 const personal=await import('../../../../src/main/features/personal_bot'),binding=personal.getPersonalBotBinding;
 vi.spyOn(personal,'getPersonalBotBinding').mockImplementation(async(...args:any[])=>{const result=await binding(...args as Parameters<typeof binding>);if(minting&&!injected&&args[2]){injected=true;await(await import('../../../../src/main/features/chats')).bumpConversationActivity(uid,cid,new Date(Date.now()+1000).toISOString(),{senderKind:'agent',senderId:'owner'});}return result;});
 vi.spyOn(recovery,'readOriginalBackgroundProgressLease').mockImplementation((...args:any[])=>{const deadline=actualRead(...args as Parameters<typeof actualRead>);if(deadline)reads.push({call:args[2],deadline,fromMain:String(new Error().stack).includes('model/core-agent/client')});return deadline;});
 bus._setCoordinatorLeaseFactoryForTest((input:any)=>{const lease=runtime.startTurnLeaseMonitor(input);return{stop:()=>lease.stop(),observe:(e:any)=>{events.push(e);lease.observe(e);}};});
 try{
  nativeGate.resolve();await start();await vi.waitFor(()=>{expect(reads.some(r=>r.call==='first-call')).toBe(true);expect(reads.some(r=>r.call==='second-call')).toBe(true);expect(reads.some(r=>r.call==='first-call'&&r.fromMain),'Main original tool lease').toBe(true);expect(reads.some(r=>r.call==='second-call'&&r.fromMain),'Main original tool lease').toBe(true);expect(events.filter(e=>e.kind==='background_wait')).toHaveLength(2);},{timeout:5000,interval:10});
  const saved=await store.readRun(uid,cid,run.run_id),jobs=(await import('../../../../src/main/features/p3394_bridge/background-job-store')).loadBackgroundJobs(uid);
  for(const id of ['first','second']){const e=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId===id),job=jobs.find(j=>j.hostBinding?.executionId===e.owner.executionId)!;expect(saved.actors.find((a:any)=>a.agent_id===id).terminal).toBe('pending');expect(e.settlement).toBeUndefined();expect(events.some(e2=>e2.kind==='background_wait'&&e2.callId===e.owner.executionId&&e2.deadline===Date.parse(job.deadline))).toBe(true);expect(reads.filter(r=>r.call===id+'-call').every(r=>r.deadline===Date.parse(job.deadline))).toBe(true);}
  expect(injected).toBe(true);expect(wireRequests.filter(e=>e.kind==='task')).toHaveLength(2);expect(streams.filter(x=>x==='commander')).toHaveLength(1);
 }finally{bus._setCoordinatorLeaseFactoryForTest(null);}
},20000);
it('C FLAT STOP session abort cancels actual no-Run accepted original without fabricating a Run or accepting its late result',async()=>{
 const {job,jobs}=await specNoRunFlat();const original=structuredClone(requests.get('first'));await bus.abort(uid,cid);
 expect(wireRequests.filter(e=>e.kind==='task')).toHaveLength(1);const controls=wireRequests.filter(e=>e.kind==='control'&&e.performative==='cancel');expect(controls).toHaveLength(1);expect(controls[0]).toMatchObject({message_id:original.message_id+':cancel',task_id:original.task_id,session_id:original.session_id});
 const late={...terminal('first'),task_id:original.task_id,session_id:original.session_id,reply_to:original.message_id,extensions:{background:{phase:'finished',job_id:job.job_id,outcome:'completed',summary:'late original known'}}};expect(await post(late)).toBe(400);expect(await store.readRun(uid,cid,job.hostBinding.runId)).toBeNull();expect(builds).toHaveLength(0);expect(jobs.getBackgroundJob(uid,job.job_id).state).not.toBe('delivered');
},20000);
