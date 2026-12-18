/** Host persistence support only: actual Main/P/SDK plus real run, task and
 * workflow stores. No consumer/waiter/boot/FIFO activation or real provider. */
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Deterministic I/O faults affect only one real temporary task event stream.
// The underlying append remains real; raw synchronous reads observe durable bytes.
const replayIo=vi.hoisted(()=>({file:'',mode:'',before:''}));
vi.mock('node:fs/promises',async original=>{
  const actual=await original<typeof import('node:fs/promises')>();
  return {...actual,async readFile(...args:any[]){
    if(String(args[0])===replayIo.file&&replayIo.mode.startsWith('readback-')){
      const mode=replayIo.mode;replayIo.mode='';
      if(mode==='readback-io')throw new Error('injected event readback I/O failure');
      if(mode==='readback-absence')return Buffer.from(replayIo.before);
    }
    return (actual.readFile as any)(...args);
  },async appendFile(...args:any[]){
    const result=await (actual.appendFile as any)(...args);
    if(String(args[0])===replayIo.file&&replayIo.mode==='audit-readback-arm'){replayIo.mode='readback-io';}
    if(String(args[0])===replayIo.file&&replayIo.mode==='append-unknown'){
      replayIo.mode='';throw new Error('injected after real event append before success acknowledgment');
    }
    return result;
  }};
});
vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
let uid: string;
let dir: string, previous: string | undefined, serial = 0;
let store: any, receipts: any, sessions: any, bridge: any, collaboration: any;
let cid: string, run: any, root: any, parent: any, context: any;
let captures: any[], transitions: any[], callbacks: any, observed: any[], child: any, linkErrors: unknown[], lastStartedChild: any;
const clone = <T>(x: T): T => structuredClone(x);
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
beforeAll(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-host-policy-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  vi.spyOn(await import('../../../../src/main/features/auth'), 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 'fixture', profileId: 'fixture', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-not-a-key' },
  ]);
  vi.stubGlobal('fetch', () => { throw new Error('network forbidden'); });
  store = await import('../../../../src/main/features/group_chat/run_store');
  receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
  sessions = await import('../../../../src/main/model/core-agent/session-store');
  collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
});
beforeEach(async () => {
  // Background jobs and publication recovery are account-wide, not per cid.
  uid = 'h2-passive-' + (serial + 1);
  (await import('../../../../src/main/features/users')).activateUser(uid); sessions._evictAll();
  const paths = await import('../../../../src/main/paths');
  for (const id of ['owner','child','outsider']) {
    const target = paths.agentDir(uid,id); fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'agent.json'),JSON.stringify({agent_id:id,name:id==='child'?'Original_Child':id,workflow:'local fixture',created_at:'t',updated_at:'t',...(id==='child'?{runtime:{kind:'p3394-gateway',cli:'fake-peer'}}:{})}));
  }

  replayIo.file='';replayIo.mode='';replayIo.before='';
  cid = `b2-host-${++serial}`; captures=[];transitions=[];observed=[];child=undefined;linkErrors=[];lastStartedChild=undefined;
  await (await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
  const members=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','child'])await members.addMember(uid,cid,{kind:'agent',id,name:id});
  run = await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'original',memberAgentIds:['owner','child'],externalAgentIds:['child'],mentionAgentIds:['owner','child'],sourceConfigs:{child:{model:'frozen'}}});
  await append({id:'source',from:'user',to:['commander'],text:'original',run_id:run.run_id});
  root = await bridge.startRun({userId:uid,conversationId:cid,runId:run.run_id,sourceMessageId:'source'});
  parent = await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:`parent-ui-${serial}`,sourceMessageId:'source',actorId:'commander',actorKind:'commander'});
  context = {cid,runId:run.run_id,sessionId:`gconv-${cid}`,uiTurnId:`parent-ui-${serial}`,sourceMessageId:'source',actorId:'commander',rootTaskId:root.taskId,observedTaskId:parent.taskId};
});
afterEach(async () => { sessions._evictAll(); });
afterAll(async () => {
  sessions?._evictAll();vi.restoreAllMocks();vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT=previous;
  fs.rmSync(dir,{recursive:true,force:true});
});
async function messageFile() { const {conversationLayout}=await import('../../../../src/main/util/project-layout');const f=conversationLayout(uid,cid).messageFile;fs.mkdirSync(path.dirname(f),{recursive:true});return f; }
async function append(m: any) { fs.appendFileSync(await messageFile(),JSON.stringify({ts:new Date().toISOString(),...m})+'\n'); }
const invocation = (c: any) => ({...c.invocation,uiTurnId:context.uiTurnId,sourceMessageId:context.sourceMessageId,actorId:'commander',runId:run.run_id,rootTaskId:root.taskId,observedTaskId:parent.taskId});
async function startChild(capture: any, descriptor: any = undefined, actorId = 'child', secondAttempt = false) {
  const prepared=await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'child work',task:'child work',actor_id:actorId,source_tool:'dispatch_to',group_chat_run_id:run.run_id});
  let actualStep=await collaboration.beginWorkflowStepAttempt(uid,cid,prepared.step.id,{actor_id:actorId,actor_kind:'agent'});
  if(secondAttempt){
    // A real earlier attempt failed before child/body admission. Its durable
    // audit comes from the normal workflow API; no row/owner is hand-made.
    await collaboration.finishWorkflowStepAttempt(uid,cid,prepared.step.id,{status:'failed',failure_code:'coordinator_agent_idle'});
    actualStep=await collaboration.beginWorkflowStepAttempt(uid,cid,prepared.step.id,{actor_id:actorId,actor_kind:'agent'});
  }
  await collaboration.startPreparedNestedDispatchStep(uid,cid,prepared.step.id);
  await store.recordRunDispatch(uid,cid,run.run_id,actorId,`child-ui-${serial}`);
  const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:`child-ui-${serial}`,sourceMessageId:'child-source',actorId,actorKind:'agent',workflowStepId:prepared.step.id});
  const owner={uid,cid,actorId,turnId:`child-ui-${serial}`,executionId:`turn-child-ui-${serial}`,runId:run.run_id,rootTaskId:root.taskId,observedTaskId:task.taskId,workflowStepId:prepared.step.id,workflowRunId:prepared.step.run_id,workflowAttempt:actualStep.attempts.at(-1).attempt,parentInvocation:invocation(capture),sourceMessageId:'child-source',fromActorId:'commander',nested:true,outputDelivery:'process'};
  const failureText=(await import('../../../../src/main/i18n')).t('cli_agent.run_failed_detail',{name:'Original_Child',cli:'fake-peer'});
  const failureMessage=await (await import('../../../../src/main/features/group_chat/plan_executor')).onTurnFinished(uid,cid,{actor:{id:actorId,kind:'agent'},finalText:'',errText:failureText,aborted:false,failureKind:'runtime',failureCode:'p3394_gateway_error',produced:[],activityEvents:0});
  const producer=descriptor || {failureText,failureMessageText:failureMessage.text,workerName:'Original_Child',workflowStepId:prepared.step.id,outputDelivery:'process',fromActorId:'commander'};
  lastStartedChild={owner,producer};
  await receipts.admitRunExecution(uid,owner,'external',producer);return {owner,producer};
}
async function fixture(options: { secondAttempt?:boolean; before?: (c: any)=>Promise<void>; complete?: (t: any)=>Promise<void>; outsider?:boolean; link?:boolean; pause?:boolean; unknown?:boolean; extraSibling?:boolean;budgetSibling?:boolean;twoBatches?:boolean;nativeText?:string; byName?:boolean; linkActor?:string; waitSibling?:boolean; afterCapture?:(c:any)=>void; afterCompletion?:(t:any)=>void } = {}) {
  expect(receipts.createRunCompletionPolicyCallbacks).toBeTypeOf('function');
  callbacks=receipts.createRunCompletionPolicyCallbacks(uid,context);
  const pending=deferred(),entered=deferred(),nativeReady=deferred(),nativeDurable=deferred();let nativeCommitted=0;
  const host={async beforeInvocation(c:any){captures.push(clone(c));await options.before?.(c);await callbacks.beforeInvocation(c);options.afterCapture?.(c);},async onCompletion(t:any){transitions.push(clone(t));await options.complete?.(t);await callbacks.onCompletion(t);if(options.budgetSibling&&['native-call','budget-native'].includes(t.invocation.toolUseId)&&++nativeCommitted===2)nativeDurable.resolve();options.afterCompletion?.(t);}};
  const built=await (await import('../../../../src/main/model/core-agent/runner')).buildRunner({userId:uid,sessionId:context.sessionId,skillList:[],toolAllowlist:['dispatch_to','native_fixture'],completionPolicy:host,extraTools:[
    {name:'dispatch_to',description:'scripted child',inputSchema:{type:'object'},executionMode:'parallel',execute:async()=>{
      const current=await store.readRun(uid,cid,run.run_id);expect(current.execution_ledger.policyBatches[0].captures.length).toBeGreaterThan(0);
      expect(current.execution_ledger.executions).toEqual([]);
      if(options.link) { try { child=await startChild(captures.find(c=>c.invocation.toolName==='dispatch_to'),undefined,options.linkActor,options.secondAttempt); } catch(error) { linkErrors.push(error);throw error; } }
      entered.resolve();if(options.waitSibling)await nativeReady.promise;if(options.budgetSibling)await nativeDurable.promise;if(options.pause)await pending.promise;
      return options.unknown ? {content:'uncertain',execution:{outcome:'unknown' as const,reasonCode:'connector_dispatch_unconfirmed' as const}}:{content:'child plain producer'};
    }},
    {name:'native_fixture',description:'scripted sibling',inputSchema:{type:'object'},executionMode:'parallel',execute:async(_input:any,ctx:any)=>{if(ctx.invocation?.toolUseId==='still-pending')await entered.promise;nativeReady.resolve();return {content:options.nativeText||'native sibling'};}},
  ]});
  let calls=0;
  vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'scripted',validateAuth:async()=>true,complete:async()=>{throw new Error('stream only');},async *stream(){const round=calls++;const first=round===(options.twoBatches?1:0);const preliminary=options.twoBatches&&round===0;yield{type:'message_end',model:built.modelId,usage:{},stopReason:first||preliminary?'tool_use':'end_turn',content:preliminary?[{type:'tool_use',id:'earlier-native',name:'native_fixture',input:{}}]:first?[{type:'tool_use',id:'dispatch-call',name:'dispatch_to',input:{to:options.outsider?'outsider':options.byName?'Original_Child':'child',message:'work'}},{type:'tool_use',id:'native-call',name:'native_fixture',input:{}},...(options.extraSibling?[{type:'tool_use',id:'still-pending',name:'native_fixture',input:{}}]:[]),...(options.budgetSibling?[{type:'tool_use',id:'budget-native',name:'native_fixture',input:{}}]:[])]:[{type:'text',text:'finished'}]};}} as any));
  const observer=(await import('../../../../src/main/model/core-agent/client')).createPostPolicyObserver(context.sessionId,async r=>{observed.push(r);},built.completionPolicy);
  const drain=(async()=>{for await(const _ of observer.events(built.runner.runStream({message:'original'}))){} })();
  if(options.pause){await Promise.race([Promise.all([entered.promise,nativeReady.promise]),drain.then(()=>{throw new Error('ended before pending');})]);return{drain,release:pending.resolve,calls:()=>calls};}
  await drain;return{drain,release:pending.resolve,calls:()=>calls};
}

async function originalParentB(newSdkCall:boolean) {
  await append({id:'source-b',from:'user',to:['commander'],text:'actual parent B',run_id:run.run_id});
  const turnId=`parent-b-${serial}`;
  parent=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId,sourceMessageId:'source-b',actorId:'commander',actorKind:'commander'});
  context={...context,uiTurnId:turnId,sourceMessageId:'source-b',observedTaskId:parent.taskId};
  if(!newSdkCall)return undefined;
  const sdk=await sessions.getSession(context.sessionId);const sdkTurn=sdk.beginUserTurn([{type:'text',text:'actual parent B'}]);
  sdk.addAssistantMessage([{type:'tool_use',id:'actual-b-call',name:'dispatch_to',input:{to:'child',message:'B child'}}]);
  return {invocation:{toolUseId:'actual-b-call',toolName:'dispatch_to',sessionId:context.sessionId,turnId:sdkTurn}};
}

async function completeParentOnly() {
  const done=await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed'});
  expect(done?.status).toBe('completed');
  const rootTask=await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,root.taskId);
  expect(rootTask?.status).toBe('running');expect((await store.readRun(uid,cid,run.run_id)).status).toBe('running');
}


