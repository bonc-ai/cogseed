/** H2 support fixture: REAL bus, Gateway turn, Hub/channel/outbox, Main/P/SDK,
 * native child/task/workflow stores. Only paid provider, launch consent and
 * registry lookup are scripted. No production consumer/waiter activation.
 * Host callback failure is caught at the model facade to let this old bus
 * writer unwind; this is a documented stage fixture, not H3 retirement/HTTP. */
import {describe,it,expect,beforeEach,afterEach,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import http from 'node:http';
const runtime=vi.hoisted(()=>({hub:null as any,endpoint:'',backgroundEndpoint:'',calls:0,completed:[] as string[],faults:[] as unknown[],providers:0,closed:false,failureMode:false,observedFailure:null as any,gate:Promise.resolve(),release:()=>{}}));
vi.mock('electron',()=>({app:{isPackaged:false},BrowserWindow:vi.fn(),dialog:{},shell:{}}));
vi.mock('../../../../src/main/features/local_agents/launch_confirm',()=>({requestLaunchConfirm:async()=>true}));
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring',async original=>({...await original<typeof import('../../../../src/main/features/p3394_bridge/app-wiring')>(),getP3394OutboundHub:()=>runtime.hub,getP3394BridgeHandle:()=>({ownerUserId:uid,assertCurrentAccount:sessions.captureSessionAccountGuard(uid)}),getP3394BridgeInfo:()=>null,resolveP3394Peer:()=>null,listP3394Peers:async()=>['fg-node','bg-node'].map(agent_id=>({agent_id,endpoints:[agent_id==='bg-node'?runtime.backgroundEndpoint:runtime.endpoint]}))}));
vi.mock('../../../../src/main/model/client',async importOriginal=>{
  const original=await importOriginal<any>();
  return {...original,async *streamChatWithModel(opts:any){
    runtime.calls++;
    if(opts.agentId){yield {type:'final',text:'actual native child result'};return;}
    const receipts=await import('../../../../src/main/features/group_chat/execution-receipts');
    const tasks=await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(opts.userId);
    const parent=tasks.find(t=>t.groupChatTurnId===opts.turnId&&t.groupChatSourceMessageId===opts.sourceMessageId&&t.groupChatActorKind==='commander')!;
    expect(parent).toBeDefined();
    const callbacks=receipts.createRunCompletionPolicyCallbacks(opts.userId,{cid:opts.cid,runId:parent.groupChatRunId!,sessionId:opts.sessionId,uiTurnId:opts.turnId,sourceMessageId:opts.sourceMessageId,actorId:'commander',rootTaskId:parent.parentTaskId!,observedTaskId:parent.taskId});
    const built=await (await import('../../../../src/main/model/core-agent/runner')).buildRunner({userId:opts.userId,sessionId:opts.sessionId,skillList:[],toolAllowlist:['dispatch_to'],extraTools:opts.extraTools,completionPolicy:{
      beforeInvocation:callbacks.beforeInvocation,
      async onCompletion(t:any){
        if(t.invocation.toolUseId===(runtime.failureMode?'foreground-complete':'pending-bg')){if(runtime.failureMode)runtime.release();runtime.faults.push(t);throw new Error('host fixture discards last external completion before canonical');}
        await callbacks.onCompletion(t);runtime.completed.push(t.invocation.toolUseId);if(runtime.completed.length===2)runtime.release();
      },
    }});
    vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'scripted no network',validateAuth:async()=>true,async *stream(){runtime.providers++;yield {type:'message_end',model:built.modelId,usage:{},stopReason:'tool_use',content:[
      {type:'tool_use',id:'native-complete',name:'dispatch_to',input:{to:'owner',message:'native work',kstar:'skip'}},
      {type:'tool_use',id:'foreground-complete',name:'dispatch_to',input:{to:'foreground',message:'foreground work',kstar:'skip'}},
      {type:'tool_use',id:'pending-bg',name:'dispatch_to',input:{to:'background',message:'background work',kstar:'skip'}},
    ]};}} as any));
    const observer=(await import('../../../../src/main/model/core-agent/client')).createPostPolicyObserver(opts.sessionId,opts.onCanonicalToolResult,built.completionPolicy);
    try{for await(const _ of observer.events(built.runner.runStream({message:opts.message}))){} }catch(error){if(!runtime.failureMode)expect(String(error)).toContain('host fixture');}
    runtime.closed=true;yield {type:'final',text:'Waiting for original external result.'};
  }};
});
let uid:string,sequence=0;const cid='h2-real-bus-conversation';let dir:string,previous:any[],server:http.Server,backgroundServer:http.Server,bus:any,store:any,sessions:any,run:any,sent:any[];
let backgroundRequest:any;
beforeEach(async()=>{
  uid='h2-real-bus-'+(++sequence);
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'h2-real-bus-'));previous=[process.env.COGSEED_WORKSPACE_ROOT,process.env.COGSEED_VARIANT_BASE_DIR,process.env.COGSEED_RUNTIME_VARIANT,process.env.COGSEED_P3394_WAKE_GATE];
  process.env.COGSEED_WORKSPACE_ROOT=dir;process.env.COGSEED_VARIANT_BASE_DIR=dir;process.env.COGSEED_RUNTIME_VARIANT='cogseed';process.env.COGSEED_P3394_WAKE_GATE='0';
  vi.stubEnv('COGSEED_P3394_CONVERSATION','0');
  runtime.calls=0;runtime.providers=0;runtime.closed=false;runtime.failureMode=false;runtime.observedFailure=null;runtime.completed=[];runtime.faults=[];sent=[];
  runtime.gate=new Promise<void>(resolve=>{runtime.release=resolve;});
  (await import('../../../../src/main/features/users')).activateUser(uid);
  vi.spyOn(await import('../../../../src/main/features/auth'),'pickChatEntryGroupForUser').mockResolvedValue([{entryId:'fixture',profileId:'fixture',provider:'openai',model:'gpt-4o',apiKey:'synthetic-not-key'}]);
  const paths=await import('../../../../src/main/paths');
  for(const [id,node] of [['owner',null],['foreground','fg-node'],['background','bg-node']]){const d=paths.agentDir(uid,id!);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'agent.json'),JSON.stringify({agent_id:id,name:id,workflow:'fixture',created_at:'t',updated_at:'t',...(node?{runtime:{kind:'p3394-gateway',cli:node}}:{})}));}
  await (await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
  const state=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','foreground','background'])await state.addMember(uid,cid,{kind:'agent',id,name:id});
  server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',async()=>{
    const node=req.socket.localPort===(backgroundServer?.address() as any)?.port?'bg-node':'fg-node';
    if(req.method==='GET'){res.end(JSON.stringify({ok:true,manifest:{identity:{agent_id:node,display_name:node},capability_profile:{agent_id:node,runtime_kind:'cogseed-native',capabilities:['handle_message'],supported_performatives:['request','response']}}}));return;}
    const envelope=JSON.parse(body).envelope;sent.push(envelope);const peer=envelope.recipients[0].agent_id;
    const reply={...envelope,message_id:envelope.message_id+'-reply',idempotency_key:envelope.idempotency_key+'-reply',kind:'message',performative:'inform',reply_to:envelope.message_id,sender:{agent_id:peer},recipients:[envelope.sender],payload:{parts:[{type:'text',text:peer==='fg-node'?(runtime.failureMode?'[p3394_gateway_error] actual foreground failure':'actual foreground child result'):'actual background acceptance'}]}};
    if(peer==='bg-node'){backgroundRequest=envelope;await runtime.gate;reply.extensions={background:{phase:'accepted',job_id:'bg-bg-node-'+envelope.task_id}};}
    runtime.hub.tryResolveReply(reply);res.end(JSON.stringify({ok:true}));
  });});
  backgroundServer=http.createServer(server.listeners('request')[0] as any);await new Promise<void>(r=>backgroundServer.listen(0,'127.0.0.1',r));runtime.backgroundEndpoint='http://127.0.0.1:'+(backgroundServer.address() as any).port;
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));runtime.endpoint='http://127.0.0.1:'+(server.address() as any).port;
  const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub');runtime.hub=new P3394OutboundHub({userId:()=>uid,captureAccountGuard:(id:string)=>sessions.captureSessionAccountGuard(id),listPeers:()=>['fg-node','bg-node'].map(agent_id=>({identity:{agent_id},endpoints:[agent_id==='bg-node'?runtime.backgroundEndpoint:runtime.endpoint]}))});
  // H2 models a retired generator. The historical Hub reported phase 1
  // back to its caller without retaining a live phase-2 waiter. Keep the
  // actual outbox write, callback authorization, HTTP and job persistence.
  const send = runtime.hub.sendAndWait.bind(runtime.hub);
  runtime.hub.sendAndWait = (node:string, envelope:any, stream:any, options:any) => {
    const { terminalBackground, ...legacy } = options;
    expect(terminalBackground).toBeTypeOf('function');
    return send(node, envelope, stream, legacy);
  };
  bus=await import('../../../../src/main/features/group_chat/bus');store=await import('../../../../src/main/features/group_chat/run_store');sessions=await import('../../../../src/main/model/core-agent/session-store');
  run=await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'original real bus request',memberAgentIds:['owner','foreground','background'],externalAgentIds:['foreground','background'],mentionAgentIds:['owner','foreground','background']});
});
afterEach(async()=>{bus?._setActorTurnPreBodyHookForTest(null);bus?._setNestedDispatchOutcomeObserverForTest(null);bus?._setBeforeNestedDispatchStartForTest(null);bus?._setNestedDispatchAttemptHooksForTest(null);runtime.release();await bus?.dropConv(uid,cid);await runtime.hub?.close();backgroundServer?.closeAllConnections();if(backgroundServer)await new Promise<void>(r=>backgroundServer.close(()=>r()));server?.closeAllConnections();if(server)await new Promise<void>(r=>server.close(()=>r()));sessions?._evictAll();vi.restoreAllMocks();vi.unstubAllEnvs();['COGSEED_WORKSPACE_ROOT','COGSEED_VARIANT_BASE_DIR','COGSEED_RUNTIME_VARIANT','COGSEED_P3394_WAKE_GATE'].forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i];});fs.rmSync(dir,{recursive:true,force:true});});
async function actualGatewayBus(){
  await bus.enqueue({uid,cid,fromActorId:'user',text:'original real bus request',forceTo:['commander'],runId:run.run_id,member_snapshot:{personal_bot_owner_id:'owner',member_agent_ids:['owner','foreground','background'],mention_agent_ids:['owner','foreground','background'],external_agent_ids:['foreground','background']}});
  await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:15000,interval:10});
  expect(runtime.closed).toBe(true);expect(runtime.faults).toHaveLength(1);expect(runtime.providers).toBe(1);
  const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions).toHaveLength(3);
  return saved;
}
async function settleBackground(bg:any){
  // Idle workers may still have pending Run writes. Retire the original
  // bus through its normal shutdown path before simulating session eviction.
  await bus.dropConv(uid, cid);
  sessions._evictAll();
  const terminal={...backgroundRequest,message_id:'actual-bg-terminal',idempotency_key:'actual-bg-terminal-key',kind:'message',performative:'inform',reply_to:backgroundRequest.message_id,sender:{agent_id:'bg-node'},recipients:[backgroundRequest.sender],payload:{parts:[{type:'text',text:'background actual known result'}]},extensions:{background:{phase:'finished',job_id:'bg-bg-node-'+backgroundRequest.task_id,outcome:'completed',summary:'background actual known result'}}};
  await expect(runtime.hub.deliverBackgroundResultAwaited(terminal)).rejects.toThrow();
  const latest=await store.readRun(uid,cid,run.run_id);
  expect({status:latest.status,interruption:latest.interruption_reason,reasons:latest.actors.map((a:any)=>a.reason)}).toEqual({status:'running',interruption:undefined,reasons:[undefined,undefined,undefined]});
  const receipt=await (await import('../../../../src/main/features/group_chat/execution-receipts')).settleRetainedRunExternalExecution(uid,cid,run.run_id,bg.owner.executionId);
  return receipt;
}

