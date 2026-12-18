/** Host persistence support only: actual Main/P/SDK plus real run, task and
 * workflow stores. No consumer/waiter/boot/FIFO activation or real provider. */
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
const uid = 'h3b-host';
let dir: string, previous: string | undefined, serial = 0;
let store: any, receipts: any, sessions: any, bridge: any, collaboration: any;
let cid: string, run: any, root: any, parent: any, context: any;
let captures: any[], transitions: any[], callbacks: any, observed: any[], child: any, linkErrors: unknown[], lastStartedChild: any;
const clone = <T>(x: T): T => structuredClone(x);
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
beforeAll(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h3b-host-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  vi.spyOn(await import('../../../../src/main/features/auth'), 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 'fixture', profileId: 'fixture', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-not-a-key' },
  ]);
  vi.stubGlobal('fetch', () => { throw new Error('network forbidden'); });
  const paths = await import('../../../../src/main/paths');
  for (const id of ['owner','child','outsider']) {
    const target = paths.agentDir(uid,id); fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'agent.json'),JSON.stringify({agent_id:id,name:id==='owner'?'Original_Owner':id==='child'?'Original_Child':id,workflow:'local fixture',created_at:'t',updated_at:'t'}));
  }
  store = await import('../../../../src/main/features/group_chat/run_store');
  receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
  sessions = await import('../../../../src/main/model/core-agent/session-store');
  collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
});
beforeEach(async () => {
  (await import('../../../../src/main/features/users')).activateUser(uid); sessions._evictAll();
  cid = `h3b-host-${++serial}`; captures=[];transitions=[];observed=[];child=undefined;linkErrors=[];lastStartedChild=undefined;
  await (await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
  const members=await import('../../../../src/main/features/group_chat/state');for(const id of ['owner','child'])await members.addMember(uid,cid,{kind:'agent',id,name:id});
  run = await store.createRun({uid,cid,personalBotOwnerId:'owner',submittedText:'original',memberAgentIds:['owner'],mentionAgentIds:['owner']});
  await append({id:'source',from:'user',to:['commander'],text:'original',run_id:run.run_id});
  root = await bridge.startRun({userId:uid,conversationId:cid,runId:run.run_id,sourceMessageId:'source'});
  parent = await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:`parent-ui-${serial}`,sourceMessageId:'source',actorId:'commander',actorKind:'commander'});
  context = {cid,runId:run.run_id,sessionId:`gconv-${cid}`,uiTurnId:`parent-ui-${serial}`,sourceMessageId:'source',actorId:'commander',rootTaskId:root.taskId,observedTaskId:parent.taskId};
});
afterEach(async () => { await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid,cid); sessions._evictAll(); });
afterAll(async () => {
  sessions?._evictAll();vi.restoreAllMocks();vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT=previous;
  fs.rmSync(dir,{recursive:true,force:true});
});
async function messageFile() { const {conversationLayout}=await import('../../../../src/main/util/project-layout');const f=conversationLayout(uid,cid).messageFile;fs.mkdirSync(path.dirname(f),{recursive:true});return f; }
async function append(m: any) { fs.appendFileSync(await messageFile(),JSON.stringify({ts:new Date().toISOString(),...m})+'\n'); }
const invocation = (c: any) => ({...c.invocation,uiTurnId:context.uiTurnId,sourceMessageId:context.sourceMessageId,actorId:'commander',runId:run.run_id,rootTaskId:root.taskId,observedTaskId:parent.taskId});
async function startChild(capture: any, descriptor: any = undefined, actorId = 'owner') {
  const prepared=await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'child work',task:'child work',actor_id:actorId,source_tool:capture.invocation.toolName,group_chat_run_id:run.run_id});
  const actualStep=await collaboration.beginWorkflowStepAttempt(uid,cid,prepared.step.id,{actor_id:actorId,actor_kind:'agent'});
  await collaboration.startPreparedNestedDispatchStep(uid,cid,prepared.step.id);
  await store.recordRunDispatch(uid,cid,run.run_id,actorId,`child-${capture.invocation.toolUseId}-${serial}`,undefined,{ownerFinalDelivery:capture.invocation.toolName==='hand_off_to'});
  const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:`child-${capture.invocation.toolUseId}-${serial}`,sourceMessageId:'child-source',actorId,actorKind:'agent',workflowStepId:prepared.step.id});
  const owner={uid,cid,actorId,turnId:`child-${capture.invocation.toolUseId}-${serial}`,executionId:`turn-child-${capture.invocation.toolUseId}-${serial}`,runId:run.run_id,rootTaskId:root.taskId,observedTaskId:task.taskId,workflowStepId:prepared.step.id,workflowRunId:prepared.step.run_id,workflowAttempt:actualStep.attempts.at(-1).attempt,parentInvocation:invocation(capture),sourceMessageId:'child-source',fromActorId:'commander',nested:true,outputDelivery:capture.invocation.toolName==='hand_off_to'?'final':'process'};
  const producer=descriptor || {workerName:'Original_Owner',workflowStepId:prepared.step.id,outputDelivery:owner.outputDelivery,fromActorId:'commander'};
  lastStartedChild={owner,producer};
  await receipts.admitRunExecution(uid,owner,'native',producer);return {owner,producer};
}

async function finishChild(value:any) {
  const o=value.owner,id=`result-${o.turnId}`;
  await append({id,from:o.actorId,to:['user'],text:'actual native result',run_id:run.run_id,turn_id:o.turnId,turn_end:true,terminal_status:'completed'});
  await collaboration.finishNestedDispatchStep(uid,cid,o.workflowStepId,{result:'actual native result'});
  await collaboration.finishWorkflowStepAttempt(uid,cid,o.workflowStepId,{status:'completed'});
  await bridge.finishTask({userId:uid,taskId:o.observedTaskId,status:'completed',messageId:id});
  await receipts.settleRunExecution(uid,o,id);
}
/** Real writer and generator closure. Only provider and tool body are scripted;
 * original admission, native completion, P chain and SDK persistence are real. */