import http from 'node:http';
let server: http.Server,hub:any,sent:any[],endpoint:string,variantBefore:any[];
async function retained(mode:'foreground'|'background'='foreground',resultText='retained original result',prewireRetry=false,transportRoot?:string) {
  variantBefore=[process.env.COGSEED_VARIANT_BASE_DIR,process.env.COGSEED_RUNTIME_VARIANT];
  process.env.COGSEED_VARIANT_BASE_DIR=transportRoot||path.join(dir,'transport-'+serial);process.env.COGSEED_RUNTIME_VARIANT='cogseed';sent=[];
  let dialFails=prewireRetry;
  server=http.createServer((req,res)=>{let body='';req.on('data',v=>body+=v);req.on('end',()=>{if(req.method==='GET'){res.statusCode=dialFails?503:200;res.end(JSON.stringify({ok:true,manifest:{identity:{agent_id:'fake-peer',display_name:'fake'},capability_profile:{agent_id:'fake-peer',runtime_kind:'cogseed-native',capabilities:['handle_message'],supported_performatives:['request','response','cancel']}}}));return;}sent.push(JSON.parse(body).envelope);res.end(JSON.stringify({ok:true}));});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));endpoint='http://127.0.0.1:'+(server.address() as any).port;
  const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub');
  hub=new P3394OutboundHub({userId:()=>uid,listPeers:()=>[{identity:{agent_id:'fake-peer'},endpoints:[endpoint]}]});
  const {retryOperationId:_retry,...binding}=child.owner;
  const wire={spec_version:'p3394/1.0',message_id:'original-wire-'+serial,idempotency_key:'original-id-'+serial,session_id:'wire-session-'+serial,task_id:'wire-task-'+serial,kind:'task',performative:'request',sender:{agent_id:'host'},recipients:[{agent_id:'fake-peer'}],payload:{parts:[{type:'text',text:'real send'}]}};
  if(prewireRetry){
    await expect(hub.sendAndWait('fake-peer',wire,undefined,{hostBinding:binding})).rejects.toMatchObject({deliveryPhase:'pre_send',recoveryAllowed:true});
    expect(sent).toHaveLength(0);
    expect((await import('../../../../src/main/features/p3394_bridge/outbound-outbox')).outboxFindHostExecution(binding)).toMatchObject({status:'failed',envelope:wire});
    dialFails=false;
  }
  const pending=hub.sendAndWait('fake-peer',wire,undefined,{hostBinding:binding});void pending.catch(()=>{});
  await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5});
  const reply={...wire,message_id:'actual-terminal-'+serial,idempotency_key:'actual-result-'+serial,kind:'message',performative:'inform',reply_to:wire.message_id,sender:{agent_id:'fake-peer'},recipients:[{agent_id:'host'}],payload:{parts:[{type:'text',text:resultText}]}};
  if(mode==='background'){
    const jobId='bg-fake-peer-'+wire.task_id;
    const accepted={...reply,extensions:{background:{phase:'accepted',job_id:jobId}},payload:{parts:[{type:'text',text:'original acceptance'}]}};
    hub.tryResolveReply(accepted);await pending;
    await receipts.retainOriginalExternalAcceptance(uid,child.owner,'original acceptance',jobId);
    const terminal={...reply,extensions:{background:{phase:'finished',job_id:jobId,...(resultText.startsWith('[p3394_gateway_error]')?{outcome:'failed',error:{message:resultText.replace('[p3394_gateway_error]','').trim()}}:{outcome:'completed',summary:resultText})}}};
    await expect(hub.deliverBackgroundResultAwaited(terminal)).rejects.toThrow();
  }else{hub.tryResolveReply(reply);await pending;}await hub.close();
  return {wire,reply};
}
async function pendingOriginal(mode:'foreground'|'background'='foreground',text='retained original result',additional:{extraSibling?:boolean;budgetSibling?:boolean;twoBatches?:boolean;nativeText?:string;prewireRetry?:boolean;secondAttempt?:boolean;transportRoot?:string}={}) {
  // Actual Main/P/SDK creates the original tagged assistant cluster and native
  // canonical. The external tool body uses real task/workflow admission seams.
  // Only external completion callback is faulted, leaving its genuine capture
  // without canonical; not an all-canonical fabricated parent.
  let fault=false;
  try {await fixture({...additional,link:true,waitSibling:true,complete:async t=>{if(['dispatch-call','still-pending'].includes(t.invocation.toolUseId)){fault=true;throw new Error('host vanished before external canonical');}}});}catch{}
  expect(fault).toBe(true);const saved=await store.readRun(uid,cid,run.run_id);
  expect(saved.execution_ledger.policyBatches.find((b:any)=>b.plan.cluster.calls.some((c:any)=>c.toolUseId==='dispatch-call')).captures).toHaveLength(additional.extraSibling||additional.budgetSibling?3:2);
  expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);
  await retained(mode,text,additional.prewireRetry,additional.transportRoot);sessions._evictAll(); // original generator has unwound; discard test host cache only
}
afterEach(async()=>{if(server){await hub?.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));server=undefined as any;['COGSEED_VARIANT_BASE_DIR','COGSEED_RUNTIME_VARIANT'].forEach((k,i)=>{if(variantBefore[i]===undefined)delete process.env[k];else process.env[k]=variantBefore[i];});}});