// A2 exercises actual declared invocations. A hand-written tool call would
// fail the policy fence before the Hub receives any outbound envelope.
describe('A2 SPEC real gateway ownership and phase-1 classification', () => {
  it('never turns an owned actual gateway accepted notice into actor done/contribution', async () => {
    const saved=await actualGatewayBus();
    expect(sent.filter(w=>w.recipients[0].agent_id==='bg-node')).toHaveLength(1);
    const bg=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='background');
    expect(bg.settlement).toBeUndefined();
    const actor=saved.actors.find((a:any)=>a.agent_id==='background');
    expect(actor.terminal).toBe('pending');
    expect(actor.produced?.messages || 0).toBe(0);
  });
  it('copies the actual complete LOCAL binding used by Gateway/outbox and admits a later real-shaped bound terminal receipt', async () => {
    const saved=await actualGatewayBus();
    const bg=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='background');
    const {retryOperationId:_retry,...admitted}=bg.owner;
    const outbox=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
    const wire=outbox.outboxListRecords().find(r=>r.message_id===backgroundRequest.message_id);
    expect(wire?.hostBinding).toMatchObject({fromActorId:'commander'});
    expect(admitted).toEqual(wire?.hostBinding);
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
    expect((await tasks.readCogSeedTask(uid, admitted.parentInvocation.observedTaskId))?.status).toBe('completed');
    expect((await tasks.readCogSeedTask(uid, admitted.rootTaskId))?.status).toBe('running');
    // The completed turn may retain its existing job, never authorize a new send.
    await expect(receipts.assertOriginalExternalAdmission(uid, admitted)).rejects.toThrow('policy original parent task proof unavailable');
    const protection = await (await import('../../../../src/main/features/p3394_bridge/background-recovery'))
      .readOriginalBackgroundProtection(uid, cid, run.run_id);
    protection.isCurrent();
    expect(protection.actorIds).toContain('background');
    expect(await settleBackground(bg)).toMatchObject({status:'settled',owner:bg.owner});
    const after=await store.readRun(uid,cid,run.run_id);
    expect(after.actors.find((a:any)=>a.agent_id==='background')).toMatchObject({terminal:'done',produced:{messages:1}});
  });
  it('still settles genuine known foreground external work through the owned normal seam', async () => {
    const saved=await actualGatewayBus();
    expect(sent.filter(w=>w.recipients[0].agent_id==='fg-node')).toHaveLength(1);
    expect(saved.actors.find((a:any)=>a.agent_id==='foreground')).toMatchObject({terminal:'done',produced:{messages:1}});
    const fg=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='foreground');
    expect(fg.settlement).toMatchObject({terminal:'done',taskStatus:'completed',workflowStatus:'completed'});
  });
});

