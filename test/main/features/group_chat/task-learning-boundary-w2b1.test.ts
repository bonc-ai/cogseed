/** W2b1: real IPC/send/claim/Run/native stores; only transport/model responses are inert. */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import {syncBuiltinESMExports} from 'node:module';
import {trustedIpcSender} from '../../../helpers/trusted-ipc-sender';
import {captureSummaryModelResponse} from '../../../helpers/capture-summary-model';
import {seedKstarFormation, UID} from '../../../helpers/kstar-formation-fixture';
const state = vi.hoisted(() => ({invoke:null as any, controllers:[] as any[], requests:[] as any[], prompts:[] as string[], runnerInputs:[] as any[], observations:{} as Record<string,any>, forbidden:[] as string[], modelDispatches:0, scans:0, modelHook:null as null|(()=>Promise<void>), scanHook:null as null|(()=>Promise<void>)}));
vi.mock('electron', () => ({ipcMain:{handle:(name:string, fn:any)=>{if(name==='cogseed.invoke')state.invoke=fn;}, on:vi.fn()},
 shell:{openExternal:vi.fn(),showItemInFolder:vi.fn()},BrowserWindow:{getFocusedWindow:()=>null,getAllWindows:()=>[]},
 dialog:{showOpenDialog:async()=>({canceled:true,filePaths:[]})},app:{getPath:()=>os.tmpdir(),isPackaged:false}}));
vi.mock('../../../../src/main/logger',()=>({createLogger:()=>({debug(){},info(){},warn(){},error(){}}),logFromRenderer(){}}));
vi.mock('../../../../src/main/ipc/local_agents',()=>({invokeHandlers:{}}));
vi.mock('../../../../src/main/model/client',()=>({async *streamChatWithModel(opts:any){state.requests.push({capabilities:(opts?.extraTools||[]).map((t:any)=>t.name)});const msg=String(opts?.message||'');const text=msg.includes('DENY_SOURCE_SENTINEL')&&!msg.includes('Always keep one verified rollback plan')?'DENY_SOURCE_SENTINEL assistant result':'Clean rollback plan assistant result';yield {type:'final',text};yield {type:'done'};},async chatWithModel(){throw new Error('W2b1 forbids title model');},abortActiveSessionsForConversation:()=>0,hasActiveSession:()=>false}));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process',async original=>{
 const actual=await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
 const blocked={async *run(){state.forbidden.push('worker');throw new Error('W2b1 worker tripwire');},async shutdown(){}};
 return {...actual,createRuntimeWorkerService:()=>blocked,defaultRuntimeWorkerService:blocked};
});
vi.mock('../../../../src/main/features/auth', async original => ({...await original<any>(),
 listEntriesForUser:async()=>({entries:[{provider:'fixture',model:'inert',modelAvailable:true}]}),
 hasConfiguredModelForUser:()=>({configured:true}),hasConfiguredModel:()=>({configured:true}),
 getConfiguredModelOAuthExpiredMessageForUser:()=>null,getConfiguredModelOAuthExpiredMessage:()=>null}));
vi.mock('../../../../src/main/features/security/sentry-adapter',()=>({scanSkillDir:async()=>{state.scans++;const hook=state.scanHook;state.scanHook=null;await hook?.();return {outcome:'pass'};},scanVerdictBlocksInstall:(v:string)=>!['pass','restricted'].includes(v)}));
vi.mock('../../../../src/main/model/core-agent/runner',()=>({buildRunner:async(opts:any)=>({runner:{run:async(input:any)=>{
 await opts.onModelDispatch?.();state.modelDispatches++;
 state.prompts.push(input.message);
 const sessionId=String(opts.sessionId||'');
 const kind=/^memory-summary-recall-/.test(sessionId)?'capture_summary':/^memory-value-recall-/.test(sessionId)?'capture_value':/^memory-extract-(?:recall|repair)-/.test(sessionId)?'capture_formation':/^conv-title-/.test(sessionId)?'execution_title':'other';
 state.runnerInputs.push({sessionId,kind,message:input.message});
 if(opts.sessionId.startsWith('asset-statement-rewrite-')){const hook=state.modelHook;state.modelHook=null;await hook?.();return {text:JSON.stringify({statement:'Always verify source before release.'}),meta:{}};}
 try { const body=JSON.parse(input.message); if(['chunk','merge'].includes(body.stage))return captureSummaryModelResponse(input); } catch {}
 return {text:JSON.stringify({eligible:false,reason:'Fixed fixture has no new reusable finding.',evidence:[]}),meta:{}};
}}})}));
const AGENT='w2b1-assistant'; let root:string, previous:string|undefined;const cids:string[]=[];
beforeEach(async()=>{
 vi.resetModules();state.controllers=[];state.requests=[];state.prompts=[];state.runnerInputs=[];state.observations={};state.forbidden=[];state.modelDispatches=0;state.scans=0;state.modelHook=null;state.scanHook=null;
 root=fs.mkdtempSync(path.join(os.tmpdir(),'w2b1-'));previous=process.env.COGSEED_WORKSPACE_ROOT;process.env.COGSEED_WORKSPACE_ROOT=root;
 const block=(name:string)=>(()=>{state.forbidden.push(name);throw new Error('W2b1 forbidden '+name);}) as any;
 vi.spyOn(childProcess,'spawn').mockImplementation(block('spawn'));vi.spyOn(childProcess,'execFile').mockImplementation(block('execFile'));
 vi.spyOn(http,'request').mockImplementation(block('http'));vi.spyOn(https,'request').mockImplementation(block('https'));vi.spyOn(globalThis,'fetch').mockImplementation(block('fetch'));syncBuiltinESMExports();
 vi.doMock('../../../../src/main/features/cogseed_backend/runtime-controller',async original=>{
  const actual=await original<typeof import('../../../../src/main/features/cogseed_backend/runtime-controller')>();
  const runtime:import('../../../../src/main/features/cogseed_runtime').CogSeedAgentRuntimeFacade={async *run(_uid,input){
   if(!input.request_id||!input.runtime_session_id)throw new Error('real controller identity required');state.requests.push(input);
   yield {type:'result',request_id:input.request_id,runtime_session_id:input.runtime_session_id,status:'completed',text:'DENY_SOURCE_SENTINEL assistant result'};
  },async shutdown(){}};
  const controller=actual.createCogSeedRuntimeController({runtime,runtimeHealthWatchdog:false});state.controllers.push(controller);
  return {...actual,cogseedRuntimeController:controller};
 });
 (await import('../../../../src/main/features/users')).activateUser(UID);
 const p=await import('../../../../src/main/paths');fs.mkdirSync(p.agentDir(UID,AGENT),{recursive:true});
 fs.writeFileSync(p.agentDefinitionFile(UID,AGENT),JSON.stringify({agent_id:AGENT,name:'W2b1 assistant',workflow:'Return a bounded synthetic result.',created_at:'t',updated_at:'t'}));
 (await import('../../../../src/main/ipc/index')).register();
});
afterEach(async()=>{
 await Promise.allSettled(state.controllers.map(c=>c.shutdown()));
 const bus=await import('../../../../src/main/features/group_chat/bus');for(const cid of cids.splice(0))await bus.dropConv(UID,cid);
 (await import('../../../../src/main/util/boot_init'))._resetForTests();
 if(process.env.COGSEED_W2B1_EVIDENCE){const dest=path.join(process.env.COGSEED_W2B1_EVIDENCE,'observations',String(expect.getState().currentTestName).replace(/[^a-z0-9]+/gi,'-').slice(-150));fs.mkdirSync(dest,{recursive:true});fs.writeFileSync(path.join(dest,'journey.json'),JSON.stringify({requests:state.requests,prompts:state.prompts,runnerInputs:state.runnerInputs,observations:state.observations,forbidden:state.forbidden},null,2));fs.cpSync(path.join(root,UID),path.join(dest,'user'),{recursive:true});}
 vi.doUnmock('../../../../src/main/features/cogseed_backend/runtime-controller');vi.restoreAllMocks();syncBuiltinESMExports();
 if(previous===undefined)delete process.env.COGSEED_WORKSPACE_ROOT;else process.env.COGSEED_WORKSPACE_ROOT=previous;fs.rmSync(root,{recursive:true,force:true});
});
async function idle(cid:string){const bus=await import('../../../../src/main/features/group_chat/bus');const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');const end=Date.now()+10000;do{
 if(bus.isQuiescent(UID,cid)&&!(await tasks.listCogSeedTasks(UID)).some(t=>t.conversationId===cid&&['created','queued','running'].includes(t.status)))return;
 await new Promise(r=>setTimeout(r,10));}while(Date.now()<end);throw new Error('W2b1 native lifecycle failed to settle');}