describe('H2 passive original external settlement',()=>{
  it('H3 actual Main P SDK owner settles through fresh HTTP nonce replay using FIRST retained source only', async () => {
    await pendingOriginal('background');
    const jobs = await import('../../../../src/main/features/p3394_bridge/background-job-store');
    const { P3394OutboundHub } = await import('../../../../src/main/features/p3394_bridge/outbound-hub');
    const { P3394BridgeKernel } = await import('../../../../src/main/features/p3394_bridge/bridge');
    const { P3394BridgeExecutor } = await import('../../../../src/main/features/p3394_bridge/executor');
    const { P3394HttpChannel } = await import('../../../../src/main/features/p3394_bridge/http-channel');
    const { P3394InMemoryRuntimeAdapter } = await import('../../../../src/main/features/p3394_bridge/runtime-adapter');
    const { buildP3394BridgeManifest } = await import('../../../../src/main/features/p3394_bridge/manifest');
    const original = jobs.loadBackgroundJobs(uid)[0];
    expect(original.state).toBe('finished'); expect(original.hostBinding).toEqual(child.owner);
    const sessionFile = sessions.resolveSessionPath(uid, context.sessionId), sdkBefore = fs.readFileSync(sessionFile, 'utf8');
    let actualSettlement: any, consumerCalls = 0, loseFirstAck = true;
    const consumer = async (userId: string, input: any) => {
      consumerCalls++; expect(input.job.resultWire).toEqual(original.resultWire);
      expect(input.envelope.message_id).not.toBe(original.resultWire!.message_id);
      // Actual H2 revalidates owner/latest attempt/current account/member/source,
      // persists real message/workflow/task+atomic actor/P receipt and readback.
      actualSettlement = await receipts.settleRetainedRunExternalExecution(userId, input.job.hostBinding.cid, input.job.hostBinding.runId, input.job.hostBinding.executionId);
      if (loseFirstAck) { loseFirstAck = false; throw new Error('fixture lost ACK after real H2 settlement'); }
      return { status: 'delivered' as const, job_id: input.job.job_id, hostBinding: input.job.hostBinding,
        outboundWire: input.job.outboundWire, result: input.result, resultWire: input.job.resultWire };
    };
    const fresh = new P3394OutboundHub({ userId: () => uid, captureAccountGuard: sessions.captureSessionAccountGuard, listPeers: () => [] });
    fresh.setOwnedBackgroundConsumer(consumer);
    const kernel = new P3394BridgeKernel();
    for (const id of ['host', 'fake-peer']) {
      const m = buildP3394BridgeManifest({agent_id:id,name:id,description_zh:'',description_en:'',workflow:'',category:'general'} as never);
      if (!m.ok) throw new Error(m.error.message);
      expect(kernel.registry.register({identity:{agent_id:id,display_name:id},manifest:m.manifest})).toMatchObject({ok:true});
    }
    const runtime = new P3394InMemoryRuntimeAdapter(), open = vi.spyOn(runtime, 'openSession'), deliver = vi.spyOn(runtime, 'deliver');
    let executor = new P3394BridgeExecutor({ bridge: kernel, runtime, outboundHub: fresh });
    let retryHub: InstanceType<typeof P3394OutboundHub> | undefined;
    const channel = new P3394HttpChannel('h3-passive-http', { listen: { host: '127.0.0.1', port: 0 }, authToken: 'local-test-token' });
    const admissions: any[] = [], completionErrors: unknown[] = [];
    channel.subscribe(async envelope => { const result = executor.execute(envelope); admissions.push(result); if (result.ok) { try { await result.completion; } catch (error) { completionErrors.push(error); throw error; } } return result; });
    try {
      await channel.listen();
      const port = ((channel as any).server.address() as {port:number}).port;
      const terminal = {spec_version:'p3394/1.0',message_id:'h3-fresh-nonce',idempotency_key:original.resultWire!.idempotency_key,
        session_id:original.session_id,task_id:original.task_id,reply_to:original.outboundWire!.message_id,kind:'message',performative:'inform',
        sender:{agent_id:'fake-peer'},recipients:[{agent_id:'host'}],payload:{parts:[{type:'text',text:'transport display only'}]},extensions:{background:original.result}};
      const post = (envelope: any) => new Promise<number>((resolve,reject) => { const req=http.request({host:'127.0.0.1',port,path:'/p3394/envelope',method:'POST',headers:{Authorization:'Bearer local-test-token','Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));});req.on('error',reject);req.end(JSON.stringify({envelope})); });
      const status = await post(terminal);
      expect(admissions.at(-1), 'actual kernel admission').toMatchObject({ok:true});
      expect(status).toBeGreaterThanOrEqual(400);
      expect(completionErrors).toHaveLength(1); expect(String(completionErrors[0])).toContain('lost ACK after real H2 settlement');
      expect(jobs.getBackgroundJob(uid,original.job_id)!.state).toBe('finished');
      const firstSettlement = structuredClone(actualSettlement);
      await fresh.close();
      retryHub = new P3394OutboundHub({ userId: () => uid, captureAccountGuard: sessions.captureSessionAccountGuard, listPeers: () => [] });
      retryHub.setOwnedBackgroundConsumer(consumer);
      executor = new P3394BridgeExecutor({ bridge: kernel, runtime, outboundHub: retryHub });
      expect(await post({ ...terminal, message_id:'h3-after-lost-ack-nonce' })).toBe(200);
      expect(actualSettlement).toEqual(firstSettlement); expect(consumerCalls).toBe(2);
      expect(completionErrors).toHaveLength(1);
      expect(actualSettlement).toMatchObject({ status:'settled', owner:child.owner });
      const current = await store.readRun(uid,cid,run.run_id), execution = current.execution_ledger.executions[0];
      expect(execution.retainedOutcome.source.resultWire).toEqual(original.resultWire);
      expect(execution.settlement.taskStatus).toBe('completed'); expect(current.actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
      expect(current.execution_ledger.parentResults.find((r:any)=>r.invocation.toolUseId==='dispatch-call').result).toEqual(actualSettlement.canonical.result);
      expect(current.execution_ledger.continuations).toEqual([]);
      expect(await post({ ...terminal, message_id:'h3-another-nonce' })).toBe(200);
      expect(admissions.at(-1)).toMatchObject({ receipt:{replay:true}, executed:false });
      expect(consumerCalls).toBe(2); expect(jobs.getBackgroundJob(uid,original.job_id)!.resultWire).toEqual(original.resultWire);
      expect(fs.readFileSync(sessionFile,'utf8')).toBe(sdkBefore); expect(sent).toHaveLength(1);
      expect(open).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
    } finally { await channel.close(); await fresh.close(); await retryHub?.close(); }
  });

  it('settles fresh original missing canonical through normal bus/task/workflow seams without SDK/provider/tool rerun and counts once',async()=>{
    await pendingOriginal();
    expect(receipts.settleRetainedRunExternalExecution).toBeTypeOf('function');
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].retainedOutcome).toBeUndefined();
    const transport=await import('../../../../src/main/features/p3394_bridge/outbound-outbox'),jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
    const {retryOperationId:_retry,...binding}=child.owner;
    expect(transport.outboxFindHostExecution(binding)).toMatchObject({status:'completed',foreground:{version:1,text:'retained original result'}});
    expect(jobs.loadBackgroundJobs(uid)).toEqual([]);
    const before=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8');
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result).toMatchObject({status:'settled',owner:child.owner,canonical:{invocation:captures.find(c=>c.invocation.toolUseId==='dispatch-call').invocation}});
    expect(result.canonical.result.content).toContain('Original_Child');expect(result.canonical.result.content).toContain('retained original result');
    const saved=await store.readRun(uid,cid,run.run_id);expect(saved.actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(saved.execution_ledger.continuations).toEqual([]);
    expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).toBe(before);
    expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).toEqual(result);
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(sent).toHaveLength(1);
  });
  it.each(['malformed-terminal','missing-terminal','wrong-own-binding','current-runtime','retained-terminal-conflict'])('D SPEC first foreground origin refuses %s without alternate job or replacement canonical',async variant=>{
    await pendingOriginal();
    const transport=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
    const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
    const beforeFirst=await store.readRun(uid,cid,run.run_id);
    expect(beforeFirst.execution_ledger.executions[0].retainedOutcome).toBeUndefined();expect(jobs.loadBackgroundJobs(uid)).toEqual([]);
    const {retryOperationId:_retry,...binding}=child.owner;
    const original=transport.outboxFindHostExecution(binding)!;expect(original.status).toBe('completed');expect(original.foreground).toBeDefined();
    if(variant==='retained-terminal-conflict')await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    const outbox=transport.outboxFilePath(),rows=fs.readFileSync(outbox,'utf8').trim().split('\n').map(l=>JSON.parse(l));
    const definition=path.join((await import('../../../../src/main/paths')).agentDir(uid,'child'),'agent.json'),definitionBytes=fs.readFileSync(definition);
    if(variant==='current-runtime'){const agent=JSON.parse(definitionBytes.toString('utf8'));agent.runtime.cli='different-current-peer';fs.writeFileSync(definition,JSON.stringify(agent));}
    else {
      const terminal=rows.find(r=>r.message_id===original.message_id&&r.foreground!==undefined);expect(terminal).toBeDefined();
      if(variant==='malformed-terminal')terminal.foreground.text='not the saved terminal bytes';
      if(variant==='missing-terminal')delete terminal.foreground;
      if(variant==='wrong-own-binding')rows.find(r=>r.kind==='envelope'&&r.message_id===original.message_id).hostBinding.parentInvocation.sourceMessageId='foreign-source';
      if(variant==='retained-terminal-conflict'){terminal.foreground.text='different valid LOCAL result';terminal.foreground.envelope.payload.parts=[{type:'text',text:terminal.foreground.text}];}
      fs.writeFileSync(outbox,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    }
    const before=await store.readRun(uid,cid,run.run_id),sdk=sessions.resolveSessionPath(uid,context.sessionId),sdkBefore=fs.readFileSync(sdk,'utf8'),outboxBefore=fs.readFileSync(outbox,'utf8');
    try {
      await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();
      expect(await store.readRun(uid,cid,run.run_id)).toEqual(before);expect(fs.readFileSync(sdk,'utf8')).toBe(sdkBefore);
      expect(fs.readFileSync(outbox,'utf8')).toBe(outboxBefore);expect(jobs.loadBackgroundJobs(uid)).toEqual([]);expect(sent).toHaveLength(1);
    } finally {fs.writeFileSync(definition,definitionBytes);}
  });
  it.each(['completed','failed'])('repairs actual background %s acceptance message/task/workflow stages on the SAME original identities',async status=>{
    await pendingOriginal('background',status==='failed'?'[p3394_gateway_error] original remote failure':'retained original result');
    await append({id:'original-acceptance',from:'child',to:['user'],text:'original acceptance',run_id:run.run_id,turn_id:child.owner.turnId,turn_end:true});
    // H1-backed phase1 retains the message as progress; workflow/task remain running.
    // Old already-terminal acceptance audits are conflicting proof, never rewritten.
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.settlement).toMatchObject({messageId:'original-acceptance',taskStatus:status,workflowStatus:status});
    const rows=fs.readFileSync(await messageFile(),'utf8').trim().split('\n').map(l=>JSON.parse(l));
    expect(rows.filter(m=>m.turn_id===child.owner.turnId&&m.turn_end)).toHaveLength(1);
    expect(rows.find(m=>m.id==='original-acceptance').text).toContain(status==='failed'?'Original_Child':'retained original result');
    expect(sent).toHaveLength(1);
  });
  it.each(['message','task','workflow','run-commit'])('repairs %s stage write failure without duplicate contribution or SDK history write',async stage=>{
    await pendingOriginal();const storage=await import('../../../../src/main/storage');
    const before=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8');
    const realWrite=storage.writeJson,realAppend=storage.appendJsonlByIdIdempotent;let injected=false;
    const write=vi.spyOn(storage,'writeJson').mockImplementation(async(f:string,v:any,...args:any[])=>{
      const target=stage==='task'?v.taskId===child.owner.observedTaskId&&v.status==='completed':stage==='workflow'?v.id===child.owner.workflowRunId&&v.steps?.some((s:any)=>s.id===child.owner.workflowStepId&&s.status==='completed'):stage==='run-commit'?v.execution_ledger?.executions.some((e:any)=>e.settlement):false;
      if(!injected&&target){injected=true;throw new Error('injected '+stage+' write failure');}return realWrite(f,v,...args);
    });
    const appendSpy=vi.spyOn(storage,'appendJsonlByIdIdempotent').mockImplementation(async(...args:any[])=>{if(stage==='message'&&!injected){injected=true;throw new Error('message stage failure');}return realAppend(...args);});
    try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}finally{write.mockRestore();appendSpy.mockRestore();}
    expect(injected).toBe(true);
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.status).toBe('settled');expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).toBe(before);expect(sent).toHaveLength(1);
  });
  it('refuses a genuinely cached/live original SDK generator even with an untrusted forceIdle argument',async()=>{
    const f=await fixture({link:true,pause:true});
    try{await retained();await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId,{forceIdle:true})).rejects.toThrow(/cached|live/);}
    finally{f.release();await f.drain;}
  });
  it.each(['retry','stop','generation','member'])('task-lock wait rechecks original %s before irreversible terminal write',async variant=>{
    await pendingOriginal();const taskStore=await import('../../../../src/main/features/cogseed_backend/task-store');
    const {cogseedTaskFile}=await import('../../../../src/main/features/cogseed_backend/paths');const {fileEditLock}=await import('../../../../src/main/util/locks');
    const release=await fileEditLock(cogseedTaskFile(uid,child.owner.observedTaskId)).acquire();
    const pending=receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);void pending.catch(()=>{});
    try{
      await vi.waitFor(async()=>expect(fs.readFileSync(await messageFile(),'utf8')).toContain('retained original result'),{interval:5});
      if(variant==='retry')await store.recordRunDispatch(uid,cid,run.run_id,'child','newer-owner');
      if(variant==='stop')await store.stopRun(uid,cid,run.run_id);
      if(variant==='generation'){const users=await import('../../../../src/main/features/users');users.activateUser('other');sessions._evictAll();users.activateUser(uid);sessions._evictAll();} // Vitest ESM models activateUser's existing CJS cache-eviction boundary explicitly.
      if(variant==='member'){const state=await import('../../../../src/main/features/group_chat/state');const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);const current=await state.readMembers(uid,cid);await (await import('../../../../src/main/storage')).writeJson(layout.membersFile,{...current,actors:current.actors.filter(a=>a.id!=='child')});} // No removeMember API; temporary roster revocation fixture.
    }finally{release();}
    await expect(pending).rejects.toThrow();
    expect((await taskStore.readCogSeedTask(uid,child.owner.observedTaskId)).status).toBe('running');
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].settlement).toBeUndefined();
  });
  it.each(['generation','stop','member'])('SPEC event-lock wait rejects revoked %s without terminal event or task authority',async variant=>{
    await pendingOriginal();
    const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
    const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const eventFile=paths.cogseedTaskEventsFile(uid,child.owner.observedTaskId),taskFile=paths.cogseedTaskFile(uid,child.owner.observedTaskId);
    const taskBefore=fs.readFileSync(taskFile,'utf8'),eventsBefore=fs.readFileSync(eventFile,'utf8');
    const release=await (await import('../../../../src/main/util/locks')).fileEditLock(eventFile).acquire();
    const pending=receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);void pending.catch(()=>{});
    try{
      // The task JSON has changed, proving we passed the task-lock authorization
      // and are now blocked on the independently held real event-file mutex.
      await vi.waitFor(()=>expect(JSON.parse(fs.readFileSync(taskFile,'utf8')).status).toBe('completed'),{interval:5});
      expect(fs.readFileSync(eventFile,'utf8')).toBe(eventsBefore);
      if(variant==='generation'){const users=await import('../../../../src/main/features/users');users.activateUser('other');sessions._evictAll();users.activateUser(uid);sessions._evictAll();}
      if(variant==='stop')await store.stopRun(uid,cid,run.run_id);
      if(variant==='member'){const state=await import('../../../../src/main/features/group_chat/state');const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);const current=await state.readMembers(uid,cid);await (await import('../../../../src/main/storage')).writeJson(layout.membersFile,{...current,actors:current.actors.filter(a=>a.id!=='child')});}
    }finally{release();}
    await expect(pending).rejects.toThrow();
    expect(fs.readFileSync(eventFile,'utf8')).toBe(eventsBefore);
    expect(fs.readFileSync(taskFile,'utf8')).toBe(taskBefore);
    expect((await tasks.readCogSeedTask(uid,child.owner.observedTaskId)).status).toBe('running');
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions[0].settlement).toBeUndefined();
    expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);
    expect(saved.actors.find((a:any)=>a.agent_id==='child').produced).toBeUndefined();
  });
  it.each([
    '<context-patch>{"summary":"original decision"}</context-patch>',
    '<handback />', '<handback></handback>',
    '<plan-interaction status="closed" />', '<agent-result status="waiting_input" />',
    '<agent-input-form>\n{"fields":[{"id":"q","label":"Question","type":"text"}]}\n</agent-input-form>',
    '```agent-input-form\n{"fields":[{"id":"q","label":"Question","type":"text"}]}\n```',
    '<agent><name>New agent</name></agent>', '<skill><name>New skill</name></skill>',
    '<auto-task><title>New task</title></auto-task>', '<sync-conflict-result conflict_id="conflict" status="resolved" />',
    '@commander route back',
  ])('SPEC structured original output requires processing proof: %s',async text=>{
    await pendingOriginal('foreground',text);
    const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const files=[await messageFile(),store.runFileOf(uid,cid,run.run_id),paths.cogseedTaskFile(uid,child.owner.observedTaskId),paths.cogseedTaskEventsFile(uid,child.owner.observedTaskId),collaboration.collaborationPaths(uid,cid).runFile(child.owner.workflowRunId)];
    const before=files.map(f=>fs.readFileSync(f,'utf8'));
    await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toMatchObject({code:'unsupported'});
    expect(files.map(f=>fs.readFileSync(f,'utf8'))).toEqual(before);
  });
  it.each(['Plain result with email person@example.com.','See <handbackfoo /> and <handbackish>text</handbackish>.','```text\nnormal example\n```'])('SPEC parser rejected lookalike/plaintext remains ordinary: %s',async text=>{
    await pendingOriginal('foreground',text);
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.settlement.taskStatus).toBe('completed');
    const expected=await (await import('../../../../src/main/features/group_chat/bus')).materializeOriginalExternalProducer(child.producer,text);
    expect(result.canonical.result.content).toBe(expected.raw.content);
  });
  it.each(['readback-io','generation','append-unknown','readback-absence'])('REPLAY durable append survives %s and exact original retry reuses one event',async variant=>{
    await pendingOriginal();
    const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const taskFile=paths.cogseedTaskFile(uid,child.owner.observedTaskId),eventFile=paths.cogseedTaskEventsFile(uid,child.owner.observedTaskId);
    const sdkFile=sessions.resolveSessionPath(uid,context.sessionId),sdkBefore=fs.readFileSync(sdkFile,'utf8');
    const storage=await import('../../../../src/main/storage'),realAppend=storage.appendJsonlAtomic;
    const eventsBefore=fs.readFileSync(eventFile,'utf8');replayIo.file=eventFile;replayIo.before=eventsBefore;
    if(variant==='append-unknown')replayIo.mode=variant;
    let injected=false;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(file:string,row:any,options:any)=>{
      const result=await realAppend(file,row,options);
      if(file===eventFile&&row.type==='task.completed'&&!injected){
        injected=true;
        if(variant==='generation'){const users=await import('../../../../src/main/features/users');users.activateUser('other');sessions._evictAll();users.activateUser(uid);sessions._evictAll();}
        else if(variant!=='append-unknown')replayIo.mode=variant;
      }
      return result;
    });
    try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}
    finally{spy.mockRestore();replayIo.mode='';}
    const durable=fs.readFileSync(eventFile,'utf8'),events=durable.trim().split('\n').map(l=>JSON.parse(l));
    expect(events.filter(e=>e.type==='task.completed')).toHaveLength(1);
    const firstTerminal=events.find(e=>e.type==='task.completed');
    const taskAfterAppend=fs.readFileSync(taskFile,'utf8'),messagesAfterAppend=fs.readFileSync(await messageFile(),'utf8');
    expect.soft(JSON.parse(fs.readFileSync(taskFile,'utf8')).status).toBe('completed');
    const failed=await store.readRun(uid,cid,run.run_id);expect(failed.execution_ledger.executions[0].settlement).toBeUndefined();
    expect(failed.actors.find((a:any)=>a.agent_id==='child').produced).toBeUndefined();
    expect(failed.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);
    sessions._evictAll(); // fresh authorized recovery after original SDK already ended
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.status).toBe('settled');
    expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).toEqual(result);
    expect(fs.readFileSync(eventFile,'utf8')).toBe(durable);
    expect(fs.readFileSync(taskFile,'utf8')).toBe(taskAfterAppend);
    expect(fs.readFileSync(await messageFile(),'utf8')).toBe(messagesAfterAppend);
    expect(JSON.parse(fs.readFileSync(taskFile,'utf8')).status).toBe('completed');
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(fs.readFileSync(eventFile,'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.type==='task.completed')).toEqual([firstTerminal]);
    expect(fs.readFileSync(sdkFile,'utf8')).toBe(sdkBefore);expect(sent).toHaveLength(1);
  });
  it.each(['conflict','duplicate'])('REPLAY refuses %s durable terminal event without new authority',async variant=>{
    await pendingOriginal();
    const paths=await import('../../../../src/main/features/cogseed_backend/paths');const eventFile=paths.cogseedTaskEventsFile(uid,child.owner.observedTaskId);
    const storage=await import('../../../../src/main/storage'),realAppend=storage.appendJsonlAtomic;replayIo.file=eventFile;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(file:string,row:any,options:any)=>{const result=await realAppend(file,row,options);if(file===eventFile&&row.type==='task.completed')replayIo.mode='readback-io';return result;});
    try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}finally{spy.mockRestore();replayIo.mode='';}
    // Corrupt only the actual original terminal row in this temporary fixture.
    const events=fs.readFileSync(eventFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));const row=events.find(e=>e.type==='task.completed');
    if(variant==='conflict')row.payload={source:'unrelated-work'};
    else events.push({...row,eventId:row.eventId+'-duplicate',sequence:events.length+1});
    fs.writeFileSync(eventFile,events.map(e=>JSON.stringify(e)).join('\n')+'\n');
    const before=fs.readFileSync(eventFile,'utf8');
    await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();
    expect(fs.readFileSync(eventFile,'utf8')).toBe(before);
    const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions[0].settlement).toBeUndefined();
    expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);
    expect(saved.actors.find((a:any)=>a.agent_id==='child').produced).toBeUndefined();
  });
  it.each(['owned','ordinary'])('REPLAY definitely preappend write failure retains %s rollback compatibility',async mode=>{
    await pendingOriginal();const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const taskFile=paths.cogseedTaskFile(uid,child.owner.observedTaskId),eventFile=paths.cogseedTaskEventsFile(uid,child.owner.observedTaskId);
    const before=[taskFile,eventFile].map(f=>fs.readFileSync(f,'utf8'));
    const storage=await import('../../../../src/main/storage'),realAppend=storage.appendJsonlAtomic;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(file:string,...args:any[])=>{if(file===eventFile)throw new Error('definitely before event append');return realAppend(file,...args);});
    try{
      const pending=mode==='owned'?receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId):tasks.updateCogSeedTaskWithEvent(uid,child.owner.observedTaskId,(t:any)=>({...t,status:'completed'}),{type:'task.completed',payload:{source:'ordinary'}});
      await expect(pending).rejects.toThrow('definitely before event append');
    }finally{spy.mockRestore();}
    expect([taskFile,eventFile].map(f=>fs.readFileSync(f,'utf8'))).toEqual(before);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].settlement).toBeUndefined();
  });
  it('QUALITY actual known-prewire Hub failure retries same bound wire and settles its retained foreground once',async()=>{
    await pendingOriginal('foreground','actual retried foreground',{prewireRetry:true});
    const outbox=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');
    const snapshots=fs.readFileSync(outbox.outboxFilePath(),'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.kind==='envelope');
    expect(snapshots).toHaveLength(2);expect(snapshots[0].envelope).toEqual(snapshots[1].envelope);expect(snapshots[0].hostBinding).toEqual(snapshots[1].hostBinding);
    const sdkFile=sessions.resolveSessionPath(uid,context.sessionId),before=fs.readFileSync(sdkFile,'utf8');
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result).toMatchObject({status:'settled',owner:child.owner});expect(result.canonical.result.content).toContain('actual retried foreground');
    expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).toEqual(result);
    expect(sent).toHaveLength(1);expect(fs.readFileSync(sdkFile,'utf8')).toBe(before);
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
  });
  it.each(['gate_recorded','step_completed','step_attempt_finished'].flatMap(type=>['generation','member','stop'].map(revoke=>({type,revoke}))))('QUALITY actual audit line-lock $type refuses $revoke after task durability',async({type,revoke})=>{
    await pendingOriginal();const storage=await import('../../../../src/main/storage');const paths=await import('../../../../src/main/features/cogseed_backend/paths');
    const eventFile=collaboration.collaborationPaths(uid,cid).eventsFile,taskFile=paths.cogseedTaskFile(uid,child.owner.observedTaskId);
    const real=storage.appendJsonlAtomic,entered=deferred(),unlock=deferred(),paused=deferred();let held:Promise<any>|undefined,intercepted=false;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(file:string,row:any,options:any)=>{
      if(file===eventFile&&row.type===type&&!intercepted){intercepted=true;held=storage.withJsonlLineLock(file,async()=>{entered.resolve();await unlock.promise;});await entered.promise;const writing=real(file,row,options);paused.resolve();return writing;}
      return real(file,row,options);
    });
    const pending=receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);void pending.catch(()=>{});
    let before='';
    try{
      await Promise.race([paused.promise,pending.then(()=>{throw new Error('never blocked on audit append');},error=>{throw error;})]);
      expect(JSON.parse(fs.readFileSync(taskFile,'utf8')).status).toBe('completed');
      before=fs.readFileSync(eventFile,'utf8');expect(before.trim().split('\n').map(l=>JSON.parse(l)).some(e=>e.type===type&&e.step_id===child.owner.workflowStepId)).toBe(false);
      await qualityRevoke(revoke);
    }finally{unlock.resolve();await held;}
    try{await expect(pending).rejects.toThrow();}finally{spy.mockRestore();}
    expect(fs.readFileSync(eventFile,'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(taskFile,'utf8')).status).toBe('completed');
    await qualityNoReceipt();
  });
  it.each(['read-events','audit-hook'])('QUALITY audit await %s rechecks generation before any late original append',async boundary=>{
    await pendingOriginal();const storage=await import('../../../../src/main/storage');const eventFile=collaboration.collaborationPaths(uid,cid).eventsFile;
    const paused=deferred(),release=deferred();let intercepted=false;const real=storage.readJsonl;
    const spy=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{
      const rows=await real(file,...args);
      const raw=JSON.parse(fs.readFileSync(collaboration.collaborationPaths(uid,cid).runFile(child.owner.workflowRunId),'utf8'));
      if(boundary==='read-events'&&file===eventFile&&!intercepted&&raw.steps.find((x:any)=>x.id===child.owner.workflowStepId)?.status==='completed') {intercepted=true;paused.resolve();await release.promise;}
      return rows;
    });
    if(boundary==='audit-hook')collaboration._setWorkflowAttemptAuditBeforeAppendForTest(async(type:string)=>{if(type==='step_attempt_finished'){intercepted=true;paused.resolve();await release.promise;}});
    const pending=receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);void pending.catch(()=>{});let before='';
    try{await Promise.race([paused.promise,pending.then(()=>{throw new Error('audit boundary never entered');},e=>{throw e;})]);before=fs.readFileSync(eventFile,'utf8');await qualityRevoke('generation');}
    finally{release.resolve();collaboration._setWorkflowAttemptAuditBeforeAppendForTest(null);}
    try{await expect(pending).rejects.toThrow();}finally{spy.mockRestore();}
    expect(intercepted).toBe(true);expect(fs.readFileSync(eventFile,'utf8')).toBe(before);await qualityNoReceipt();
  });
  it.each(['gate_recorded','step_completed','step_attempt_finished','readback-io','preappend'])('QUALITY audit %s stage failure repairs exactly once with original authorization',async type=>{
    await pendingOriginal();const storage=await import('../../../../src/main/storage');const file=collaboration.collaborationPaths(uid,cid).eventsFile;
    const sdk=sessions.resolveSessionPath(uid,context.sessionId),sdkBefore=fs.readFileSync(sdk,'utf8');
    const target=['readback-io','preappend'].includes(type)?'gate_recorded':type;replayIo.file=file;
    const real=storage.appendJsonlAtomic;let injected=false;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(f:string,row:any,options:any)=>{
      if(f===file&&row.type===target&&!injected){injected=true;if(type==='preappend')throw new Error('definite audit preappend failure');replayIo.mode=type==='readback-io'?'audit-readback-arm':'append-unknown';}
      return real(f,row,options);
    });
    try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}finally{spy.mockRestore();replayIo.mode='';}
    expect(injected).toBe(true);await qualityNoReceipt();
    const prior=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));const original=prior.filter(e=>['gate_recorded','step_completed','step_attempt_finished'].includes(e.type));
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);expect(result.owner).toEqual(child.owner);
    const after=fs.readFileSync(file,'utf8');expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).toEqual(result);expect(fs.readFileSync(file,'utf8')).toBe(after);
    const events=after.trim().split('\n').map(l=>JSON.parse(l));for(const t of ['gate_recorded','step_completed','step_attempt_finished'])expect(events.filter(e=>e.type===t&&e.step_id===child.owner.workflowStepId)).toHaveLength(1);
    for(const row of original)expect(events.find(e=>e.id===row.id)).toEqual(row);
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(sent).toHaveLength(1);expect(fs.readFileSync(sdk,'utf8')).toBe(sdkBefore);
  });
  it.each(['gate_recorded','step_completed','step_attempt_finished'])('QUALITY wrong or duplicate original %s audit cannot authorize settlement',async type=>{
    await pendingOriginal();const storage=await import('../../../../src/main/storage');const file=collaboration.collaborationPaths(uid,cid).eventsFile,real=storage.appendJsonlAtomic;replayIo.file=file;let injected=false;
    const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(f:string,row:any,options:any)=>{if(f===file&&row.type===type&&!injected){injected=true;replayIo.mode='append-unknown';}return real(f,row,options);});
    try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}finally{spy.mockRestore();replayIo.mode='';}
    const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));const row=rows.find(e=>e.type===type&&e.step_id===child.owner.workflowStepId);expect(row).toBeDefined();
    if(type==='gate_recorded')row.payload.status='failed';else if(type==='step_completed')rows.push({...row,id:row.id+'-duplicate'});else row.context_id='wctx-unrelated';
    fs.writeFileSync(file,rows.map(e=>JSON.stringify(e)).join('\n')+'\n');const before=fs.readFileSync(file,'utf8');
    await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();expect(fs.readFileSync(file,'utf8')).toBe(before);await qualityNoReceipt();
  });
  it.each(['old-attempt','duplicate-current-id','wrong-schema','conflicting-refs'])('IDENTITY current attempt2 audit ID cannot hide as historical: %s',async variant=>{
    const original=await identityCurrentAttemptTwo();const rows=JSON.parse(JSON.stringify(original.rows));
    const row=rows.find((r:any)=>r.id===original.current.id);row.payload.attempt=1;
    if(variant==='duplicate-current-id')rows.push(structuredClone(row));
    if(variant==='wrong-schema')row.version=0;
    if(variant==='conflicting-refs')row.context_id='wctx-wrong-original';
    // Corrupt only an actually appended current audit; its actual current ID
    // and genuine independently produced older event remain identifiable.
    fs.writeFileSync(original.file,rows.map((r:any)=>JSON.stringify(r)).join('\n')+'\n');const before=fs.readFileSync(original.file,'utf8');
    await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();
    expect(fs.readFileSync(original.file,'utf8')).toBe(before);await qualityNoReceipt();
    expect(fs.readFileSync(original.sdk,'utf8')).toBe(original.sdkBefore);expect(sent).toHaveLength(1);
  });
  it('IDENTITY genuine different-ID attempt1 history and exact current attempt2 replay preserve once-only settlement',async()=>{
    const original=await identityCurrentAttemptTwo();const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
    const taskIds=(await tasks.listCogSeedTasks(uid)).map((t:any)=>t.taskId).sort();
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.owner).toEqual(child.owner);expect(result.owner.workflowAttempt).toBe(2);expect(result.status).toBe('settled');
    expect(await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).toEqual(result);
    expect(fs.readFileSync(original.file,'utf8')).toBe(original.bytes);
    const audits=JSON.parse('['+original.bytes.trim().split('\n').join(',')+']').filter((r:any)=>r.type==='step_attempt_finished'&&r.step_id===child.owner.workflowStepId);
    expect(audits).toEqual([original.older,original.current]);
    expect((await tasks.listCogSeedTasks(uid)).map((t:any)=>t.taskId).sort()).toEqual(taskIds);
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    expect(fs.readFileSync(original.sdk,'utf8')).toBe(original.sdkBefore);expect(sent).toHaveLength(1);
  });
  it('retained source/producer tampering cannot survive strict ledger decode',async()=>{
    await pendingOriginal();await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    const file=store.runFileOf(uid,cid,run.run_id),raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.execution_ledger.executions[0].retainedOutcome.producer.raw.content='forged raw producer';
    fs.writeFileSync(file,JSON.stringify(raw));expect(receipts.validExecutionLedger(raw.execution_ledger)).toBe(false);expect(await store.readRun(uid,cid,run.run_id)).toBeNull();
  });
  it('old terminal acceptance audit is conflict evidence, never rewritten into a known result',async()=>{
    await pendingOriginal('background');await append({id:'old-acceptance',from:'child',to:['user'],text:'original acceptance',run_id:run.run_id,turn_id:child.owner.turnId,turn_end:true});
    await collaboration.finishNestedDispatchStep(uid,cid,child.owner.workflowStepId,{result:'original acceptance'});await collaboration.finishWorkflowStepAttempt(uid,cid,child.owner.workflowStepId,{status:'completed'});
    await bridge.finishTask({userId:uid,taskId:child.owner.observedTaskId,status:'completed',messageId:'old-acceptance'});
    const file=await messageFile(),before=fs.readFileSync(file,'utf8');await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();expect(fs.readFileSync(file,'utf8')).toBe(before);
  });
  it('settles this original call while a declared sibling remains pending, without cluster readiness or wake',async()=>{
    await pendingOriginal('foreground','retained original result',{extraSibling:true});
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.remainingOriginalBatchCalls).toContain('still-pending');expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  });
  it('one raw SDK turn with multiple batches binds only the exact original assistant cluster',async()=>{
    await pendingOriginal('foreground','retained original result',{twoBatches:true});
    const before=await store.readRun(uid,cid,run.run_id);expect(before.execution_ledger.policyBatches).toHaveLength(2);const prior=clone(before.execution_ledger.policyBatches[0]);
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);const after=await store.readRun(uid,cid,run.run_id);
    expect(after.execution_ledger.policyBatches[0]).toEqual(prior);expect(result.planHash).toBe(after.execution_ledger.policyBatches[1].plan.sha256);
  });
  it('exact historical canonical matches production P under constrained remaining budget and required spill',async()=>{
    await pendingOriginal('foreground','result '.repeat(1500),{nativeText:'native '.repeat(4000),budgetSibling:true});
    const before=await store.readRun(uid,cid,run.run_id),batch=before.execution_ledger.policyBatches[0];
    expect(batch.head.state.inline.remainingTokens).toBeGreaterThan(0);expect(batch.head.state.inline.remainingTokens).toBeLessThan(2500);
    const raw=await (await import('../../../../src/main/features/group_chat/bus')).materializeOriginalExternalProducer(child.producer,'result '.repeat(1500).trim());
    const expected=await (await import('../../../../src/main/model/core-agent/completion-policy')).completeHistoricalToolResult({plan:batch.plan,captures:batch.captures,chain:batch.chain,invocation:captures.find(c=>c.invocation.toolUseId==='dispatch-call').invocation,outcome:{stage:'returned',raw:raw.raw},expected:{scope:batch.plan.scope,planHash:batch.plan.sha256,head:batch.head},validateScope:async()=>sessions.assertSessionActiveAccount(uid)});
    const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
    expect(result.canonical).toEqual(expected.receipt);expect(result.canonical.result.content).not.toContain('result '.repeat(1500));
    expect(fs.readdirSync(batch.plan.scope.toolResultsDir).length).toBeGreaterThan(0);
  });
  it('retained foreground failure uses the exact original failure producer and never current renamed profile',async()=>{
    await pendingOriginal('foreground','[p3394_gateway_error] actual private remote failure');
    await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'child',{name:'Later_Renamed_Child'});
    try{
      const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
      expect(result.settlement).toMatchObject({terminal:'failed',taskStatus:'failed',workflowStatus:'failed'});
      expect(result.canonical.result.content).toContain('Original_Child');expect(result.canonical.result.content).not.toContain('Later_Renamed_Child');
      expect(result.canonical.result.content).not.toContain('actual private remote failure');
      expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].retainedOutcome.text).toContain('actual private remote failure');
    }finally{await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'child',{name:'Original_Child'});}
  });
  it.each(['missing failure producer','unsupported routing'])('typed unsupported blocks %s without business writes',async variant=>{
    await pendingOriginal('foreground',variant==='unsupported routing'?'@owner re-route this':'[p3394_gateway_error] original failure');
    if(variant==='missing failure producer'){const file=store.runFileOf(uid,cid,run.run_id);const raw=JSON.parse(fs.readFileSync(file,'utf8'));delete raw.execution_ledger.executions[0].policy.producer.failureText;delete raw.execution_ledger.executions[0].policy.producer.failureMessageText;fs.writeFileSync(file,JSON.stringify(raw));}
    const before=fs.readFileSync(await messageFile(),'utf8');await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toMatchObject({code:'unsupported'});expect(fs.readFileSync(await messageFile(),'utf8')).toBe(before);
  });
  it.each(['stop','account','source','disabled','retry','canonical','raw-latest','wire-conflict','machine-unknown'])('rejects %s without new terminal/task/accounting authority',async variant=>{
    await pendingOriginal();expect(receipts.settleRetainedRunExternalExecution).toBeTypeOf('function');
    if(variant==='stop')await store.stopRun(uid,cid,run.run_id);
    if(variant==='account')(await import('../../../../src/main/features/users')).activateUser('other');
    if(variant==='source'){const f=await messageFile();const rows=fs.readFileSync(f,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(m=>m.id==='source').deleted_at='t';fs.writeFileSync(f,rows.map(m=>JSON.stringify(m)).join('\n')+'\n');}
    if(variant==='disabled')await (await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'child',false);
    if(variant==='retry')await store.recordRunDispatch(uid,cid,run.run_id,'child','newer-attempt');
    if(variant==='raw-latest'){const file=collaboration.collaborationPaths(uid,cid).runFile(child.owner.workflowRunId);const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.steps.find((s:any)=>s.id===child.owner.workflowStepId).attempts.at(-1).attempt=2;fs.writeFileSync(file,JSON.stringify(raw));}
    if(variant==='wire-conflict'){const {outboxFilePath}=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');const file=outboxFilePath();const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(r=>r.kind==='envelope').envelope.task_id='changed-task';fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
    if(variant==='machine-unknown')await store.updateRun(uid,cid,run.run_id,(value:any)=>{value.actors.find((a:any)=>a.agent_id==='child').reason='p3394_execution_uncertain';return value;});
    if(variant==='canonical')await receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:captures.find(c=>c.invocation.toolUseId==='dispatch-call').invocation,result:{content:'conflict'}});
    await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();
    if(variant==='disabled')await (await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'child',true);
    (await import('../../../../src/main/features/users')).activateUser(uid);
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced?.messages||0).toBe(0);
  });
});