it('actual real bus native+trusted foreground siblings complete; original background remains pending until passive settlement after original SDK generator closes',async()=>{
  let saved=await actualGatewayBus();
  const batch=saved.execution_ledger.policyBatches[0];expect(batch.captures).toHaveLength(3);
  const actualTasks=await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid);
  for(const execution of saved.execution_ledger.executions){
    expect(execution.policy.planHash).toBe(batch.plan.sha256);
    expect(batch.dispatchTargets).toContainEqual({toolUseId:execution.owner.parentInvocation.toolUseId,actorId:execution.owner.actorId});
    expect(actualTasks.find(t=>t.taskId===execution.owner.observedTaskId)).toMatchObject({parentTaskId:execution.owner.rootTaskId,groupChatTurnId:execution.owner.turnId,groupChatWorkflowStepId:execution.owner.workflowStepId,groupChatWorkflowRunId:execution.owner.workflowRunId});
    const workflow=JSON.parse(fs.readFileSync((await import('../../../../src/main/features/group_chat/collaboration')).collaborationPaths(uid,cid).runFile(execution.owner.workflowRunId),'utf8'));
    expect(workflow.steps.find((step:any)=>step.id===execution.owner.workflowStepId).attempts.at(-1)).toMatchObject({attempt:execution.owner.workflowAttempt,actor_id:execution.owner.actorId});
  }
  const bg=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='background');
  const fg=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='foreground');
  expect(fg.settlement).toMatchObject({terminal:'done'});expect(bg.settlement).toBeUndefined();
  expect(saved.execution_ledger.parentResults).toHaveLength(2);
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');expect(jobs.loadBackgroundJobs(uid)).toHaveLength(1);
  const parentSdk=sessions.resolveSessionPath(uid,bg.owner.parentInvocation.sessionId),before=fs.readFileSync(parentSdk,'utf8');
  const receipt=await settleBackground(bg);
  expect(receipt).toMatchObject({status:'settled',owner:bg.owner,remainingOriginalBatchCalls:[]});
  expect(receipt.canonical.result.content).toContain('background actual known result');
  saved=await store.readRun(uid,cid,run.run_id);expect(saved.actors.find((a:any)=>a.agent_id==='background').produced.messages).toBe(1);
  expect(saved.execution_ledger.parentResults).toHaveLength(3);expect(saved.execution_ledger.continuations).toEqual([]);
  expect(fs.readFileSync(parentSdk,'utf8')).toBe(before);expect(runtime.providers).toBe(1);expect(sent).toHaveLength(2);expect(jobs.loadBackgroundJobs(uid)).toHaveLength(1);
},20000);

