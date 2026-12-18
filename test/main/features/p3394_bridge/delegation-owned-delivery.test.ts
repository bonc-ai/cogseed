import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import { P3394HttpChannel } from '../../../../src/main/features/p3394_bridge/http-channel';
import * as outbox from '../../../../src/main/features/p3394_bridge/outbound-outbox';
const binding = { uid: 'u1', cid: 'conversation', actorId: 'reimbursement-bot', parentTaskId: 'cogseed-task-parent' };
const wire:any = {spec_version:'p3394/1.0',message_id:'message',session_id:'session',task_id:'remote-task',kind:'task',performative:'request',sender:{agent_id:'cogseed'},recipients:[{agent_id:'peer'}],payload:{parts:[{type:'text',text:'synthetic task'}]},idempotency_key:'idem'};
let scratch:string, previous:string|undefined, hub:P3394OutboundHub, generation:number, dial:ReturnType<typeof vi.spyOn>, send:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{
 scratch=fs.mkdtempSync(path.join(os.tmpdir(),'pb-owned-delivery-'));previous=process.env.COGSEED_VARIANT_BASE_DIR;process.env.COGSEED_VARIANT_BASE_DIR=scratch;
 generation=0;dial=vi.spyOn(P3394HttpChannel.prototype,'negotiate').mockResolvedValue({ok:true,peer_agent_id:'peer'} as any);
 send=vi.spyOn(P3394HttpChannel.prototype,'send').mockResolvedValue({ok:true} as any);
 hub=new P3394OutboundHub({listPeers:()=>[{identity:{agent_id:'peer'},endpoints:['http://127.0.0.1:1']} as any],userId:()=> 'u1',captureAccountGuard:()=>{const g=generation;return()=>{if(g!==generation)throw new Error('account generation changed');};}});
});
afterEach(async()=>{await hub.close();vi.restoreAllMocks();if(previous===undefined)delete process.env.COGSEED_VARIANT_BASE_DIR;else process.env.COGSEED_VARIANT_BASE_DIR=previous;fs.rmSync(scratch,{recursive:true,force:true});});
const options=()=>({delegationBinding:binding,authorize:()=>{}});
describe('BOT09 owned one-way task delivery',()=>{
 it('retains original wire through delivery/compaction and never generic-replays it',async()=>{
  await (hub as any).sendOnce('peer',wire,undefined,options());
  outbox.compactOutboxFile(outbox.outboxFilePath());
  expect(outbox.outboxListRecords()).toMatchObject([{envelope:wire,delegationBinding:binding,status:'completed'}]);
  expect(outbox.outboxListForReplay()).toEqual([]);expect(send).toHaveBeenCalledTimes(1);
  await expect((hub as any).sendOnce('peer',wire,undefined,options())).rejects.toThrow(/already_submitted/);expect(send).toHaveBeenCalledTimes(1);
 });
 it('checks the captured account generation after dial including switch-away/back',async()=>{
  dial.mockImplementation(async()=>{generation+=2;return {ok:true,peer_agent_id:'peer'} as any;});
  await expect((hub as any).sendOnce('peer',wire,undefined,options())).rejects.toThrow(/generation/);
  expect(send).not.toHaveBeenCalled();expect(outbox.outboxListForReplay()).toEqual([]);
 });
 it('checks original caller authorization again after dial',async()=>{
  let live=true;dial.mockImplementation(async()=>{live=false;return {ok:true,peer_agent_id:'peer'} as any;});
  await expect((hub as any).sendOnce('peer',wire,undefined,{delegationBinding:binding,authorize:()=>{if(!live)throw new Error('caller revoked');}})).rejects.toThrow(/revoked/);
  expect(send).not.toHaveBeenCalled();
 });
 it('retains an ambiguous wire attempt without replay or duplicate send',async()=>{
  send.mockRejectedValue(new Error('connection lost'));
  await expect((hub as any).sendOnce('peer',wire,undefined,options())).rejects.toThrow(/connection lost/);
  outbox.compactOutboxFile(outbox.outboxFilePath());expect(outbox.outboxListRecords()[0].envelope).toEqual(wire);expect(outbox.outboxListForReplay()).toEqual([]);
 });
 it('refuses a different negotiated endpoint identity before sending',async()=>{
  dial.mockResolvedValue({ok:true,peer_agent_id:'another-peer'} as any);
  await expect((hub as any).sendOnce('peer',wire,undefined,options())).rejects.toThrow(/peer/);expect(send).not.toHaveBeenCalled();
 });

 it('never downgrades a delegation origin into another account background job',async()=>{
  await (hub as any).sendOnce('peer',wire,undefined,options());
  const {backgroundJobId}=await import('../../../../src/main/features/p3394_bridge/background-jobs');
  const {getBackgroundJob}=await import('../../../../src/main/features/p3394_bridge/background-job-store');
  const result:any={...wire,message_id:'late-result',reply_to:wire.message_id,kind:'message',performative:'inform',sender:{agent_id:'peer'},recipients:[{agent_id:'cogseed'}],idempotency_key:'late',extensions:{background:{phase:'finished',job_id:backgroundJobId('peer',wire.task_id),outcome:'completed',summary:'original result'}}};
  await hub.close();hub=new P3394OutboundHub({listPeers:()=>[],userId:()=> 'u2'});
  await expect(hub.deliverBackgroundResultAwaited(result)).rejects.toThrow(/delegation/);
  expect(getBackgroundJob('u2',result.extensions.background.job_id)).toBeFalsy();
 });

 it('rejects real torn-status ownership plus corrupt cloud mapping instead of a new executor path',async()=>{
  await (hub as any).sendOnce('peer',wire,undefined,options());
  const file=outbox.outboxFilePath();const snapshots=fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter(e=>e.kind==='envelope');
  fs.writeFileSync(file,snapshots.map(e=>JSON.stringify(e)).join('\n')+'\n');
  const {userPersonalBotDelegationFile}=await import('../../../../src/main/paths');
  const mapping=userPersonalBotDelegationFile('u1',binding.parentTaskId);fs.mkdirSync(path.dirname(mapping),{recursive:true});fs.writeFileSync(mapping,'{bad-json');
  try{
   const {findDelegationByProtocolTask}=await import('../../../../src/main/features/personal_bot_delegation');
   const {consumeDelegationIngress}=await import('../../../../src/main/features/p3394_bridge/delegation-ingress');
   const admit=vi.fn(()=>({ok:true}));const consume=vi.fn(async()=>true);
   const result=await consumeDelegationIngress('u1',{...wire,message_id:'reply',reply_to:wire.message_id,sender:{agent_id:'peer'},recipients:[{agent_id:'cogseed'}]} as any,
    {find:findDelegationByProtocolTask,records:outbox.outboxListRecords,admit,consume,assertCurrent:()=>{}});
   expect(result).toMatchObject({ok:false});expect(admit).not.toHaveBeenCalled();expect(consume).not.toHaveBeenCalled();
  }finally{fs.rmSync(mapping,{force:true});}
 });

});