const call=(channel:string,payload:any)=>state.invoke({sender:trustedIpcSender()},{channel,payload});
async function sendDenied(options:{text?:string;requestId?:string;choice?:boolean}={}){const personal=await import('../../../../src/main/features/personal_bot');const opened=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});const cid=opened.conversation_id;cids.push(cid);
 const receipt=await call('groupChat.send',{cid,content:options.text||'DENY_SOURCE_SENTINEL: always verify a rollback plan before every schema migration.',submit_request_id:options.requestId||'w2b1-denied',exclude_from_learning:options.choice!==false});
 expect(receipt.ok,JSON.stringify(receipt)).toBe(true);await idle(cid);return {cid,receipt};}
describe('W2b1 no-tracking boundary',()=>{
 it('persists the genuine native deny, excludes discovery/context and refuses candidate/skill learning while processing stays enabled',async()=>{
  const settings=await import('../../../../src/main/features/recall/capture-settings');await settings.updateRecallCaptureSettings(UID,{enabled:true,executionPolicy:'nightly',kstarDraftsEnabled:true});
  const f=await seedKstarFormation({formalGroupSource:true});
  const {cid,receipt}=await sendDenied();
  const chats=await import('../../../../src/main/features/chats');const rows=await chats.getMessages(UID,cid);
  const source=await import('../../../../src/main/features/recall/source-locator');const controls=await import('../../../../src/main/features/recall/source-control');
  const rootMessage=rows.find((m:any)=>m.id===receipt.msg.id)!;const ref=source.cognitionMessageSourceRef(cid,rootMessage);
  const rootControl=await controls.readCognitionSourceControl(UID,ref);
  // Baseline RED must reach this semantic assertion, not fail to import a new module.
  expect(rootControl?.task_scope_deny,'real IPC choice must persist the immutable root deny').toEqual({version:1,conversationId:cid,ownerRunId:rootMessage.run_id,submitRequestId:'w2b1-denied',rootMessageId:rootMessage.id});
  const facade=await import('../../../../src/main/features/group_chat');const claim=await facade._readSubmitClaimStrict(UID,cid,'w2b1-denied');
  expect(claim?.state).toBe('accepted');expect(claim?.message_id).toBe(rootMessage.id);expect(claim?.task_learning_deny).toBe(true);
  const run=await(await import('../../../../src/main/features/group_chat/run_store')).readRun(UID,cid,claim!.run_id);
  expect(run?.input_snapshot.task_learning_deny_refs).toEqual(claim?.task_learning_deny_refs);
  expect(run?.actors.find(a=>a.agent_id===AGENT)?.terminal).toBe('done');
  expect(state.requests).toHaveLength(1);expect(state.requests[0].capabilities||[]).not.toContain('kstar_task');expect(state.forbidden).toEqual([]);
  const output=rows.find((m:any)=>m.from===AGENT&&!m.dispatch&&m.text.includes('assistant result'))!;expect(output).toBeTruthy();expect(output.task_learning_deny_refs).toEqual(claim?.task_learning_deny_refs);
  expect(await controls.isCognitionSourceEnabled(UID,ref)).toBe(true);await controls.pauseCognitionSource(UID,ref);await controls.resumeCognitionSource(UID,ref);expect((await controls.readCognitionSourceControl(UID,ref))?.task_scope_deny).toEqual(rootControl!.task_scope_deny);
  const boundary=await import('../../../../src/main/features/recall/task-learning-boundary');
  expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[source.cognitionMessageSourceRef(cid,output)]})).state).toBe('deny');
  expect((await boundary.resolveTaskLearningBoundary('w2b1-other',{sourceRefs:[],denyRefs:claim!.task_learning_deny_refs})).state).toBe('hold');
  expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[]})).state).toBe('inherit');
  const candidates=await import('../../../../src/main/features/recall/candidate-service');
  await expect(candidates.saveRecallCandidate(UID,{judgment:'Learn this denied finding.',value:'Reuse it.',suggestedType:'rule',suggestedScope:'general',sourceRefs:[ref],evidenceRefs:[ref]})).rejects.toMatchObject({message:'task_scope_deny'});
  // Parallel valid source/provenance reaches the real candidate and scoped package skill writer.
  const reviews=await import('../../../../src/main/features/kstar/review-service');
  await reviews.saveKstarReviewRecord(UID,{...f.review,expectedResult:f.requirement.goalText});
  const provenance=await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const p=await provenance.captureKstarFormationSource(UID,{cardId:f.card.id,episodeId:f.episode.id,reviewId:f.review.id,target:'skill',expectedAttempt:1,expectedFingerprint:f.card.fingerprint});
  const clean=await candidates.saveRecallCandidate(UID,{rawStatement:true,proposalTarget:'skill',judgment:'Before delivering a report, check claims and include verification.',value:'Avoid omissions in later reports.',summary:'Verification method',contentCategory:'method',suggestedType:'skill_method',suggestedScope:'general',suggestedAction:'create',risk:'low',sourceRefs:p.sourceRefs,evidenceRefs:p.sourceRefs,kstarProvenance:p.provenance,captureKey:provenance.kstarFormationCaptureKey(p.provenance),scopePolicy:p.scopePolicy});
  const writer=await import('../../../../src/main/features/cognition/skill-formation');
  const historical={...clean,id:'rc-w2b1-denied-history',sourceRefs:[ref],evidenceRefs:[source.cognitionMessageSourceRef(cid,output)]};
  await(await import('../../../../src/main/features/recall/store')).writeRecallJsonRecord(UID,'candidates',historical.id,historical);
  await expect(writer.writeSkillFromCandidate(UID,historical,{actor:'user'})).rejects.toMatchObject({message:'task_scope_deny'});
  await expect(writer.writeSkillFromCandidate(UID,clean,{actor:'user'})).rejects.toMatchObject({message:'SKILL scope is not enforced by runtime; publication refused'});
  const staged=await writer.stageSkillCandidatePackage(UID,clean.id);expect(staged.status).toBe('staged');
  const evoService=await import('../../../../src/main/features/skill_evolution/service');const ack={acknowledgedAt:new Date().toISOString()};
  expect(await evoService.confirmSkillEvolution(UID,staged.skillId,staged.proposalId,{userId:UID},{rendererAcknowledgement:ack})).toMatchObject({confirmed:true});
  const allowed=await evoService.promoteConfirmedSkillEvolution(UID,staged.skillId,staged.proposalId,ack,{evalModel:async()=>JSON.stringify({passed:true})});expect(allowed.promoted).toBe(true);expect(allowed.version).toBeTruthy();
  // A later independent same-CID source is eligible; the denied prefix cannot leak as context.
  const cleanLater=await call('groupChat.send',{cid,content:'Always keep one verified rollback plan before a database migration.',submit_request_id:'w2b1-clean-later'});expect(cleanLater.ok,JSON.stringify(cleanLater)).toBe(true);await idle(cid);
  const runs=await import('../../../../src/main/features/group_chat/run_store');await vi.waitFor(async()=>{expect((await runs.readRun(UID,cid,cleanLater.msg.run_id))?.status).toBe('completed');},{timeout:5000,interval:10});
  const capture=await import('../../../../src/main/features/recall/capture-service');const now=new Date(),start=new Date(now.getFullYear(),now.getMonth(),now.getDate()),end=new Date(start);end.setDate(end.getDate()+1);
  await capture.runNightlyCaptureSweep(UID,`manual-${now.toISOString()}`,await settings.readRecallCaptureSettings(UID),undefined,{manual:true,skipInspection:true,reviewDay:{key:start.toISOString().slice(0,10),start,end}});
  const captureDir=path.dirname((await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID,'captures','placeholder'));const captureFiles=fs.readdirSync(captureDir).filter(n=>n.endsWith('.json'));expect(captureFiles.length).toBeGreaterThan(0);for(const file of captureFiles){const record=await capture.readRecallCapture(UID,file.slice(0,-5));expect(record.messageIds).not.toContain(rootMessage.id);expect(record.contextMessageIds||[]).not.toContain(output.id);}
  const captureInputs=state.runnerInputs.filter(row=>row.kind.startsWith('capture_'));
  expect(captureInputs.length,'positive eligible capture must reach its model').toBeGreaterThan(0);
  expect(captureInputs.some(row=>row.kind==='capture_summary')).toBe(true);
  expect(captureInputs.some(row=>row.kind==='capture_value')).toBe(true);
  for(const row of captureInputs)expect(row.message,'complete capture input: '+row.sessionId).not.toContain('DENY_SOURCE_SENTINEL');
  expect(state.modelDispatches).toBeGreaterThan(0);
  expect(await settings.readRecallCaptureSettings(UID)).toMatchObject({enabled:true,executionPolicy:'nightly',kstarDraftsEnabled:true});
 });
});