async function qualityRevoke(kind:string){
  if(kind==='stop')await store.stopRun(uid,cid,run.run_id);
  if(kind==='generation'){const users=await import('../../../../src/main/features/users');users.activateUser('other');sessions._evictAll();users.activateUser(uid);sessions._evictAll();}
  if(kind==='member'){const state=await import('../../../../src/main/features/group_chat/state');const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(uid,cid);const current=await state.readMembers(uid,cid);await (await import('../../../../src/main/storage')).writeJson(layout.membersFile,{...current,actors:current.actors.filter(a=>a.id!=='child')});}
}
async function qualityNoReceipt(){const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions[0].settlement).toBeUndefined();expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);expect(saved.actors.find((a:any)=>a.agent_id==='child').produced).toBeUndefined();}

async function identityCurrentAttemptTwo(){
  await pendingOriginal('foreground','known current attempt two',{secondAttempt:true});
  expect(child.owner.workflowAttempt).toBe(2);
  const storage=await import('../../../../src/main/storage'),file=collaboration.collaborationPaths(uid,cid).eventsFile;
  const sdk=sessions.resolveSessionPath(uid,context.sessionId),sdkBefore=fs.readFileSync(sdk,'utf8');
  const real=storage.appendJsonlAtomic;replayIo.file=file;let injected=false;
  const spy=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(f:string,row:any,options:any)=>{
    if(f===file&&row.type==='step_attempt_finished'&&row.payload?.attempt===2&&!injected){injected=true;replayIo.mode='append-unknown';}
    return real(f,row,options);
  });
  try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();}
  finally{spy.mockRestore();replayIo.mode='';}
  expect(injected).toBe(true);await qualityNoReceipt();
  const bytes=fs.readFileSync(file,'utf8'),rows=bytes.trim().split('\n').map(l=>JSON.parse(l));
  const audits=rows.filter(r=>r.type==='step_attempt_finished'&&r.step_id===child.owner.workflowStepId);
  expect(audits).toHaveLength(2);const [older,current]=audits;
  expect(older.payload).toEqual({attempt:1,status:'failed',failure_code:'coordinator_agent_idle'});
  expect(current.payload).toEqual({attempt:2,status:'completed'});expect(current.id).not.toBe(older.id);
  const workflow=JSON.parse(fs.readFileSync(collaboration.collaborationPaths(uid,cid).runFile(child.owner.workflowRunId),'utf8'));
  const latest=workflow.steps.find((s:any)=>s.id===child.owner.workflowStepId).attempts.at(-1);
  expect(latest).toMatchObject({attempt:child.owner.workflowAttempt,actor_id:child.owner.actorId,status:'completed'});
  return{file,bytes,rows,older,current,sdk,sdkBefore};
}