async function twoBatches(unrecorded=false) {
  const between=deferred(),next=deferred(),entered=deferred(),release=deferred();
  callbacks=receipts.createRunCompletionPolicyCallbacks(uid,context);
  const children:any[]=[];let bTransition:any,firstClaim:any,rounds=0,closed=false,drainError:any;
  const host={async beforeInvocation(c:any){captures.push(clone(c));if(unrecorded&&c.invocation.toolUseId==='b-dispatch'){entered.resolve();throw new Error('crash before first H1 capture');}await callbacks.beforeInvocation(c);},
    async onCompletion(t:any){transitions.push(clone(t));if(t.invocation.toolUseId==='b-dispatch'){bTransition=clone(t);throw new Error('crash before B canonical');}await callbacks.onCompletion(t);}};
  const built=await (await import('../../../../src/main/model/core-agent/runner')).buildRunner({userId:uid,sessionId:context.sessionId,skillList:[],toolAllowlist:['dispatch_to','hand_off_to','native_fixture'],completionPolicy:host,extraTools:[
    ...['dispatch_to','hand_off_to'].map(name=>({name,description:'scripted native child',inputSchema:{type:'object'},executionMode:'parallel',execute:async(_i:any,ctx:any)=>{
      const c=captures.find(c=>c.invocation.toolUseId===ctx.invocation.toolUseId);const ch=await startChild(c);children.push(ch);
      if(ctx.invocation.toolUseId==='a-dispatch')await finishChild(ch);else{entered.resolve();await release.promise;}
      return{content:'actual native producer'};
    }})),
    {name:'native_fixture',description:'ordinary sibling',inputSchema:{type:'object'},executionMode:'parallel',execute:async()=>({content:'ordinary durable producer'})},
  ]});
  vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'scripted',validateAuth:async()=>true,async *stream(){
    const n=rounds++;if(n===1){between.resolve();await next.promise;}
    if(n>1)throw new Error('unexpected synthesis before crash');
    yield{type:'message_end',model:built.modelId,usage:{},stopReason:'tool_use',content:[{type:'tool_use',id:n?'b-dispatch':'a-dispatch',name:n?'hand_off_to':'dispatch_to',input:{to:'Original_Owner',message:'work'}},...(n?[{type:'tool_use',id:'b-native',name:'native_fixture',input:{}}]:[])]};
  }} as any));
  const observer=(await import('../../../../src/main/model/core-agent/client')).createPostPolicyObserver(context.sessionId,async r=>{observed.push(r);},built.completionPolicy);
  const drain=(async()=>{try{for await(const _ of observer.events(built.runner.runStream({message:'original'}))){} }catch(e){drainError=e;}finally{closed=true;}})();
  await Promise.race([between.promise,drain.then(()=>{throw drainError||new Error('fixture failed before A commit');})]);
  const a=children[0];firstClaim=await receipts.prepareRunContinuation(uid,cid,run.run_id,a.owner.parentInvocation);
  return{a,firstClaim,built,children,rounds:()=>rounds,closed:()=>closed,async beginB(){next.resolve();await Promise.race([entered.promise,drain.then(()=>{if(!unrecorded)throw drainError||new Error('fixture failed before B admission');})]);},
    async crash(){release.resolve();await drain;sessions._evictAll();},async readyB(){await finishChild(children[1]);await receipts.createRunCompletionPolicyCallbacks(uid,context).onCompletion(bTransition);},drain};
}

it('H3b exact same-turn plans retire committed A while B partial blocks loading; B ready uses only its original calls',async()=>{
  const f=await twoBatches();
  try{await f.beginB();const before=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8');
    const a=await receipts.prepareRunContinuation(uid,cid,run.run_id,f.a.owner.parentInvocation);
    expect(a.claim.state).toBe('consumed');expect(a.claim.policy.planHash).toBe(captures[0].plan.sha256);
    await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).rejects.toThrow(/pending|partial/);
    expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).toBe(before);
  }finally{await f.crash();}
  expect(f.closed()).toBe(true);await f.readyB();
  const b=await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation);
  expect(b.claim.id).not.toBe(f.firstClaim.claim.id);expect(b.retainedToolResults.map((c:any)=>c.toolUseId)).toEqual(['b-dispatch','b-native']);
  expect(b.claim.owners).toEqual([f.children[1].owner]);expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any)=>a.agent_id==='owner').produced.messages).toBe(2);
});
it('H3b historical claim cannot borrow the next attempt after a missing completion timestamp', async () => {
  const f = await twoBatches();
  try {
    await f.beginB();
    const owner = f.a.owner;
    const file = collaboration.collaborationPaths(uid, cid).runFile(owner.workflowRunId);
    const storage = await import('../../../../src/main/storage');
    const workflow = await storage.readJson(file);
    const step = workflow.steps.find((row: any) => row.id === owner.workflowStepId);
    const first = step.attempts[0];
    step.attempts.push({ ...first, attempt: 2 });
    await storage.writeJson(file, workflow);
    const replay = () => receipts.prepareRunContinuation(uid, cid, run.run_id, owner.parentInvocation);
    expect((await replay()).claim.state).toBe('consumed');

    // The compatibility reader discards this failed attempt without its
    // timestamp and renumbers the same actor's second completion as #1.
    const before = await storage.readJson(store.runFileOf(uid, cid, run.run_id));
    for (const invalid of [
      { ...first, status: 'failed' },
      { ...first, status: 'failed', completed_at: undefined },
      { ...first, completed_at: undefined },
    ]) {
      step.attempts[0] = invalid;
      await storage.writeJson(file, workflow);
      await expect(replay()).rejects.toThrow('raw workflow latest attempt mismatch');
    }
    expect(await storage.readJson(store.runFileOf(uid, cid, run.run_id))).toEqual(before);
  } finally { await f.crash(); }
});

it('H3b unrecorded later assistant crash gap refuses old claim before any constructor or heal',async()=>{
  const f=await twoBatches(true);await f.beginB();await f.crash();const before=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8');
  const get=vi.spyOn(sessions,'getSession');
  try{await expect((await import('../../../../src/main/features/group_chat/bus')).recoverOwedRunContinuation(uid,cid,run.run_id,f.firstClaim.claim.id)).rejects.toThrow(/frontier|unproved/);expect(get).not.toHaveBeenCalled();expect(sessions._cacheSize()).toBe(0);}
  finally{get.mockRestore();}
  expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).toBe(before);
});
it('H3b original observed parent completion retires its exact already-committed claim without reauthorizing old actor writes',async()=>{
  const f=await twoBatches();await f.beginB();await f.crash();await f.readyB();
  const claim=(await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).claim;
  const sdk=await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:(await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).retainedToolResults});
  sdk.addAssistantMessage([{type:'text',text:'original final'}]);sdk.completeActiveTurn('original final');sessions._evictAll();
  await append({id:'original-final',from:'commander',to:['user'],text:'original final',run_id:run.run_id,turn_id:context.uiTurnId,turn_end:true,terminal_status:'completed'});
  await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed',messageId:'original-final'});
  await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,parent.taskId,'original-final');
  await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,parent.taskId,'original-final');
  expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations.find((c:any)=>c.id===claim.id)).toMatchObject({state:'settled',receipt:{taskId:parent.taskId,messageId:'original-final'}});
  await expect(receipts.settleRunExecution(uid,f.a.owner,`result-${f.a.owner.turnId}`)).rejects.toThrow();
});