async function admittedDeny(options:Parameters<typeof sendDenied>[0]={}){
 const f=await sendDenied(options);const messages=await(await import('../../../../src/main/features/chats')).getMessages(UID,f.cid);
 const rootMessage=messages.find(m=>m.id===f.receipt.msg.id)!;const ref=(await import('../../../../src/main/features/recall/source-locator')).cognitionMessageSourceRef(f.cid,rootMessage);
 const control=await(await import('../../../../src/main/features/recall/source-control')).readCognitionSourceControl(UID,ref);
 expect(control?.task_scope_deny,'a genuine admitted task deny is required for this case').toBeTruthy();
 const claim=await(await import('../../../../src/main/features/group_chat'))._readSubmitClaimStrict(UID,f.cid,options?.requestId||'w2b1-denied');return {...f,rootMessage,ref,control:control!,claim:claim!};
}
describe('W2b1 no-tracking boundary adverse cases',()=>{
 it('refuses execution if the authoritative deny rename has an uncertain failure',async()=>{
  const personal=await import('../../../../src/main/features/personal_bot');const {conversation_id:cid}=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});cids.push(cid);
  const requestId='w2b1-write-fault',content='DENY_SOURCE_SENTINEL: verify rollback before release.';
  const fingerprint=await import('../../../../src/main/features/cogseed_backend/request-fingerprint');
  const messageId='msg_'+fingerprint.cogSeedRequestFingerprint('submit_message',{uid:UID,cid,request_id:requestId}).slice(0,24);
  const locator=await import('../../../../src/main/features/recall/source-locator'),controls=await import('../../../../src/main/features/recall/source-control');
  const expected=(await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID,'source-controls',controls.cognitionSourceControlId(locator.cognitionMessageSourceRef(cid,{id:messageId,text:content})));
  const rename=fs.promises.rename.bind(fs.promises),hits:string[]=[];
  const fault=vi.spyOn(fs.promises,'rename').mockImplementation(async(a,b)=>{if(String(b)===expected){hits.push(String(b));throw Object.assign(new Error('fixture deny persistence uncertain'),{code:'EIO'});}return rename(a,b);});
  syncBuiltinESMExports();let result:any;
  try{result=await call('groupChat.send',{cid,content,exclude_from_learning:true,submit_request_id:requestId});}
  finally{fault.mockRestore();syncBuiltinESMExports();state.observations.renameFault={expected,hits,result};}
  expect(hits.length,'fault must hit the exact source-control storage rename before interpreting execution').toBeGreaterThan(0);
  expect(state.requests,'deny-write uncertainty must not reach Runtime').toHaveLength(0);expect(result.ok).toBe(false);
  const claim=await(await import('../../../../src/main/features/group_chat'))._readSubmitClaimStrict(UID,cid,'w2b1-write-fault');expect(claim?.state).toBe('preparing');
 });
 it('repairs a crash after preparing/deny using the same Run and returns accepted replays without a second execution',async()=>{
  const facade=await import('../../../../src/main/features/group_chat');facade._setSubmitPersistenceHooksForTest({beforeRunWrite:()=>{throw new Error('fixture crash before Run');}});
  const personal=await import('../../../../src/main/features/personal_bot');const {conversation_id:cid}=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});cids.push(cid);
  const payload={cid,content:'DENY_SOURCE_SENTINEL: verify before release.',exclude_from_learning:true,submit_request_id:'w2b1-prepare-crash'};
  try{expect((await call('groupChat.send',payload)).ok).toBe(false);}finally{facade._setSubmitPersistenceHooksForTest(null);}
  const original=await facade._readSubmitClaimStrict(UID,cid,payload.submit_request_id);expect(original?.task_learning_deny).toBe(true);expect(state.requests).toHaveLength(0);
  const control=await(await import('../../../../src/main/features/recall/source-control')).readCognitionSourceControl(UID,{kind:'conversation',id:(await import('../../../../src/main/features/recall/source-identity')).cognitionMessageSourceId(cid,original!.message_id)});expect(control?.task_scope_deny?.ownerRunId).toBe(original!.run_id);
  const repaired=await call('groupChat.send',payload);expect(repaired.ok).toBe(true);await idle(cid);expect(repaired.msg.id).toBe(original!.message_id);
  const replay=await call('groupChat.send',payload);expect(replay.msg.id).toBe(original!.message_id);expect(state.requests).toHaveLength(1);
  expect((await call('groupChat.send',{...payload,exclude_from_learning:false})).error).toMatch(/payload conflict/);expect(state.requests).toHaveLength(1);
 });
 it('repairs enqueue-before-receipt loss without dispatching another native task',async()=>{
  const facade=await import('../../../../src/main/features/group_chat');facade._setSubmitPersistenceHooksForTest({afterMessageAppend:()=>{throw Object.assign(new Error('fixture receipt lost'),{code:'TEST_CRASH_AFTER_MESSAGE_APPEND'});}});
  const personal=await import('../../../../src/main/features/personal_bot');const {conversation_id:cid}=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});cids.push(cid);
  const payload={cid,content:'DENY_SOURCE_SENTINEL: verify before release.',exclude_from_learning:true,submit_request_id:'w2b1-receipt-loss'};
  try{expect((await call('groupChat.send',payload)).ok).toBe(false);}finally{facade._setSubmitPersistenceHooksForTest(null);}
  await idle(cid);const first=await facade._readSubmitClaimStrict(UID,cid,payload.submit_request_id);expect(first?.task_learning_deny).toBe(true);
  const replay=await call('groupChat.send',payload);expect(replay.ok).toBe(true);await idle(cid);expect(replay.msg.id).toBe(first!.message_id);expect(state.requests).toHaveLength(1);
 });
 it('rejects lookalike and expired registration capabilities and holds only related missing/corrupt/control conflicts',async()=>{
  const f=await admittedDeny();const admission=await import('../../../../src/main/features/group_chat/task-learning-admission');const controls=await import('../../../../src/main/features/recall/source-control');
  await expect(controls.registerTaskScopeDeny(UID,f.ref,{...f.control.task_scope_deny} as any)).rejects.toThrow();
  // Capture an actual preparing-claim capability in its host callback, then let it expire.
  const facade=await import('../../../../src/main/features/group_chat');facade._setSubmitPersistenceHooksForTest({beforeRunWrite:()=>{throw new Error('fixture preparing hold');}});
  const personal=await import('../../../../src/main/features/personal_bot');const {conversation_id:cid}=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});cids.push(cid);
  const request='w2b1-expired-cap';try{await call('groupChat.send',{cid,content:'DENY_SOURCE_SENTINEL: only this source.',exclude_from_learning:true,submit_request_id:request});}finally{facade._setSubmitPersistenceHooksForTest(null);}
  const claim=(await facade._readSubmitClaimStrict(UID,cid,request))!;let expired:any;
  await admission.withPreparingTaskLearningAdmission(UID,{conversationId:cid,submitRequestId:request,payloadHash:claim.payload_hash,ownerRunId:claim.run_id,rootMessageId:claim.message_id},async cap=>{expired=cap;});
  const ref=(await import('../../../../src/main/features/recall/source-locator')).cognitionMessageSourceRef(cid,{id:claim.message_id,text:'DENY_SOURCE_SENTINEL: only this source.'});
  await expect(controls.registerTaskScopeDeny(UID,ref,expired)).rejects.toThrow();
  const boundary=await import('../../../../src/main/features/recall/task-learning-boundary');const paths=await import('../../../../src/main/features/recall/paths');
  const file=paths.recallJsonRecordPath(UID,'source-controls',controls.cognitionSourceControlId(f.ref));const bytes=await fsp.readFile(file);
  const check=async()=>{expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[f.ref],denyRefs:f.claim.task_learning_deny_refs})).state).toBe('hold');expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[]})).state).toBe('inherit');};
  try{await fsp.unlink(file);await check();await fsp.writeFile(file,'{malformed');await check();await fsp.writeFile(file,JSON.stringify({...JSON.parse(bytes.toString()),ownerId:'other-account'}));await check();}finally{await fsp.writeFile(file,bytes);}
  await expect(boundary.assertSecondaryLearningAllowed(UID,{sourceRefs:[],denyRefs:[{...f.claim.task_learning_deny_refs![0],ownerRunId:'wrong-run'}]})).rejects.toThrow('task_scope_source_unverifiable');
  const guard=await boundary.prepareTaskLearningWriteGuard(UID,{sourceRefs:[]});await guard.assertCurrent();
 });
 it('keeps absent legacy false/omitted identity equal and rejects a forged wire capability',async()=>{
  const personal=await import('../../../../src/main/features/personal_bot');const {conversation_id:cid}=await personal.openPersonalBotConversation(UID,{agentId:AGENT,mode:'new'});cids.push(cid);
  const payload={cid,content:'A bounded legacy task.',submit_request_id:'w2b1-legacy'};const a=await call('groupChat.send',payload);expect(a.ok).toBe(true);await idle(cid);
  const b=await call('groupChat.send',{...payload,exclude_from_learning:false});expect(b.msg.id).toBe(a.msg.id);expect(state.requests).toHaveLength(1);
  const claim=(await(await import('../../../../src/main/features/group_chat'))._readSubmitClaimStrict(UID,cid,payload.submit_request_id))!;expect(claim.task_learning_deny).toBeUndefined();expect(claim.task_learning_deny_refs).toBeUndefined();
  const storage=await import('../../../../src/main/storage');await storage.appendJsonlAtomic((await import('../../../../src/main/util/project-layout')).conversationLayout(UID,cid).messageFile,{id:'w2b1-legacy-missing-run',ts:new Date().toISOString(),from:'user',to:['user'],run_id:'run-missing-legacy',text:'Historical unmarked source with an unavailable old Run.'});
  const boundary=await import('../../../../src/main/features/recall/task-learning-boundary');expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[(await import('../../../../src/main/features/recall/source-locator')).cognitionMessageSourceRef(cid,{id:'w2b1-legacy-missing-run',text:'Historical unmarked source with an unavailable old Run.'})]})).state).toBe('inherit');
  expect((await call('groupChat.send',{...payload,submit_request_id:'w2b1-invalid-choice',exclude_from_learning:'true',capability:{}})).ok).toBe(false);expect(state.requests).toHaveLength(1);
  const facade=await import('../../../../src/main/features/group_chat');
  const malformed=await facade.send({userId:UID,cid,text:'Reject malformed direct host input.',submit_request_id:'w2b1-direct-invalid-choice',exclude_from_learning:'true'} as any);
  expect(malformed).toMatchObject({ok:false,error:'invalid task learning choice'});await idle(cid);expect(state.requests).toHaveLength(1);
  expect(await facade._readSubmitClaimStrict(UID,cid,'w2b1-direct-invalid-choice')).toBeNull();
 });
 it('rechecks frozen source authority after skill scan and refuses a new content mutation',async()=>{
  const historical=await seedKstarFormation({formalGroupSource:true});await admittedDeny();const pmod=await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const p=await pmod.captureKstarFormationSource(UID,{cardId:historical.card.id,episodeId:historical.episode.id,reviewId:historical.review.id,target:'skill',expectedAttempt:1,expectedFingerprint:historical.card.fingerprint});
  const candidates=await import('../../../../src/main/features/recall/candidate-service');const c=await candidates.saveRecallCandidate(UID,{rawStatement:true,proposalTarget:'skill',judgment:'Before delivering a report, check claims and include verification.',value:'Avoid omissions.',summary:'Verification method',contentCategory:'method',suggestedType:'skill_method',suggestedScope:'general',suggestedAction:'create',risk:'low',sourceRefs:p.sourceRefs,evidenceRefs:p.sourceRefs,kstarProvenance:p.provenance,captureKey:pmod.kstarFormationCaptureKey(p.provenance),scopePolicy:p.scopePolicy});
  const controls=await import('../../../../src/main/features/recall/source-control');state.scanHook=async()=>{await controls.pauseCognitionSource(UID,p.sourceRefs.find(ref=>ref.subtype==='message')!);};
  const writer=await import('../../../../src/main/features/cognition/skill-formation');await expect(writer.writeSkillFromCandidate(UID,c,{actor:'user'})).rejects.toThrow();
  expect((await(await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID,writer.skillIdForCandidate(c))).length).toBe(0);
  expect(fs.existsSync(path.join((await import('../../../../src/main/paths')).userSkillsDir(UID),writer.skillIdForCandidate(c),'SKILL.md'))).toBe(false);
 });
 it('allows verified explicit knowledge creation/edit in a denied task but refuses actor/task_action lookalikes',async()=>{
  await seedKstarFormation({formalGroupSource:true});const mdStore=await import('../../../../src/main/features/cognition/ontology-md/store');
  if(!mdStore.readOntologyMd(UID,'mod-evolution'))await mdStore.createOntologyMd(UID,{id:'mod-evolution',title:'mod-evolution',description:'Synthetic fixture module',scope:'personal',access:'task'});
  const baseDoc=mdStore.readOntologyMd(UID,'mod-evolution')!;
  const text='修改本体 mod-evolution 的 description，从 Synthetic fixture module 改为 Explicit task edit。';const f=await admittedDeny({text});
  const host={userId:UID,cid:f.cid,turnId:'w2b1-explicit-edit',sourceMessageId:f.rootMessage.id,sourceMessageFromUser:true,taskText:text};
  const hub=await import('../../../../src/main/features/chat_events/interaction-hub');
  hub.setInteractionBroadcast((owner,event)=>{const req=event as {type?:string;interactionId?:string};if(owner===UID&&req.type==='chat.interaction.requested'&&req.interactionId)void hub.respondInteraction(req.interactionId,{decision:'allow'});});
  const mdEdit=await import('../../../../src/main/features/cognition/ontology-md/edit-service');
  try{
   const input={operation:'edit_markdown' as const,ontologyId:'mod-evolution',expectedVersion:baseDoc.parsed.meta.version,find:'Synthetic fixture module',replace:'Explicit task edit',reason:'Named user instruction'};
   expect((await mdEdit.editOntologyMdInLoop(UID,host,input)).status).toBe('applied');
   expect((await mdEdit.editOntologyMdInLoop(UID,{...host,sourceMessageId:'missing-owned-message'},{...input,expectedVersion:baseDoc.parsed.meta.version+1,find:'Explicit task edit',replace:'Forged edit'})).status).toBe('blocked');
  }finally{hub.setInteractionBroadcast(null);}
  const creation=await admittedDeny({text:'Create SKILL Explicit verification method: Check claims and include verification before delivering reports.',requestId:'w2b1-explicit-create'});const createHost={cid:creation.cid,turnId:'w2b1-create',sourceMessageId:creation.rootMessage.id,sourceMessageFromUser:true,taskText:creation.rootMessage.text};
  const create=await import('../../../../src/main/features/cognition/create-service');const made=await create.createCognition(UID,createHost,{target:'skill',cognition:{title:'Explicit verification method',statement:'Check claims and include verification before delivering reports.',value:'Avoid omissions.',contentCategory:'method',scope:'general'},reason:'Explicit user instruction'});
  expect(made.status).toBe('applied');expect(made.skillId).toBeTruthy();
  const actualSkill=await(await import('../../../../src/main/features/skills')).getCustomSkillForUser(UID,made.skillId!);
  const baseEnvelope=await(await import('../../../../src/main/features/skills/version-store')).readSkillVersionEnvelope(UID,made.skillId!);
  const base=baseEnvelope.records.find(row=>row.revisionId===baseEnvelope.currentRevisionId)!;
  state.observations.explicitSkill={createReceipt:made,id:made.skillId,name:actualSkill?.name,base};
  const skillEdit=await admittedDeny({text:'修改技能 '+made.skillId+'：把 Check claims and include verification before delivering reports. 改为 Check claims twice and include verification before delivering reports.',requestId:'w2b1-explicit-skill-edit'});const skillHost={userId:UID,cid:skillEdit.cid,turnId:'w2b1-edit-skill',sourceMessageId:skillEdit.rootMessage.id,sourceMessageFromUser:true,taskText:skillEdit.rootMessage.text};
  const skillService=await import('../../../../src/main/features/cognition/skill-edit-service');const patch={skillId:made.skillId!,find:'Check claims and include verification before delivering reports.',replace:'Check claims twice and include verification before delivering reports.',expectedVersion:base.revisionId,reason:'Named current user patch'};const editReceipt=await skillService.editCognitionSkill(UID,skillHost,patch);state.observations.explicitSkill.editReceipt=editReceipt;expect(editReceipt.status,JSON.stringify(editReceipt)).toBe('applied');
  const forgedReceipt=await skillService.editCognitionSkill(UID,{...skillHost,sourceMessageId:'missing-owned-user-message'}, {...patch,expectedVersion:undefined,find:patch.replace,replace:'A forged replacement.'});state.observations.explicitSkill.forgedReceipt=forgedReceipt;expect(forgedReceipt.status).toBe('blocked');
  const candidates=await import('../../../../src/main/features/recall/candidate-service');await expect(candidates.saveRecallCandidate(UID,{judgment:'Unrequested learning.',suggestedType:'rule',suggestedScope:'general',sourceRefs:[f.ref],evidenceRefs:[f.ref],manual:true,actor:'user',task_action:true} as any)).rejects.toThrow('task_scope_deny');
 });
});