it('H3b exact current batch after actual H2 known outcome excludes earlier same-turn canonical and prepares no early session',async()=>{
  await pendingOriginal('background','retained original result',{twoBatches:true});
  const file=sessions.resolveSessionPath(uid,context.sessionId),before=fs.readFileSync(file,'utf8'),parent=child.owner.parentInvocation;
  await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow(/partial|pending/);
  expect(fs.readFileSync(file,'utf8')).toBe(before);expect(sessions._cacheSize()).toBe(0);
  const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
  expect(result.remainingOriginalBatchCalls).toEqual([]);
  const prepared=await receipts.prepareRunContinuation(uid,cid,run.run_id,parent);
  expect(prepared.retainedToolResults.map((r:any)=>r.toolUseId)).toEqual(['dispatch-call','native-call']);
  expect(prepared.claim.policy.planHash).toBe(result.planHash);expect(prepared.claim.owners).toEqual([child.owner]);
  expect((await receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).claim.id).toBe(prepared.claim.id);
  expect(fs.readFileSync(file,'utf8')).toBe(before);expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);
});
it('H3b actual retained H2 per-call settlement with unresolved ordinary sibling grants no claim/load/wake',async()=>{
  await pendingOriginal('background','retained original result',{twoBatches:true,extraSibling:true});
  const result=await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
  expect(result.remainingOriginalBatchCalls).toEqual(['still-pending']);
  const file=sessions.resolveSessionPath(uid,context.sessionId),before=fs.readFileSync(file,'utf8');
  await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,child.owner.parentInvocation)).rejects.toThrow(/partial|pending/);
  expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  expect(fs.readFileSync(file,'utf8')).toBe(before);expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);
});

it('H3c installed app consumer uses genuinely retired SDK fixture H2 then retains owed claim before bridge publication and replays new nonce',async()=>{
  await pendingOriginal('background'); // real SDK generator unwound; only test cache discarded
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
  const original=jobs.loadBackgroundJobs(uid)[0],sdk=sessions.resolveSessionPath(uid,context.sessionId),before=fs.readFileSync(sdk,'utf8');
  const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');expect(wiring.getP3394BridgeHandle()).toBeNull();
  const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub');
  const {P3394BridgeKernel}=await import('../../../../src/main/features/p3394_bridge/bridge');const {P3394BridgeExecutor}=await import('../../../../src/main/features/p3394_bridge/executor');
  const {P3394HttpChannel}=await import('../../../../src/main/features/p3394_bridge/http-channel');const {P3394InMemoryRuntimeAdapter}=await import('../../../../src/main/features/p3394_bridge/runtime-adapter');
  const {buildP3394BridgeManifest}=await import('../../../../src/main/features/p3394_bridge/manifest');
  const make=()=>new P3394OutboundHub({userId:()=>uid,captureAccountGuard:sessions.captureSessionAccountGuard,listPeers:()=>[],deliverOwnedBackgroundResult:wiring.consumeP3394OwnedBackgroundResult,revalidateDeliveredBackground:true});
  let fresh=make();const kernel=new P3394BridgeKernel();for(const id of ['host','fake-peer']){const m=buildP3394BridgeManifest({agent_id:id,name:id,workflow:'',category:'general',description_zh:'',description_en:''} as any);if(!m.ok)throw new Error(m.error.message);expect(kernel.registry.register({identity:{agent_id:id,display_name:id},manifest:m.manifest}).ok).toBe(true);}
  const runtime=new P3394InMemoryRuntimeAdapter(),opened=vi.spyOn(runtime,'openSession'),delivered=vi.spyOn(runtime,'deliver');let executor=new P3394BridgeExecutor({bridge:kernel,runtime,outboundHub:fresh});
  const channel=new P3394HttpChannel('h3c-retired',{listen:{host:'127.0.0.1',port:0},authToken:'fixture'});channel.subscribe(async envelope=>{const result=executor.execute(envelope);if(result.ok)await result.completion;return result;});
  try{await channel.listen();const port=(channel as any).server.address().port;
    const post=(nonce:string)=>new Promise<number>((resolve,reject)=>{const envelope={spec_version:'p3394/1.0',message_id:nonce,idempotency_key:original.resultWire.idempotency_key,session_id:original.session_id,task_id:original.task_id,reply_to:original.outboundWire.message_id,kind:'message',performative:'inform',sender:{agent_id:'fake-peer'},recipients:[{agent_id:'host'}],payload:{parts:[{type:'text',text:'transport display'}]},extensions:{background:original.result}};const req=http.request({host:'127.0.0.1',port,path:'/p3394/envelope',method:'POST',headers:{Authorization:'Bearer fixture','Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));});req.on('error',reject);req.end(JSON.stringify({envelope}));});
    expect(await post('h3c-retired-first')).toBe(200);const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.continuations).toHaveLength(1);expect(saved.execution_ledger.continuations[0].state).toBe('owed');expect(saved.actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);
    await fresh.close();fresh=make();executor=new P3394BridgeExecutor({bridge:kernel,runtime,outboundHub:fresh});
    expect(await post('h3c-retired-fresh-nonce')).toBe(200);expect(jobs.getBackgroundJob(uid,original.job_id).resultWire).toEqual(original.resultWire);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual(saved.execution_ledger.continuations);
    expect(fs.readFileSync(sdk,'utf8')).toBe(before);expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);expect(opened).not.toHaveBeenCalled();expect(delivered).not.toHaveBeenCalled();
  }finally{await channel.close();await fresh.close();}
},20000);

// Retirement fixture: actual original generator unwound, test cache discarded;
// this is not a fresh whole-OS-process acceptance claim.
it('H3c SPEC retired unsupported rich original remains denied by narrow H2',async()=>{
  await pendingOriginal('background','retained rich result <agent-result status="success"/>');
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid)[0];
  const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');
  await expect(wiring.consumeP3394OwnedBackgroundResult(uid,{job,result:job.result})).rejects.toMatchObject({code:'unsupported'});
  const saved=await store.readRun(uid,cid,run.run_id);
  expect(saved.execution_ledger.executions.find((e:any)=>e.owner.executionId===child.owner.executionId).settlement).toBeUndefined();
  expect(saved.execution_ledger.parentResults.some((p:any)=>p.invocation.toolUseId==='dispatch-call')).toBe(false);expect(sent).toHaveLength(1);
});

it('C managed bootstrap uses exact LOCAL strong original tuple without SDK construction or settlement',async()=>{
  await pendingOriginal('background');
  const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
  const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!,before=fs.readFileSync(jobs.backgroundJobsFile(uid)),sdk=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId));
  const result=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');result.isCurrent();
  expect(result.associations).toEqual([{job_id:job.job_id,gateway_id:job.peer,peer:job.outboundWire.sender_id,message_id:job.outboundWire.message_id,session_id:job.session_id,task_id:job.task_id}]);
  expect(fs.readFileSync(jobs.backgroundJobsFile(uid))).toEqual(before);expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId))).toEqual(sdk);expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);
  expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  // A stable variant token/foreign peer confers no authority.
  const absent=await wiring.captureManagedBackgroundBootstrap(uid,'another-peer');expect(absent.associations).toEqual([]);
  await wiring.consumeP3394OwnedBackgroundResult(uid,{job,result:job.result!});
  jobs.patchBackgroundJob(uid,job.job_id,{state:'delivered'}); // host ACK committed; gateway may have lost that HTTP response
  const ackGap=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');ackGap.isCurrent();expect(ackGap.associations).toEqual(result.associations);
  expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);
  await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped',terminal:'stopped'});
  expect(()=>ackGap.isCurrent()).toThrow();
  expect(()=>result.isCurrent()).toThrow();expect((await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer')).associations).toEqual([]);
});
it('C managed bootstrap final fence rejects real account switch away/back and removed current member',async()=>{
  await pendingOriginal('background');const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');
  const result=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');expect(result.associations).toHaveLength(1);
  const users=await import('../../../../src/main/features/users');users.activateUser('c-other');users.activateUser(uid);sessions._evictAll();
  expect(()=>result.isCurrent()).toThrow();
  await qualityRevoke('member');
  expect((await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer')).associations).toEqual([]);expect(sent).toHaveLength(1);
});
it('C managed lost installed consumer refuses known-failure settlement and canonical/owed reconstruction',async()=>{
  await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
  const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
  expect((await store.readRun(uid,cid,run.run_id)).status).toBe('running');
  expect((await store.readRun(uid,cid,run.run_id)).actors).not.toEqual(expect.arrayContaining([expect.objectContaining({reason:'p3394_execution_uncertain'})]));
  expect((await import('../../../../src/main/features/p3394_bridge/outbound-outbox')).outboxFindHostExecution(job.hostBinding)).toMatchObject({status:'completed'});
  // Isolated crash fixture: the original executor never persisted its terminal.
  const lost={...job,state:'finished',result:{phase:'finished',job_id:job.job_id,outcome:'timeout',error:{code:'p3394_execution_uncertain',message:'original background executor is unavailable after gateway restart'}}};
  fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[lost]}));
  const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');
  await expect(wiring.consumeP3394OwnedBackgroundResult(uid,{job:lost,result:lost.result} as any)).rejects.toMatchObject({code:'unsupported'});
  const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.executions[0].settlement).toBeUndefined();expect(saved.actors.find((a:any)=>a.agent_id==='child')).toMatchObject({terminal:'failed',reason:'p3394_execution_uncertain'});expect(saved.execution_ledger.continuations).toEqual([]);expect(saved.execution_ledger.parentResults.some((p:any)=>p.invocation.toolUseId==='dispatch-call')).toBe(false);expect(sessions._cacheSize()).toBe(0);expect(sent).toHaveLength(1);
});
it('C managed original flat/direct compatibility proves pending and finished via the existing local task/source route',async()=>{
 const old=[process.env.COGSEED_VARIANT_BASE_DIR,process.env.COGSEED_RUNTIME_VARIANT];process.env.COGSEED_VARIANT_BASE_DIR=path.join(dir,'flat-c-'+serial);process.env.COGSEED_RUNTIME_VARIANT='cogseed';
 try{
  const turn='flat-c-'+serial;await store.recordRunDispatch(uid,cid,run.run_id,'child',turn);
  const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:turn,sourceMessageId:'source',actorId:'child',actorKind:'agent'});
  const binding={uid,cid,actorId:'child',turnId:turn,executionId:'turn-'+turn,runId:run.run_id,rootTaskId:root.taskId,observedTaskId:task.taskId,sourceMessageId:'source',fromActorId:'user',nested:false,outputDelivery:'final' as const};
  const wire={spec_version:'p3394/1.0',message_id:'flat-wire-'+serial,idempotency_key:'flat-id-'+serial,session_id:'flat-session-'+serial,task_id:'flat-task-'+serial,kind:'task' as const,performative:'request' as const,sender:{agent_id:'host'},recipients:[{agent_id:'fake-peer'}],payload:{parts:[{type:'text' as const,text:'original flat turn'}]}};
  const outbox=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');outbox.outboxRecordSubmitted(wire,'fake-peer',binding);outbox.outboxMarkSent(wire.message_id);outbox.outboxMarkCompleted(wire.message_id);
  const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),now=new Date().toISOString();
  const job=jobs.putBackgroundJob(uid,{job_id:'bg-fake-peer-'+wire.task_id,peer:'fake-peer',reply_endpoint:'http://127.0.0.1:1',reply_token:'same-variant-token',deadline:new Date(Date.now()+3600000).toISOString(),state:'pending',accepted_at:now,updated_at:now,session_id:wire.session_id,task_id:wire.task_id,conversation_id:cid,hostBinding:binding,outboundWire:jobs.backgroundOutboundWire(wire)});
  const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),pending=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');pending.isCurrent();expect(pending.associations).toHaveLength(1);
  expect((await store.readRun(uid,cid,run.run_id)).execution_ledger).toBeUndefined();expect(sessions._cacheSize()).toBe(0);
  await append({id:'flat-original-result',from:'child',turn_id:turn,turn_end:true,run_id:run.run_id,text:'actual original flat result'});
  await bridge.finishTask({userId:uid,taskId:task.taskId,status:'completed',messageId:'flat-original-result'});
  await store.recordRunActorTerminal(uid,cid,run.run_id,'child',{terminal:'done',messages:1,artifacts:[]});
  jobs.patchBackgroundJob(uid,job.job_id,{state:'finished',result:{phase:'finished',job_id:job.job_id,outcome:'completed',summary:'actual original flat result'},resultWire:{message_id:'flat-terminal',idempotency_key:'flat-terminal-key'}});
  const finished=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');finished.isCurrent();expect(finished.associations).toEqual(pending.associations);expect(()=>pending.isCurrent()).toThrow();
  await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped',terminal:'stopped'});expect(()=>finished.isCurrent()).toThrow();expect((await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer')).associations).toEqual([]);
 }finally{['COGSEED_VARIANT_BASE_DIR','COGSEED_RUNTIME_VARIANT'].forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});}
});

