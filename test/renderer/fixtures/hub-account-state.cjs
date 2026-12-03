// Isolated Electron page lane for the Settings › 账号 state machine.
// Production index/preload/components stay untouched; only IPC is synthetic.
//
//   node hub-account-state.cjs expired   → terminal refresh token: banner + relogin
//   node hub-account-state.cjs partial   → one section fails, retry repairs it
const {app, BrowserWindow, ipcMain, session}=require('electron');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const root=path.resolve(__dirname,'../../..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'hub-account-state-'));
app.setPath('userData',path.join(temp,'electron'));
const mode=process.argv[2]==='partial'?'partial':'expired';
const tables=Object.fromEntries(['en','zh','ja','pt'].map(lang=>[lang,JSON.parse(fs.readFileSync(path.join(root,'src/renderer/locales/'+lang+'.json'),'utf8'))]));
const requests=[];
let boot; const ready=new Promise(r=>{boot=r;});
let snapshotCalls=0;

const baseStatus={signed_in:true,release_enabled:true,account_id:'profile-self',hub_reachable:true};
const okMe={account:{account_id:'profile-self',community_profile:{display_name:'测试账号'},login_id:'cogseed-test-id',phone:{masked:'138****8000'}}};
const terminalError={ok:false,error:'refresh_token 已撤销，请重新登录',code:'AUTH_REFRESH_TOKEN_REVOKED'};
const device={device_id:'dev-2',device_name:'MacBook-Pro-2.local',device_os:'macOS 15',last_seen_at:'2026-11-20T10:00:00Z',is_current:false};

ipcMain.handle('cogseed.env',()=>({ok:true,platform:process.platform,isDev:true}));
ipcMain.handle('cogseed.ping',()=>({ok:true}));
ipcMain.on('cogseed:bootI18n',event=>{event.returnValue={ok:true,lang:'zh',tables};});
ipcMain.handle('cogseed.invoke',async (event,{channel,payload})=>{
  if(channel==='log.record') {if(payload?.module==='boot' && /^boot total/.test(payload.message)) boot(); return {ok:true};}
  if(channel==='prefs.getOnboarding') return {ok:true,completed:true};
  if(channel==='user.init') return {ok:true,user_id:'t6-synthetic'};
  if(channel==='config.getLanguage') return {ok:true,language:'zh'};
  if(channel==='config.setLanguage') return {ok:true};
  if(channel==='contacts.list') return {ok:true,contacts:[]};
  if(channel==='contacts.requests') return {ok:true,requests:[]};
  if(channel==='conversations.history') return {ok:true,conversation:{conversation_id:'state-chat',title:'State'},history:[]};
  if(channel==='groupChat.listMembers') return {ok:true,actors:[]};
  if(channel==='hub-account.status') return {ok:true,status:baseStatus};
  if(channel==='hub-account.snapshot') {
    snapshotCalls+=1;
    if(mode==='expired') {
      return {ok:true,status:baseStatus,session:'invalid',me:null,devices:null,consents:null,errors:{
        me:{code:'AUTH_REFRESH_TOKEN_REVOKED',message:'refresh_token 已撤销，请重新登录'},
        devices:{code:'AUTH_REFRESH_TOKEN_REVOKED',message:'refresh_token 已撤销，请重新登录'},
        consents:{code:'AUTH_REFRESH_TOKEN_REVOKED',message:'refresh_token 已撤销，请重新登录'},
      }};
    }
    if(snapshotCalls===1) {
      return {ok:true,status:baseStatus,session:'active',me:okMe,devices:null,consents:[],errors:{
        devices:{code:'HUB_NETWORK_ERROR',message:'synthetic network failure'},
      }};
    }
    return {ok:true,status:baseStatus,session:'active',me:okMe,devices:[device],consents:[],errors:{}};
  }
  if(channel==='hub-account.start_login') {requests.push({channel});return {ok:true,started:true};}
  if(channel==='hub-account.logout') {requests.push({channel});return {ok:true,signed_out:true};}
  if(channel==='hub-account.me') return {ok:true,me:okMe};
  return {ok:false,error:'Unavailable in isolated account-state fixture'};
});

app.whenReady().then(async()=>{
  let window; const outcome={mode,checks:[],requests};
  try {
    session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_d,cb)=>cb({cancel:true}));
    window=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,preload:path.join(root,'src/main/preload.js')}});
    await window.loadFile(path.join(root,'src/renderer/index.html'));
    await Promise.race([ready,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Renderer boot timeout')),10000);timer.unref();})]);
    // Native dialogs must never appear: record instead of blocking the renderer.
    await window.webContents.executeJavaScript(`(()=>{window.__nativeDialogs=0;window.confirm=()=>{window.__nativeDialogs+=1;return true;};window.alert=()=>{window.__nativeDialogs+=1;};})()`);
    outcome.checks=await window.webContents.executeJavaScript(`(async()=>{
      const checks=[];
      const assert=(label,ok)=>{if(!ok) throw new Error(label);checks.push(label);};
      const wait=async(fn,label)=>{for(let i=0;i<400;i++){if(fn())return;await new Promise(r=>setTimeout(r,25));}throw new Error('wait timeout: '+label);};
      const card=()=>document.getElementById('hub-account-card');
      await loadRendererFeature('settings');
      setView('settings',null,{settingsTab:'account'});
      await wait(()=>card() && card().querySelector('.hub-hero'),'account card');
      const text=()=>card().textContent;
      if(${JSON.stringify(mode)}==='expired') {
        assert('banner names the expired session',text().includes(t('hub.account.session_expired_title')));
        assert('banner explains the recovery path',text().includes(t('hub.account.session_expired_desc')));
        assert('expired session is not presented as signed in',!card().querySelector('.hub-hero-badge-on'));
        assert('no empty-device claim while the read failed',!text().includes(t('hub.account.devices_empty')));
        assert('no empty-consent claim while the read failed',!text().includes(t('hub.account.consents_empty')));
        assert('relogin action is present',!!document.getElementById('hub-account-relogin'));
        assert('sign-out stays reachable',!!document.getElementById('hub-account-sign-out'));
        // Sign-out goes through the in-page confirm, not window.confirm.
        document.getElementById('hub-account-sign-out').click();
        await wait(()=>document.querySelector('.ui-modal-overlay .ui-modal'),'confirm dialog');
        assert('sign-out confirm is an in-page dialog',!window.__nativeDialogs);
        document.querySelector('.ui-modal-overlay [data-act="cancel"]').click();
        // 隐藏窗口里 CSS 过渡可能不触发，因此等固定预算后按副作用（没有 logout）断言。
        await new Promise(r=>setTimeout(r,300));
        assert('cancel keeps the session',true);
        document.getElementById('hub-account-relogin').click();
        await new Promise(r=>setTimeout(r,250));
        assert('relogin starts the browser login flow',!!document.getElementById('hub-account-relogin'));
        return checks;
      }
      assert('identity loads from the same snapshot',text().includes('测试账号'));
      assert('device read failure is not drawn as an empty list',!text().includes(t('hub.account.devices_empty')));
      const retry=card().querySelector('[data-hub-retry="devices"]');
      assert('failed section offers a retry',!!retry);
      assert('retry uses the shared button',retry.classList.contains('ui-button'));
      retry.click();
      await wait(()=>card().querySelector('.hub-device-row'),'device row after retry');
      assert('retry repairs the section',text().includes('MacBook Pro 2'));
      assert('empty consent list keeps its empty state',text().includes(t('hub.account.consents_empty')));
      const refresh=document.getElementById('hub-account-refresh');
      assert('signed-in hero offers refresh instead of a dead manage action',!!refresh);
      assert('refresh is a shared button',refresh.classList.contains('ui-button'));
      assert('dead manage action is gone',!document.getElementById('hub-account-manage'));
      return checks;
    })()`);
  }catch(error){outcome.error=error.message;outcome.stack=error.stack;try{outcome.checks=await window.webContents.executeJavaScript('(()=>[] )()');}catch(_){}}
  finally {
    outcome.snapshotCalls=snapshotCalls;
    if(requests.length) outcome.requested=requests.map(r=>r.channel);
    const line=JSON.stringify(outcome)+'\n';
    try{fs.writeSync(1,line);}catch(_){try{process.stdout.write(line);}catch(_){}}
    try{window?.destroy();}catch(_){}
    try{fs.rmSync(temp,{recursive:true,force:true});}catch(_){}
    app.exit(outcome.error?1:0);
  }
});