describe('W2b1 no-tracking boundary final owners',()=>{
 it('rejects a source revocation during the actual candidate statement model before any candidate is saved',async()=>{
  await admittedDeny();
  const fixture=await import('../../../helpers/nightly-formation-fixture');
  const input=await fixture.prepareNightlyCandidateInput(UID,{judgment:'Always verify source before release. cid=abcdef1234567890',value:'Repeatable source checks reduce review omissions.',suggestedType:'rule',suggestedScope:'general',sourceRefs:[],captureKey:'w2b1-race-candidate'});
  const controls=await import('../../../../src/main/features/recall/source-control');const source=input.sourceRefs.find((s:any)=>s.subtype==='message') as any;let changed=false;
  state.modelHook=async()=>{changed=true;await controls.pauseCognitionSource(UID,source);};
  const candidates=await import('../../../../src/main/features/recall/candidate-service');
  await expect(candidates.saveRecallCandidate(UID,input)).rejects.toThrow();expect(changed).toBe(true);
  expect((await candidates.listRecallCandidates(UID)).some(c=>c.captureKey==='w2b1-race-candidate')).toBe(false);
  await controls.resumeCognitionSource(UID,source);
  expect((await candidates.saveRecallCandidate(UID,input)).id).toBeTruthy();
 });
 it('stages a named whole-tree task-action proposal using host source context and rejects forged source metadata',async()=>{
  const skillId='w2b1-proposal-target';const paths=await import('../../../../src/main/paths');const dir=path.join(paths.userSkillsDir(UID),skillId);
  const builder=await import('../../../../src/main/features/skills/package-builder');const files=builder.buildSkillPackageFiles({skillId,title:'Verification method',description:'Verify each claim',body:'Check each claim before release.',evalCases:[{id:'verify',kind:'prompt',input:'claim',expected:'evidence'}]});
  for(const f of files){const dest=path.join(dir,f.path);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,f.content);}
  const f=await admittedDeny({text:'Update skill w2b1-proposal-target with a whole-tree staged proposal; check each claim twice.',requestId:'w2b1-proposal'});
  const stage=path.join(root,'proposal-staging');for(const file of files){const dest=path.join(stage,file.path);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,file.path==='SKILL.md'?file.content.replace('Check each claim before release.','Check each claim twice before release.'):file.content);}
  const factory=await import('../../../../src/main/model/core-agent/cognition-skill-proposal-tools');const host={userId:UID,cid:f.cid,turnId:'w2b1-proposal-turn',sourceMessageId:f.rootMessage.id,sourceMessageFromUser:true,taskText:f.rootMessage.text,extraRoots:[stage]};
  const tool=factory.createCognitionSkillProposalTools(host)[0];const input={skillId,sourceDir:stage,rationale:'Named staged update'};
  const result=await tool.execute(input);expect(result.isError).not.toBe(true);expect(JSON.parse(result.content as string).status).toBe('staged');
  const original=fs.readFileSync(path.join(dir,'SKILL.md'),'utf8');expect(original).not.toContain('twice');
  const service=await import('../../../../src/main/features/skill_evolution/service');const count=service.listSkillEvolutionProposals(UID).length;
  const forged=factory.createCognitionSkillProposalTools({...host,sourceMessageId:'missing-user-source'} as any)[0];expect((await forged.execute({...input,task_action:true,actor:'user'})).isError).toBe(true);
  expect(service.listSkillEvolutionProposals(UID)).toHaveLength(count);expect(fs.readFileSync(path.join(dir,'SKILL.md'),'utf8')).toBe(original);
 });
});


