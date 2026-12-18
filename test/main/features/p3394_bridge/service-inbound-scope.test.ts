import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import * as fs from 'node:fs';import * as os from 'node:os';import * as path from 'node:path';import * as crypto from 'node:crypto';
let root:string,previous:string|undefined,generation=1;
let hub:any={accountId:'owner-account',sessionId:'fixture',generation:1};
vi.mock('../../../../src/main/features/hub_account/transport',()=>({currentHubIdentity:()=>hub,isHubIdentityCurrent:(_uid,scope)=>hub===scope}));
vi.mock('../../../../src/main/model/core-agent/session-store',()=>({captureSessionAccountGuard:()=>{const epoch=generation;return()=>{if(epoch!==generation)throw new Error('generation changed');};}}));
vi.mock('../../../../src/main/features/contacts/store',()=>({getCachedContact:async(_uid,id)=>id==='peer-account'?{userId:id,name:'Peer'}:null}));
vi.mock('../../../../src/main/util/local-secret-store',()=>({encryptLocalSecret:(_c,value)=>Buffer.from(value).toString('base64'),decryptLocalSecret:(_c,value)=>Buffer.from(value,'base64').toString()}));
vi.mock('../../../../src/main/features/agents',()=>({getAgentRuntimeSpecForUser:async(uid,id)=>{const p=await import('../../../../src/main/paths');try{return JSON.parse(fs.readFileSync(p.agentDefinitionFile(uid,id),'utf8'));}catch{return null;}},getAgentForUser:async(_uid,id)=>({agent_id:id})}));
beforeEach(async()=>{root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'receiver-exact-scope-')));previous=process.env.COGSEED_WORKSPACE_ROOT;process.env.COGSEED_WORKSPACE_ROOT=root;generation=1;hub={accountId:'owner-account',sessionId:'fixture',generation:1};vi.resetModules();
  const p=await import('../../../../src/main/paths');for(const id of ['native-one','native-two']){const file=p.agentDefinitionFile('uid',id);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({agent_id:id,name:'Same name',enabled:true,runtime:{kind:'in_process'}}));}
  fs.mkdirSync(path.join(root,'first'));fs.mkdirSync(path.join(root,'second'));
});
afterEach(()=>{if(previous===undefined)delete process.env.COGSEED_WORKSPACE_ROOT;else process.env.COGSEED_WORKSPACE_ROOT=previous;fs.rmSync(root,{recursive:true,force:true});});
it('production inbound authority selects exact signed grant/digest among multiple workspace scopes and same-name BOTs',async()=>{
 const owner=await import('../../../../src/main/features/p3394_bridge/service-execution-grants');const store=await import('../../../../src/main/features/contacts/service-authorizations');
 const identity=await import('../../../../src/main/features/p3394_bridge/service-identity');const inbound=await import('../../../../src/main/features/p3394_bridge/service-admission');
 const pair=crypto.generateKeyPairSync('ed25519');const pin=await store.confirmServicePeer('uid',{peerAccountId:'peer-account',peerBotId:'remote',applicationId:'cogseed',endpoint:'https://unused.invalid',publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString(),confirmation:'owner-confirmed'});
 const target={accountId:'owner-account',botId:'native-one',applicationId:'cogseed'};const guard=()=>{};const grants=[];
 for(const workspace of ['first','second']){const selection={pinId:pin.id,targetBotId:'native-one',capability:owner.SERVICE_EXECUTION_CAPABILITY,workspace:path.join(root,workspace),expiresAt:new Date(Date.now()+120000).toISOString()};const preview=await owner.previewServiceExecutionGrant('uid',selection,guard);grants.push(await owner.confirmServiceExecutionGrant('uid',{...selection,expectedPreviewSnapshot:preview.snapshot,confirmation:'owner-confirmed'},guard));}
 const wire:any={spec_version:'p3394/1.0',message_id:'request',session_id:'session',task_id:'task',idempotency_key:'request',kind:'task',performative:'request',sender:{agent_id:identity.publicServiceAgentId(pin)},recipients:[{agent_id:identity.publicServiceAgentId(target)}],payload:{parts:[{type:'text',text:'summary'}]},extensions:{service_capability:owner.SERVICE_EXECUTION_CAPABILITY,service_grant_id:grants[1].receipt.grant.id,service_scope_digest:grants[1].execution.scopeDigest}};
 const auth={kind:'service-bot' as const,pin,target};const admitted=await inbound.captureServiceInboundRequest('uid',wire,auth,guard);expect(admitted.grant.execution.workspaceRoot).toBe(path.join(root,'second'));
 for(const patch of [{service_grant_id:undefined},{service_scope_digest:undefined},{service_scope_digest:grants[0].execution.scopeDigest}])await expect(inbound.captureServiceInboundRequest('uid',{...wire,extensions:{...wire.extensions,...patch}},auth,guard)).rejects.toThrow();
 const other={...target,botId:'native-two'};await expect(inbound.captureServiceInboundRequest('uid',{...wire,recipients:[{agent_id:identity.publicServiceAgentId(other)}]},{...auth,target:other},guard)).rejects.toThrow();
 const old=await store.approveServiceGrant('uid',{pinId:pin.id,targetBotId:'native-one',capability:owner.SERVICE_EXECUTION_CAPABILITY,expiresAt:new Date(Date.now()+120000).toISOString(),confirmation:'owner-confirmed'});
 await expect(inbound.captureServiceInboundRequest('uid',{...wire,extensions:{...wire.extensions,service_grant_id:old.grant.id}},auth,guard)).rejects.toThrow();
 await store.revokeServiceGrant('uid',grants[1].receipt.grant.id);expect(await inbound.authorizeServiceRequest('uid',wire,auth,guard)).toBe(false);
});