async function readyCurrent() {
  const f=await twoBatches();await f.beginB();await f.crash();await f.readyB();
  const prepared=await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation);
  return {...f,...prepared};
}
it('H3b silent original final requires real owner delivery step, native receipt and completed original parent',async()=>{
  const f=await readyCurrent(),file=sessions.resolveSessionPath(uid,context.sessionId);
  const sdk=await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});sdk.completeActiveTurn('silent final handoff');sessions._evictAll();
  await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed'});
  await expect(receipts.settleRunContinuation(uid,cid,run.run_id,f.claim.id,parent.taskId)).rejects.toThrow();
  await store.recordPersonalBotFinalDelivery(uid,cid,run.run_id,'owner',f.children[1].owner.workflowStepId);
  const before=fs.readFileSync(file,'utf8'),bus=await import('../../../../src/main/features/group_chat/bus');
  expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('settled');
  expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('settled');
  const saved=await store.readRun(uid,cid,run.run_id);expect(saved.execution_ledger.continuations.find((c:any)=>c.id===f.claim.id).receipt).toEqual({taskId:parent.taskId,messageId:`result-${f.children[1].owner.turnId}`});
  expect(saved.actors.find((a:any)=>a.agent_id==='owner').produced.messages).toBe(2);expect(fs.readFileSync(file,'utf8')).toBe(before);
});
it.each(['UID','source','new-user','primary','space','member','root','latest-attempt','retry','Stop','canonical','duplicate-result','context-turn','claim-proof'])('H3b current plan refuses %s without session load, FIFO or ledger authority',async variant=>{
  const f=await readyCurrent(),runFile=store.runFileOf(uid,cid,run.run_id),sdkFile=sessions.resolveSessionPath(uid,context.sessionId),owner=f.children[1].owner;
  if(variant==='UID')(await import('../../../../src/main/features/users')).activateUser('other-h3b');
  if(variant==='source'){const file=await messageFile(),rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));rows.find(m=>m.id==='source').deleted_at='t';fs.writeFileSync(file,rows.map(m=>JSON.stringify(m)).join('\n')+'\n');}
  if(variant==='new-user')await append({id:'new-user',from:'user',to:['commander'],text:'new request',run_id:'another-run'});
  if(variant==='primary')await (await import('../../../../src/main/features/chats')).updateConversation(uid,cid,{personal_bot_agent_id:'child'});
  if(variant==='space'){const spaces=await import('../../../../src/main/features/spaces');const created=await spaces.createSpace(uid,{name:'H3b isolated scope',base_agents:['child']});expect(created.ok).toBe(true);await (await import('../../../../src/main/features/chats')).updateConversation(uid,cid,{space_id:created.space.space_id});}
  if(variant==='member'){const {conversationLayout}=await import('../../../../src/main/util/project-layout');const file=conversationLayout(uid,cid).membersFile;const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.actors=raw.actors.filter((a:any)=>a.id!=='owner');fs.writeFileSync(file,JSON.stringify(raw));}
  if(variant==='root')await bridge.finishTask({userId:uid,taskId:root.taskId,status:'failed'});
  if(variant==='latest-attempt'){const file=collaboration.collaborationPaths(uid,cid).runFile(owner.workflowRunId);const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.steps.find((s:any)=>s.id===owner.workflowStepId).attempts.at(-1).attempt=99;fs.writeFileSync(file,JSON.stringify(raw));}
  if(variant==='retry')await store.updateRun(uid,cid,run.run_id,(r:any)=>{const a=r.actors.find((a:any)=>a.agent_id==='owner');a.terminal='pending';a.retry_operation_id='new-retry';return r;});
  if(variant==='Stop')await store.stopRun(uid,cid,run.run_id);
  if(variant==='canonical'||variant==='claim-proof'){const r=JSON.parse(fs.readFileSync(runFile,'utf8'));if(variant==='canonical')r.execution_ledger.parentResults.find((r:any)=>r.invocation.toolUseId==='b-native').result.content='conflict';else r.execution_ledger.continuations.find((c:any)=>c.id===f.claim.id).policy.canonicalHash='0'.repeat(64);fs.writeFileSync(runFile,JSON.stringify(r));}
  if(variant==='duplicate-result'){const rows=fs.readFileSync(sdkFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));const i=rows.findIndex(r=>r.content.some((b:any)=>b.type==='tool_result'&&b.toolUseId==='a-dispatch'));rows.splice(i,0,rows[i]);fs.writeFileSync(sdkFile,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
  if(variant==='context-turn'){const file=sdkFile+'.context.json',raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.activeTurn.id=99;fs.writeFileSync(file,JSON.stringify(raw));}
  const beforeRun=fs.readFileSync(runFile,'utf8'),beforeSdk=fs.readFileSync(sdkFile,'utf8');const get=vi.spyOn(sessions,'getSession');
  try{await expect((await import('../../../../src/main/features/group_chat/bus')).recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).rejects.toThrow();expect(get).not.toHaveBeenCalled();}
  finally{get.mockRestore();(await import('../../../../src/main/features/users')).activateUser(uid);}
  expect(fs.readFileSync(runFile,'utf8')).toBe(beforeRun);expect(fs.readFileSync(sdkFile,'utf8')).toBe(beforeSdk);expect(sessions._cacheSize()).toBe(0);
});
it.each(['generation-precommit','generation-readback','claim-write','claim-readback'])('H3b %s never returns successful claim authority',async variant=>{
  const f=await twoBatches();await f.beginB();await f.crash();await f.readyB();const storage=await import('../../../../src/main/storage');
  const runFile=store.runFileOf(uid,cid,run.run_id),rawWrite=storage.writeJson,rawRead=storage.readJsonl,source=await messageFile();let injected=false,count=0;
  const read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{const rows=await rawRead(file,...args);if(variant==='generation-precommit'&&!injected&&file===source&&++count===2){injected=true;sessions._evictAll();}return rows;});
  const write=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any)=>{
    if(file===runFile&&value.execution_ledger?.continuations.some((c:any)=>c.policy?.planHash===captures.find(c=>c.invocation.toolUseId==='b-dispatch').plan.sha256)){
      if(variant==='claim-write'){injected=true;throw new Error('injected claim write');}
      const result=await rawWrite(file,value);if(variant==='generation-readback'){injected=true;sessions._evictAll();}
      if(variant==='claim-readback'){injected=true;const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.execution_ledger.continuations.pop();fs.writeFileSync(file,JSON.stringify(raw));}return result;
    }return rawWrite(file,value);
  });
  try{await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).rejects.toThrow();expect(injected).toBe(true);}
  finally{read.mockRestore();write.mockRestore();}
  expect(sessions._cacheSize()).toBe(0);
});
it.each(['cached','loading','writer'])('H3b existing %s session refuses recovery without eviction or force-idle',async variant=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus');const file=sessions.resolveSessionPath(uid,context.sessionId),before=fs.readFileSync(file,'utf8');
  let finish=()=>{},pending:Promise<any>|undefined;
  if(variant==='cached')await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});
  if(variant==='loading'){pending=sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});}
  if(variant==='writer')finish=await (await import('../../../../src/main/util/locks')).sessionLock(context.sessionId).acquire();
  const cached=sessions._cacheSize();try{await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).rejects.toThrow(/live|cached|loading|writer/);}
  finally{finish();await pending;}
  expect(sessions._cacheSize()).toBeGreaterThanOrEqual(cached);if(variant==='writer')expect(fs.readFileSync(file,'utf8')).toBe(before);
});
it('H3b exact frozen target and producer survive profile rename; pure history/list reads never enqueue',async()=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus'),enqueue=vi.spyOn(bus,'enqueue');
  try{await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'owner',{name:'Renamed_Owner'});
    const p=await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation);expect(p.claim.id).toBe(f.claim.id);
    const {readJsonl}=await import('../../../../src/main/storage');await readJsonl(await messageFile(),0);await store.readRun(uid,cid,run.run_id);await (await import('../../../../src/main/features/group_chat/visibility')).readSlice(uid,cid,'commander');
    expect(enqueue).not.toHaveBeenCalled();expect(f.rounds()).toBe(2);
  }finally{enqueue.mockRestore();await (await import('../../../../src/main/features/agents')).updateAgentSpecForUser(uid,'owner',{name:'Original_Owner'});}
});
it('H3b B-ready repairs stable message-before-queue once in original FIFO and completes through actual Main SDK scripted synthesis',async()=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus');
  // The actual B handoff already delivered a real native final. Record the
  // existing host receipt before normal bus run finalization; omitting it must
  // (and did in bounded02) leave the business run blocked, not a success.
  await store.recordPersonalBotFinalDelivery(uid,cid,run.run_id,'owner',f.children[1].owner.workflowStepId);
  let queueCalls=0;bus._setBeforeQueueDispatchForTest(async()=>{queueCalls++;throw new Error('crash before original FIFO');});
  await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).rejects.toThrow('crash before original FIFO');bus._setBeforeQueueDispatchForTest(null);
  const module=await import('../../../../src/main/model/core-agent/runner'),original=module.buildRunner;let recoveryProviders=0;
  const done=deferred(),release=deferred();
  const build=vi.spyOn(module,'buildRunner').mockImplementation(async(options:any)=>{
    const built=await original(options);if(options.sessionId===context.sessionId){
      vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'scripted-recovery',validateAuth:async()=>true,async *stream(){recoveryProviders++;done.resolve();await release.promise;yield{type:'message_end',model:built.modelId,usage:{},stopReason:'end_turn',content:[{type:'text',text:'one original synthesis'}]};}} as any));
    }return built;
  });
  try{
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.firstClaim.claim.id)).toBe('consumed');
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('admitted');await done.promise;
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('active');
    expect(recoveryProviders).toBe(1);release.resolve();await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:5000});
    // A cold replay reads the persisted receipt after the previous host
    // finishes writing the terminal summary, not during its publication.
    await vi.waitFor(() => {
      const state = bus._cidStateForTest(uid, cid);
      expect(state.backgroundWrites.size).toBe(0);
      expect(state.finalizingMemberRuns.size).toBe(0);
    }, { timeout: 5000 });
    const saved=await store.readRun(uid,cid,run.run_id),claim=saved.execution_ledger.continuations.find((c:any)=>c.id===f.claim.id);
    expect(claim.state).toBe('settled');expect(claim.receipt.taskId).not.toBe(parent.taskId);
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('settled');
    const rows=fs.readFileSync(await messageFile(),'utf8').trim().split('\n').map(l=>JSON.parse(l));expect(rows.filter(r=>r.id===f.claim.messageId)).toHaveLength(1);
    expect(rows.filter(r=>r.from==='user')).toHaveLength(1);expect(saved.actors.find((a:any)=>a.agent_id==='owner').produced.messages).toBe(2);expect(f.rounds()).toBe(2);
  }finally{release.resolve();build.mockRestore();bus._setBeforeQueueDispatchForTest(null);}
});
it.each(['uncommitted-A','unproved-B','wrong-parent','missing-capture','producer-target'])('H3b exact original proof refuses %s despite retained plan index/hash',async variant=>{
  const f=await readyCurrent(),file=sessions.resolveSessionPath(uid,context.sessionId),runFile=store.runFileOf(uid,cid,run.run_id);
  let parent=f.children[1].owner.parentInvocation;
  if(variant==='wrong-parent')parent={...parent,uiTurnId:'another-real-looking-ui',sourceMessageId:'another-source',observedTaskId:root.taskId};
  if(variant==='uncommitted-A'){const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));fs.writeFileSync(file,rows.filter(r=>!r.content.some((b:any)=>b.type==='tool_result'&&b.toolUseId==='a-dispatch')).map(r=>JSON.stringify(r)).join('\n')+'\n');}
  if(variant==='unproved-B'){const raw=JSON.parse(fs.readFileSync(runFile,'utf8'));raw.execution_ledger.continuations=raw.execution_ledger.continuations.filter((c:any)=>c.id!==f.claim.id);raw.execution_ledger.executions=raw.execution_ledger.executions.filter((e:any)=>e.owner.executionId!==f.children[1].owner.executionId);raw.execution_ledger.parentResults=raw.execution_ledger.parentResults.filter((r:any)=>!r.invocation.toolUseId.startsWith('b-'));raw.execution_ledger.policyBatches=raw.execution_ledger.policyBatches.filter((b:any)=>b.plan.sha256!==f.claim.policy.planHash);fs.writeFileSync(runFile,JSON.stringify(raw));parent=f.a.owner.parentInvocation;}
  if(variant==='missing-capture'||variant==='producer-target'){const raw=JSON.parse(fs.readFileSync(runFile,'utf8'));const batch=raw.execution_ledger.policyBatches.find((b:any)=>b.plan.sha256===f.claim.policy.planHash);if(variant==='missing-capture')batch.captures.pop();else batch.dispatchTargets[0].actorId='child';fs.writeFileSync(runFile,JSON.stringify(raw));}
  const before=fs.readFileSync(file,'utf8'),get=vi.spyOn(sessions,'getSession');
  try{await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow();expect(get).not.toHaveBeenCalled();}finally{get.mockRestore();}
  expect(fs.readFileSync(file,'utf8')).toBe(before);expect(sessions._cacheSize()).toBe(0);
});
it('H3b new user at stable-message/queue gap refuses before FIFO; no constructor or synthetic repair',async()=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus'),get=vi.spyOn(sessions,'getSession');
  const before=fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8');
  bus._setBeforeQueueDispatchForTest(async()=>{await append({id:'queue-gap-new-user',from:'user',to:['commander'],text:'new user request'});});
  try{await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).rejects.toThrow(/new user|frontier/);expect(get).not.toHaveBeenCalled();}
  finally{bus._setBeforeQueueDispatchForTest(null);get.mockRestore();}
  expect(fs.readFileSync(sessions.resolveSessionPath(uid,context.sessionId),'utf8')).toBe(before);
  expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations.find((c:any)=>c.id===f.claim.id).state).toBe('owed');
});
it('H3b root failure during final locked claim readback refuses stale task authority',async()=>{
  const f=await twoBatches();await f.beginB();await f.crash();await f.readyB();
  const storage=await import('../../../../src/main/storage'),source=await messageFile(),runFile=store.runFileOf(uid,cid,run.run_id);
  const realWrite=storage.writeJson,realRead=storage.readJsonl;let readback=false,reads=0,injected=false;
  const write=vi.spyOn(storage,'writeJson').mockImplementation(async(file:string,value:any)=>{const v=await realWrite(file,value);if(file===runFile&&value.execution_ledger?.continuations.length===2)readback=true;return v;});
  const read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{const rows=await realRead(file,...args);
    // Readback sources: parent + new-user frontier + both original plan
    // revalidations, then the completed owner proof after its task reads.
    if(readback&&file===source&&++reads===5){injected=true;await bridge.finishTask({userId:uid,taskId:root.taskId,status:'failed'});}
    return rows;
  });
  try{await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).rejects.toThrow();expect(injected).toBe(true);}
  finally{write.mockRestore();read.mockRestore();}
  expect(sessions._cacheSize()).toBe(0);
});