describe('W2b1 stage owner order',()=>{
 it('releases proposal and cognition owners throughout the actual stage scan, then deduplicates the final receipt',async()=>{
  const skillId='w2b1-stage-order',paths=await import('../../../../src/main/paths');
  const builder=await import('../../../../src/main/features/skills/package-builder');
  const files=builder.buildSkillPackageFiles({skillId,title:'Stage owner verification',description:'Verify each claim',body:'Check each claim before release.',evalCases:[{id:'verify',kind:'prompt',input:'claim',expected:'evidence'}]});
  const dir=path.join(paths.userSkillsDir(UID),skillId);for(const file of files){const p=path.join(dir,file.path);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,file.content);}
  const target=files.map(file=>({path:file.path,content:file.path==='SKILL.md'?file.content.replace('Check each claim before release.','Check each claim twice before release.'):file.content}));
  const service=await import('../../../../src/main/features/skill_evolution/service'),locks=await import('../../../../src/main/util/locks');let scans=0;
  const input={skillId,files:target,rationale:'Verify stage scan lock lifetime'};
  const scan=async(stage:string)=>{scans++;expect(locks.fileEditLock(path.join(path.dirname(stage),'publication')).isLocked(),'scan must release the real proposal owner').toBe(false);expect(locks.fileEditLock(path.join(paths.userCognitionDir(UID),'cognition-transition')).isLocked(),'scan must release cognition transition').toBe(false);return {blocked:false};};
  const result=await service.proposeSkillTreeUpdate(UID,input,{scan});expect(result.status).toBe('staged');
  const replay=await service.proposeSkillTreeUpdate(UID,input,{scan});expect(replay).toEqual(result);expect(scans).toBe(1);expect(service.listSkillEvolutionProposals(UID)).toHaveLength(1);
  const stagePaths:string[]=[];let release!:()=>void;const both=new Promise<void>(resolve=>{release=resolve;});
  const concurrent={...input,rationale:'Concurrent same proposal'};
  const parallelScan=async(stage:string)=>{await scan(stage);stagePaths.push(stage);if(stagePaths.length===2)release();await both;expect(fs.readFileSync(path.join(stage,'SKILL.md'),'utf8')).toContain('twice');return {blocked:false};};
  const [one,two]=await Promise.all([service.proposeSkillTreeUpdate(UID,concurrent,{scan:parallelScan}),service.proposeSkillTreeUpdate(UID,concurrent,{scan:parallelScan})]);
  expect(one).toEqual(two);expect(new Set(stagePaths).size).toBe(2);expect(service.listSkillEvolutionProposals(UID)).toHaveLength(2);
  // A changed live pre-image during a different scan must never gain a receipt.
  await expect(service.proposeSkillTreeUpdate(UID,{...input,rationale:'Changed during released scan'},{scan:async stage=>{await scan(stage);fs.writeFileSync(path.join(dir,'SKILL.md'),files.find(file=>file.path==='SKILL.md')!.content+'External edit.\n');return {blocked:false};}})).rejects.toThrow('base_version_conflict');
  expect(service.listSkillEvolutionProposals(UID)).toHaveLength(2);expect(fs.readFileSync(path.join(dir,'SKILL.md'),'utf8')).toContain('External edit.');
 });
});