it('C BOOT before bridge protects exact pending external child/root/parent only; history read never dispatches',async()=>{
 await pendingOriginal('background');
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');
 const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 // Exact accepted record retained before any terminal frame; original local
 // wire/admission/progress/task/workflow are from the real fixture above.
 const pending={...job,state:'pending' as const};delete pending.result;delete pending.resultWire;
 fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[pending]}));
 const outsider=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'unrelated-c',sourceMessageId:'unrelated-source',actorId:'outsider',actorKind:'agent'});
 await store.recordRunDispatch(uid,cid,run.run_id,'outsider','unrelated-c');
 const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');expect(wiring.getP3394BridgeHandle()).toBeNull();
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery');
 const proof=await recovery.readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();
 expect(proof.taskIds.sort()).toEqual([root.taskId,parent.taskId,child.owner.observedTaskId].sort());expect(proof.actorIds).toEqual(['child']);
 expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
 const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
 await(await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
 for(const id of proof.taskIds)expect((await tasks.readCogSeedTask(uid,id))!.status).toBe('running');
 expect((await tasks.readCogSeedTask(uid,outsider.taskId))!.status).toBe('recoverable');
 const after=await store.readRun(uid,cid,run.run_id);expect(after.actors.find((a:any)=>a.agent_id==='child').terminal).toBe('pending');expect(after.actors.find((a:any)=>a.agent_id==='outsider')).toMatchObject({terminal:'blocked',reason:'worker_restart'});
 expect(after.actors.find((a:any)=>a.agent_id==='owner')).toMatchObject({terminal:'blocked',reason:'worker_restart'});expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
});
it('C BOOT readonly delivered strong owed proof defers FIFO until exact bridge publication',async()=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store');const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring');await wiring.consumeP3394OwnedBackgroundResult(uid,{job,result:job.result!});jobs.patchBackgroundJob(uid,job.job_id,{state:'delivered'});
 const saved=await store.readRun(uid,cid,run.run_id),claim=saved.execution_ledger.continuations[0];expect(claim.state).toBe('owed');
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery');
 const proof=await recovery.readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();expect(proof.taskIds.sort()).toEqual([root.taskId,parent.taskId].sort());expect(proof.claimIds).toEqual([claim.id]);
 expect(await wiring.resumePublishedBackgroundContinuations(uid,null)).toEqual({admitted:0,deferred:1});
 expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual(saved.execution_ledger.continuations);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
 // Retire this fixture after its no-dispatch proof. A later published bridge
 // correctly scans every retained Run for this UID, including this owed plan.
 await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});
});
it.each(['delivered','failed'] as const)('C STOP persisted bus abort with empty worker maps controls original only after durable stop; late known/unknown cannot revive (%s)',async mode=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const pending={...job,state:'pending' as const};delete pending.result;delete pending.resultWire;fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[pending]}));
 const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub'),wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),bus=await import('../../../../src/main/features/group_chat/bus');
 const fresh=new P3394OutboundHub({userId:()=>uid,captureAccountGuard:sessions.captureSessionAccountGuard,listPeers:()=>[{identity:{agent_id:'fake-peer'},endpoints:[endpoint]}] as any});
 const getter=vi.spyOn(wiring,'getP3394OutboundHub').mockReturnValue(fresh);
 const runfile=store.runFileOf(uid,cid,run.run_id);let stoppedBeforeWire=false;server.on('request',req=>{if(req.method==='POST')stoppedBeforeWire=JSON.parse(fs.readFileSync(runfile,'utf8')).status==='stopped';});
 try{
  expect(bus.isQuiescent(uid,cid)).toBe(true);const pre=await receipts.captureOriginalExternalCancellationOwnership(uid,pending.hostBinding!);pre();
  if(mode==='failed'){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
  await bus.abort(uid,cid,{runId:run.run_id});
  expect(sent.filter(e=>e.kind==='task')).toHaveLength(1);
  const cancels=sent.filter(e=>e.kind==='control'&&e.performative==='cancel');
  if(mode==='delivered'){expect(stoppedBeforeWire).toBe(true);expect(cancels).toHaveLength(1);expect(cancels[0]).toMatchObject({message_id:job.outboundWire!.message_id+':cancel',session_id:job.session_id,task_id:job.task_id,payload:{parts:[{type:'control',data:{task_id:job.task_id,message_id:job.outboundWire!.message_id}}]}});}
  else {expect(cancels).toHaveLength(0);expect(jobs.getBackgroundJob(uid,job.job_id)!.last_error).toBe('p3394_cancel_delivery_unconfirmed');}
  const stopped=await store.readRun(uid,cid,run.run_id);expect(stopped.status).toBe('stopped');expect(stopped.actors.find((a:any)=>a.agent_id==='child').terminal).toBe('stopped');
  const late={spec_version:'p3394/1.0',message_id:'late-original-finished',idempotency_key:job.resultWire!.idempotency_key,session_id:job.session_id,task_id:job.task_id,reply_to:job.outboundWire!.message_id,kind:'message',performative:'inform',sender:{agent_id:'fake-peer'},recipients:[{agent_id:'host'}],payload:{parts:[{type:'text',text:'late known'}]},extensions:{background:job.result}};
  await expect(fresh.deliverBackgroundResultAwaited(late as any)).rejects.toThrow();
  await expect(fresh.deliverBackgroundResultAwaited({...late,message_id:'late-unknown-original',extensions:{background:{phase:'finished',job_id:job.job_id,outcome:'timeout',error:{code:'p3394_execution_uncertain',message:'late unknown original'}}}} as any)).rejects.toThrow();
  expect((await store.readRun(uid,cid,run.run_id)).actors).toEqual(stopped.actors);expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);expect(sessions._cacheSize()).toBe(0);
 }finally{getter.mockRestore();await fresh.close();}
});
it('C LEASE exact LOCAL accepted job mints immutable remaining-deadline progress; arbitrary heartbeat and stale job/account confer no lease',async()=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const pending={...job,state:'pending' as const};delete pending.result;delete pending.resultWire;fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[pending]}));
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery');const current=jobs.getBackgroundJob(uid,job.job_id)!;
 const progress=await recovery.createOriginalBackgroundProgress(uid,current);expect(progress.data).toMatchObject({heartbeat:true,timeoutMs:3600000,elapsedMs:expect.any(Number)});
 expect(Object.isFrozen(progress.data)).toBe(true);const p=child.owner.parentInvocation;
 expect(recovery.readOriginalBackgroundProgressLease(uid,p.sessionId,p.toolUseId,progress.data)).toBe(Date.parse(job.deadline));
 expect(recovery.readOriginalBackgroundProgressLease(uid,p.sessionId,p.toolUseId,{...progress.data})).toBeNull();expect(recovery.readOriginalBackgroundProgressLease(uid,p.sessionId,'foreign-call',progress.data)).toBeNull();
 jobs.patchBackgroundJob(uid,job.job_id,{state:'finished',result:job.result,resultWire:job.resultWire});expect(recovery.readOriginalBackgroundProgressLease(uid,p.sessionId,p.toolUseId,progress.data)).toBeNull();expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
});
it('C PUBLISHED delivered owed claim repairs actual message-to-FIFO gap once after publication, through strict original loader and scripted provider only',async()=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),bus=await import('../../../../src/main/features/group_chat/bus');await wiring.consumeP3394OwnedBackgroundResult(uid,{job,result:job.result!});jobs.patchBackgroundJob(uid,job.job_id,{state:'delivered'});
 const claim=(await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations[0],oldPort=process.env.COGSEED_P3394_PORT,oldToken=process.env.COGSEED_P3394_TOKEN;
 const reserve=http.createServer();await new Promise<void>(r=>reserve.listen(0,'127.0.0.1',r));process.env.COGSEED_P3394_PORT=String((reserve.address() as any).port);await new Promise<void>(r=>reserve.close(()=>r()));process.env.COGSEED_P3394_TOKEN='C-published-temp';
 let handle:any;const gate=deferred();let calls=0;
 const {ProviderRegistry}=await import('../../../../src/core-agent/src/index');const provider=vi.spyOn(ProviderRegistry.prototype,'get').mockImplementation(()=>({id:'fixture',name:'C recovered scripted provider',validateAuth:async()=>true,async *stream(){calls++;await gate.promise;yield{type:'message_end',model:'gpt-4o',usage:{},stopReason:'end_turn',content:[{type:'text',text:'original recovered reporting turn'}]};}} as any));
 bus._setBeforeQueueDispatchForTest(()=>{throw new Error('C exact message-to-queue crash');});
 try{
  handle=await wiring.maybeStartP3394Bridge();expect(handle).not.toBeNull();expect(calls).toBe(0);expect(sessions._cacheSize()).toBe(0);
  const producer=wiring.capturePublishedManagedBackgroundBootstrap(uid,{endpoint:handle.endpoint,token:handle.token});expect(producer).toBeTypeOf('function');const callbackProof=await producer!('fake-peer');callbackProof.isCurrent();expect(callbackProof.associations).toHaveLength(1);expect(wiring.capturePublishedManagedBackgroundBootstrap(uid,{endpoint:handle.endpoint,token:'foreign-local-pair'})).toBeUndefined();
  const rows=()=>fs.readFileSync((require('../../../../src/main/util/project-layout') as any).conversationLayout(uid,cid).messageFile,'utf8').trim().split('\n').map((l:string)=>JSON.parse(l));expect(rows().filter((r:any)=>r.id===claim.messageId)).toHaveLength(1);
  bus._setBeforeQueueDispatchForTest(null);expect(await wiring.resumePublishedBackgroundContinuations(uid,handle)).toMatchObject({admitted:1});
  await vi.waitFor(()=>expect(calls).toBe(1),{timeout:10000,interval:10});expect(sessions._cacheSize()).toBeGreaterThan(0);
  await wiring.resumePublishedBackgroundContinuations(uid,handle);expect(calls).toBe(1);expect(rows().filter((r:any)=>r.id===claim.messageId)).toHaveLength(1);expect(sent.filter(e=>e.kind==='task')).toHaveLength(1);
 }finally{bus._setBeforeQueueDispatchForTest(null);gate.resolve();await bus.dropConv(uid,cid);await wiring.stopP3394Bridge();provider.mockRestore();if(oldPort===undefined)delete process.env.COGSEED_P3394_PORT;else process.env.COGSEED_P3394_PORT=oldPort;if(oldToken===undefined)delete process.env.COGSEED_P3394_TOKEN;else process.env.COGSEED_P3394_TOKEN=oldToken;}
},20000);
it('C DEADLINE retired accepted original crosses local ceiling into durable machine unknown without fallback or canonical/continuation',async()=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const expired={...job,state:'pending' as const,accepted_at:new Date(Date.now()-3600001).toISOString(),deadline:new Date(Date.now()-1).toISOString()};delete expired.result;delete expired.resultWire;fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[expired]}));
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery');await recovery.retainExpiredOriginalBackgrounds(uid);
 const saved=await store.readRun(uid,cid,run.run_id);expect(saved.actors.find((a:any)=>a.agent_id==='child')).toMatchObject({terminal:'failed',reason:'p3394_execution_uncertain'});expect(saved.execution_ledger.continuations).toEqual([]);expect(saved.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(false);expect(saved.execution_ledger.executions[0].settlement).toBeUndefined();expect(jobs.getBackgroundJob(uid,job.job_id)!.result).toMatchObject({outcome:'timeout',error:{code:'p3394_background_timeout'}});expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
});
it('C STAGED actual known foreground task/message before canonical stays precisely protected and completes original after boot without wire replay',async()=>{
 await pendingOriginal('foreground');const storage=await import('../../../../src/main/storage'),eventFile=collaboration.collaborationPaths(uid,cid).eventsFile,real=storage.appendJsonlAtomic;let hit=false;
 const fault=vi.spyOn(storage,'appendJsonlAtomic').mockImplementation(async(file:string,row:any,options:any)=>{if(file===eventFile&&row.type==='step_attempt_finished'){hit=true;throw new Error('C crash after real task/message before original canonical');}return real(file,row,options);});
 try{await expect(receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();expect(hit).toBe(true);}finally{fault.mockRestore();}
 const stage=await store.readRun(uid,cid,run.run_id),execution=stage.execution_ledger.executions.find((e:any)=>e.owner.executionId===child.owner.executionId);expect(execution.retainedOutcome).toBeDefined();expect(execution.settlement).toBeUndefined();expect((await(await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,child.owner.observedTaskId))!.status).toBe('completed');
 const stagedProof=await receipts.captureOriginalStagedExternalProtection(uid,cid,run.run_id,child.owner.executionId);stagedProof.isCurrent();
 const proof=await(await import('../../../../src/main/features/p3394_bridge/background-recovery')).readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();expect(proof.taskIds).toEqual(expect.arrayContaining([root.taskId,parent.taskId]));expect(proof.actorIds).toContain('child');
 await(await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').terminal).toBe('pending');
 await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').produced.messages).toBe(1);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
});
it('C FINALIZER actual quiescent owning flow protects only proven original Run; an unrelated pending Run closes and history never dispatches',async()=>{
 await pendingOriginal('background');const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const pending={...job,state:'pending' as const};delete pending.result;delete pending.resultWire;fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[pending]}));
 const unrelated=await store.createRun({uid,cid,submittedText:'unrelated orphan',memberAgentIds:['outsider'],mentionAgentIds:['outsider']});await store.recordRunDispatch(uid,cid,unrelated.run_id,'outsider','unrelated-finalizer-turn');
 const bus=await import('../../../../src/main/features/group_chat/bus'),unsubscribe=bus.subscribe(uid,cid,()=>{}),state=bus._cidStateForTest(uid,cid)!;
 // Rehydrate the existing member-run index from real durable Run identities;
 // production finalizer/locks/tasks/summary paths remain actual.
 state.memberRunIds.add(run.run_id);state.memberRunIds.add(unrelated.run_id);
 try{await vi.waitFor(()=>expect(state.backgroundWrites.size).toBe(0),{timeout:5000,interval:10});expect((await store.readRun(uid,cid,run.run_id)).status).toBe('running');expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child').terminal).toBe('pending');expect((await store.readRun(uid,cid,unrelated.run_id)).status).not.toBe('running');expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);}finally{unsubscribe();await bus.dropConv(uid,cid);}
});


