/* Isolated production index/preload/shared controls with synthetic IPC only. */
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
// Synchronous markers survive even the outer process guard. This deadline is
// fixture-owned diagnostics only; no product timing/runtime behavior changes.
const diagnosticStart=Date.now(),diagnosticDir=process.env.COGSEED_W2B1_PAGE_EVIDENCE;
const phases=[],pending=new Map();let sequence=0,evaluation=0;
if(diagnosticDir)fs.mkdirSync(diagnosticDir,{recursive:true});
function mark(phase,data={}){const row={sequence:++sequence,elapsedMs:Date.now()-diagnosticStart,phase,...data};phases.push(row);if(diagnosticDir)fs.appendFileSync(path.join(diagnosticDir,'phases.jsonl'),JSON.stringify(row)+'\n');return row;}
mark('file-entry');
let rejectFatal;const fatal=new Promise((_,reject)=>{rejectFatal=reject;});
for(const event of ['uncaughtException','unhandledRejection'])process.on(event,error=>{mark(event,{error:error?.stack||String(error)});rejectFatal(error instanceof Error?error:new Error(String(error)));});
async function step(label,work){const id=++evaluation;pending.set(id,label);mark('await-begin',{id,label});try{const value=await work();mark('await-end',{id,label});return value;}catch(error){mark('await-fail',{id,label,error:error?.stack||String(error)});throw error;}finally{pending.delete(id);}}
mark('electron-require-begin');
const {app,BrowserWindow,ipcMain,session}=require('electron');
mark('electron-require-end');
const root=path.resolve(__dirname,'../../..'),temporary=fs.mkdtempSync(path.join(os.tmpdir(),'w2b1-page-'));
app.setPath('userData',path.join(temporary,'electron'));
const table=require('../../../src/renderer/locales/en.json');const cid='w2b1-page-cid',newCid='w2b1-page-new-cid';
const bot={agent_id:'w2b1-bot',name:'Synthetic Assistant',source:'custom',enabled:true,icon:'squirrel-round-glasses',color:'mint'};
const otherBot={...bot,agent_id:'w2b1-other-bot',name:'Other synthetic assistant'};const spaceId='w2b1-test-space';
const conversation={conversation_id:cid,title:'Synthetic task',personal_bot_agent_id:bot.agent_id,permission_mode:'ask',created_at:new Date().toISOString()};
const conversationsById=new Map([[cid,conversation]]);let createdCount=0;
const conversationFor=payload=>conversationsById.get(payload?.cid||payload?.conversationId)||conversation;
const botFor=payload=>conversationFor(payload).personal_bot_agent_id===otherBot.agent_id?otherBot:bot;
const report = { ...require('../../helpers/fixture-source.cjs').pageReport(root, __filename), failures:[],permissionWrites:[],widths:[1290,390],streams:[],keyboard:[],phases,events:[],formConfirmWrites:[]};let mode='failure',history=[],olderHistory=[],historyNextCursor=null,historyRuntime=null,rosterActors=null,resolveBoot,nextStream,sendEvent=()=>{},formSubmitEnabled=false;const heldRosterReads=[];let holdRosterRead=false;const held=[];const boot=new Promise(r=>resolveBoot=r);
ipcMain.handle('cogseed.env',()=>{mark('ipc-env');return {ok:true,platform:process.platform,isDev:true};});ipcMain.handle('cogseed.ping',()=>{mark('ipc-ping');return {ok:true};});
ipcMain.on('cogseed:bootI18n',e=>{mark('ipc-boot-i18n');e.returnValue={ok:true,lang:'en',tables:{en:table}};});
ipcMain.on('cogseed.streamStart',(event,request)=>{
 mark('stream-start',{channel:request.channel,requestId:request.requestId,payload:request.payload});
 if(request.channel!=='conversations.sendStream')return;
 report.streams.push(request.payload);const send=e=>{mark('stream-send',{requestId:request.requestId,event:e});event.sender.send(`stream:${request.requestId}`,e);};
 sendEvent=send;
 const accepted=()=>{send({type:'accepted',accepted:true,cid:request.payload.cid,submit_request_id:request.payload.submit_request_id});send({type:'done'});};
 if(mode==='accepted-held'){send({type:'accepted',accepted:true,cid:request.payload.cid,submit_request_id:request.payload.submit_request_id});held.push(()=>send({type:'done'}));}
 else if(mode==='approval-held')held.push(()=>{send({type:'accepted',accepted:true,cid:request.payload.cid,submit_request_id:request.payload.submit_request_id});held.push(()=>send({type:'done'}));});
 else if(mode==='held')held.push(accepted);
 else if(mode==='failure'){send({type:'error',text:'Synthetic acceptance unavailable'});send({type:'done'});}
 else accepted();
 nextStream?.();nextStream=null;
});ipcMain.on('cogseed.streamCancel',(_event,requestId)=>{mark('stream-cancel',{requestId});});
async function answerInvoke(channel,payload){
 if(channel==='groupChat.markFormSubmitted')report.formConfirmWrites.push(payload);
 if(channel==='conversations.setPermissionMode')report.permissionWrites.push(payload);
 switch(channel){
 case 'log.record':if(payload?.module==='boot'&&/^boot total/.test(payload.message))resolveBoot();return {ok:true};
 case 'prefs.getOnboarding':return {ok:true,completed:true};
 case 'user.init':return {ok:true,user_id:'w2b1-page-user'};
 case 'config.getLanguage':return {ok:true,language:'en'};
 case 'agents.list':return {ok:true,agents:[bot,otherBot]};
 case 'personal_bot.list_bots':return {ok:true,bots:[bot,otherBot]};
 case 'personal_bot.list_sessions':{const rows=[...conversationsById.values()].filter(row=>!payload?.agentId||row.personal_bot_agent_id===payload.agentId);return {ok:true,groups:[null,spaceId].map(id=>({space_id:id,space_name:id?'Synthetic space':null,total:rows.filter(row=>(row.space_id||null)===id).length,sessions:rows.filter(row=>(row.space_id||null)===id),next_offset:null}))};}
 case 'personal_bot.binding':return {ok:true,binding:{agentId:botFor(payload).agent_id,bot:botFor(payload),spaceId:conversationFor(payload).space_id||null,availability:{canSend:true}}};
 case 'personal_bot.open':{const id=createdCount++===0?newCid:newCid+'-'+createdCount;conversationsById.set(id,{...conversation,conversation_id:id,title:'Synthetic new task',personal_bot_agent_id:payload.agentId,space_id:payload.spaceId||null});return {ok:true,conversation_id:id,created:true};}
 case 'personal_bot.list_rules':return {ok:true,rules:[]};
 case 'personal_bot.routines':return {ok:true,routines:[]};
 case 'personal_bot.delegation_peers':return {ok:true,peers:[]};
 case 'conversations.list':return {ok:true,conversations:[...conversationsById.values()]};
 case 'conversations.history':return {ok:true,conversation:{...conversationFor(payload),...(historyRuntime||{})},history:payload?.cid===newCid?(payload.before!==undefined?olderHistory:history):[],next_cursor:payload.before!==undefined?null:historyNextCursor};
 case 'groupChat.markFormSubmitted':if(!formSubmitEnabled)return {ok:false,error:'synthetic form submission disabled'};return {ok:true,submission:{text:`- Synthetic response：${JSON.stringify(payload?.values||{})}\n\n<agent-input-submission form_id="${payload?.formId}" agent_id="${bot.agent_id}">\n${JSON.stringify(payload?.values||{})}\n</agent-input-submission>`,agent_id:bot.agent_id,submit_request_id:`submit-${payload?.msgId}`,continuation_pending:false}};
 case 'groupChat.runtimeStatus':return {ok:true,processing:false,in_flight:[],active_turns:[]};
 case 'conversations.get':return {ok:true,conversation:conversationFor(payload)};
 case 'groupChat.listMembers':if(holdRosterRead)return new Promise(resolve=>heldRosterReads.push(resolve));return {ok:true,actors:rosterActors||[{id:botFor(payload).agent_id,kind:'agent',name:botFor(payload).name}]};
 case 'spaces.list':return {ok:true,spaces:[{space_id:spaceId,name:'Synthetic space',created_at:conversation.created_at}]};
 case 'avatars.getCatalog':return {ok:true,catalog:require('../../../src/main/data/avatars.json')};
 case 'auth.hasConfiguredModel':return {ok:true,configured:true};
 case 'auth.listEntries':return {ok:true,entries:[{provider:'fixture',model:'inert',modelAvailable:true}]};
 case 'cogseed.task.list':return {ok:true,tasks:[]};
 case 'cogseed.task.conversation':return {ok:true,conversationId:payload?.cid||payload?.conversationId||cid,tasks:[],roots:[]};
 case 'cogseed.session.read':return {ok:true,session:null,collaboration:null};
 case 'hub-account.status':return {ok:true,status:{signed_in:false,hub_reachable:false}};
 case 'localAgents.list':return {ok:true,entries:[]};
 default:return {ok:true};
 }
}
ipcMain.handle('cogseed.invoke',async(_event,{channel,payload})=>{mark('invoke-begin',{channel,payload});try{const result=await answerInvoke(channel,payload);mark('invoke-end',{channel,result});return result;}catch(error){mark('invoke-fail',{channel,error:error?.stack||String(error)});throw error;}});
let win;
async function journey(){
 await step('whenReady',()=>app.whenReady());
 mark('ready');
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_d,done)=>done({cancel:true}));
 mark('window-create-begin');
 win=new BrowserWindow({show:true,width:1290,height:900,webPreferences:{sandbox:true,contextIsolation:true,preload:path.join(root,'src/main/preload.js')}});
 mark('window-create-end');
 const web=win.webContents;
 for(const name of ['did-start-loading','dom-ready','did-finish-load','unresponsive','responsive','destroyed'])web.on(name,()=>mark('web-'+name));
 web.on('did-fail-load',(_event,errorCode,errorDescription,url,isMainFrame)=>mark('web-did-fail-load',{errorCode,errorDescription,url,isMainFrame}));
 web.on('preload-error',(_event,preloadPath,error)=>mark('web-preload-error',{preloadPath,error:error?.stack||String(error)}));
 web.on('render-process-gone',(_event,details)=>mark('web-render-process-gone',{details}));
 web.on('console-message',(event,...legacy)=>{const details=event?.message!==undefined?event:{level:legacy[0],message:legacy[1],lineNumber:legacy[2],sourceId:legacy[3]};mark('web-console',{level:details.level,message:details.message,lineNumber:details.lineNumber,sourceId:details.sourceId});});
 const run=code=>step('renderer:'+code.slice(0,180),()=>web.executeJavaScript(code,true));
 const wait=async(expression,label)=>run(`(async()=>{const end=performance.now()+5000;while(!(${expression})){if(performance.now()>end)throw new Error(${JSON.stringify(label)});await new Promise(requestAnimationFrame);}return true;})()`);
 await step('loadFile',()=>win.loadFile(path.join(root,'src/renderer/index.html')));
 report.capturePage(win);
 await step('boot-barrier',()=>Promise.race([boot,new Promise((_,reject)=>setTimeout(()=>reject(new Error('boot timeout')),10000))]));
 await run(`(()=>{let last='';const observe=()=>{const modal=document.querySelector('.ui-modal-overlay [role="dialog"]');const message=modal?.querySelector('.ui-dialog-message')?.textContent||'';if(!message||message===last)return;last=message;void window.cogseed.invoke('log.record',{module:'w2b1-fixture',level:'info',message:'modal-dom',data:{view:currentView,assistant:window.getNewTaskAssistant?.(),message,role:modal.getAttribute('role')}}).catch(()=>{});};new MutationObserver(observe).observe(document.body,{childList:true,subtree:true});})();`);
 // Observe the production navigation autofocus tasks; never cancel/replace focus work.
 await run(`window.__w2bFocusJobs=[];(()=>{const native=window.setTimeout,clear=window.clearTimeout,jobs=new Map();window.setTimeout=function(fn,delay,...args){const observe=typeof fn==='function'&&/focusChatRichComposer|new-chat-input|chat-input/.test(String(fn));if(!observe)return Reflect.apply(native,this,[fn,delay,...args]);const row={settled:false};__w2bFocusJobs.push(row);const token=Reflect.apply(native,this,[function(...values){try{return Reflect.apply(fn,this,values);}finally{row.settled=true;}},delay,...args]);jobs.set(token,row);return token;};window.clearTimeout=function(token){const row=jobs.get(token);if(row){row.settled=true;row.cancelled=true;}return Reflect.apply(clear,this,[token]);};})();`);
 await run(`setView('new-chat');`);
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'landing focus barrier');
 assert.equal(await run(`!!document.querySelector('[id*="task-learning-switch"]')`),false);
 assert.equal(await run(`typeof window.taskLearningSwitch`),'undefined');
 assert.equal(report.streams.length,0,'navigation and draft setup cannot send');
 const widthCheck=async(target,width)=>step('width:'+target+':'+width,async()=>{web.debugger.attach('1.3');await step('emulation-width:'+width,()=>web.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false}));web.debugger.detach();await run(`new Promise(requestAnimationFrame)`);assert.ok(await run(`(()=>{const e=document.getElementById(${JSON.stringify(target==='new-chat'?'new-chat-input':'chat-input')}),r=e.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&document.documentElement.scrollWidth<=innerWidth+1;})()`),target+' composer fits '+width);});
 for(const width of report.widths)await widthCheck('new-chat',width);
 const keyboard=async(selector,key)=>step('keyboard:'+selector+':'+key,async()=>{
  await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'production autofocus before one native focus');
  win.focus();web.focus();
  await run(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e.dataset.richInputId||!focusChatRichComposer(e.dataset.richInputId))e.focus();})()`);
  await wait(`document.activeElement===document.querySelector(${JSON.stringify(selector)})&&document.hasFocus()&&!__w2bFocusJobs.some(j=>!j.settled)`,'native key focus barrier');
  web.sendInputEvent({type:'keyDown',keyCode:key});if(key==='Space')web.sendInputEvent({type:'char',keyCode:' '});if(key==='Enter')web.sendInputEvent({type:'char',keyCode:'\r'});web.sendInputEvent({type:'keyUp',keyCode:key});
  // Native input is delivered asynchronously. Do not insert text until
  // Chromium has moved its editable selection into the newly selected bot.
  if(key==='End')await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),s=getSelection();return document.hasFocus()&&document.activeElement===e&&e.isContentEditable&&s?.isCollapsed&&e.contains(s.anchorNode)&&!__w2bFocusJobs.some(j=>!j.settled);})()`,'native caret belongs to '+selector);
 });
 await run(`setView('conversation',${JSON.stringify(cid)},{skipLoad:true});`);
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'conversation focus barrier');
 assert.equal(await run(`!!document.querySelector('[id*="task-learning-switch"]')`),false);
 for(const width of report.widths)await widthCheck('conversation',width);
 await run(`(async()=>{document.querySelector('#chat-input').value='Synthetic task';await handleChatSubmit();})()`);
 await wait(`document.querySelector('#chat-input').value==='Synthetic task'`,'failed production submit restores draft');
 assert.equal(report.streams.length,1);assert.equal(Object.hasOwn(report.streams[0],'exclude_from_learning'),false);
 const first=report.streams[0];mode='accepted';
 await run(`(async()=>{await handleChatSubmit();})()`);assert.equal(report.streams.length,2);assert.deepEqual(report.streams[1],first,'uncertain replay retransmits original frozen complete payload');

 // Stream EOF can precede the authoritative idle history snapshot. Recovery
 // must update the mounted composer as well as clearing its pending stores.
 historyRuntime={processing:false,in_flight:[],active_turns:[],backend_active:false};
 await run(`setGroupConversationBusy(${JSON.stringify(cid)},true);_updateConvSendUI(${JSON.stringify(cid)});`);
 assert.equal(await run(`document.getElementById('chat-send-btn').classList.contains('streaming')`),true);
 await run(`loadConversationHistory(${JSON.stringify(cid)},{preserveScroll:true})`);
 assert.equal(await run(`isConvPending(${JSON.stringify(cid)})`),false,'authoritative idle history clears the pending state');
 assert.equal(await run(`document.getElementById('chat-send-btn').classList.contains('streaming')`),false,'authoritative idle history restores the send button');
 assert.equal(await run(`document.getElementById('chat-input').placeholder===t('chat.input_placeholder_queue')`),false,'authoritative idle history restores the composer placeholder');
 historyRuntime=null;report.keyboard.push('idle history restores composer after stream EOF');
 report.landingContext=await run(`(()=>{const prepared=window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},null);return {prepared,view:currentView,assistant:window.getNewTaskAssistant(),recipient:getChatRecipient('new-chat')};})()`);
 assert.equal(report.landingContext.prepared,true);assert.equal(report.landingContext.view,'new-chat');assert.equal(report.landingContext.assistant?.agent_id,bot.agent_id);
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'real new task focus barrier');
 await run(`(async()=>{document.querySelector('#new-chat-input').value='Synthetic landing task';await handleNewChatSubmit();})()`);
 assert.equal(report.streams.length,3);assert.equal(report.streams[2].cid,newCid);assert.equal(Object.hasOwn(report.streams[2],'exclude_from_learning'),false);
 // Revisit the actual original assistant, then force a saved-context roundtrip.
 await run(`window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},null);`);
 assert.equal(await run(`currentView`),'new-chat');assert.equal(await run(`getNewTaskAssistant()?.agent_id`),bot.agent_id);

 await run(`window.prepareTaskConversation(${JSON.stringify(otherBot.agent_id)},null);window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},null);`);

 assert.equal(await run(`document.getElementById('new-chat-input').value`),'');
 report.originDefault='empty accepted draft after saved-context revisit';
 // An accepted receipt can arrive while the stream is open. Its terminal
 // response and backend roster updates must preserve the next draft.
 await run(`setView('conversation',${JSON.stringify(newCid)},{skipLoad:true});`);
 mode='accepted-held';const acceptedArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`document.getElementById('chat-input').value='Acceptance before terminal stream';window.__w2bAcceptedPending=handleChatSubmit();void 0;`);
 await step('accepted-held-stream',()=>Promise.race([acceptedArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('accepted-held stream not reached')),5000))]));
 await run(`new Promise(requestAnimationFrame)`);

 await run(`document.getElementById('chat-input').value='';syncChatRichComposerFromTextarea('chat-input');`);
 await keyboard('[data-rich-input-id="chat-input"]','End');await step('new-draft-after-acceptance',()=>web.insertText('Next draft after accepted receipt'));
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bAcceptedPending`);

 assert.equal(await run(`document.getElementById('chat-input').value`),'Next draft after accepted receipt');
 report.keyboard.push('accepted before terminal; newer draft preserved');
 // Main can send member_joined before its accepted receipt. The real roster
 // API must update the cache without rewriting the pending user's composer.
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'acceptance case focus drained');
 mode='held';const rosterArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`document.getElementById('chat-input').value='Roster before acceptance';window.__w2bRosterPending=handleChatSubmit();void 0;`);
 await step('roster-held-stream',()=>Promise.race([rosterArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('roster stream not reached')),5000))]));
 rosterActors=[{id:bot.agent_id,kind:'agent',name:bot.name+' refreshed'},{id:otherBot.agent_id,kind:'agent',name:otherBot.name}];
 sendEvent({type:'event',event:{stream:'group',data:{type:'member_joined',actor:rosterActors[1]}}});
 await wait(`(_groupMembersCache.get(${JSON.stringify(newCid)})||[]).some(a=>a.id===${JSON.stringify(otherBot.agent_id)})`,'actual backend roster refresh before accepted');
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bRosterPending`);

 assert.equal(await run(`composerMembers.getMembers('conversation').some(a=>a.id===${JSON.stringify(otherBot.agent_id)})`),true,'accepted submission still receives the canonical backend member');
 rosterActors=null;
 await run(`composerMembers.setMembers('conversation',[{kind:'agent',id:${JSON.stringify(bot.agent_id)},name:${JSON.stringify(bot.name)}}]);`);
 report.keyboard.push('backend roster before accepted preserved draft ownership');
 // A wake approval may replay the old recipient floor before acceptance of
 // an explicitly selected replacement. Keep the submitted draft owner intact.
 mode='approval-held';const floorArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`setChatRecipient('conversation',{kind:'agent',id:${JSON.stringify(bot.agent_id)},name:${JSON.stringify(bot.name)}});document.getElementById('chat-input').value='Replacement waiting for wake approval';window.__w2bFloorPending=handleChatSubmit();void 0;`);
 await step('floor-held-stream',()=>Promise.race([floorArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('floor stream not reached')),5000))]));
 sendEvent({type:'event',event:{stream:'group',data:{type:'state_changed',state:{status:'running',active_recipient:otherBot.agent_id},active_turns:[]}}});
 await wait(`_serverFloorByCid.get(${JSON.stringify(newCid)})===${JSON.stringify(otherBot.agent_id)}`,'old server floor received before wake acceptance');
 await run(`_evaluateAutoRecipient(${JSON.stringify(newCid)})`);
 assert.equal(held.length,1);held.shift()();await wait(`!_armedPendingComposerSubmission(${JSON.stringify(newCid)})`,'floor submission accepted before terminal');

 assert.equal(await run(`getChatRecipient('conversation').id`),bot.agent_id,'accepted pending wake preserves the explicit replacement while the old floor has not changed');
 sendEvent({type:'event',event:{stream:'group',data:{type:'state_changed',state:{status:'running',active_recipient:bot.agent_id},active_turns:[]}}});
 await wait(`_serverFloorByCid.get(${JSON.stringify(newCid)})===${JSON.stringify(bot.agent_id)}`,'approved host floor event received');
 await run(`_evaluateAutoRecipient(${JSON.stringify(newCid)})`);
 assert.equal(await run(`getChatRecipient('conversation').id`),bot.agent_id,'approved host floor converges to the original explicit pick');
 assert.equal(await run(`_recipientDraftPick(${JSON.stringify(newCid)})`),undefined,'matching accepted floor releases only its own pick');
 // Roster labels are display data. With selected member A and canonical
 // floor B, renaming A must not mint a manual A pick or change draft ownership.
 sendEvent({type:'event',event:{stream:'group',data:{type:'state_changed',state:{status:'running',active_recipient:otherBot.agent_id},active_turns:[]}}});
 await wait(`_serverFloorByCid.get(${JSON.stringify(newCid)})===${JSON.stringify(otherBot.agent_id)}`,'canonical B before label refresh');
 await run(`_evaluateAutoRecipient(${JSON.stringify(newCid)});window.__w2bLabelFence=composerDraftState.capture('conversation','label-only');`);
 assert.equal(await run(`getChatRecipient('conversation').id`),otherBot.agent_id);
 assert.equal(await run(`_recipientDraftPick(${JSON.stringify(newCid)})`),undefined);
 rosterActors=[{id:bot.agent_id,kind:'agent',name:bot.name+' display rename'},{id:otherBot.agent_id,kind:'agent',name:otherBot.name}];
 await run(`_refreshGroupMembers(${JSON.stringify(newCid)},{addMissingMembers:false})`);
 assert.equal(await run(`getChatRecipient('conversation').id`),otherBot.agent_id,'label-only roster refresh must not replace canonical B with composer member A');
 assert.equal(await run(`_recipientDraftPick(${JSON.stringify(newCid)})`),undefined,'label-only refresh cannot mint an unaccepted manual pick');
 assert.equal(await run(`composerDraftState.owns('conversation',window.__w2bLabelFence)`),true,'label-only refresh preserves revision and draft snapshot');
 rosterActors=null;report.keyboard.push('label refresh preserves canonical target and original draft ownership');
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bFloorPending`);
 await run(`_serverFloorByCid.delete(${JSON.stringify(newCid)});setChatRecipient('conversation',{kind:'agent',id:${JSON.stringify(bot.agent_id)},name:${JSON.stringify(bot.name)}});`);
 report.keyboard.push('wake approval old floor preserves acceptance owner');
 // An old roster read can also finish after accepted consumed the pending
 // submit and the user selected members for a genuinely new draft.
 mode='held';const postAcceptedArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`document.getElementById('chat-input').value='Roster returning after acceptance';window.__w2bPostAccepted=handleChatSubmit();void 0;`);
 await step('post-accepted-held-stream',()=>Promise.race([postAcceptedArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('post-accepted stream not reached')),5000))]));
 holdRosterRead=true;
 await run(`window.__w2bDelayedRoster=_refreshGroupMembers(${JSON.stringify(newCid)});void 0;`);
 await step('roster-read-arrival',()=>new Promise((resolve,reject)=>{const until=Date.now()+5000;const check=()=>heldRosterReads.length?resolve():Date.now()>until?reject(new Error('roster read not reached')):setTimeout(check,10);check();}));
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bPostAccepted`);
 await run(`composerMembers.setMembers('conversation',[{kind:'agent',id:${JSON.stringify(otherBot.agent_id)},name:${JSON.stringify(otherBot.name)}}]);document.getElementById('chat-input').value='Next task after acceptance';`);
 holdRosterRead=false;for(const resolve of heldRosterReads.splice(0))resolve({ok:true,actors:[{id:bot.agent_id,kind:'agent',name:bot.name},{id:otherBot.agent_id,kind:'agent',name:otherBot.name}]});
 await run(`window.__w2bDelayedRoster`);
 assert.deepEqual(await run(`composerMembers.getMembers('conversation').map(a=>a.id)`),[otherBot.agent_id],'roster returning after accepted cannot re-add a member removed for the next draft');
 assert.equal(await run(`(_groupMembersCache.get(${JSON.stringify(newCid)})||[]).length`),2,'canonical backend cache still updates');
 await run(`composerMembers.setMembers('conversation',[{kind:'agent',id:${JSON.stringify(bot.agent_id)},name:${JSON.stringify(bot.name)}}]);`);
 report.keyboard.push('late roster after accepted preserves next-draft members');



 await run(`setView('conversation',${JSON.stringify(newCid)},{skipLoad:true});`);
 // A delayed real composer receipt arrives after native keyboard input for a
 // different draft. Change actual text while the prior receipt is held.
 mode='held';const streamArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`document.getElementById('chat-input').value='Older delayed task';window.__w2bLateSubmit=handleChatSubmit();void 0;`);
 await step('held-stream-arrival',()=>Promise.race([streamArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('held stream not reached')),5000))]));
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'late draft navigation focus barrier');
 await run(`document.getElementById('chat-input').value='';syncChatRichComposerFromTextarea('chat-input');`);
 await keyboard('[data-rich-input-id="chat-input"]','End');await step('native-insert-newer-draft',()=>web.insertText('Newer keyboard draft'));
 await wait(`document.getElementById('chat-input').value==='Newer keyboard draft'`,'native newer draft input');
 await run(`composerMembers.setMembers('conversation',[{kind:'agent',id:${JSON.stringify(otherBot.agent_id)},name:${JSON.stringify(otherBot.name)}}]);`);
 rosterActors=[{id:bot.agent_id,kind:'agent',name:bot.name},{id:otherBot.agent_id,kind:'agent',name:otherBot.name}];
 await run(`(async()=>{await _refreshGroupMembers(${JSON.stringify(newCid)});return true;})()`);
 // Inviting a collaborator does not replace the bound owner. Make an actual
 // explicit pick before replaying the older server floor.
 assert.equal(await run(`getChatRecipient('conversation').id`),bot.agent_id);
 await run(`setChatRecipient('conversation',{kind:'agent',id:${JSON.stringify(otherBot.agent_id)},name:${JSON.stringify(otherBot.name)}})`);
 assert.equal(await run(`getChatRecipient('conversation').id`),otherBot.agent_id);
 sendEvent({type:'event',event:{stream:'group',data:{type:'state_changed',state:{status:'running',active_recipient:bot.agent_id},active_turns:[]}}});
 await run(`_evaluateAutoRecipient(${JSON.stringify(newCid)})`);
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bLateSubmit`);
 assert.equal(await run(`getChatRecipient('conversation').id`),otherBot.agent_id,'deferred old floor cannot overwrite newer explicit recipient');
 await run(`_serverFloorByCid.delete(${JSON.stringify(newCid)});`);
 assert.equal(await run(`document.getElementById('chat-input').value`),'Newer keyboard draft');report.keyboard.push('late accepted preserved new draft');
 assert.deepEqual(await run(`composerMembers.getMembers('conversation').map(a=>a.id)`),[otherBot.agent_id],'old backend roster cannot overwrite a newer user member selection');
 rosterActors=null;await run(`composerMembers.setMembers('conversation',[{kind:'agent',id:${JSON.stringify(bot.agent_id)},name:${JSON.stringify(bot.name)}}]);`);

 // Accepted landing drafts remain consumed in a non-default space.
 await run(`window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},${JSON.stringify(spaceId)});`);
 assert.equal(await run(`getNewChatSpaceId()`),spaceId);assert.equal(await run(`getNewTaskAssistant()?.agent_id`),bot.agent_id);
 mode='accepted';await run(`(async()=>{document.getElementById('new-chat-input').value='Space-bound accepted task';await handleNewChatSubmit();})()`);
 await run(`window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},${JSON.stringify(spaceId)});`);

 await run(`window.prepareTaskConversation(${JSON.stringify(otherBot.agent_id)},${JSON.stringify(spaceId)});window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},${JSON.stringify(spaceId)});`);

 assert.equal(await run(`document.getElementById('new-chat-input').value`),'');
 report.originSpace='empty accepted draft after non-default-space revisit';
 // A late A receipt must preserve the new B draft.
 mode='held';const originArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`document.getElementById('new-chat-input').value='Pending assistant A task';window.__w2bOriginSubmit=handleNewChatSubmit();void 0;`);
 await step('held-origin-stream',()=>Promise.race([originArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('origin stream not reached')),5000))]));
 await run(`window.prepareTaskConversation(${JSON.stringify(otherBot.agent_id)},${JSON.stringify(spaceId)});document.getElementById('new-chat-input').value='';syncChatRichComposerFromTextarea('new-chat-input');`);
 await wait(`!__w2bFocusJobs.some(j=>!j.settled)`,'other assistant focus barrier');await keyboard('[data-rich-input-id="new-chat-input"]','End');await step('native-other-assistant-draft',()=>web.insertText('Other assistant draft'));
 await wait(`document.getElementById('new-chat-input').value==='Other assistant draft'`,'other assistant native input');
 assert.equal(held.length,1);held.shift()();await run(`window.__w2bOriginSubmit`);
 assert.equal(await run(`getNewTaskAssistant()?.agent_id`),otherBot.agent_id);assert.equal(await run(`document.getElementById('new-chat-input').value`),'Other assistant draft');
 await run(`window.prepareTaskConversation(${JSON.stringify(bot.agent_id)},${JSON.stringify(spaceId)});`);

 await run(`window.prepareTaskConversation(${JSON.stringify(otherBot.agent_id)},${JSON.stringify(spaceId)});`);
 assert.equal(await run(`document.getElementById('new-chat-input').value`),'Other assistant draft');
 report.originLateOther='A accepted, B new text retained';report.keyboard.push('late switched assistant preserved B');
 await run(`setView('conversation',${JSON.stringify(newCid)},{skipLoad:true});`);
 // Actual history/form/page path: a cleared required numeric control must
 // stop before the host confirmation and canonical send seams.
 history=[{id:'form-numeric-empty',ts:new Date().toISOString(),from:bot.agent_id,to:['user'],text:'Enter amount.',run_id:'run-numeric-empty',
   form:{form_id:'form-numeric-empty',agent_id:bot.agent_id,fields:[{id:'amount',label:'Amount',type:'number',default:9,required:true}],submitted:false}}];
 await run(`loadConversationHistory(${JSON.stringify(newCid)});`);
 await wait(`!!document.querySelector('.chat-input-form input[type="number"]')`,'numeric form through original history');
 const beforeNumericConfirm=report.formConfirmWrites.length;
 await run(`(()=>{const input=document.querySelector('.chat-input-form input[type="number"]');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.chat-input-form [data-i18n="chat.form.submit"]').click();})()`);
 assert.equal(report.formConfirmWrites.length,beforeNumericConfirm,'empty numeric field must not confirm or send zero');
 assert.ok(await run(`document.querySelector('.chat-input-form .form-error').textContent.includes('Amount')`),'required numeric error is visible on the real page');
 report.keyboard.push('required numeric blank blocks before host confirmation');
 // Presentation uses a synthetic host history record through the actual
 // production history + form mount path, never direct helper binding.
 history=[{id:'form-synthetic-owned',ts:new Date().toISOString(),from:bot.agent_id,to:['user'],text:'Please provide a value.',run_id:'run-synthetic-owned',
   task_learning_deny_refs:[{version:1,conversationId:newCid,ownerRunId:'run-synthetic-owned',submitRequestId:'request-synthetic-owned',rootMessageId:'root-synthetic-owned',sourceControlId:'control-synthetic-owned'}],
   form:{form_id:'form-w2b1',agent_id:bot.agent_id,fields:[{id:'answer',label:'Synthetic response',type:'text',required:true}],submitted:false}}];
 await run(`window.__w2bFormCalls=[];window.__w2bFormHosts={};(()=>{const actual=window.renderChatInputForm;window.renderChatInputForm=function(host,message,options){const id=message._msg_id||message.id;__w2bFormCalls.push({id,runId:message.run_id,refs:message.task_learning_deny_refs,unresolved:message.task_learning_unresolved,cid:options.cid});__w2bFormHosts[id]=host;return actual(host,message,options);};})();loadConversationHistory(${JSON.stringify(newCid)});`);
 await wait(`document.querySelector('.chat-input-form input')&&__w2bFormCalls.some(row=>row.id==='form-synthetic-owned')`,'actual history form mount');
 await keyboard('.chat-input-form input','Tab');assert.equal(await run(`!!document.querySelector('[id*="task-learning-switch"]')`),false);
 web.sendInputEvent({type:'keyDown',keyCode:'Space'});web.sendInputEvent({type:'keyUp',keyCode:'Space'});await run(`new Promise(requestAnimationFrame)`);
 report.formCalls=await run(`__w2bFormCalls`);report.keyboard.push('host form ownership without learning UI');
 // ── S5: real realtime group mount, replacement fence and exact release ──
 // A cleared host form releases its composer ownership.
 history=[];await run(`loadConversationHistory(${JSON.stringify(newCid)});`);
 await wait(`!document.querySelector('.chat-input-form')`,'history form cleared before realtime');
 // A real sendStream stays in flight while the host publishes production group
 // turn events; the form mounts through that realtime bus path, never a helper.
 formSubmitEnabled=true;mode='held';
 await run(`(()=>{const api=composerDraftState;const record=data=>{void cogseed.invoke('log.record',{module:'w2b1-fixture',level:'info',message:'learning-binding',data}).catch(()=>{});};const bind=api.bindMessage,release=api.releaseMessage;api.bindMessage=function(target,message,...owner){record({method:'bind',target,runId:message&&message.run_id,msgId:message&&(message._msg_id||message.id)});return bind(target,message,...owner);};api.releaseMessage=function(target,identity,fence){const result=release(target,identity,fence);record({method:'release',target,identity,result,after:api.captureMessage(target)});return result;};})()`);
 const realtimeArrived=new Promise(resolve=>{nextStream=resolve;});
 await run(`(async()=>{document.querySelector('#chat-input').value='Realtime host form task';syncChatRichComposerFromTextarea('chat-input');window.__w2bRealtime=handleChatSubmit();})()`);
 await step('realtime-stream-arrival',()=>Promise.race([realtimeArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('realtime stream not reached')),5000))]));
 const formFields=[{id:'answer',label:'Synthetic response',type:'text',required:true}];
 const groupMessage=(id,runId,extra)=>({id,ts:new Date().toISOString(),from:bot.agent_id,to:['user'],text:`Please confirm ${id}.`,run_id:runId,...extra,form:{form_id:'form_'+id,agent_id:bot.agent_id,fields:formFields,submitted:false}});
 const raise=async(turnId,msg)=>{sendEvent({type:'event',event:{stream:'group',data:{type:'state_changed',state:{status:'running',active_recipient:bot.agent_id},active_turns:[{actor:bot.agent_id,turn_id:turnId}]}}});
  sendEvent({type:'event',event:{stream:'group',data:{type:'message',turn_end:true,turn_id:turnId,msg}}});
  await wait(`__w2bFormCalls.some(row=>row.id===${JSON.stringify(msg.id)})`,'realtime group form '+msg.id);};
 const submit=async(id)=>run(`(()=>{const host=__w2bFormHosts[${JSON.stringify(id)}];const input=host.querySelector('input');input.value='synthetic answer';input.dispatchEvent(new Event('input',{bubbles:true}));host.querySelector('button.btn-primary').click();return true;})()`);
 // The production stream-finalize fuse clears the residual busy flag 1.2s after
 // a turn ends; a form submit must reach the real send path, not the queue.
 const idle=async()=>{await step('composer-idle-settle',()=>run(`new Promise(r=>setTimeout(r,1700))`));};
 await raise('turn-realtime-clean',groupMessage('form-realtime-clean','run-realtime-clean',{}));
 await raise('turn-realtime-a',groupMessage('form-realtime-a','run-realtime-a',{task_learning_unresolved:true}));
 await run(`__w2bFormHosts['form-realtime-clean'].querySelector('[data-i18n="chat.form.reset"]').click();`);
 assert.equal(await run(`!!composerDraftState.captureMessage('conversation',{run_id:'run-realtime-a',_msg_id:'form-realtime-a'})`),true);

 assert.deepEqual(await run(`__w2bFormCalls.filter(row=>row.id==='form-realtime-a')[0]`),{id:'form-realtime-a',runId:'run-realtime-a',refs:undefined,unresolved:true,cid:newCid},'realtime group mount keeps the exact run and unresolved host metadata');
 assert.equal(held.length,1,'the original realtime send is still awaiting its receipt');
 held.shift()();await run(`window.__w2bRealtime`);
 // Submit the older form; its receipt is held until a newer form replaced it.
 await idle();const formArrived=new Promise(resolve=>{nextStream=resolve;});await submit('form-realtime-a');
 await step('held-form-receipt',()=>Promise.race([formArrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('held form stream not reached')),5000))]));
 assert.equal(held.length,1,'the older form receipt is held');
 await raise('turn-realtime-b',groupMessage('form-realtime-b','run-realtime-b',{task_learning_deny_refs:[{version:1,conversationId:newCid,ownerRunId:'run-realtime-b',submitRequestId:'request-realtime-b',rootMessageId:'root-realtime-b',sourceControlId:'control-realtime-b'}]}));
 assert.deepEqual(await run(`__w2bFormCalls.filter(row=>row.id==='form-realtime-b')[0]`),{id:'form-realtime-b',runId:'run-realtime-b',refs:[{version:1,conversationId:newCid,ownerRunId:'run-realtime-b',submitRequestId:'request-realtime-b',rootMessageId:'root-realtime-b',sourceControlId:'control-realtime-b'}],unresolved:undefined,cid:newCid},'the replacement realtime form carries its own exact run/refs');
 held.shift()();await run(`new Promise(requestAnimationFrame)`);

 // The exact continuation of the replacement form is the only release owner.
 assert.equal(await run(`!!composerDraftState.captureMessage('conversation',{run_id:'run-realtime-b',_msg_id:'form-realtime-b'})`),true,'older receipt preserves replacement form');
 mode='accepted';await idle();await submit('form-realtime-b');
 await wait(`!composerDraftState.captureMessage('conversation')`,'exact continuation acceptance releases its own binding');

 report.realtimeMounts=await run(`__w2bFormCalls.filter(row=>row.id==='form-realtime-a'||row.id==='form-realtime-b')`);
 report.keyboard.push('realtime group form identity + exact release');
 // The older-history production loader creates fresh DOM containers. They
 // must not acquire the newest form's binding merely because they are new DOM.
 history=[groupMessage('form-page-new','run-page-new',{task_learning_unresolved:true})];
 olderHistory=[{...groupMessage('form-page-old','run-page-old',{}),ts:'2026-01-01T00:00:00.000Z'}];historyNextCursor=1;
 await run(`loadConversationHistory(${JSON.stringify(newCid)});`);
 await wait(`!!__w2bFormHosts['form-page-new']`,'newest canonical history form');

 assert.equal(await run(`!!composerDraftState.captureMessage('conversation',{_msg_id:'form-page-new',run_id:'run-page-new'})`),true);
 await run(`_loadOlderConversationHistory(${JSON.stringify(newCid)},1);`);
 await wait(`!!__w2bFormHosts['form-page-old']`,'older history form loaded through production pagination');

 assert.equal(await run(`!!composerDraftState.captureMessage('conversation',{_msg_id:'form-page-new',run_id:'run-page-new'})`),true);
 report.keyboard.push('older history form cannot reacquire owner');

 assert.equal(report.formConfirmWrites.length,3,'only explicit form submissions reach host confirmation');
 assert.ok(report.streams.every(payload=>!Object.hasOwn(payload,'exclude_from_learning')),'all explicit new/direct/form sends leave learning to host');
 assert.deepEqual(report.permissionWrites,[]);
 mark('journey-completed');
}
(async()=>{
 let timer;
 try{
  await Promise.race([journey(),fatal,new Promise((_,reject)=>{timer=setTimeout(()=>{mark('inner-deadline',{pending:[...pending.entries()]});reject(new Error('fixture inner deadline25s'));},Math.max(0,25000-(Date.now()-diagnosticStart)));})]);
 }catch(error){report.failures.push(error.stack||String(error));mark('fixture-fail',{error:error.stack||String(error),pending:[...pending.entries()]});}
 finally{
  clearTimeout(timer);mark('finally-begin',{pending:[...pending.entries()]});
  const writeReport=()=>{if(diagnosticDir)fs.writeFileSync(path.join(diagnosticDir,'page-report.json'),JSON.stringify({...report,pending:[...pending.entries()]},null,2));};
  // Persist before window destruction so its lifecycle cannot hide the cause.
  writeReport();
  if(win&&!win.isDestroyed()){mark('window-destroy-begin');win.destroy();mark('window-destroy-end');}
  mark('temporary-cleanup-begin');fs.rmSync(temporary,{recursive:true,force:true});mark('temporary-cleanup-end');
  mark('finally-end');writeReport();
  // The detailed trace is persisted above. Electron can truncate a large pipe
  // during shutdown even after its write callback, so stdout carries only the
  // business receipt; keep all trace data in the diagnostic artifact.
  const {phases:tracePhases,events:traceEvents,...receipt}=report;
  await new Promise(resolve=>process.stdout.write(JSON.stringify(receipt)+'\n',resolve));app.exit(report.failures.length?1:0);
 }
})();