it.each(['claim','complete'].flatMap(api=>['space','enabled','management'].map(change=>({api,change}))))('SPEC P2 permission $change during final locked $api readback refuses stale access',async({api,change})=>{
  const f=await readyCurrent(),spaces=await import('../../../../src/main/features/spaces'),agents=await import('../../../../src/main/features/agents');
  const created=await spaces.createSpace(uid,{name:`SPEC permission read ${serial}`,extra_agents:['owner','child']});expect(created.ok).toBe(true);
  await (await import('../../../../src/main/features/chats')).updateConversation(uid,cid,{space_id:created.space.space_id});
  if(api==='complete'){
    const sdk=await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});sdk.addAssistantMessage([{type:'text',text:'real original final'}]);sdk.completeActiveTurn('real original final');sessions._evictAll();
    await append({id:'spec-original-final',from:'commander',to:['user'],text:'real original final',run_id:run.run_id,turn_id:context.uiTurnId,turn_end:true});
    await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed',messageId:'spec-original-final'});
  }
  const storage=await import('../../../../src/main/storage'),originalUpdate=store.updateRun,originalRead=storage.readJsonl,originalAgent=agents.getAgentForChatDispatch;
  const source=await messageFile(),entered=deferred(),release=deferred();let locked=false,reads=0,finalAccess=false,paused=false;
  const update=vi.spyOn(store,'updateRun').mockImplementation((u:string,c:string,id:string,change:any,hint:any,verify:any)=>originalUpdate(u,c,id,change,hint,async(...args:any[])=>{locked=true;try{return await verify?.(...args);}finally{locked=false;}}));
  const read=vi.spyOn(storage,'readJsonl').mockImplementation(async(file:string,...args:any[])=>{const rows=await originalRead(file,...args);if(locked&&file===source&&++reads===5)finalAccess=true;return rows;});
  const agent=vi.spyOn(agents,'getAgentForChatDispatch').mockImplementation(async(...args:any[])=>{const value=await (originalAgent as any)(...args);if(locked&&finalAccess&&!paused){paused=true;entered.resolve();await release.promise;}return value;});
  const operation=api==='claim'?receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation):receipts.settleRunContinuation(uid,cid,run.run_id,f.claim.id,parent.taskId,'spec-original-final');
  void operation.catch(()=>{});
  try{
    await Promise.race([entered.promise,operation.then(()=>{throw new Error('no final permission read reached');},e=>{throw e;})]);
    if(change==='space')expect((await spaces.updateSpace(uid,created.space.space_id,{extra_agents:['child']})).ok).toBe(true);
    if(change==='enabled')agents.setAgentEnabledForUser(uid,'owner',false);
    if(change==='management')await agents.updateAgentSpecForUser(uid,'owner',{interaction_mode:'management_only'});
    release.resolve();await expect(operation).rejects.toThrow();expect(paused).toBe(true);
  }finally{release.resolve();await operation.catch(()=>{});agent.mockRestore();read.mockRestore();update.mockRestore();agents.setAgentEnabledForUser(uid,'owner',true);await agents.updateAgentSpecForUser(uid,'owner',{interaction_mode:null});}
});