it('SPEC actual normal foreground failure settles before generator gap and passive canonical recovery',async()=>{
  runtime.failureMode=true;
  bus._setNestedDispatchAttemptHooksForTest({beforeRetry:()=>{throw new Error('stage fixture refuses retry before attempt mutation');}});
  bus._setActorTurnPreBodyHookForTest(async(_state:any,actor:any)=>{if(actor.id==='foreground')await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'foreground',{name:'Later_Renamed_Profile'});});
  bus._setNestedDispatchOutcomeObserverForTest((outcome:any)=>{if(outcome.actor.id==='foreground'&&outcome.ok===false&&!runtime.observedFailure)runtime.observedFailure=structuredClone(outcome);});
  bus._setBeforeNestedDispatchStartForTest(async()=>{if(runtime.observedFailure)throw new Error('stage fixture forbids any retry or fallback body');});
  await bus.enqueue({uid,cid,fromActorId:'user',text:'original real bus request',forceTo:['commander'],runId:run.run_id,member_snapshot:{personal_bot_owner_id:'owner',member_agent_ids:['owner','foreground','background'],mention_agent_ids:['owner','foreground','background'],external_agent_ids:['foreground','background']}});
  await vi.waitFor(()=>expect(runtime.observedFailure).not.toBeNull(),{timeout:10000,interval:10});
  await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:10000,interval:10});
  expect(runtime.closed).toBe(true);
  expect(runtime.observedFailure.payload).toContain('foreground');expect(runtime.observedFailure.payload).not.toContain('Later_Renamed_Profile');
  const saved=await store.readRun(uid,cid,run.run_id),admitted=saved.execution_ledger.executions.find((e:any)=>e.owner.actorId==='foreground');
  const expected=await bus.materializeOriginalExternalProducer(admitted.policy.producer,'[p3394_gateway_error] actual foreground failure');
  expect(runtime.observedFailure.payload).toBe(expected.raw.content);
  const rows=fs.readFileSync((await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  expect(rows.find(m=>m.from==='foreground'&&m.turn_id===admitted.owner.turnId&&m.turn_end).text).toBe(admitted.policy.producer.failureMessageText);
  expect(admitted.settlement).toMatchObject({terminal:'failed',taskStatus:'failed',workflowStatus:'failed'});
  expect(saved.actors.find((a:any)=>a.agent_id==='foreground')).toMatchObject({terminal:'failed',produced:{messages:1}});
  expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='foreground-complete')).toBe(false);
  const sdkPath=sessions.resolveSessionPath(uid,admitted.owner.parentInvocation.sessionId),sdkBefore=fs.readFileSync(sdkPath,'utf8');
  const businessFiles=[(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid).messageFile,(await import('../../../../src/main/features/cogseed_backend/paths')).cogseedTaskFile(uid,admitted.owner.observedTaskId),(await import('../../../../src/main/features/group_chat/collaboration')).collaborationPaths(uid,cid).runFile(admitted.owner.workflowRunId)];
  const businessBefore=businessFiles.map(f=>fs.readFileSync(f,'utf8'));const callsBefore=runtime.calls,sentBefore=sent.length;
  sessions._evictAll(); // real original bus and SDK generator have unwound
  const receipts=await import('../../../../src/main/features/group_chat/execution-receipts');
  const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,admitted.owner.executionId);
  expect(result).toMatchObject({status:'settled',owner:admitted.owner,settlement:admitted.settlement});
  expect(result.canonical.result.content).toBe(expected.raw.content);
  expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,admitted.owner.executionId)).toEqual(result);
  expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='foreground').produced.messages).toBe(1);
  const businessAfter=businessFiles.map(f=>fs.readFileSync(f,'utf8'));
  expect(businessAfter.slice(0,2)).toEqual(businessBefore.slice(0,2)); // exact message/task bytes
  // Existing normal workflow recovery explicitly rewrites run/context and
  // repairs missing audit events. Only its root updated_at is volatile; never
  // rely on finishing within nowIso's one-second precision to hide that write.
  const {updated_at:_beforeTime,...workflowBefore}=JSON.parse(businessBefore[2]);
  const {updated_at:_afterTime,...workflowAfter}=JSON.parse(businessAfter[2]);
  expect(workflowAfter).toEqual(workflowBefore);
  expect(fs.readFileSync(sdkPath,'utf8')).toBe(sdkBefore);expect(runtime.calls).toBe(callsBefore);expect(sent).toHaveLength(sentBefore);expect(runtime.providers).toBe(1);
  expect((await import('../../../../src/main/features/p3394_bridge/background-job-store')).loadBackgroundJobs(uid).some(j=>j.hostBinding?.actorId==='foreground')).toBe(false);
},15000);
