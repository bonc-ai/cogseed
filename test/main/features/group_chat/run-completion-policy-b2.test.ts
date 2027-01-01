/** Host persistence support only: actual Main/P/SDK plus real run, task and
 * workflow stores. No consumer/waiter/boot/FIFO activation or real provider. */
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
const uid = 'b2-host-policy';
let dir: string, previous: string | undefined, serial = 0;
let store: any, receipts: any, sessions: any, bridge: any, collaboration: any;
let cid: string, run: any, root: any, parent: any, context: any;
let captures: any[], transitions: any[], callbacks: any, observed: any[], child: any, linkErrors: unknown[], lastStartedChild: any;
const clone = <T>(x: T): T => structuredClone(x);
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
beforeAll(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-host-policy-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  vi.spyOn(await import('../../../../src/main/features/auth'), 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 'fixture', profileId: 'fixture', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-not-a-key' },
  ]);
  vi.stubGlobal('fetch', () => { throw new Error('network forbidden'); });
  const paths = await import('../../../../src/main/paths');
  for (const id of ['owner','child','outsider']) {
    const target = paths.agentDir(uid,id); fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'agent.json'),JSON.stringify({agent_id:id,name:id==='child'?'Original_Child':id,workflow:'local fixture',created_at:'t',updated_at:'t'}));
  }
  store = await import('../../../../src/main/features/group_chat/run_store');
  receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
  sessions = await import('../../../../src/main/model/core-agent/session-store');
  collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
});
beforeEach(async () => {
  (await import('../../../../src/main/features/users')).activateUser(uid); sessions._evictAll();
  cid = `b2-host-${++serial}`; captures=[];transitions=[];observed=[];child=undefined;linkErrors=[];lastStartedChild=undefined;
  await (await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
  const roster = await import('../../../../src/main/features/group_chat/state');
  for (const id of ['owner', 'child']) await roster.addMember(uid, cid, { kind: 'agent', id });
  run = await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'original',memberAgentIds:['owner','child'],mentionAgentIds:['owner','child'],sourceConfigs:{child:{model:'frozen'}}});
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
async function startChild(capture: any, descriptor: any = undefined, actorId = 'child') {
  const prepared=await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'child work',task:'child work',actor_id:actorId,source_tool:'dispatch_to',group_chat_run_id:run.run_id});
  await collaboration.beginWorkflowStepAttempt(uid,cid,prepared.step.id,{actor_id:actorId,actor_kind:'agent'});
  await collaboration.startPreparedNestedDispatchStep(uid,cid,prepared.step.id);
  await store.recordRunDispatch(uid,cid,run.run_id,actorId,`child-ui-${serial}`);
  const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:`child-ui-${serial}`,sourceMessageId:'child-source',actorId,actorKind:'agent',workflowStepId:prepared.step.id});
  const owner={uid,cid,actorId,turnId:`child-ui-${serial}`,executionId:`turn-child-ui-${serial}`,runId:run.run_id,rootTaskId:root.taskId,observedTaskId:task.taskId,workflowStepId:prepared.step.id,workflowRunId:prepared.step.run_id,workflowAttempt:1,parentInvocation:invocation(capture),sourceMessageId:'child-source',fromActorId:'commander',nested:true,outputDelivery:'process'};
  const producer=descriptor || {workerName:'Original_Child',workflowStepId:prepared.step.id,outputDelivery:'process',fromActorId:'commander'};
  lastStartedChild={owner,producer};
  await receipts.admitRunExecution(uid,owner,'native',producer);return {owner,producer};
}
async function fixture(options: { before?: (c: any)=>Promise<void>; complete?: (t: any)=>Promise<void>; outsider?:boolean; link?:boolean; pause?:boolean; unknown?:boolean; byName?:boolean; linkActor?:string; waitSibling?:boolean; afterCapture?:(c:any)=>void; afterCompletion?:(t:any)=>void } = {}) {
  expect(receipts.createRunCompletionPolicyCallbacks).toBeTypeOf('function');
  callbacks=receipts.createRunCompletionPolicyCallbacks(uid,context);
  const pending=deferred(),entered=deferred(),nativeReady=deferred();
  const host={async beforeInvocation(c:any){captures.push(clone(c));await options.before?.(c);await callbacks.beforeInvocation(c);options.afterCapture?.(c);},async onCompletion(t:any){transitions.push(clone(t));await options.complete?.(t);await callbacks.onCompletion(t);options.afterCompletion?.(t);}};
  const built=await (await import('../../../../src/main/model/core-agent/runner')).buildRunner({userId:uid,sessionId:context.sessionId,skillList:[],toolAllowlist:['dispatch_to','native_fixture'],completionPolicy:host,extraTools:[
    {name:'dispatch_to',description:'scripted child',inputSchema:{type:'object'},executionMode:'parallel',execute:async()=>{
      const current=await store.readRun(uid,cid,run.run_id);expect(current.execution_ledger.policyBatches[0].captures.length).toBeGreaterThan(0);
      expect(current.execution_ledger.executions).toEqual([]);
      if(options.link) { try { child=await startChild(captures.find(c=>c.invocation.toolName==='dispatch_to'),undefined,options.linkActor); } catch(error) { linkErrors.push(error);throw error; } }
      entered.resolve();if(options.waitSibling)await nativeReady.promise;if(options.pause)await pending.promise;
      return options.unknown ? {content:'uncertain',execution:{outcome:'unknown' as const,reasonCode:'connector_dispatch_unconfirmed' as const}}:{content:'child plain producer'};
    }},
    {name:'native_fixture',description:'scripted sibling',inputSchema:{type:'object'},executionMode:'parallel',execute:async()=>{nativeReady.resolve();return options.nativeError ? {content:'invalid query',isError:true} : {content:'native sibling'};}},
  ]});
  let calls=0;
  vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'scripted',validateAuth:async()=>true,complete:async()=>{throw new Error('stream only');},async *stream(){const first=calls++===0;yield{type:'message_end',model:built.modelId,usage:{},stopReason:first?'tool_use':'end_turn',content:first?[{type:'tool_use',id:'dispatch-call',name:'dispatch_to',input:{to:options.outsider?'outsider':options.byName?'Original_Child':'child',message:'work'}},{type:'tool_use',id:'native-call',name:'native_fixture',input:{}}]:[{type:'text',text:'finished'}]};}} as any));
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