describe('W2b1 source isolation and immutable control',()=>{
 it.each(['paused','corrupt'] as const)('M1 locatorless baseline respects its actual %s parent',async state=>{
  const f=await seedKstarFormation({formalGroupSource:true});
  const controls=await import('../../../../src/main/features/recall/source-control');
  const catalog=await import('../../../../src/main/features/recall/source-catalog');
  const parent={kind:'conversation' as const,subtype:'session' as const,taxonomyVersion:2 as const,id:f.conversation.conversation_id};
  const ref={...f.source,locator:undefined};
  expect((await catalog.readCognitionSourceBaselines(UID,[ref])).size).toBe(1);
  await controls.pauseCognitionSource(UID,parent);
  if(state==='corrupt'){
   const file=(await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID,'source-controls',controls.cognitionSourceControlId(parent));
   fs.writeFileSync(file,'{broken parent');
  }
  expect((await catalog.readCognitionSourceBaselines(UID,[ref])).size).toBe(0);
 });

 it('holds a corrupted admitted A only while clean B and same-CID later provenance keep working',async()=>{
  const historical=await seedKstarFormation({formalGroupSource:true});const f=await admittedDeny();
  const controls=await import('../../../../src/main/features/recall/source-control'),locations=await import('../../../../src/main/features/recall/paths');
  const file=locations.recallJsonRecordPath(UID,'source-controls',controls.cognitionSourceControlId(f.ref));const original=await fsp.readFile(file,'utf8');
  const malformed={...JSON.parse(original),task_scope_deny:{...f.control.task_scope_deny,rootMessageId:'wrong-root'}};await fsp.writeFile(file,JSON.stringify(malformed));
  const messageId='w2b1-unrelated-later',text='A separate source can still be learned.';
  await(await import('../../../../src/main/storage')).appendJsonlAtomic((await import('../../../../src/main/util/project-layout')).conversationLayout(UID,f.cid).messageFile,{id:messageId,ts:new Date().toISOString(),from:'user',to:['user'],text});
  expect(await controls.listDisabledCognitionMessageIds(UID,historical.conversation.conversation_id,['msg-evolution'])).toEqual(new Set());
  expect(await controls.listDisabledCognitionMessageIds(UID,f.cid,[messageId,f.rootMessage.id])).toEqual(new Set([f.rootMessage.id]));
  const boundary=await import('../../../../src/main/features/recall/task-learning-boundary');expect((await boundary.resolveTaskLearningBoundary(UID,{sourceRefs:[f.ref]})).state).toBe('hold');
  const catalog=await import('../../../../src/main/features/recall/source-catalog');const session={kind:'conversation' as const,subtype:'session' as const,taxonomyVersion:2 as const,id:historical.conversation.conversation_id};
  expect((await catalog.readCognitionSourceBaselines(UID,[session],{readOnlyConversations:true})).size).toBe(1);
  expect(await catalog.listCognitionSources(UID,{kinds:['execution_evaluation'],conversationId:historical.conversation.conversation_id})).toBeDefined();
  const helper=await import('../../../helpers/nightly-formation-fixture');const input=await helper.prepareNightlyCandidateInput(UID,{judgment:'Always verify source before release. cid=abcdef1234567890',value:'Independent clean source is usable.',suggestedType:'rule',suggestedScope:'general',sourceRefs:[],captureKey:'w2b1-independent-clean'});
  expect((await(await import('../../../../src/main/features/recall/candidate-service')).saveRecallCandidate(UID,input)).id).toBeTruthy();
  await expect(controls.listCognitionSourceControls(UID)).rejects.toThrow();
 });
 it('refuses a locatorless subtype rebind before persisting and keeps legal availability updates valid',async()=>{
  const f=await admittedDeny();const controls=await import('../../../../src/main/features/recall/source-control');const file=(await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID,'source-controls',controls.cognitionSourceControlId(f.ref));const bytes=await fsp.readFile(file);
  await expect(controls.resumeCognitionSource(UID,{kind:'conversation',subtype:'session',taxonomyVersion:2,id:f.ref.id})).rejects.toThrow();
  expect(await fsp.readFile(file),'failed control rebind must leave original valid bytes').toEqual(bytes);
  await controls.pauseCognitionSource(UID,f.ref);await controls.resumeCognitionSource(UID,{...f.ref,locator:undefined});expect((await controls.readCognitionSourceControl(UID,f.ref))?.task_scope_deny).toEqual(f.control.task_scope_deny);
  expect((await(await import('../../../../src/main/features/recall/task-learning-boundary')).resolveTaskLearningBoundary('other-account',{sourceRefs:[],denyRefs:f.claim.task_learning_deny_refs})).state).toBe('hold');
 });
});

describe('W2b1 original task action semantics',()=>{
 it('edits a named body while preserving its condition and keeps original veto/source/raw-flag refusals',async()=>{
  await seedKstarFormation({formalGroupSource:true});const mdStore=await import('../../../../src/main/features/cognition/ontology-md/store');
  await mdStore.createOntologyMd(UID,{id:'rule-scope-preserve',title:'rule-scope-preserve',scope:'personal',access:'task'});
  const before=await mdStore.mutateOntologyMd(UID,'rule-scope-preserve',{kind:'upsertRule',title:'Preserved condition',condition:'交付报告前',body:'Check the report.'});
  const text='修改 rule-scope-preserve 的正文，把 Check the report. 改为 Check the report twice.，不要修改适用条件。';const f=await admittedDeny({text});
  const host={userId:UID,cid:f.cid,turnId:'w2b1-local-preserve',sourceMessageId:f.rootMessage.id,sourceMessageFromUser:true,taskText:text};
  const mdEdit=await import('../../../../src/main/features/cognition/ontology-md/edit-service');
  const hub=await import('../../../../src/main/features/chat_events/interaction-hub');
  hub.setInteractionBroadcast((owner,event)=>{const req=event as {type?:string;interactionId?:string};if(owner===UID&&req.type==='chat.interaction.requested'&&req.interactionId)void hub.respondInteraction(req.interactionId,{decision:'allow'});});
  let veto!:Awaited<ReturnType<typeof admittedDeny>>;
  try{
   expect((await mdEdit.editOntologyMdInLoop(UID,host,{operation:'edit_markdown',ontologyId:'rule-scope-preserve',expectedVersion:before.parsed.meta.version,find:'Check the report.',replace:'Check the report twice.',reason:'Explicit scoped body edit'})).status).toBe('applied');
   expect(mdStore.readOntologyMd(UID,'rule-scope-preserve')?.parsed.rules[0]).toMatchObject({title:'Preserved condition',body:'Check the report twice.',condition:'交付报告前'});
   veto=await admittedDeny({text:'不要修改 rule-scope-preserve。',requestId:'w2b1-veto-original'});
   expect((await mdEdit.editOntologyMdInLoop(UID,{...host,cid:veto.cid,sourceMessageId:veto.rootMessage.id,taskText:veto.rootMessage.text},{operation:'edit_markdown',ontologyId:'rule-scope-preserve',expectedVersion:before.parsed.meta.version+1,find:'Check the report twice.',replace:'Forbidden change',reason:'Should refuse'})).status).toBe('blocked');
   const boundary=await import('../../../../src/main/features/recall/task-learning-boundary');const proof=await boundary.captureHostTaskAction(UID,host,{id:'rule-scope-preserve',home:'ontology'});const layout=(await import('../../../../src/main/util/project-layout')).conversationLayout(UID,f.cid);const storage=await import('../../../../src/main/storage');const rows=await storage.readJsonl<any>(layout.messageFile);await fsp.writeFile(layout.messageFile,rows.map(row=>JSON.stringify(row.id===f.rootMessage.id?{...row,text:row.text+' changed'}:row)).join('\n')+'\n');await expect(boundary.assertHostTaskAction(UID,proof)).rejects.toThrow();
   expect((await mdEdit.editOntologyMdInLoop(UID,{...host,sourceMessageId:'missing-source'},{operation:'edit_markdown',ontologyId:'rule-scope-preserve',expectedVersion:before.parsed.meta.version+1,find:'Check the report twice.',replace:'Missing source',reason:'Refuse'})).status).toBe('blocked');
  }finally{hub.setInteractionBroadcast(null);}
  await expect((await import('../../../../src/main/features/recall/candidate-service')).saveRecallCandidate(UID,{judgment:'Do not wash this source',suggestedType:'rule',suggestedScope:'general',sourceRefs:[veto.ref],evidenceRefs:[veto.ref],manual:true,actor:'user',task_action:true} as any)).rejects.toThrow('task_scope_deny');
 });
 it('permits only the original unique deictic skill target and preserves proposal instruction validation',async()=>{
  await seedKstarFormation({formalGroupSource:true});const create=await import('../../../../src/main/features/cognition/create-service');
  const make=async(name:string)=>{const f=await admittedDeny({text:'Create SKILL '+name+': Check claims before delivering reports.',requestId:'create-'+name.replace(/[^a-z0-9]+/gi,'-')});const r=await create.createCognition(UID,{cid:f.cid,turnId:'create-'+name,sourceMessageId:f.rootMessage.id,sourceMessageFromUser:true,taskText:f.rootMessage.text},{target:'skill',cognition:{title:name,statement:'Check claims before delivering reports.',value:'Avoid omissions.',contentCategory:'method',scope:'general'},reason:'Explicit named creation'});expect(r.status).toBe('applied');return r.skillId!;};
  const id=await make('Unique checking');const service=await import('../../../../src/main/features/cognition/skill-edit-service');const f=await admittedDeny({text:'帮我把这个技能里的 Check claims before delivering reports. 改为 Check claims twice before delivering reports.。',requestId:'w2b1-unique-deictic'});const host={userId:UID,cid:f.cid,turnId:'unique',sourceMessageId:f.rootMessage.id,sourceMessageFromUser:true,taskText:f.rootMessage.text};const patch={skillId:id,find:'Check claims before delivering reports.',replace:'Check claims twice before delivering reports.',reason:'Original unique referent'};
  expect((await service.editCognitionSkill(UID,host,patch)).status).toBe('applied');await make('Second checking');expect((await service.editCognitionSkill(UID,host,{...patch,find:patch.replace,replace:'Cannot choose among two.'})).status).toBe('blocked');
  const arbitrary=await admittedDeny({text:'Just talk about reports.',requestId:'w2b1-no-proposal-instruction'});const evolution=await import('../../../../src/main/features/skill_evolution/service');await expect(evolution.proposeSkillTreeUpdateFromTask(UID,{cid:arbitrary.cid,sourceMessageId:arbitrary.rootMessage.id,sourceMessageFromUser:true,taskText:arbitrary.rootMessage.text},{skillId:id,files:(await(await import('../../../../src/main/features/skills/snapshot-service')).captureSkillTree(path.join((await import('../../../../src/main/paths')).userSkillsDir(UID),id))).files,rationale:'No user instruction'})).rejects.toThrow();
 });
});