it.each([false,true])('C SPEC P1 original canonical-before-claim boot protects only parent tasks (partial=%s)',async partial=>{
 await pendingOriginal('background','retained original result',{extraSibling:partial});
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),bus=await import('../../../../src/main/features/group_chat/bus');
 const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;
 const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub');
 const fresh=new P3394OutboundHub({userId:()=>uid,captureAccountGuard:sessions.captureSessionAccountGuard,listPeers:()=>[],deliverOwnedBackgroundResult:wiring.consumeP3394OwnedBackgroundResult,revalidateDeliveredBackground:true});
 const entered=deferred(),release=deferred();let held=false;
 const prepare=vi.spyOn(receipts,'prepareRunContinuation').mockImplementation(async()=>{held=true;entered.resolve();await release.promise;throw new Error('C SPEC crash after original canonical before claim');});
 const envelope={spec_version:'p3394/1.0',message_id:'C-SPEC-original-finished-'+serial,idempotency_key:job.resultWire!.idempotency_key,session_id:job.session_id,task_id:job.task_id,reply_to:job.outboundWire!.message_id,kind:'message',performative:'inform',sender:{agent_id:'fake-peer'},recipients:[{agent_id:'host'}],payload:{parts:[{type:'text',text:'original result'}]},extensions:{background:job.result}};
 const delivery=fresh.deliverBackgroundResultAwaited(envelope as any);void delivery.catch(()=>{});
 if(!partial){await Promise.race([entered.promise,delivery.then(()=>{throw new Error('claim boundary not reached');})]);}
 else await delivery;
 const canonical=await store.readRun(uid,cid,run.run_id),done=canonical.actors.find((a:any)=>a.agent_id==='child');
 expect(canonical.execution_ledger.parentResults.some((r:any)=>r.invocation.toolUseId==='dispatch-call')).toBe(true);expect(canonical.execution_ledger.continuations).toEqual([]);expect(done.terminal).toBe('done');expect(done.produced.messages).toBe(1);
 if(!partial){expect(held).toBe(true);release.resolve();await expect(delivery).rejects.toThrow('C SPEC crash');}
 prepare.mockRestore();await fresh.close();
 const outsider=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'C-SPEC-unrelated-'+serial,sourceMessageId:'unrelated-source',actorId:'outsider',actorKind:'agent'});
 await store.recordRunDispatch(uid,cid,run.run_id,'outsider','C-SPEC-unrelated-'+serial);
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery'),proof=await recovery.readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();
 expect(proof.taskIds.sort()).toEqual([root.taskId,parent.taskId].sort());expect(proof.actorIds).toEqual([]);expect(proof.claimIds).toEqual([]);expect(sessions._cacheSize()).toBe(0);
 await(await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
 const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');for(const id of [root.taskId,parent.taskId])expect((await tasks.readCogSeedTask(uid,id))!.status).toBe('running');
 expect((await tasks.readCogSeedTask(uid,outsider.taskId))!.status).toBe('recoverable');expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child')).toEqual(done);expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='outsider').reason).toBe('worker_restart');
 expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
 if(partial){expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});return;}
 const previousPort=process.env.COGSEED_P3394_PORT,previousToken=process.env.COGSEED_P3394_TOKEN,listener=http.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));process.env.COGSEED_P3394_PORT=String((listener.address() as any).port);await new Promise<void>(r=>listener.close(()=>r()));process.env.COGSEED_P3394_TOKEN='C-SPEC-loopback';
 const gate=deferred();let calls=0;const {ProviderRegistry}=await import('../../../../src/core-agent/src/index');const provider=vi.spyOn(ProviderRegistry.prototype,'get').mockImplementation(()=>({id:'fixture',name:'C SPEC reporting only',validateAuth:async()=>true,async *stream(){calls++;await gate.promise;yield{type:'message_end',model:'gpt-4o',usage:{},stopReason:'end_turn',content:[{type:'text',text:'original reporting continuation'}]};}} as any));
 try{const handle=await wiring.maybeStartP3394Bridge();expect(handle).not.toBeNull();await vi.waitFor(()=>expect(calls).toBe(1),{timeout:5000,interval:10});const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.continuations).toHaveLength(1);const claim=saved.execution_ledger.continuations[0];await wiring.resumePublishedBackgroundContinuations(uid,handle);expect(calls).toBe(1);const rows=fs.readFileSync(await messageFile(),'utf8').trim().split('\n').map(l=>JSON.parse(l));expect(rows.filter((r:any)=>r.id===claim.messageId)).toHaveLength(1);expect(saved.actors.find((a:any)=>a.agent_id==='child')).toEqual(done);expect(sent).toHaveLength(1);}
 finally{gate.resolve();await bus.dropConv(uid,cid);await wiring.stopP3394Bridge();provider.mockRestore();if(previousPort===undefined)delete process.env.COGSEED_P3394_PORT;else process.env.COGSEED_P3394_PORT=previousPort;if(previousToken===undefined)delete process.env.COGSEED_P3394_TOKEN;else process.env.COGSEED_P3394_TOKEN=previousToken;}
},20000);

it.each(['activity','rebind','disable','space'])('C SPEC P2 settled multi-candidate bootstrap retains final personal permission fence (%s)',async variant=>{
 const originalVariant=[process.env.COGSEED_VARIANT_BASE_DIR,process.env.COGSEED_RUNTIME_VARIANT],transportRoot=path.join(dir,'C-SPEC-shared-'+serial);
 const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),chats=await import('../../../../src/main/features/chats'),spaces=await import('../../../../src/main/features/spaces');
 const created=await spaces.createSpace(uid,{name:'C SPEC original scope '+serial,extra_agents:['owner','child']});expect(created.ok,JSON.stringify(created)).toBe(true);const spaceId=created.space.space_id;
 await pendingOriginal('background','retained original result',{transportRoot});const first={cid,runId:run.run_id};const firstJob=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;await wiring.consumeP3394OwnedBackgroundResult(uid,{job:firstJob,result:firstJob.result!});jobs.patchBackgroundJob(uid,firstJob.job_id,{state:'delivered'});
 server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));server=undefined as any;
 cid='C-SPEC-next-'+(++serial);await chats.createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});const members=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','child'])await members.addMember(uid,cid,{kind:'agent',id,name:id});
 run=await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'original',memberAgentIds:['owner','child'],externalAgentIds:['child'],mentionAgentIds:['owner','child'],sourceConfigs:{child:{model:'frozen'}}});await append({id:'source',from:'user',to:['commander'],text:'original',run_id:run.run_id});root=await bridge.startRun({userId:uid,conversationId:cid,runId:run.run_id,sourceMessageId:'source'});parent=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'parent-ui-'+serial,sourceMessageId:'source',actorId:'commander',actorKind:'commander'});context={cid,runId:run.run_id,sessionId:'gconv-'+cid,uiTurnId:'parent-ui-'+serial,sourceMessageId:'source',actorId:'commander',rootTaskId:root.taskId,observedTaskId:parent.taskId};
 captures=[];transitions=[];observed=[];child=undefined;linkErrors=[];lastStartedChild=undefined;
 await pendingOriginal('background','retained original result',{transportRoot});const secondJob=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;await wiring.consumeP3394OwnedBackgroundResult(uid,{job:secondJob,result:secondJob.result!});jobs.patchBackgroundJob(uid,secondJob.job_id,{state:'delivered'});
 const before=fs.readFileSync(jobs.backgroundJobsFile(uid)),spawn=vi.fn();
 const source=fs.readFileSync(path.resolve('src/main/features/p3394_bridge/external-gateways.ts'),'utf8'),start=source.indexOf('    const childEnv = buildCliSpawnEnv(process.execPath, env);'),end=source.indexOf("    let errLog = '';",start),script=source.slice(start,end);expect(script).toContain('bootstrap.isCurrent()');
 const vm=await import('node:vm');let captured=0;
 const capture=async()=>{const proof=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');expect(proof.associations).toHaveLength(2);captured=proof.associations.length;
  if(variant==='rebind')await chats.updateConversation(uid,first.cid,{personal_bot_agent_id:'outsider'});
  if(variant==='disable')(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'owner',false);
  if(variant==='space')await chats.updateConversation(uid,first.cid,{space_id:spaceId});
  if(variant==='activity'){await chats.bumpConversationActivity(uid,first.cid,new Date(Date.now()+1000).toISOString(),{senderKind:'agent',senderId:'child'});await(await import('../../../../src/main/features/group_chat/bus')).appendProjectedAgentMessage({uid,cid:first.cid,agentId:'owner',turnId:'C-SPEC-unrelated-sibling',text:'unrelated progress'});}
  return proof;
 };
 const contextVM=vm.createContext({env:{},process:{execPath:'/temp/runtime'},mapping:{id:'fake-peer'},scriptPath:'/temp/gateway',buildCliSpawnEnv:(_p:any,e:any)=>({...e}),spawn,child:null,input:{captureBackgroundBootstrap:capture},captureBackgroundBootstrap:capture});
 try{const launch=vm.runInContext('(async()=>{'+script+'})()',contextVM);if(variant==='activity'){await launch;expect(spawn).toHaveBeenCalledTimes(1);expect(JSON.parse(spawn.mock.calls[0][2].env.P3394_GATEWAY_MANAGED_BACKGROUND)).toHaveLength(2);}else{await expect(launch).rejects.toThrow();expect(spawn).not.toHaveBeenCalled();}expect(captured).toBe(2);expect(fs.readFileSync(jobs.backgroundJobsFile(uid))).toEqual(before);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);}
 finally{if(variant==='disable')(await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'owner',true);await store.stopRun(uid,first.cid,first.runId,{reason:'user_stopped'});await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});variantBefore=originalVariant;}
},20000);


