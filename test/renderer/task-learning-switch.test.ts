import {describe,it,expect} from 'vitest';
import fs from 'node:fs';import path from 'node:path';import vm from 'node:vm';import ts from 'typescript';
const root=path.resolve(__dirname,'../..');
const source=fs.readFileSync(path.join(root,'src/renderer/modules/conversation.js'),'utf8');
const parsed=ts.createSourceFile('conversation.js',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
const helper=fs.readFileSync(path.join(root,'src/renderer/modules/composer-draft-state.js'),'utf8');
function receiptHarness(){
 const listeners=new Map<string,Array<(e:any)=>void>>();const elements:any={'chat-input':{id:'chat-input',value:'old'},'new-chat-input':{id:'new-chat-input',value:'old'}};
 const state:any={attachments:[],composer:{members:[{id:'a',kind:'agent'}],sourceConfigs:{}},exec:null,recipient:{kind:'agent',id:'a'},space:'',evaluated:0,restored:[]};
 const add=(type:string,fn:any)=>listeners.set(type,[...(listeners.get(type)||[]),fn]);
 const c:any={currentUserId:'w2b1-user',currentCid:'cid-a',currentView:'new-chat',Map,Date,Math,JSON,document:{addEventListener:add,getElementById:(id:string)=>elements[id]||null},
  window:{addEventListener:add,getNewTaskAssistant:()=>({agent_id:state.recipient.id}),getNewChatSpaceId:()=>state.space,composerMembers:{draftSelectionSnapshot:()=>state.composer}},
  _evaluateAutoRecipient:()=>{state.evaluated++;}, _recipientDraftPick:()=>null,
  _chatAttachList:()=>state.attachments,_getQuotes:()=>[],getChatRecipient:()=>state.recipient,getExecOverride:()=>state.exec,_activeRecipient:()=>state.recipient};
 vm.createContext(c);
 const keyFunction=parsed.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='_newTaskDraftKey')!;
 vm.runInContext(keyFunction.getText(parsed),c);c.window.composerNewTaskKey=()=>c._newTaskDraftKey();
 vm.runInContext(helper,c);
 const start=source.indexOf('const _submitIntentByCid ='),end=source.indexOf('/** 去掉点名标记',start);vm.runInContext(source.slice(start,end),c);
 // Observe recovery through its existing seam; production fixture covers DOM restoration.
 c._restorePendingSubmitDraft=(_cid:string,draft:any)=>state.restored.push(draft);
 return {c,state,elements,api:c.window.composerDraftState,emit(type:string,target:any,detail:any={target:'conversation'}){for(const fn of listeners.get(type)||[])fn({target,detail});}};
}
describe('automatic task learning',()=>{
 it('removes the learning switch hosts and legacy script from the production page',()=>{
  const html=fs.readFileSync(path.join(root,'src/renderer/index.html'),'utf8');
  expect(html).not.toContain('task-learning-switch');
  expect(html).toContain('modules/composer-draft-state.js');
  const h=receiptHarness();expect(h.c.window.taskLearningSwitch).toBeUndefined();
  for(const method of ['get','set','render','accepted'])expect(h.api[method]).toBeUndefined();
 });
 it('leaves new, direct and queued submission learning metadata to the host',()=>{
  for(const name of ['_submitNewChatIntent','handleChatSubmit']){
   const fn=parsed.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name)!;
   expect(fn.getText(parsed)).not.toContain('exclude_from_learning');
   expect(fn.getText(parsed)).not.toContain('learningChoice');
  }
  const h=receiptHarness();const draft=h.c._clonePendingSubmitDraft({text:'old',exclude_from_learning:true,learningKey:'old-key'});
  expect(draft).not.toHaveProperty('exclude_from_learning');expect(draft).not.toHaveProperty('learningKey');
 });
 it('freezes the complete transport identity across retries and account changes',()=>{
  const h=receiptHarness(),envelope={content:'same text',attachments:['one.txt'],recipient_agent_id:'a'};
  const id=h.c._submitRequestIdFor('cid-a',envelope);expect(h.c._submitRequestIdFor('cid-a',structuredClone(envelope))).toBe(id);
  expect(h.c._submitRequestIdFor('cid-a',{...envelope,attachments:['two.txt']})).not.toBe(id);
  const frozen=h.c._clonePendingSubmitDraft({text:'same text',envelope});envelope.attachments.push('late.txt');expect(frozen.envelope.attachments).toEqual(['one.txt']);
  h.c.currentUserId='other';expect(h.c._submitRequestIdFor('cid-a',envelope)).not.toBe(id);
 });
});
describe('composer host form ownership',()=>{
 it('rejects older form repaints and preserves replacement identity across exact receipts',()=>{
  const h=receiptHarness(),old={_msg_id:'old',run_id:'old-run'},newer={_msg_id:'new',run_id:'new-run',task_learning_unresolved:true};
  h.api.bindMessage('conversation',old);const prior=h.api.captureMessage('conversation',old);
  h.api.bindMessage('conversation',newer);const current=h.api.captureMessage('conversation',newer);
  expect(h.api.bindMessage('conversation',old,prior)).toBe(false);
  expect(h.api.releaseMessage('conversation',old,prior)).toBe(false);
  expect(h.api.bindMessage('conversation',newer,current)).toBe(true);
  expect(h.api.captureMessage('conversation',newer)).toEqual(current);
  expect(h.api.releaseMessage('conversation',{...newer,_msg_id:'wrong'},current)).toBe(false);
  expect(h.api.releaseMessage('conversation',newer,current)).toBe(true);
  expect(h.api.captureMessage('conversation')).toBeNull();
 });
 it('settles its original CID only and rejects recycled forms or account epochs',()=>{
  const h=receiptHarness(),message={_msg_id:'persistent-form',run_id:'persistent-run',task_learning_deny_refs:[{version:1}]};
  h.api.bindMessage('conversation',message);const old=h.api.captureMessage('conversation',message);
  h.c.currentCid='cid-b';h.api.bindMessage('conversation',message);
  expect(h.api.releaseMessage('conversation',message,old)).toBe(true);
  expect(h.api.captureMessage('conversation',message)).toBeTruthy();
  h.c.currentCid='cid-a';expect(h.api.captureMessage('conversation')).toBeNull();
  h.api.bindMessage('conversation',message);const priorEpoch=h.api.captureMessage('conversation',message);
  h.c.currentUserId='other';h.api.bindMessage('conversation',message);
  h.c.currentUserId='w2b1-user';h.api.bindMessage('conversation',message);
  expect(h.api.releaseMessage('conversation',message,priorEpoch)).toBe(false);
  const current=h.api.captureMessage('conversation',message);
  h.api.bindMessage('conversation',null);h.api.bindMessage('conversation',message);
  expect(h.api.releaseMessage('conversation',message,current)).toBe(false);
  expect(h.api.releaseMessage('conversation',message)).toBe(false);
  expect(message.task_learning_deny_refs).toEqual([{version:1}]);
 });
});
describe('composer draft receipt fence',()=>{
 it('ignores display names but fences text, text returned to old bytes, attachments, members and configs',()=>{
  for(const target of ['conversation','new-chat'])for(const atom of ['text','text-returned','attachments','members','config']){
   const h=receiptHarness();h.state.composer.members[0].name='Original';
   const fence=h.api.capture(target,'submitted');
   h.state.composer.members[0].name='Renamed';expect(h.api.owns(target,fence)).toBe(true);
   const input=h.elements[target==='new-chat'?'new-chat-input':'chat-input'];
   if(atom==='text'||atom==='text-returned'){input.value='next draft';h.emit('input',input);}
   if(atom==='text-returned'){input.value='old';h.emit('input',input);}
   if(atom==='attachments')h.state.attachments=[{name:'later.txt',status:'ready'}];
   if(atom==='members')h.state.composer={members:[{id:'b',kind:'agent'}],sourceConfigs:{}};
   if(atom==='config')h.state.exec={provider:'fixture',model:'later'};
   expect(h.api.owns(target,fence),target+':'+atom).toBe(false);
  }
 });
 it('applies accepted roster/floor updates only to the unchanged submitted draft',()=>{
  for(const newer of [false,true]){
   const h=receiptHarness(),pending=h.c._freezeSubmitTransport('cid-a','old',{}, {text:'old'});
   h.c._armPendingSubmitDraft('cid-a',pending.id);
   if(newer){h.elements['chat-input'].value='newer';h.emit('input',h.elements['chat-input']);}
   expect(h.c._settlePendingSubmitDraft('cid-a',pending.id,{accepted:true,cid:'cid-a',submit_request_id:pending.id})).toBe(true);
   expect(h.state.evaluated).toBe(newer?0:1);expect(h.state.restored).toEqual([]);
   expect(h.elements['chat-input'].value).toBe(newer?'newer':'old');
  }
 });
 it('restores uncertain submissions only while they own the composer and requires exact acceptance',()=>{
  for(const newer of [false,true]){
   const h=receiptHarness(),pending=h.c._freezeSubmitTransport('cid-a','old',{attachments:['one.txt']},{text:'old'});
   if(newer){h.elements['chat-input'].value='next';h.emit('input',h.elements['chat-input']);}
   expect(h.c._settlePendingSubmitDraft('cid-a',pending.id,{accepted:true,cid:'wrong',submit_request_id:pending.id})).toBe(false);
   expect(h.state.restored).toHaveLength(newer?0:1);expect(h.state.evaluated).toBe(0);
   const retry=h.c._freezeSubmitTransport('cid-a','old',{attachments:['one.txt']},{text:'old'});
   expect(retry).toEqual(pending);
   h.c.currentUserId='other';expect(h.c._settlePendingSubmitDraft('cid-a',pending.id,{accepted:true,cid:'cid-a',submit_request_id:pending.id})).toBe(false);
  }
 });
 it('keeps stable landing owners and restore events separate from real recipient/account edits',()=>{
  const h=receiptHarness(),initial=h.api.capture('new-chat');
  h.emit('cogseed:recipient-changed',null,{target:'new-chat',recipientIdentityChanged:false});expect(h.api.owns('new-chat',initial)).toBe(true);
  h.emit('composer-members-change',null,{target:'new-chat',restoreTaskDraft:true});expect(h.api.owns('new-chat',initial)).toBe(true);
  h.state.space='space-b';expect(h.api.owns('new-chat',initial)).toBe(false);
  h.state.space='';h.state.recipient={kind:'agent',id:'b'};expect(h.api.owns('new-chat',initial)).toBe(false);
  h.state.recipient={kind:'agent',id:'a'};h.c.currentUserId='other';expect(h.api.owns('new-chat',initial)).toBe(false);
  h.c.currentUserId='w2b1-user';expect(h.api.owns('new-chat',initial)).toBe(false);
 });
});