it.each(['new-user','Stop','session-loading'])('SPEC P2 actual held JSONL lock refuses stale %s internal append and queue',async change=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus'),storage=await import('../../../../src/main/storage');
  const file=await messageFile(),held=deferred(),unlock=deferred(),attempted=deferred();
  const lock=storage.withJsonlLineLock(file,async()=>{held.resolve();await unlock.promise;});await held.promise;
  const appendStable=storage.appendJsonlByIdIdempotent;const appendSpy=vi.spyOn(storage,'appendJsonlByIdIdempotent').mockImplementation(async(file:string,row:any,...args:any[])=>{if(row.id===f.claim.messageId)attempted.resolve();return (appendStable as any)(file,row,...args);});
  const get=vi.spyOn(sessions,'getSession'),runner=vi.spyOn(await import('../../../../src/main/model/core-agent/runner'),'buildRunner');
  const operation=bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id);void operation.catch(()=>{});
  try{await Promise.race([attempted.promise,operation.then(()=>{throw new Error('did not reach held message lock');})]);
    if(change==='new-user')await append({id:'spec-new-user-lock',from:'user',to:['commander'],text:'new user persisted under held line lock'});
    if(change==='Stop')await store.stopRun(uid,cid,run.run_id);
    if(change==='session-loading')await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});
    unlock.resolve();await lock;await expect(operation).rejects.toThrow();
    const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));expect(rows.filter(r=>r.id===f.claim.messageId)).toEqual([]);expect(runner).not.toHaveBeenCalled();expect(get).toHaveBeenCalledTimes(change==='session-loading'?1:0);
    expect(await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestId(uid,`req-groupchat-turn-${f.claim.dispatchTurnId}`)).toBeNull();
  }finally{unlock.resolve();await lock;await operation.catch(()=>{});appendSpy.mockRestore();get.mockRestore();runner.mockRestore();}
});
it.each(['new-user','Stop','session-loading'])('SPEC P2 last existing readRun await refuses stale %s before queue push',async change=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus');const rawRead=store.readRun;let afterHook=false,reads=0,injected=false;
  bus._setBeforeQueueDispatchForTest(async()=>{afterHook=true;});
  const read=vi.spyOn(store,'readRun').mockImplementation(async(...args:any[])=>{const value=await rawRead(...args);if(afterHook&&!injected&&++reads===3){injected=true;
    if(change==='new-user')await append({id:'spec-last-await-new-user',from:'user',to:['commander'],text:'new user at final await'});
    if(change==='Stop')await store.stopRun(uid,cid,run.run_id);
    if(change==='session-loading')await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});
  }return value;});
  const runner=vi.spyOn(await import('../../../../src/main/model/core-agent/runner'),'buildRunner');
  try{await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).rejects.toThrow();expect(injected).toBe(true);expect(runner).not.toHaveBeenCalled();
    expect(await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestId(uid,`req-groupchat-turn-${f.claim.dispatchTurnId}`)).toBeNull();
  }finally{read.mockRestore();runner.mockRestore();bus._setBeforeQueueDispatchForTest(null);}
});
it('SPEC P2 primary dependency availability read seals actual installed status inputs',async()=>{
  const paths=await import('../../../../src/main/paths'),{createReadInputProof}=await import('../../../../src/main/util/read-input-proof');
  const dir=paths.userMarketplaceSkillDir(uid,`spec-dep-${serial}`);fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: Spec_Dependency\ndescription: isolated dependency\n---\nFixture');
  const marker=path.join(dir,'_install.json');fs.writeFileSync(marker,JSON.stringify({version:'1.0.0',status:'published'}));
  const proof=createReadInputProof(),dependency=await import('../../../../src/main/features/agent_dependency_state');
  expect((dependency.readAgentDependencyState as any)(uid,'owner',[`spec-dep-${serial}`],'',undefined,proof).status).toBe('ready');
  fs.writeFileSync(marker,JSON.stringify({version:'1.0.0',status:'disabled'}));
  expect(dependency.readAgentDependencyState(uid,'owner',[`spec-dep-${serial}`]).status).toBe('deps_blocked');
  expect(()=>proof.assertCurrent()).toThrow(/changed/);
});