it.each(['missing','conflicting-canonical','invalid-chain'])('C SPEC STAGED real foreground settlement before P canonical preserves strict stage (%s)',async variant=>{
 await pendingOriginal('foreground');
 const storage=await import('../../../../src/main/storage'),runFile=store.runFileOf(uid,cid,run.run_id),write=storage.writeJson;let boundary=false;
 // Real strict historical processing finishes the original message/task/workflow.
 // Hold/fail its P canonical write, then commit the exact live-FG terminal seam
 // used by bus: settlement+retainedOutcome are durable before P onCompletion.
 const entered=deferred(),release=deferred();
 const fault=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any,...rest:any[])=>{
  if(file===runFile&&value.execution_ledger?.parentResults.some((p:any)=>p.invocation.toolUseId==='dispatch-call')){boundary=true;entered.resolve();await release.promise;throw new Error('C SPEC foreground P canonical write interrupted');}
  return write(file,value,...rest);
 });
 const pending=receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);void pending.catch(()=>{});
 try{await Promise.race([entered.promise,pending.then(()=>{throw new Error('P canonical boundary not reached');})]);release.resolve();await expect(pending).rejects.toThrow('execution ledger persistence failed');expect(boundary).toBe(true);}finally{release.resolve();fault.mockRestore();}
 const taskStore=await import('../../../../src/main/features/cogseed_backend/task-store'),task=await taskStore.readCogSeedTask(uid,child.owner.observedTaskId);
 const {retryOperationId:_retry,...binding}=child.owner,origin=(await import('../../../../src/main/features/p3394_bridge/outbound-outbox')).outboxFindHostExecution(binding);
 expect(origin.foreground).toBeDefined();await receipts.settleRunExecution(uid,child.owner,task.groupChatMessageId,{foregroundMessageId:origin.message_id});
 const stage=await store.readRun(uid,cid,run.run_id),e=stage.execution_ledger.executions.find((e:any)=>e.owner.executionId===child.owner.executionId),done=stage.actors.find((a:any)=>a.agent_id==='child');
 expect(e.retainedOutcome.source.kind).toBe('foreground');expect(e.settlement).toMatchObject({terminal:'done',messageId:task.groupChatMessageId});expect(stage.execution_ledger.parentResults.some((p:any)=>p.invocation.toolUseId==='dispatch-call')).toBe(false);expect(done.produced.messages).toBe(1);expect(stage.execution_ledger.continuations).toEqual([]);
 if(variant!=='missing'){
  const changed=JSON.parse(fs.readFileSync(runFile,'utf8'));
  if(variant==='conflicting-canonical')changed.execution_ledger.parentResults.push({invocation:{toolUseId:child.owner.parentInvocation.toolUseId,toolName:child.owner.parentInvocation.toolName,sessionId:child.owner.parentInvocation.sessionId,turnId:child.owner.parentInvocation.turnId},result:{content:'conflicting own canonical without original P transition'}});
  else changed.execution_ledger.policyBatches.find((p:any)=>p.plan.sha256===e.policy.planHash).head.hash='invalid-original-P-chain';
  fs.writeFileSync(runFile,JSON.stringify(changed));
  await expect(receipts.captureOriginalStagedExternalProtection(uid,cid,run.run_id,child.owner.executionId)).rejects.toThrow();
  const proof=await(await import('../../../../src/main/features/p3394_bridge/background-recovery')).readOriginalBackgroundProtection(uid,cid,run.run_id);expect(proof.taskIds).toEqual([]);expect(proof.actorIds).toEqual([]);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);return;
 }
 const recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery'),proof=await recovery.readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();expect(proof.taskIds).toEqual(expect.arrayContaining([root.taskId,parent.taskId]));expect(proof.actorIds).toEqual([]);expect(proof.claimIds).toEqual([]);
 await(await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
 for(const id of [root.taskId,parent.taskId])expect((await taskStore.readCogSeedTask(uid,id)).status).toBe('running');expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child')).toEqual(done);
 await receipts.settleRetainedRunExternalExecution(uid,cid,run.run_id,child.owner.executionId);
 const replay=await store.readRun(uid,cid,run.run_id);expect(replay.execution_ledger.parentResults.filter((p:any)=>p.invocation.toolUseId==='dispatch-call')).toHaveLength(1);expect(replay.actors.find((a:any)=>a.agent_id==='child')).toEqual(done);expect(replay.execution_ledger.continuations).toEqual([]);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
});


async function qualityOrdinaryOriginalContext(){
 cid='C-QUALITY-ordinary-'+(++serial);await(await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid});const state=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','child'])await state.addMember(uid,cid,{kind:'agent',id,name:id});
 run=await store.createRun({uid,cid,submittedText:'original',memberAgentIds:['owner','child'],externalAgentIds:['child'],mentionAgentIds:['owner','child'],sourceConfigs:{child:{model:'frozen'}}});await append({id:'source',from:'user',to:['commander'],text:'original',run_id:run.run_id});root=await bridge.startRun({userId:uid,conversationId:cid,runId:run.run_id,sourceMessageId:'source'});parent=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'parent-ui-'+serial,sourceMessageId:'source',actorId:'commander',actorKind:'commander'});context={cid,runId:run.run_id,sessionId:'gconv-'+cid,uiTurnId:'parent-ui-'+serial,sourceMessageId:'source',actorId:'commander',rootTaskId:root.taskId,observedTaskId:parent.taskId};
 captures=[];transitions=[];observed=[];child=undefined;linkErrors=[];lastStartedChild=undefined;expect(run.input_snapshot.personal_bot_owner_id).toBeUndefined();expect((await(await import('../../../../src/main/features/chats')).getConversation(uid,cid)).personal_bot_agent_id).toBeUndefined();
}
it.each(['activity','disable','management','runtime'])('C QUALITY ordinary strong multi-candidate final Agent authority survives only current dispatch scope (%s)',async variant=>{
 const originalVariant=[process.env.COGSEED_VARIANT_BASE_DIR,process.env.COGSEED_RUNTIME_VARIANT],transportRoot=path.join(dir,'C-QUALITY-shared-'+serial);
 const wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),chats=await import('../../../../src/main/features/chats'),agents=await import('../../../../src/main/features/agents');
 const definition=path.join((await import('../../../../src/main/paths')).agentDir(uid,'child'),'agent.json'),definitionBytes=fs.readFileSync(definition);
 await qualityOrdinaryOriginalContext();await pendingOriginal('background','retained original result',{transportRoot});const first={cid,runId:run.run_id};const firstJob=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;await wiring.consumeP3394OwnedBackgroundResult(uid,{job:firstJob,result:firstJob.result!});jobs.patchBackgroundJob(uid,firstJob.job_id,{state:'delivered'});
 server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));server=undefined as any;
 await qualityOrdinaryOriginalContext();await pendingOriginal('background','retained original result',{transportRoot});const secondJob=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!;await wiring.consumeP3394OwnedBackgroundResult(uid,{job:secondJob,result:secondJob.result!});jobs.patchBackgroundJob(uid,secondJob.job_id,{state:'delivered'});
 expect(firstJob.outboundWire.message_id).not.toBe(secondJob.outboundWire.message_id);expect(firstJob.hostBinding.runId).not.toBe(secondJob.hostBinding.runId);
 const before=fs.readFileSync(jobs.backgroundJobsFile(uid)),spawn=vi.fn(),source=fs.readFileSync(path.resolve('src/main/features/p3394_bridge/external-gateways.ts'),'utf8'),start=source.indexOf('    const childEnv = buildCliSpawnEnv(process.execPath, env);'),end=source.indexOf("    let errLog = '';",start),script=source.slice(start,end);expect(script).toContain('bootstrap.isCurrent()');
 const vm=await import('node:vm');let captured=0;
 const capture=async()=>{
  const proof=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');expect(proof.associations).toHaveLength(2);captured=proof.associations.length;
  // Existing start awaits the tuple producer before invoking its final sync
  // guard. A receipt captured under this ordinary Run must not survive revoke.
  await Promise.resolve();
  if(variant==='disable')agents.setAgentEnabledForUser(uid,'child',false);
  if(variant==='management'||variant==='runtime'){const row=JSON.parse(fs.readFileSync(definition,'utf8'));if(variant==='management')row.interaction_mode='management_only';else row.runtime={kind:'p3394-gateway',cli:'changed-original-peer'};fs.writeFileSync(definition,JSON.stringify(row));}
  if(variant==='activity'){await chats.bumpConversationActivity(uid,first.cid,new Date(Date.now()+1000).toISOString(),{senderKind:'agent',senderId:'child'});await(await import('../../../../src/main/features/group_chat/bus')).appendProjectedAgentMessage({uid,cid:first.cid,agentId:'owner',turnId:'C-QUALITY-unrelated-sibling',text:'unrelated ordinary progress'});}
  return proof;
 };
 const contextVM=vm.createContext({env:{},process:{execPath:'/temp/runtime'},mapping:{id:'fake-peer'},scriptPath:'/temp/gateway',buildCliSpawnEnv:(_p:any,e:any)=>({...e}),spawn,child:null,input:{captureBackgroundBootstrap:capture},captureBackgroundBootstrap:capture});
 try{const launch=vm.runInContext('(async()=>{'+script+'})()',contextVM);if(variant==='activity'){await launch;expect(spawn).toHaveBeenCalledTimes(1);expect(JSON.parse(spawn.mock.calls[0][2].env.P3394_GATEWAY_MANAGED_BACKGROUND)).toHaveLength(2);}else{await expect(launch).rejects.toThrow();expect(spawn).not.toHaveBeenCalled();expect((await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer')).associations).toEqual([]);}expect(captured).toBe(2);expect(fs.readFileSync(jobs.backgroundJobsFile(uid))).toEqual(before);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);}
 finally{fs.writeFileSync(definition,definitionBytes);if(variant==='disable')agents.setAgentEnabledForUser(uid,'child',true);await store.stopRun(uid,first.cid,first.runId,{reason:'user_stopped'});await store.stopRun(uid,cid,run.run_id,{reason:'user_stopped'});variantBefore=originalVariant;}
},20000);


it.each(['valid','own-missing','own-corrupt','bad-peer'])('C QUALITY ORIGIN pending original isolates unrelated invalid outbox binding (%s)',async variant=>{
 await qualityOrdinaryOriginalContext();await pendingOriginal('background');
 const jobs=await import('../../../../src/main/features/p3394_bridge/background-job-store'),transport=await import('../../../../src/main/features/p3394_bridge/outbound-outbox'),wiring=await import('../../../../src/main/features/p3394_bridge/app-wiring'),recovery=await import('../../../../src/main/features/p3394_bridge/background-recovery');
 const job=jobs.loadBackgroundJobs(uid).find(j=>j.hostBinding?.executionId===child.owner.executionId)!,pending={...job,state:'pending' as const};delete pending.result;delete pending.resultWire;fs.writeFileSync(jobs.backgroundJobsFile(uid),JSON.stringify({schema_version:1,jobs:[pending]}));
 const own=transport.outboxFindBackgroundOrigin({session_id:job.session_id,task_id:job.task_id} as any,job.outboundWire!.message_id)!;expect(own.hostBinding).toEqual(job.hostBinding);
 const unrelated='C-unrelated-invalid-'+serial,at=new Date().toISOString();fs.appendFileSync(transport.outboxFilePath(),JSON.stringify({at,kind:'envelope',message_id:unrelated,peer:'foreign-peer',hostBinding:{},envelope:{...own.envelope,message_id:unrelated,session_id:'unrelated-session',task_id:'unrelated-task',recipients:[{agent_id:'foreign-peer'}]}})+'\n'+JSON.stringify({at,message_id:unrelated,status:'completed'})+'\n');
 // The existing exact reader deliberately isolates this parseable bad row.
 expect(transport.outboxFindBackgroundOrigin(own.envelope,own.message_id)!.hostBinding).toEqual(job.hostBinding);
 const definition=path.join((await import('../../../../src/main/paths')).agentDir(uid,'child'),'agent.json'),definitionBytes=fs.readFileSync(definition);
 try{
  if(variant==='own-missing'||variant==='own-corrupt'){const rows=fs.readFileSync(transport.outboxFilePath(),'utf8').trim().split('\n').map(l=>JSON.parse(l));const altered=variant==='own-missing'?rows.filter(r=>r.message_id!==own.message_id):rows.map(r=>r.kind==='envelope'&&r.message_id===own.message_id?{...r,hostBinding:{}}:r);fs.writeFileSync(transport.outboxFilePath(),altered.map(r=>JSON.stringify(r)).join('\n')+'\n');}
  if(variant==='bad-peer'){const row=JSON.parse(definitionBytes.toString('utf8'));row.runtime={kind:'p3394-gateway',cli:'different-original-peer'};fs.writeFileSync(definition,JSON.stringify(row));}
  const beforeJobs=fs.readFileSync(jobs.backgroundJobsFile(uid)),beforeOutbox=fs.readFileSync(transport.outboxFilePath());
  const actorBefore=(await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='child');
  const proof=await recovery.readOriginalBackgroundProtection(uid,cid,run.run_id);proof.isCurrent();
  const bootstrap=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');bootstrap.isCurrent();
  if(variant==='valid'){
   expect(proof.taskIds.sort()).toEqual([root.taskId,parent.taskId,child.owner.observedTaskId].sort());expect(proof.actorIds).toEqual(['child']);expect(proof.claimIds).toEqual([]);
   expect(bootstrap.associations).toEqual([{job_id:job.job_id,gateway_id:job.peer,peer:job.outboundWire!.sender_id,message_id:job.outboundWire!.message_id,session_id:job.session_id,task_id:job.task_id}]);
   const outsider=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'C-origin-unrelated-'+serial,sourceMessageId:'unrelated-source',actorId:'outsider',actorKind:'agent'});await store.recordRunDispatch(uid,cid,run.run_id,'outsider','C-origin-unrelated-'+serial);
   await(await import('../../../../src/main/features/cogseed_backend/boot-recovery')).recoverCogSeedTasksAtBoot(uid);
   const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');for(const id of [root.taskId,parent.taskId,child.owner.observedTaskId])expect((await tasks.readCogSeedTask(uid,id))!.status).toBe('running');expect((await tasks.readCogSeedTask(uid,outsider.taskId))!.status).toBe('recoverable');
   const after=await store.readRun(uid,cid,run.run_id);expect(after.actors.find((a:any)=>a.agent_id==='child')).toEqual(actorBefore);expect(after.actors.find((a:any)=>a.agent_id==='outsider').reason).toBe('worker_restart');
   const refreshed=await wiring.captureManagedBackgroundBootstrap(uid,'fake-peer');refreshed.isCurrent();expect(refreshed.associations).toEqual(bootstrap.associations);
  }else{expect(proof.taskIds).toEqual([]);expect(proof.actorIds).toEqual([]);expect(bootstrap.associations).toEqual([]);}
  expect(fs.readFileSync(jobs.backgroundJobsFile(uid))).toEqual(beforeJobs);expect(fs.readFileSync(transport.outboxFilePath())).toEqual(beforeOutbox);expect(sent).toHaveLength(1);expect(sessions._cacheSize()).toBe(0);
 }finally{fs.writeFileSync(definition,definitionBytes);}
});