describe('W2b1 lock-free skill publication',()=>{
 async function kstarCandidate(approvalMode?:'auto'){
  const historical=await seedKstarFormation({formalGroupSource:true});await admittedDeny();
  const reviews=await import('../../../../src/main/features/kstar/review-service');
  await reviews.saveKstarReviewRecord(UID,{...historical.review,expectedResult:historical.requirement.goalText});
  const pmod=await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const p=await pmod.captureKstarFormationSource(UID,{cardId:historical.card.id,episodeId:historical.episode.id,reviewId:historical.review.id,target:'skill',expectedAttempt:1,expectedFingerprint:historical.card.fingerprint},approvalMode?{approvalMode}:{});
  const candidates=await import('../../../../src/main/features/recall/candidate-service');
  const c=await candidates.saveRecallCandidate(UID,{rawStatement:true,proposalTarget:'skill',judgment:'Before delivering a report, check claims and include verification.',value:'Avoid omissions.',summary:'Verification method',contentCategory:'method',suggestedType:'skill_method',suggestedScope:'general',suggestedAction:'create',risk:'low',sourceRefs:p.sourceRefs,evidenceRefs:p.sourceRefs,kstarProvenance:p.provenance,captureKey:pmod.kstarFormationCaptureKey(p.provenance),scopePolicy:p.scopePolicy});
  const writer=await import('../../../../src/main/features/cognition/skill-formation');
  const paths=await import('../../../../src/main/paths'),locks=await import('../../../../src/main/util/locks'),recallPaths=await import('../../../../src/main/features/recall/paths');
  const skillId=writer.skillIdForCandidate(c);
  return {c,writer,skillId,paths,locks,recallPaths,source:p.sourceRefs.find(ref=>ref.subtype==='message')!};
 }
 async function publicationCandidate(){
  const historical=await seedKstarFormation({formalGroupSource:true});await admittedDeny();
  const cid=historical.conversation.conversation_id,sourceMessageId='msg-evolution';
  const hp=await import('../../../../src/main/features/cognition/human-instruction-provenance');
  const {cognitionMessageSourceRef}=await import('../../../../src/main/features/recall/source-locator');
  const {cognitionMessageSourceId}=await import('../../../../src/main/features/recall/source-catalog');
  const {normalizeCognitionSourceRefsForWrite}=await import('../../../../src/main/features/recall/source-service');
  const candidates=await import('../../../../src/main/features/recall/candidate-service');
  const decisions=await import('../../../../src/main/features/cognition/review-decision');
  const submission=await import('../../../../src/main/features/cognition/candidate-submission');
  const srcMsg=await hp.readHumanInstructionSource(UID,cid,sourceMessageId);
  const requestId='w2b1-human-skill-pub',captureKey=`human-create-${requestId}`,candidateId=candidates.candidateIdForCaptureKey(captureKey),decisionId=`rd_${hp.humanInstructionDigest(requestId).slice(0,24)}`;
  const refs=normalizeCognitionSourceRefsForWrite([{kind:'conversation',subtype:'session',id:cid,scope:'conversation',title:historical.conversation.title},{...cognitionMessageSourceRef(cid,srcMsg),excerpt:srcMsg.text.slice(0,240)}]);
  const prepared:import('../../../../src/main/features/recall/candidate-service').SaveRecallCandidateInput={proposalTarget:'skill',rawStatement:true,judgment:'Before delivering a report, check claims and include verification.',value:'Avoid omissions.',summary:'Verification method',contentCategory:'method',suggestedType:'skill_method',suggestedScope:'general',suggestedAction:'create',risk:'low',captureKey,sourceRefs:refs,evidenceRefs:refs};
  const proof:import('../../../../src/main/features/cognition/human-instruction-provenance').HumanInstructionProvenance={schemaVersion:1,pipeline:'human_instruction',ownerId:UID,requestId,candidateId,cid,sourceMessageId,sourceHash:hp.humanInstructionDigest(srcMsg.text),contractHash:hp.humanInstructionContractHash(prepared),interactionId:`direct-${requestId}`,decisionId,confirmedAt:new Date().toISOString()};
  const actual={...prepared,humanInstructionProvenance:proof};
  await decisions.writeReviewDecision(UID,{targetRef:`cognition_creation:${requestId}`,decisionId,decisionType:'accept',decision:'direct_task_write',actor:'user',antecedentRef:sourceMessageId,sourceSignalRef:cognitionMessageSourceId(cid,sourceMessageId),scope:'general',modifiedContent:JSON.stringify({provenance:proof,input:actual}),idempotencyKey:requestId});
  const c=await hp.withHumanInstructionCreation(UID,proof,()=>submission.submitCognitionCandidate(UID,actual,{humanConfirmed:true}));
  const writer=await import('../../../../src/main/features/cognition/skill-formation');
  const paths=await import('../../../../src/main/paths'),locks=await import('../../../../src/main/util/locks'),recallPaths=await import('../../../../src/main/features/recall/paths');
  const skillId=writer.skillIdForCandidate(c);
  return {c,writer,skillId,paths,locks,recallPaths,layout:historical.layout,source:refs.find(ref=>ref.subtype==='message')!};
 }
 it('M1 followup publishes a scoped KSTAR skill package via explicit confirmation and replays without another scan',async()=>{
  const f=await kstarCandidate('auto');
  await expect(f.writer.writeSkillFromCandidate(UID,f.c,{actor:'system'})).rejects.toMatchObject({message:'SKILL scope is not enforced by runtime; publication refused'});
  const staged=await f.writer.stageSkillCandidatePackage(UID,f.c.id);expect(staged.status).toBe('staged');
  const service=await import('../../../../src/main/features/skill_evolution/service');const ack={acknowledgedAt:new Date().toISOString()};
  expect(await service.confirmSkillEvolution(UID,staged.skillId,staged.proposalId,{userId:UID},{rendererAcknowledgement:ack})).toMatchObject({confirmed:true});
  const first=await service.promoteConfirmedSkillEvolution(UID,staged.skillId,staged.proposalId,ack,{evalModel:async()=>JSON.stringify({passed:true})});
  expect(first.promoted).toBe(true);
  expect((await(await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID,f.c.id)).status).toBe('confirmed');
  const scans=state.scans;
  const replay=await service.promoteConfirmedSkillEvolution(UID,staged.skillId,staged.proposalId,ack,{evalModel:async()=>{throw new Error('replay must not re-eval');}});
  expect(replay.revisionId).toBe(first.revisionId);expect(state.scans).toBe(scans);
  expect(await(await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID,staged.skillId)).toHaveLength(1);
 });
 it('M1 followup retries the public candidate confirmation after a committed response loss with missing source',async()=>{
  const f=await publicationCandidate();
  const home=await import('../../../../src/main/features/cognition/skill-home');
  vi.spyOn(home,'upsertSkillReference').mockRejectedValueOnce(new Error('lost formation metadata'));
  await expect(f.writer.writeSkillFromCandidate(UID,f.c,{actor:'user'})).rejects.toThrow('lost formation metadata');
  const versions=await import('../../../../src/main/features/skills/version-store'),records=await versions.listSkillVersions(UID,f.skillId);
  expect(records).toHaveLength(1);const scans=state.scans;
  fs.rmSync(f.layout.messageFile);
  const result=await(await import('../../../../src/main/features/recall/candidate-service')).promoteRecallCandidate(UID,f.c.id,{actor:'user'});
  expect(result.receipt.version).toBe(records[0].version);expect(result.candidate.status).toBe('confirmed');
  expect(state.scans).toBe(scans);expect(await versions.listSkillVersions(UID,f.skillId)).toHaveLength(1);
 });
 it('M1 followup refuses a raw system label or a forged automatic snapshot for a nightly candidate',async()=>{
  const f=await kstarCandidate();
  await expect(f.writer.writeSkillFromCandidate(UID,f.c,{actor:'system'})).rejects.toThrow();
  await expect(f.writer.writeSkillFromCandidate(UID,{...f.c,kstarProvenance:{...f.c.kstarProvenance!,approvalMode:'auto'}},{actor:'system'})).rejects.toThrow();
  expect(await(await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID,f.skillId)).toHaveLength(0);
 });
 it('M1 followup refuses a system audit relabel without frozen automatic provenance',async()=>{
  const f=await publicationCandidate();const first=await f.writer.writeSkillFromCandidate(UID,f.c,{actor:'user'});
  const dir=f.paths.cogseedAgentReviewDecisionsDir(UID);
  for(const name of fs.readdirSync(dir)){
   if(!name.endsWith('.jsonl'))continue;
   const file=path.join(dir,name),text=fs.readFileSync(file,'utf8');
   const lines=text.trimEnd().split('\n').map(line=>{
    const row=JSON.parse(line);return JSON.stringify(row.decision_id===first.decision.decision_id?{...row,actor:'system'}:row);
   });
   fs.writeFileSync(file,lines.join('\n')+'\n');
  }
  await expect(f.writer.recoverSkillFromCandidate(UID,f.c.id)).rejects.toThrow('invalid skill formation decision');
  expect(await(await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID,f.skillId)).toHaveLength(1);
 });
 const preparedTrees=async(paths:any)=>{try{return fs.readdirSync(paths.userSkillsDir(UID)).filter((name:string)=>name.startsWith('.cogseed-prepared-'));}catch{return [];}};
 it('runs the authored scan with cognition, promotion and skill owners released, then refuses after a concurrent pause',async()=>{
  const f=await publicationCandidate();
  const transitionLock=()=>f.locks.fileEditLock(path.join(f.paths.userCognitionDir(UID),'cognition-transition')).isLocked();
  const promotionLock=()=>f.locks.fileEditLock(f.recallPaths.recallJsonRecordPath(UID,'candidate-locks','promote')).isLocked();
  const skillLock=()=>f.locks.fileEditLock(path.join(f.paths.userSkillsDir(UID),f.skillId,'.cogseed-version-lock')).isLocked();
  const observed:Array<{transition:boolean;promotion:boolean;skill:boolean}>=[];let paused=false;
  let entered!:()=>void,release!:()=>void;
  const atScan=new Promise<void>(resolve=>{entered=resolve;}),continueScan=new Promise<void>(resolve=>{release=resolve;});
  state.scanHook=async()=>{
   observed.push({transition:transitionLock(),promotion:promotionLock(),skill:skillLock()});
   expect(transitionLock()).toBe(false);expect(promotionLock()).toBe(false);expect(skillLock()).toBe(false);
   entered();await continueScan;
  };
  const publication=f.writer.writeSkillFromCandidate(UID,f.c,{actor:'user'});
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try{
   await Promise.race([atScan,publication.then(()=>{throw new Error('publication skipped scanner');})]);
   // This branch cannot inherit the scanner's ALS owners. It must complete
   // through the real source-control API before the scanner is released.
   await Promise.race([(async()=>{
    await(await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID,f.source);paused=true;
   })(),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('source pause blocked by scanner owner')),1500);})]);
  }finally{if(timeout)clearTimeout(timeout);release();}
  await expect(publication).rejects.toThrow();
  expect(paused).toBe(true);expect(observed).toHaveLength(1);
  expect(state.scans,'one real authored scan; the final owner adds no rescan').toBe(1);
  expect((await(await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID,f.skillId)).length).toBe(0);
  expect(fs.existsSync(path.join(f.paths.userSkillsDir(UID),f.skillId,'SKILL.md'))).toBe(false);
  const latest=await(await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID,f.c.id);
  expect(latest.status).not.toBe('integrated');expect(latest.promotedAssetId).toBeUndefined();
  expect(await preparedTrees(f.paths),'no prepared tree survives a refusal').toEqual([]);
 });
 it('publishes exactly one version for concurrent publication of the same prepared content',async()=>{
  const f=await publicationCandidate();const versions=await import('../../../../src/main/features/skills/version-store');
  const [one,two]=await Promise.all([f.writer.writeSkillFromCandidate(UID,f.c,{actor:'user'}),f.writer.writeSkillFromCandidate(UID,f.c,{actor:'user'})]);
  expect(one.revisionId).toBe(two.revisionId);expect(one.version).toBe(two.version);
  expect((await versions.listSkillVersions(UID,f.skillId))).toHaveLength(1);
  expect(fs.existsSync(path.join(f.paths.userSkillsDir(UID),f.skillId,'SKILL.md'))).toBe(true);
  expect(await preparedTrees(f.paths),'independent prepare trees are cleaned up').toEqual([]);
 });
 it('refuses to commit a prepared tree that changed after its authored scan',async()=>{
  await seedKstarFormation({formalGroupSource:true});
  const mutation=await import('../../../../src/main/features/skills/version-mutation-service');
  const paths=await import('../../../../src/main/paths'),versions=await import('../../../../src/main/features/skills/version-store');
  const skillId='w2b1-prepared-tamper';
  const content=(await import('../../../../src/main/features/skills')).skillMdContent(skillId,'Prepared target','Check each claim before release.');
  const files=[{path:'SKILL.md',content}];
  const prepared=await mutation.prepareSkillTreeVersion({userId:UID,skillId,files});
  try{
   fs.writeFileSync(path.join(prepared.dir,'SKILL.md'),content.replace('Check each claim before release.','Changed after the authored scan.'));
   await expect(mutation.applySkillTreeVersion({userId:UID,skillId,files,operation:'evolution',source:{kind:'manual_edit'},requireAbsent:true,preserveCommittedVersion:true,prepared})).rejects.toThrow(/prepared|ownership/i);
   expect((await versions.listSkillVersions(UID,skillId)).length).toBe(0);
   expect(fs.existsSync(path.join(paths.userSkillsDir(UID),skillId))).toBe(false);
  }finally{await prepared.dispose();}
 });
});