it.each(['capture','prepare','complete'])('CACHE P2 warmed native catalog cannot authorize %s after in-place external runtime change',async api=>{
  const f=await readyCurrent(),agents=await import('../../../../src/main/features/agents'),paths=await import('../../../../src/main/paths');
  if(api==='complete'){
    const sdk=await sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults});sdk.addAssistantMessage([{type:'text',text:'original final for cache proof'}]);sdk.completeActiveTurn('original final for cache proof');sessions._evictAll();
    await append({id:'cache-original-final',from:'commander',to:['user'],text:'original final for cache proof',run_id:run.run_id,turn_id:context.uiTurnId,turn_end:true});
    await bridge.finishTask({userId:uid,taskId:parent.taskId,status:'completed',messageId:'cache-original-final'});
  }
  const warm=await agents.listAgentsForUser(uid);expect(warm.find(a=>a.agent_id==='owner')?.runtime?.kind).not.toBe('p3394-gateway');
  const file=path.join(paths.agentDir(uid,'owner'),'agent.json'),original=fs.readFileSync(file,'utf8');
  const catalog=paths.userAgentCatalogCacheFile(uid),catalogBefore=fs.existsSync(catalog)?fs.readFileSync(catalog,'utf8'):undefined;
  const dirs=[paths.userAgentsDir(uid),paths.agentDir(uid,'owner')],mtimes=dirs.map(p=>fs.statSync(p).mtimeMs);
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(original),runtime:{kind:'p3394-gateway',cli:'codex'}}));
  expect(dirs.map(p=>fs.statSync(p).mtimeMs)).toEqual(mtimes);
  try{
    expect((await agents.listAgentsForUser(uid)).find(a=>a.agent_id==='owner')?.runtime?.kind).not.toBe('p3394-gateway');
    // The fresh ordinary dispatch policy legitimately admits an external
    // regular Agent. It cannot establish eligibility as the native primary.
    expect((await agents.getAgentForChatDispatch(uid,'owner'))?.runtime?.kind).toBe('p3394-gateway');
    const operation=api==='capture'?(await import('../../../../src/main/features/personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,cid,run,['owner']):api==='prepare'?receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation):receipts.settleRunContinuation(uid,cid,run.run_id,f.claim.id,parent.taskId,'cache-original-final');
    await expect(operation).rejects.toThrow();
    expect((await agents.listAgentsForUser(uid)).find(a=>a.agent_id==='owner')?.runtime?.kind).not.toBe('p3394-gateway');
    if(catalogBefore!==undefined)expect(fs.readFileSync(catalog,'utf8')).toBe(catalogBefore);
  }finally{fs.writeFileSync(file,original);}
});
it('CACHE P2 proof catalog stays read-only for unrelated legacy CLI and leaves normal cache untouched',async()=>{
  const agents=await import('../../../../src/main/features/agents'),paths=await import('../../../../src/main/paths'),{createReadInputProof}=await import('../../../../src/main/util/read-input-proof');
  await agents.listAgentsForUser(uid);
  const fixtureDir=paths.agentDir(uid,`cache-legacy-${serial}`),file=path.join(fixtureDir,'agent.json');fs.mkdirSync(fixtureDir,{recursive:true});
  const raw=JSON.stringify({agent_id:`cache-legacy-${serial}`,name:'Unrelated_Legacy',workflow:'fixture',runtime:{kind:'cli',cli:'codex'},created_at:'t',updated_at:'t'});fs.writeFileSync(file,raw);
  const cache=paths.userAgentCatalogCacheFile(uid),cacheBefore=fs.existsSync(cache)?fs.readFileSync(cache,'utf8'):undefined;
  try{
    const proof=createReadInputProof(),rows=await agents.listAgentsForUser(uid,proof);
    expect(rows.find(a=>a.agent_id==='owner')?.runtime?.kind).not.toBe('p3394-gateway');
    expect(rows.find(a=>a.agent_id===`cache-legacy-${serial}`)?.runtime?.kind).toBe('p3394-gateway');
    expect(fs.readFileSync(file,'utf8')).toBe(raw);expect(fs.existsSync(file+'.pre-gateway.bak')).toBe(false);
    if(cacheBefore!==undefined)expect(fs.readFileSync(cache,'utf8')).toBe(cacheBefore);
    proof.assertCurrent();
  }finally{fs.rmSync(fixtureDir,{recursive:true,force:true});}
});
it('CACHE P2 fresh native owner and current allowed target remain eligible under proof',async()=>{
  const f=await readyCurrent(),agents=await import('../../../../src/main/features/agents'),{createReadInputProof}=await import('../../../../src/main/util/read-input-proof');
  await agents.listAgentsForUser(uid);
  const proof=createReadInputProof(),rows=await agents.listAgentsForUser(uid,proof);proof.assertCurrent();
  expect(rows.find(a=>a.agent_id==='owner')?.source).toBe('custom');expect(rows.find(a=>a.agent_id==='owner')?.enabled).toBe(true);
  expect(rows.find(a=>a.agent_id==='owner')?.runtime?.kind).not.toBe('p3394-gateway');
  (await (await import('../../../../src/main/features/personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,cid,run,['owner']))();
  expect((await receipts.prepareRunContinuation(uid,cid,run.run_id,f.children[1].owner.parentInvocation)).claim.id).toBe(f.claim.id);
});
it('CACHE P2 disabled-skill name lookup uses fresh observed metadata rather than a warmed loader',async()=>{
  const paths=await import('../../../../src/main/paths'),agents=await import('../../../../src/main/features/agents'),registry=await import('../../../../src/main/model/core-agent/skill-registry'),enabled=await import('../../../../src/main/features/component_enabled');
  const skillId=`cache-skill-${serial}`,dir=path.join(paths.userSkillsDir(uid),skillId),skill=path.join(dir,'SKILL.md'),file=path.join(paths.agentDir(uid,'owner'),'agent.json');
  const original=fs.readFileSync(file,'utf8');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(skill,'---\nname: Old_Cached_Name\ndescription: fixture\n---\nBody');
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(original),skill_list:['New_Current_Name']}));
  expect((await registry.listSkillSpecsForAgentMetadata(uid)).find(s=>s.id===skillId)?.name).toBe('Old_Cached_Name');
  const mtime=fs.statSync(paths.userSkillsDir(uid)).mtimeMs;enabled.setSkillEnabled(uid,skillId,false);fs.writeFileSync(skill,'---\nname: New_Current_Name\ndescription: fixture\n---\nBody');
  expect(fs.statSync(paths.userSkillsDir(uid)).mtimeMs).toBe(mtime);
  try{
    expect((await registry.listSkillSpecsForAgentMetadata(uid)).find(s=>s.id===skillId)?.name).toBe('Old_Cached_Name');
    await expect((await import('../../../../src/main/features/personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,cid,run,['owner'])).rejects.toThrow();
    expect((await registry.listSkillSpecsForAgentMetadata(uid)).find(s=>s.id===skillId)?.name).toBe('Old_Cached_Name');
  }finally{enabled.setSkillEnabled(uid,skillId,true);fs.writeFileSync(file,original);fs.rmSync(dir,{recursive:true,force:true});}
});

it.each([true,false])('ROOT P2 registered missing package root materializes=%s preserves exact captured availability fence',async materializes=>{
  const paths=await import('../../../../src/main/paths'),enabled=await import('../../../../src/main/features/component_enabled'),packages=await import('../../../../src/main/features/packages');
  const access=await import('../../../../src/main/features/personal_bot_collaboration');
  const packageName=`root-package-${serial}`,skillId=`root-disabled-${serial}`,packageDir=paths.userPackageDir(uid,packageName),candidate=path.join(packageDir,'skills');
  const registry=paths.userPackagesRegistryFile(uid),owner=path.join(paths.agentDir(uid,'owner'),'agent.json');
  const originalOwner=fs.readFileSync(owner),originalRegistry=fs.existsSync(registry)?fs.readFileSync(registry):undefined;
  fs.mkdirSync(packageDir,{recursive:true});
  fs.writeFileSync(registry,JSON.stringify({version:1,packages:[{name:packageName,kind:'skill',enabled:true,skill_roots:['skills'],bin_entries:[]}]}));
  fs.writeFileSync(owner,JSON.stringify({...JSON.parse(originalOwner.toString()),skill_list:['Root_Availability_Name']}));
  enabled.setSkillEnabled(uid,skillId,false);
  try{
    expect(fs.existsSync(candidate)).toBe(false);expect(packages.enabledPackageSkillRoots(uid)).toEqual([]);
    // Real binding/Agent availability succeeds while the enabled registered
    // package has no metadata. Its semantic dependency may change later.
    const fence=await access.capturePersonalBotCollaborationAccess(uid,cid,run,['owner']);expect(()=>fence()).not.toThrow();
    const registryBytes=fs.readFileSync(registry),parentMtime=fs.statSync(paths.userPackagesDir(uid)).mtimeMs;
    if(materializes){
      const skillDir=path.join(candidate,skillId);fs.mkdirSync(skillDir,{recursive:true});
      fs.writeFileSync(path.join(skillDir,'SKILL.md'),'---\nname: Root_Availability_Name\ndescription: fixture\n---\nBody');
      expect(fs.readFileSync(registry)).toEqual(registryBytes);expect(fs.statSync(paths.userPackagesDir(uid)).mtimeMs).toBe(parentMtime);
      expect(packages.enabledPackageSkillRoots(uid)).toEqual([candidate]);
      // A fresh real semantic check now resolves the name to a disabled skill;
      // the already captured synchronous final fence must also lose authority.
      await expect(access.capturePersonalBotCollaborationAccess(uid,cid,run,['owner'])).rejects.toThrow();
      expect(()=>fence()).toThrow(/changed/);
    }else{
      expect(fs.existsSync(candidate)).toBe(false);expect(packages.enabledPackageSkillRoots(uid)).toEqual([]);
      expect(()=>fence()).not.toThrow();
      (await access.capturePersonalBotCollaborationAccess(uid,cid,run,['owner']))();
    }
  }finally{
    enabled.setSkillEnabled(uid,skillId,true);fs.writeFileSync(owner,originalOwner);
    if(originalRegistry===undefined)fs.rmSync(registry,{force:true});else fs.writeFileSync(registry,originalRegistry);
    fs.rmSync(packageDir,{recursive:true,force:true});
  }
});

it.each(['Stop','space','generation'])('PRELOAD P2 actual Main auth await %s refuses before strict constructor/reconciliation',async change=>{
  const f=await readyCurrent(),bus=await import('../../../../src/main/features/group_chat/bus'),auth=await import('../../../../src/main/features/auth');
  const spaces=await import('../../../../src/main/features/spaces');let spaceId:string|undefined;
  if(change==='space'){
    const created=await spaces.createSpace(uid,{name:`Preload rights ${serial}`,type:'complex_project',extra_agents:['owner','child']});expect(created.ok).toBe(true);spaceId=created.space.space_id;
    await (await import('../../../../src/main/features/chats')).updateConversation(uid,cid,{space_id:spaceId});
  }
  const file=sessions.resolveSessionPath(uid,context.sessionId),bytes=()=>[file,file+'.context.json'].map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null),before=bytes();
  const {PersistentSession}=await import('../../../../src/core-agent/src/agent/persistent-session');const load=vi.spyOn(PersistentSession.prototype,'loadFromDisk');
  const entered=deferred(),release=deferred(),choice=[{entryId:'fixture',profileId:'fixture',provider:'openai',model:'gpt-4o',apiKey:'synthetic-not-a-key'}];let insideBuild=false,paused=false;
  vi.mocked(auth.pickChatEntryGroupForUser).mockImplementation(async()=>{if(insideBuild&&!paused){paused=true;entered.resolve();await release.promise;}return choice as any;});
  const module=await import('../../../../src/main/model/core-agent/runner'),original=module.buildRunner;let providers=0;
  const build=vi.spyOn(module,'buildRunner').mockImplementation(async(options:any)=>{
    expect(options.retainedToolResults).toEqual(f.retainedToolResults);insideBuild=true;
    const built=await original(options);vi.spyOn(built.runner.getProviders(),'get').mockImplementation(()=>({id:built.providerId,name:'forbidden-preload-provider',validateAuth:async()=>true,async *stream(){providers++;yield{type:'message_end',model:built.modelId,usage:{},stopReason:'end_turn',content:[{type:'text',text:'unexpected'}]};}} as any));return built;
  });
  try{
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,f.claim.id)).toBe('admitted');await entered.promise;
    expect(load).not.toHaveBeenCalled();expect(bytes()).toEqual(before);
    if(change==='Stop')await store.stopRun(uid,cid,run.run_id);
    else if(change==='generation')sessions._evictAll();
    else{expect((await spaces.removeSpaceResource(uid,spaceId!,'agent','owner')).ok).toBe(true);expect((await spaces.resolveSpaceScope(uid,spaceId!))?.agents).toEqual(['child']);}
    if(change!=='generation')await expect(receipts.captureRunContinuationAdmission(uid,cid,run.run_id,f.claim,f.retainedToolResults)).rejects.toThrow();
    release.resolve();await vi.waitFor(()=>expect(bus.isQuiescent(uid,cid)).toBe(true),{timeout:5000});
    expect(load).not.toHaveBeenCalled();expect(bytes()).toEqual(before);expect(sessions._cacheSize()).toBe(0);expect(providers).toBe(0);
  }finally{release.resolve();vi.mocked(auth.pickChatEntryGroupForUser).mockResolvedValue(choice as any);build.mockRestore();load.mockRestore();}
});
it('PRELOAD P2 actual getCtor await refreshes HOST permission before constructor',async()=>{
  const f=await readyCurrent(),agents=await import('../../../../src/main/features/agents');
  const file=sessions.resolveSessionPath(uid,context.sessionId),bytes=()=>[file,file+'.context.json'].map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null),before=bytes();
  const {PersistentSession}=await import('../../../../src/core-agent/src/agent/persistent-session');const load=vi.spyOn(PersistentSession.prototype,'loadFromDisk');let calls=0;
  const pending=sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults,authorizeInitialLoad:async()=>{calls++;return receipts.captureRunContinuationAdmission(uid,cid,run.run_id,f.claim,f.retainedToolResults);}});void pending.catch(()=>{});
  expect(calls).toBe(0); // getSession is paused at its actual getCtor await.
  agents.setAgentEnabledForUser(uid,'owner',false);
  try{await expect(pending).rejects.toThrow();expect(calls).toBe(1);expect(load).not.toHaveBeenCalled();expect(bytes()).toEqual(before);expect(sessions._cacheSize()).toBe(0);}
  finally{agents.setAgentEnabledForUser(uid,'owner',true);load.mockRestore();}
});
it('PRELOAD P2 final synchronous HOST fence covers its own await and keeps foreign loading refusal',async()=>{
  const f=await readyCurrent(),entered=deferred(),release=deferred();
  const file=sessions.resolveSessionPath(uid,context.sessionId),bytes=()=>[file,file+'.context.json'].map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null),before=bytes();
  const {PersistentSession}=await import('../../../../src/core-agent/src/agent/persistent-session');const load=vi.spyOn(PersistentSession.prototype,'loadFromDisk');
  const pending=sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults,authorizeInitialLoad:async()=>{const fence=await receipts.captureRunContinuationAdmission(uid,cid,run.run_id,f.claim,f.retainedToolResults);entered.resolve();await release.promise;return fence;}});void pending.catch(()=>{});
  try{
    await Promise.race([entered.promise,pending.then(()=>{throw new Error('constructed before HOST proof completed');})]);
    await expect(sessions.getSession(context.sessionId,{userId:uid,retainedToolResults:f.retainedToolResults})).rejects.toThrow(/cached|loading/);
    expect(load).not.toHaveBeenCalled();await store.stopRun(uid,cid,run.run_id);release.resolve();
    await expect(pending).rejects.toThrow(/changed/);expect(load).not.toHaveBeenCalled();expect(bytes()).toEqual(before);expect(sessions._cacheSize()).toBe(0);
  }finally{release.resolve();await pending.catch(()=>{});load.mockRestore();}
});
