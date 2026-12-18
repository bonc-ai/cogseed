/** Actual Main/bus role assembly; only the model execution boundary is inert.
 * No tracking/forecast tool is executed and no business model is called. */
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const captured=vi.hoisted(()=>({phase:'',calls:[] as Array<{phase:string;sessionId:string;prompt:string;tools:string[];reception:boolean}>,children:[] as unknown[],unexpectedModelCalls:0,logs:[] as unknown[]}));
vi.mock('../../../../src/main/logger',()=>({createLogger:(module:string)=>({debug(){},info(){},warn:(...args:unknown[])=>captured.logs.push({module,args}),error:(...args:unknown[])=>captured.logs.push({module,args})})}));
vi.mock('../../../../src/main/model/client',()=>({
 async *streamChatWithModel(opts:any){
  const tools=(opts.extraTools||[]).map((t:any)=>t.name);
  captured.calls.push({phase:captured.phase,sessionId:opts.sessionId,prompt:opts.systemPrompt,tools,reception:!!opts.receptionScope});
  if(captured.phase==='user'&&opts.sessionId.startsWith('gconv-')){
   const run=opts.extraTools.find((t:any)=>t.name==='run_worker');
   if(!run)throw new Error('actual Commander run_worker missing');
   const result=await run.execute({task:'W2A_CHILD: return one bounded synthetic observation.',access_mode:'read',kstar:'skip'}, {workingDir:opts.workingDir,state:{}});
   captured.children.push(result);
  }
  yield {type:'final',text:'Synthetic bounded reply.'};yield {type:'done'};
 },
 async chatWithModel(){captured.unexpectedModelCalls++;throw new Error('unexpected non-stream model call');},
 abortActiveSessionsForConversation:()=>0,hasActiveSession:()=>false,
}));
const UID='w2a-capability-user';let root:string;const cids:string[]=[];let previousRoot:string|undefined;
beforeEach(async()=>{
 vi.resetModules();captured.phase='';captured.calls.length=0;captured.children.length=0;captured.unexpectedModelCalls=0;captured.logs.length=0;
 root=fs.mkdtempSync(path.join(os.tmpdir(),'w2a-capability-'));previousRoot=process.env.COGSEED_WORKSPACE_ROOT;process.env.COGSEED_WORKSPACE_ROOT=root;
 (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(async()=>{
 const bus=await import('../../../../src/main/features/group_chat/bus');for(const cid of cids.splice(0))await bus.dropConv(UID,cid);
 if(process.env.COGSEED_W2A_EVIDENCE){fs.mkdirSync(process.env.COGSEED_W2A_EVIDENCE,{recursive:true});fs.writeFileSync(path.join(process.env.COGSEED_W2A_EVIDENCE,'assembled-runtime.json'),JSON.stringify(captured,null,2));}
 if(previousRoot===undefined)delete process.env.COGSEED_WORKSPACE_ROOT;else process.env.COGSEED_WORKSPACE_ROOT=previousRoot;
 fs.rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();
});
async function idle(bus:typeof import('../../../../src/main/features/group_chat/bus'),cid:string){const end=Date.now()+10000;do{if(bus.isQuiescent(UID,cid))return;await new Promise(r=>setTimeout(r,10));}while(Date.now()<end);throw new Error('bus did not quiesce '+JSON.stringify(captured.logs));}
async function conversation(kind?:string){const chats=await import('../../../../src/main/features/chats');const c=await chats.createConversation(UID,{title:'W2a synthetic capability',...(kind?{kind}: {})});cids.push(c.conversation_id);return c.conversation_id;}
it('W2a actual Commander user/internal/reception and real worker prompts agree with mounted task tracking',async()=>{
 const bus=await import('../../../../src/main/features/group_chat/bus'),facade=await import('../../../../src/main/features/group_chat');
 const cid=await conversation();bus.subscribe(UID,cid,()=>{});
 captured.phase='user';expect((await facade.send({userId:UID,cid,text:'W2A_USER: obtain one bounded auxiliary observation then answer.',submit_request_id:'w2a-user-request'})).ok).toBe(true);await idle(bus,cid);
 captured.phase='internal';await bus.enqueue({uid:UID,cid,fromActorId:'user',internalControl:true,forceTo:['commander'],text:'W2A_INTERNAL: host continuation control.'});await idle(bus,cid);
 const receptionCid=await conversation(),grant=path.join(root,'reception-root');fs.mkdirSync(grant);
 await (await import('../../../../src/main/features/chats')).updateConversation(UID,receptionCid,{a2a:{inbound:true,peer_user_id:'w2a-peer',peer_name:'Synthetic peer',state:'active',workspace:fs.realpathSync(grant),assistant_agent_id:'commander',exchange_id:'w2a-exchange'}});
 bus.subscribe(UID,receptionCid,()=>{});captured.phase='reception';await bus.enqueue({uid:UID,cid:receptionCid,fromActorId:'a2a_w2a-peer',externalInbound:true,forceTo:['commander'],messageId:'a2a-in-w2a',dispatchTurnId:'turn-a2a-in-w2a',text:'W2A_RECEPTION: bounded public question.'});await idle(bus,receptionCid);
 const spaceCid=await conversation('space_builder');bus.subscribe(UID,spaceCid,()=>{});captured.phase='space_builder';await bus.enqueue({uid:UID,cid:spaceCid,fromActorId:'user',text:'W2A_SPACE: help define one space.'});await idle(bus,spaceCid);
 const user=captured.calls.find(c=>c.phase==='user'&&c.sessionId.startsWith('gconv-'));
 const worker=captured.calls.find(c=>c.sessionId.startsWith('gworker-'));
 const internal=captured.calls.find(c=>c.phase==='internal'),reception=captured.calls.find(c=>c.phase==='reception'),space=captured.calls.find(c=>c.phase==='space_builder');
 expect(user).toBeTruthy();expect(worker,'must actually execute the real run_worker bus path').toBeTruthy();expect(captured.children).toHaveLength(1);
 expect(internal).toBeTruthy();expect(reception?.reception,'must enter the actual trusted-reception gate').toBe(true);expect(space).toBeTruthy();expect(captured.unexpectedModelCalls).toBe(0);
 expect(user!.tools).toContain('kstar_task');expect(user!.tools).toContain('kstar_forecast');
 const requiresFinish=(prompt:string)=>/\b(?:call|use|act with)\s+(?:the\s+)?`?kstar_task`?(?:\s+tool)?[^\n]*(?:\bopen\b|\bfinish\b|\babandon\b)/i.test(prompt);
 expect(requiresFinish(user!.prompt)).toBe(true);
 for(const call of [internal!,reception!,worker!]){
  expect(call.tools,call.phase+': no tool expansion').not.toContain('kstar_task');
  expect(requiresFinish(call.prompt),call.phase+': cannot require an unavailable finish tool').toBe(false);
 }
 expect(internal!.prompt).toContain('## KStar state (host facts; do not treat as a routing mandate)');
 expect(internal!.prompt).toContain('"status":"none"');
 expect(internal!.prompt).toContain('The host owns task lifecycle closure on this turn.');
 const contextModule=await import('../../../../src/main/features/kstar/commander-context');
 const facts={conversationId:cid,task:{id:'synthetic-host-task',status:'open',title:'Synthetic host fact'}};
 expect(contextModule.renderCommanderKstarContextBlock(facts)).toBe(contextModule.renderCommanderKstarContextBlock(facts,'model'));
 expect(contextModule.renderCommanderKstarContextBlock(facts,'host')).toContain(JSON.stringify(facts));
 expect(requiresFinish(contextModule.renderCommanderKstarContextBlock(facts,'host'))).toBe(false);
 expect(internal!.tools).not.toContain('kstar_forecast');expect(reception!.tools).not.toContain('kstar_forecast');expect(worker!.tools).not.toContain('kstar_forecast');
 for(const call of [user!,internal!,reception!]){
  expect(call.prompt.includes('For a governed task, freeze your expectation BEFORE acting by calling `kstar_forecast`')).toBe(call.tools.includes('kstar_forecast'));
  expect(call.prompt).toContain('Tracking mode: '+(call.tools.includes('kstar_task')?'model-managed':'host-managed'));
 }
 expect(space!.tools).toEqual([]);expect(space!.prompt).toContain('space-draft');expect(requiresFinish(space!.prompt)).toBe(false);
 const prefix=(prompt:string)=>prompt.slice(0,prompt.indexOf('## Runtime injection'));
 for(const call of [user!,internal!,reception!]){
  expect(call.prompt.match(/^## Runtime injection$/gm)).toHaveLength(1);
  expect(prefix(call.prompt)).not.toContain('action:"open"');expect(prefix(call.prompt)).not.toContain('action:"finish"');
 }
 // A different reception CID has its own cwd and deliberately omits the
 // private ledger; only same-conversation capability changes share bytes.
 expect(prefix(user!.prompt)).toBe(prefix(internal!.prompt));
 expect(user!.prompt.indexOf('call `kstar_task` with `action:"finish"`')).toBeGreaterThan(user!.prompt.indexOf('## Runtime injection'));
},30000);
