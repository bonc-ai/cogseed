/** Real owner grant/context/bus/controller/task+Runtime-log receipt/receiver/hub
 * chain. Only native model execution and HTTP request sockets are synthetic;
 * no product model, listening port, remote account or real grant is used. */
import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import * as fs from 'node:fs';import * as path from 'node:path';import * as os from 'node:os';import * as crypto from 'node:crypto';import { EventEmitter } from 'node:events';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
const uid='receiver-native-owner';let root:string,previous:string|undefined,previousVariant:string|undefined;
const native=vi.hoisted(()=>({failed:false,calls:[] as any[]}));
const hubIdentity={accountId:'local-owner',sessionId:'synthetic',generation:1};
vi.mock('../../../../src/main/features/hub_account/transport',()=>({currentHubIdentity:()=>hubIdentity,isHubIdentityCurrent:(_uid,scope)=>scope===hubIdentity}));
vi.mock('../../../../src/main/features/contacts/store',()=>({getCachedContact:async(_uid,id)=>id==='remote-owner'?{userId:id,name:'Synthetic peer'}:null}));
vi.mock('../../../../src/main/util/local-secret-store',()=>({encryptLocalSecret:(_c,value)=>Buffer.from(value).toString('base64'),decryptLocalSecret:(_c,value)=>Buffer.from(value,'base64').toString()}));
vi.mock('../../../../src/main/features/cogseed_runtime',()=>({cogseedAgentRuntime:{
 async *run(userId,input,opts){native.calls.push({userId,input,opts});const store=await import('../../../../src/main/features/cogseed_runtime/store');const runId='run_receiver_native';
 const event:any={type:native.failed?'error':'result',request_id:input.request_id,runtime_session_id:input.runtime_session_id,status:native.failed?'failed':'completed',
 ...(native.failed?{error:'Synthetic native failure'}:{text:'Verified actual native summary'}),metadata:{runtime_run_id:runId,...(native.failed?{code:'synthetic_receiver_failure'}:{})}};
 await store.writeRuntimeRunMeta(userId,runId,{run_id:runId,request_id:input.request_id,runtime_session_id:input.runtime_session_id,status:native.failed?'failed':'completed',created_at:new Date().toISOString()});
 await store.appendRuntimeRunEvent(userId,runId,event);yield event;
 },async shutdown(){}
}}));
let receiver:any,hub:any;
beforeEach(async()=>{previous=process.env.COGSEED_WORKSPACE_ROOT;previousVariant=process.env.COGSEED_VARIANT_BASE_DIR;root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'service-receiver-native-')));process.env.COGSEED_WORKSPACE_ROOT=root;process.env.COGSEED_VARIANT_BASE_DIR=root;vi.resetModules();native.calls=[];native.failed=false;
 (await import('../../../../src/main/features/users')).activateUser(uid);
 const file=(await import('../../../../src/main/paths')).agentDefinitionFile(uid,'native-target');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({agent_id:'native-target',name:'Same display name',enabled:true,workflow:'Summarize the granted workspace',runtime:{kind:'in_process'},skill_list:['private-skill']}));
 fs.mkdirSync(path.join(root,'approved'));fs.writeFileSync(path.join(root,'approved','input.txt'),'Synthetic allowed material');
});
afterEach(async()=>{receiver?.close();await hub?.close();await drainMainRuntimeForTest(uid);vi.restoreAllMocks();if(previous===undefined)delete process.env.COGSEED_WORKSPACE_ROOT;else process.env.COGSEED_WORKSPACE_ROOT=previous;if(previousVariant===undefined)delete process.env.COGSEED_VARIANT_BASE_DIR;else process.env.COGSEED_VARIANT_BASE_DIR=previousVariant;fs.rmSync(root,{recursive:true,force:true});});
it.each(['completed','failed'])('actual receiver -> exact guest native task -> %s proof -> signed hub/outbox terminal',async state=>{
 native.failed=state==='failed';
 const owner=await import('../../../../src/main/features/p3394_bridge/service-execution-grants');const auth=await import('../../../../src/main/features/contacts/service-authorizations');const identity=await import('../../../../src/main/features/p3394_bridge/service-identity');
 const remote=crypto.generateKeyPairSync('ed25519');const remoteKey=remote.privateKey.export({type:'pkcs8',format:'pem'}).toString();
 const pin=await auth.confirmServicePeer(uid,{peerAccountId:'remote-owner',peerBotId:'remote-bot',applicationId:'cogseed',endpoint:'https://fixture.invalid',publicKey:remote.publicKey.export({type:'spki',format:'pem'}).toString(),confirmation:'owner-confirmed'});
 const remoteNodes=await import('../../../../src/main/features/p3394_bridge/remote-nodes');expect(remoteNodes.addRemoteNode({endpoint:pin.endpoint,token:'synthetic-existing-token',expected_identity:'cogseed'}).ok).toBe(true);
 const selection={pinId:pin.id,targetBotId:'native-target',capability:owner.SERVICE_EXECUTION_CAPABILITY,workspace:path.join(root,'approved'),expiresAt:new Date(Date.now()+120000).toISOString()};
 const preview=await owner.previewServiceExecutionGrant(uid,selection,()=>{});const grant=await owner.confirmServiceExecutionGrant(uid,{...selection,expectedPreviewSnapshot:preview.snapshot,confirmation:'owner-confirmed'},()=>{});
 const target={accountId:'local-owner',botId:'native-target',applicationId:'cogseed'};
 const manifestResult=(await import('../../../../src/main/features/p3394_bridge/manifest')).buildP3394BridgeManifest({agent_id:'cogseed',name:'Synthetic peer',description_zh:'',description_en:'',workflow:'',category:'general'} as never);if(!manifestResult.ok)throw new Error('manifest');
 const {P3394HttpChannel}=await import('../../../../src/main/features/p3394_bridge/http-channel');const frames:any[]=[];
 vi.spyOn(P3394HttpChannel.prototype as any,'requestFor').mockImplementation((_url,method,_path,dial,proof)=>{
   const req:any=new EventEmitter();req.setTimeout=()=>{};req.destroy=()=>{};
   req.end=(body?:string)=>{if(method==='POST')frames.push({wire:JSON.parse(body!).envelope,proof});const res:any=new EventEmitter();res.statusCode=200;
    queueMicrotask(()=>{req.emit('response',res);res.emit('data',Buffer.from(JSON.stringify(method==='GET'?{ok:true,manifest:manifestResult.manifest,identity_proof:identity.signServiceChallenge(pin,(dial as any).serviceChallenge,remoteKey)}:{ok:true})));res.emit('end');});};return req;
 });
 const {P3394OutboundHub}=await import('../../../../src/main/features/p3394_bridge/outbound-hub');hub=new P3394OutboundHub({userId:()=>uid,listPeers:()=>[{identity:{agent_id:identity.publicServiceAgentId(pin),display_name:'Same display name'},aliases:[],manifest:manifestResult.manifest,endpoints:[pin.endpoint],service_pin_id:pin.id,updated_at:'fixture'} as never]});
 const bus=await import('../../../../src/main/features/group_chat/bus');const {P3394ServiceReceiver}=await import('../../../../src/main/features/p3394_bridge/service-receiver');receiver=new P3394ServiceReceiver({userId:uid,assertCurrent:()=>{},bus,sendOnce:hub.sendOnce.bind(hub)});
 const wire:any={spec_version:'p3394/1.0',message_id:'original',session_id:'original-session',task_id:'original-task',idempotency_key:'original',kind:'task',performative:'request',sender:{agent_id:identity.publicServiceAgentId(pin)},recipients:[{agent_id:identity.publicServiceAgentId(target)}],payload:{parts:[{type:'text',text:'Summarize only approved files'}]},extensions:{service_capability:owner.SERVICE_EXECUTION_CAPABILITY,service_grant_id:grant.receipt.grant.id,service_scope_digest:grant.execution.scopeDigest}};
 await receiver.receive(wire,{kind:'service-bot',pin,target});const {P3394ServiceAssociationStore}=await import('../../../../src/main/features/p3394_bridge/service-execution-associations');const ledger=new P3394ServiceAssociationStore({assertCurrent:()=>{}});const row=(await ledger.read(uid)).calls[0];
 await vi.waitFor(()=>expect(bus.isQuiescent(uid,row.conversationId!)).toBe(true));await receiver.recover();
 await vi.waitFor(()=>expect(frames).toHaveLength(1));expect(native.calls).toHaveLength(1);expect(native.calls[0].input).toMatchObject({service_execution:true,agent_id:'native-target',working_dir:selection.workspace,allowed_skill_ids:[],attachments:[],request_id:'req-groupchat-turn-'+row.call.dispatchTurnId});
 expect(native.calls[0].opts.allowedRoots).toEqual([selection.workspace]);
 expect(frames[0].wire).toMatchObject({kind:'message',performative:state==='failed'?'error':'response',session_id:'original-session',task_id:'original-task',reply_to:'original',extensions:{service_result:{status:state,grant_id:grant.receipt.grant.id,scope_digest:grant.execution.scopeDigest}}});
 const signer=await auth.localServiceSigningKey(uid,'native-target');expect(identity.verifyServiceEnvelope(frames[0].wire,frames[0].proof,{...pin,...target,publicKey:signer!.publicKey},pin,pin.endpoint)).toBe(true);
 const outbox=await import('../../../../src/main/features/p3394_bridge/outbound-outbox');expect(outbox.outboxListRecords()).toMatchObject([{status:'completed',serviceBinding:{uid,cid:row.conversationId,actorId:'native-target',sourceMessageId:row.call.sourceMessageId,turnId:row.call.dispatchTurnId,direction:'response'}}]);expect(outbox.outboxListForReplay()).toEqual([]);
 await receiver.recover();await receiver.receive(wire,{kind:'service-bot',pin,target});expect(native.calls).toHaveLength(1);expect(frames).toHaveLength(1);
});