describe('B2 host policy persistence support',()=>{
  it('persists parent-only batch obligations before child admission; links real task/attempt/dispatch-time producer before return',async()=>{
    const f=await fixture({link:true,pause:true});
    try {
      const saved=await store.readRun(uid,cid,run.run_id);const batch=saved.execution_ledger.policyBatches[0];
      expect(batch.context).toEqual(context);expect(batch.inputSnapshot).toEqual(run.input_snapshot);
      expect(batch.captures).toHaveLength(2);expect(batch.plan.cluster.calls).toHaveLength(2);
      expect(saved.execution_ledger.executions[0].policy).toEqual({planHash:batch.plan.sha256,producer:child.producer});
      expect(saved.execution_ledger.executions[0].owner).toEqual(child.owner);
      expect(saved.execution_ledger.continuations).toEqual([]);
      expect(saved.actors.find((a:any)=>a.agent_id==='child').terminal).toBe('pending');
    }finally{f.release();await f.drain;}
    const saved=await store.readRun(uid,cid,run.run_id);const batch=saved.execution_ledger.policyBatches[0];
    expect(batch.chain).toHaveLength(2);expect(batch.head).toEqual({order:2,hash:batch.chain[1].sha256,state:batch.chain[1].after});
    expect(saved.execution_ledger.parentResults).toHaveLength(2);expect(saved.execution_ledger.continuations).toEqual([]);
    expect(saved.execution_ledger.parentResults).toEqual(expect.arrayContaining(observed));
    expect(sessions.readStoredToolCluster(uid,captures[0].invocation,[])).toHaveLength(2);
  });
  it('retains named dispatch target identity and producer across profile rename without rebinding to current display prose',async()=>{
    let renamed=false;
    try { await fixture({byName:true,link:true,complete:async()=>{
      if(!renamed){renamed=true;await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'child',{name:'Renamed_Child'});}
    }});
    const saved=await store.readRun(uid,cid,run.run_id);const batch=saved.execution_ledger.policyBatches[0];
    expect(batch.dispatchTargets).toEqual([{toolUseId:'dispatch-call',actorId:'child'}]);
    expect(saved.execution_ledger.executions[0].policy.producer).toEqual(child.producer);
    } finally { await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'child',{name:'Original_Child'}); }
  });
  it('identical capture/completion replay after disk reload is no-op; conflicting canonical transition fails without mutation',async()=>{
    await fixture();const file=store.runFileOf(uid,cid,run.run_id);const before=fs.readFileSync(file,'utf8');
    for(const c of captures)await callbacks.beforeInvocation(c);for(const t of transitions)await callbacks.onCompletion(t);
    expect(fs.readFileSync(file,'utf8')).toBe(before);
    await expect(callbacks.onCompletion({...transitions[0],canonical:{content:'changed'}})).rejects.toThrow();
    expect(fs.readFileSync(file,'utf8')).toBe(before);
  });
  it.each(['missing','conflicting'])('SPEC canonical projection %s rejects decode and completion replay',async variant=>{
    await fixture();const file=store.runFileOf(uid,cid,run.run_id);const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    const target=transitions[0];const key=(i:any)=>JSON.stringify(i);
    if(variant==='missing')saved.execution_ledger.parentResults=saved.execution_ledger.parentResults.filter((r:any)=>key(r.invocation)!==key(target.invocation));
    else saved.execution_ledger.parentResults.find((r:any)=>key(r.invocation)===key(target.invocation)).result={content:'conflicting durable canonical'};
    fs.writeFileSync(file,JSON.stringify(saved));const before=fs.readFileSync(file,'utf8');
    expect.soft(receipts.validExecutionLedger(saved.execution_ledger)).toBe(false);
    expect.soft(await store.readRun(uid,cid,run.run_id)).toBeNull();
    await expect(callbacks.onCompletion(target)).rejects.toThrow();
    expect(fs.readFileSync(file,'utf8')).toBe(before);
  });
  it('SPEC extra nonpolicy A2 canonical rows remain schema-compatible',async()=>{
    await fixture();const saved=await store.readRun(uid,cid,run.run_id);
    const copy=clone(saved.execution_ledger);copy.parentResults.push({invocation:{...captures[0].invocation,toolUseId:'separate-a2-call',turnId:2},result:{content:'nonpolicy A2 result'}});
    expect(receipts.validExecutionLedger(copy)).toBe(true);
  });
  it('SPEC known actual SDK invocation cannot downgrade to another real commander parent',async()=>{
    await fixture();const capturedA=captures.find(c=>c.invocation.toolUseId==='dispatch-call');
    await originalParentB(false);
    await expect(startChild(capturedA)).rejects.toThrow();
    const task=await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,lastStartedChild.owner.observedTaskId);
    expect(task).toMatchObject({status:'running',parentTaskId:root.taskId,groupChatRunId:run.run_id,groupChatWorkflowStepId:lastStartedChild.owner.workflowStepId});
    const actualB=await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,parent.taskId);
    expect(actualB).toMatchObject({status:'running',groupChatTurnId:context.uiTurnId,groupChatSourceMessageId:'source-b'});
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions).toEqual([]);
  });
  it('SPEC truly unrecorded actual parent B invocation keeps legacy A2 admission',async()=>{
    await fixture();const actualB=await originalParentB(true);const linked=await startChild(actualB);
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions[0].owner).toEqual(linked.owner);
    expect(saved.execution_ledger.executions[0].policy).toBeUndefined();
  });
  it.each(['source-precommit','parent-precommit','source-readback','parent-readback'])('SPEC admission readonly revalidation %s',async phase=>{
    await fixture();const source=await messageFile(),runFile=store.runFileOf(uid,cid,run.run_id);
    const storage=await import('../../../../src/main/storage');let injected=false,reads=0;
    const invalidate=async()=>{
      injected=true;
      if(phase.startsWith('source')){const rows=fs.readFileSync(source,'utf8').trim().split('\n').map(line=>JSON.parse(line));fs.writeFileSync(source,rows.filter(m=>m.id!=='source').map(m=>JSON.stringify(m)).join('\n')+'\n');}
      else{const failed=await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'failed',errorCode:'fixture_parent_failed'});expect(failed?.status).toBe('failed');}
    };
    const realRead=storage.readJsonl,realWrite=storage.writeJson;
    const read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{
      const rows=await realRead(file,...args);
      if(phase.endsWith('precommit')&&file===source&&++reads===2)await invalidate();
      return rows;
    });
    const write=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any)=>{
      const result=await realWrite(file,value);
      if(phase.endsWith('readback')&&!injected&&file===runFile&&value.execution_ledger?.executions.length===1)await invalidate();
      return result;
    });
    try{await expect(startChild(captures.find(c=>c.invocation.toolUseId==='dispatch-call'))).rejects.toThrow();}
    finally{read.mockRestore();write.mockRestore();}
    expect(injected).toBe(true);
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions).toHaveLength(phase.endsWith('precommit')?0:1);
    expect(saved.execution_ledger.continuations).toEqual([]);
    expect(saved.actors.every((a:any)=>!a.produced?.messages)).toBe(true);
  });
  it.each(['initial','precommit','readback'])('QUALITY new admission rejects completed parent at %s',async phase=>{
    await fixture();const source=await messageFile(),runFile=store.runFileOf(uid,cid,run.run_id);
    const storage=await import('../../../../src/main/storage');let injected=false,reads=0;
    const invalidate=async()=>{injected=true;await completeParentOnly();};
    if(phase==='initial')await invalidate();
    const realRead=storage.readJsonl,realWrite=storage.writeJson;
    const read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{
      const rows=await realRead(file,...args);if(phase==='precommit'&&file===source&&++reads===2)await invalidate();return rows;
    });
    const write=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any)=>{
      const result=await realWrite(file,value);
      if(phase==='readback'&&!injected&&file===runFile&&value.execution_ledger?.executions.length===1)await invalidate();return result;
    });
    try{await expect(startChild(captures.find(c=>c.invocation.toolUseId==='dispatch-call'))).rejects.toThrow();}
    finally{read.mockRestore();write.mockRestore();}
    expect(injected).toBe(true);
    const task=await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTask(uid,lastStartedChild.owner.observedTaskId);
    expect(task).toMatchObject({status:'running',parentTaskId:root.taskId,groupChatWorkflowStepId:lastStartedChild.owner.workflowStepId});
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions).toHaveLength(phase==='readback'?1:0);expect(saved.execution_ledger.continuations).toEqual([]);
  });
  it('QUALITY exact existing admission replay remains readonly after parent completes',async()=>{
    const f=await fixture({link:true});await completeParentOnly();
    const file=store.runFileOf(uid,cid,run.run_id),before=fs.readFileSync(file,'utf8'),calls=f.calls();
    await receipts.admitRunExecution(uid,child.owner,'native',child.producer);
    expect(fs.readFileSync(file,'utf8')).toBe(before);expect(f.calls()).toBe(calls);
  });
  it.each(['capture-precommit','capture-readback','completion-precommit','completion-readback'])('QUALITY new policy operation rejects completed parent at %s',async phase=>{
    const storage=await import('../../../../src/main/storage');const source=await messageFile(),runFile=store.runFileOf(uid,cid,run.run_id);
    const realRead=storage.readJsonl,realWrite=storage.writeJson;let injected=false,installed=false,read:any,write:any;
    const returned:any[]=[];
    const invalidate=async()=>{injected=true;await completeParentOnly();};
    const install=async()=>{
      if(installed)return;installed=true;
      read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{
        const rows=await realRead(file,...args);if(!injected&&phase.endsWith('precommit')&&file===source)await invalidate();return rows;
      });
      write=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any)=>{
        const result=await realWrite(file,value);
        if(!injected&&phase.endsWith('readback')&&file===runFile&&value.execution_ledger?.policyBatches?.length)await invalidate();return result;
      });
    };
    let error:unknown;
    try{await fixture({waitSibling:phase.startsWith('completion'),
      ...(phase.startsWith('capture')?{before:install,afterCapture:(c:any)=>returned.push(c)}:{complete:install,afterCompletion:(t:any)=>returned.push(t)})});}
    catch(e){error=e;}finally{read?.mockRestore();write?.mockRestore();}
    expect(injected).toBe(true);expect(error).toBeDefined();expect(returned).toEqual([]);
    const saved=await store.readRun(uid,cid,run.run_id),batch=saved.execution_ledger?.policyBatches?.[0];
    if(phase.startsWith('capture'))expect(batch?.captures.length||0).toBe(phase.endsWith('readback')?1:0);
    else{expect(batch.captures).toHaveLength(2);expect(batch.chain).toHaveLength(phase.endsWith('readback')?1:0);}
    expect(saved.execution_ledger?.continuations||[]).toEqual([]);
  });
  it.each(['completed','stopped','failed','unknown','interrupted'])('type-revision terminal replay: %s',async variant=>{
    await fixture();
    await append({id:'parent-final',from:'commander',to:['user'],text:'finished',run_id:run.run_id,turn_id:context.uiTurnId,turn_end:true,terminal_status:'completed'});
    await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed',messageId:'parent-final'});
    await bridge.finishTask({userId:uid,taskId:root.taskId,status:'completed'});
    // Isolate the RunRecord terminal discriminator through its actual store.
    // This is policy-receipt replay proof, not owner/business finalization.
    const terminal=await store.updateRun(uid,cid,run.run_id,(record:any)=>{
      record.status=variant==='stopped'?'stopped':variant==='failed'?'failed':'completed';
      if(variant==='unknown')record.actors[0].reason='p3394_execution_uncertain';
      if(variant==='interrupted')record.interruption_reason='application_interrupted';
      return record;
    });
    expect(terminal?.status).toBe(variant==='stopped'?'stopped':variant==='failed'?'failed':'completed');
    const file=store.runFileOf(uid,cid,run.run_id);const before=fs.readFileSync(file,'utf8');
    if(variant==='completed'){
      for(const capture of captures)await callbacks.beforeInvocation(capture);
      for(const transition of transitions)await callbacks.onCompletion(transition);
    }else{
      await expect(callbacks.beforeInvocation(captures[0])).rejects.toThrow();
      await expect(callbacks.onCompletion(transitions[0])).rejects.toThrow();
    }
    expect(fs.readFileSync(file,'utf8')).toBe(before);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  });
  it.each(['stopped','source-deleted','rebound','wrong-root','wrong-row','wrong-account','outsider'])('rejects %s before implementation or policy write',async variant=>{
    const before=fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8');
    if(variant==='wrong-root')context.rootTaskId='missing-root';
    await expect(fixture({outsider:variant==='outsider',before:async c=>{
      if(variant==='stopped')await store.stopRun(uid,cid,run.run_id);
      if(variant==='source-deleted'){const p=await messageFile();const row=JSON.parse(fs.readFileSync(p,'utf8'));row.deleted_at='t';fs.writeFileSync(p,JSON.stringify(row)+'\n');}
      if(variant==='rebound')await (await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'owner',false);
      if(variant==='wrong-row')c.plan.cluster.messageIndex++;
      if(variant==='wrong-account'){(await import('../../../../src/main/features/users')).activateUser('other-account');sessions._evictAll();}
    }})).rejects.toThrow();
    if(variant==='rebound')await (await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'owner',true);
    if(variant!=='stopped')expect(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')).toBe(before);
  });
  it('rejects linking a different allowed member to the captured original dispatch target',async()=>{
    await fixture({link:true,linkActor:'owner'});
    expect(linkErrors).toHaveLength(1);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions).toEqual([]);
    expect(observed.find(r=>r.invocation.toolUseId==='dispatch-call').result.isError).toBe(true);
  });
  it('completion persistence failure retains owed partial batch without SDK commitment or continuation',async()=>{
    const storage=await import('../../../../src/main/storage');let failure:any;
    try { await expect(fixture({waitSibling:true,complete:async()=>{failure??=vi.spyOn(storage,'writeJson').mockRejectedValue(new Error('completion ledger write failed'));}})).rejects.toThrow(); }
    finally { failure?.mockRestore(); }
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.policyBatches[0].captures).toHaveLength(2);
    expect(saved.execution_ledger.policyBatches[0].chain).toEqual([]);
    expect(saved.execution_ledger.parentResults).toEqual([]);expect(saved.execution_ledger.continuations).toEqual([]);
    expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).not.toContain('"type":"tool_result"');
  });
  it('declared-invalid batch checkpoint fails closed on durable read instead of legacy downgrade',async()=>{
    await fixture();const file=store.runFileOf(uid,cid,run.run_id);const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    saved.execution_ledger.policyBatches[0].head.order++;
    fs.writeFileSync(file,JSON.stringify(saved));expect(await store.readRun(uid,cid,run.run_id)).toBeNull();
  });
  it('capture persistence failure blocks execution and SDK commitment',async()=>{
    const storage=await import('../../../../src/main/storage');let failure:any;
    await expect(fixture({before:async()=>{failure??=vi.spyOn(storage,'writeJson').mockRejectedValue(new Error('host ledger write failed'));}})).rejects.toThrow();
    failure?.mockRestore();expect(child).toBeUndefined();expect(observed).toEqual([]);
    expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).not.toContain('"type":"tool_result"');
  });
  it('retains a returned sibling error without treating it as an unknown execution',async()=>{
    await fixture({nativeError:true});
    const saved=await store.readRun(uid,cid,run.run_id);
    const sibling=saved.execution_ledger.policyBatches[0].chain.find((t:any)=>t.invocation.toolUseId==='native-call');
    expect(sibling.stage).toBe('returned');
    expect(sibling.canonical.isError).toBe(true);
    expect(observed.find(r=>r.invocation.toolUseId==='native-call')?.result.isError).toBe(true);
  });
  it('unknown policy is diagnostic-only and creates no actor contribution or continuation',async()=>{
    const f=await fixture({unknown:true});const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.policyBatches[0].chain.some((t:any)=>t.stage==='unknown')).toBe(true);
    expect(saved.execution_ledger.executions).toEqual([]);expect(saved.execution_ledger.continuations).toEqual([]);
    expect(f.calls()).toBe(1);
  });
});
