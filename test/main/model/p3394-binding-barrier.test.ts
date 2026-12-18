import {it,expect,vi,beforeEach,afterEach} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const mocks=vi.hoisted(()=>({bind:vi.fn(),send:vi.fn()}));
vi.mock('../../../src/main/features/p3394_bridge/app-wiring',()=>({
 getP3394BridgeInfo:()=>null,getP3394BridgeHandle:()=>({bindSessionCid:mocks.bind,registry:{list:()=>[]}}),getP3394OutboundHub:vi.fn().mockReturnValue({sendAndWait:mocks.send}),
 resolveP3394Peer:()=>({ok:true,agent_id:'peer'}),listP3394Peers:()=>[]
}));
import {createP3394Tools} from '../../../src/main/model/core-agent/p3394-tools';
let scratch:string,previous:string|undefined;
beforeEach(()=>{scratch=fs.mkdtempSync(path.join(os.tmpdir(),'sdk-p3394-binding-'));previous=process.env.COGSEED_VARIANT_BASE_DIR;process.env.COGSEED_VARIANT_BASE_DIR=scratch;mocks.bind.mockReset().mockResolvedValue(undefined);mocks.send.mockReset().mockResolvedValue({text:'synthetic answer'});});
afterEach(()=>{if(previous===undefined)delete process.env.COGSEED_VARIANT_BASE_DIR;else process.env.COGSEED_VARIANT_BASE_DIR=previous;fs.rmSync(scratch,{recursive:true,force:true});});
const tool=()=>createP3394Tools({userId:'sdk-bind-user',cid:'conversation',turnId:'ui-turn'}).find(t=>t.name==='p3394_send')!;
it('waits for durable original-conversation association before any SDK outbound send',async()=>{
 let release!:()=>void;mocks.bind.mockReturnValue(new Promise<void>(r=>{release=r;}));
 const pending=tool().execute({peer:'peer',message:'bounded task'},{state:{}});
 await vi.waitFor(()=>expect(mocks.bind).toHaveBeenCalled());expect(mocks.send).not.toHaveBeenCalled();release();
 expect((await pending).isError).not.toBe(true);expect(mocks.send).toHaveBeenCalledTimes(1);
});
it('does not send if durable association fails',async()=>{
 const failure=Promise.reject(new Error('binding failed'));void failure.catch(()=>{});mocks.bind.mockReturnValue(failure);
 const result=await tool().execute({peer:'peer',message:'bounded task'},{state:{}});
 expect(result.isError).toBe(true);expect(mocks.send).not.toHaveBeenCalled();
});
it('propagates SDK stop signal into the existing Hub waiter',async()=>{
 const signal=new AbortController().signal;await tool().execute({peer:'peer',message:'bounded task'},{state:{},signal});
 expect(mocks.send.mock.calls[0][3]).toMatchObject({signal});
});

it('lists the sessions written by this SDK account/conversation and isolates the same cid in another account',async()=>{
 const a=createP3394Tools({userId:'sdk-bind-user',cid:'conversation',turnId:'a'});
 const b=createP3394Tools({userId:'sdk-other-user',cid:'conversation',turnId:'b'});
 await a.find(t=>t.name==='p3394_send')!.execute({peer:'peer',message:'task A'},{state:{}});
 await b.find(t=>t.name==='p3394_send')!.execute({peer:'peer',message:'task B'},{state:{}});
 const own=JSON.parse((await a.find(t=>t.name==='p3394_sessions')!.execute({},{state:{}})).content).sessions;
 const other=JSON.parse((await b.find(t=>t.name==='p3394_sessions')!.execute({},{state:{}})).content).sessions;
 expect(own).toHaveLength(1);expect(other).toHaveLength(1);
 expect(own[0].session_id).toBe(mocks.send.mock.calls[0][1].session_id);
 expect(other[0].session_id).toBe(mocks.send.mock.calls[1][1].session_id);
 expect(own[0].session_id).not.toBe(other[0].session_id);
});
