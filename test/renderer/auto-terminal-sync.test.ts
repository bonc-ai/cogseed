import {describe,it,expect,vi} from 'vitest';
import fs from 'node:fs';import path from 'node:path';import vm from 'node:vm';
function page(){
 const handlers:Record<string,Function[]>={},streams:Record<string,Function>={};
 const list={querySelectorAll:()=>[],replaceChildren:vi.fn(),appendChild:vi.fn()};
 const sandbox:any={console,Date,setTimeout,clearTimeout,Intl,currentUserId:'repair05-user',currentView:'auto',
  formatIsoForList:(s:string)=>s,t:(k:string,v:any)=>k==='auto.last_run'?'last:'+v.when:k,
  document:{hidden:false,readyState:'loading',getElementById:(id:string)=>id==='auto-list'?list:null,querySelectorAll:()=>[],addEventListener:(k:string,f:Function)=>{(handlers[k]||=[]).push(f);}},
  window:{addEventListener:(k:string,f:Function)=>{(handlers[k]||=[]).push(f);},getAutomationAssistant:()=>({agent_id:'owner'}),cogseed:{invoke:vi.fn(async()=>({tasks:[]})),stream:(k:string,_p:any,f:Function)=>{streams[k]=f;return{cancel:vi.fn(),promise:new Promise(()=>{})};}}}};
 vm.createContext(sandbox);vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../../src/renderer/modules/auto.js'),'utf8'),sandbox);
 const run=(s:string)=>vm.runInContext(s,sandbox);
 run("_autoCurrentDevice={id:'local'}");
 return{sandbox,run,handlers,streams};
}
function task(){return{id:'at_05050505',enabled:false,device_id:'local',schedule:{type:'one_time',at:'2026-12-01T03:43:00.000Z'},personal_bot:{agentId:'owner'},last_manual_run_at:'2026-12-01T11:30:57',last_run_at:'2026-12-01T03:43:00.000Z'};}
describe('repair05 automation page status',()=>{
 it.each(['completed','blocked','awaiting_reconciliation'])('shows latest %s rather than an old accepted trial while retaining its id',status=>{
  const p=page();p.sandbox.task={...task(),routineStatus:{phase:status,executionStatus:status==='completed'?'completed':undefined}};
  p.run("_autoTrialIntents.set(_autoTrialKey(task),{requestId:'old-trial',accepted:true})");
  const text=p.run('_autoTaskCardMeta(task)');
  expect(text).not.toContain('auto.trial_accepted');expect(text).toContain(status==='completed'?'personal_bot.status.completed':'personal_bot.routine_'+(status==='blocked'?'phase.blocked':'awaiting'));
  expect(p.run('_autoTrialIntents.get(_autoTrialKey(task)).requestId')).toBe('old-trial');
 });
 it('selects the later admitted time numerically across legacy local and UTC formats',()=>{
  const previousTZ=process.env.TZ;process.env.TZ='Asia/Shanghai';
  try{
   const p=page();p.sandbox.task=task();expect(p.run('_autoTaskCardMeta(task)')).toContain('last:2026-12-01T03:43:00.000Z');
  }finally{
   if(previousTZ===undefined)delete process.env.TZ;else process.env.TZ=previousTZ;
  }
 });
 it('refreshes an already visible list on personal blocked fire notifications',async()=>{
  const p=page();p.run('_autoLoadedOnce=true;globalThis.reloads=0;loadAutoList=async()=>{reloads++};_autoManageReceiptWatch()');
  p.streams['autoTasks.events']({event:{type:'fire_skipped',task_id:'at_05050505',user_id:'repair05-user',reason:'routine_background_unconfirmed'}});
  await vi.waitFor(()=>expect(p.run('reloads')).toBe(1));
 });
 it('disposes the fire watcher with the page and rejects late delivery after reopening',async()=>{
  const p=page();p.run('_autoLoadedOnce=true;globalThis.reloads=0;loadAutoList=async()=>{reloads++};_autoManageReceiptWatch()');
  const stale=p.streams['autoTasks.events'],cancel=p.run('_autoReceiptWatch.fires.cancel');
  p.sandbox.currentView='conversation';p.run('_autoManageReceiptWatch()');
  expect(cancel).toHaveBeenCalledTimes(1);
  p.sandbox.currentView='auto';p.run('_autoManageReceiptWatch()');
  const event={event:{type:'fire_skipped',task_id:'at_05050505',user_id:'repair05-user'}};
  stale(event);await Promise.resolve();expect(p.run('reloads')).toBe(0);
  p.streams['autoTasks.events'](event);await vi.waitFor(()=>expect(p.run('reloads')).toBe(1));
 });
 it('ignores an old-account event rather than refreshing a new account',async()=>{
  const p=page();p.run('_autoLoadedOnce=true;globalThis.reloads=0;loadAutoList=async()=>{reloads++};_autoManageReceiptWatch()');
  p.streams['autoTasks.events']({event:{type:'conv_created',task_id:'at_05050505',cid:'old',user_id:'other-user'}});
  await new Promise(r=>setTimeout(r,5));expect(p.run('reloads')).toBe(0);
 });
 it('coalesces visible dashboard notifications and cancels the old page watch on navigation',async()=>{
  const p=page();let finish!:()=>void;const gate=new Promise<void>(r=>finish=r);p.sandbox.read=vi.fn(async()=>{await gate;});
  p.run('_autoLoadedOnce=true;loadAutoList=read;_autoManageReceiptWatch()');
  const callback=p.streams['cogseed.dashboard.watch'];callback({type:'change'});await vi.waitFor(()=>expect(p.sandbox.read).toHaveBeenCalledTimes(1));
  for(let i=0;i<5;i++)callback({type:'change'});
  finish();await vi.waitFor(()=>expect(p.sandbox.read).toHaveBeenCalledTimes(2));
  p.sandbox.currentView='conversation';for(const fn of p.handlers['cogseed:view-changed']||[])fn();
  callback({type:'change'});await Promise.resolve();expect(p.sandbox.read).toHaveBeenCalledTimes(2);expect(p.run('_autoReceiptWatch')).toBeNull();
 });
 it('shows the exact background prerequisite reason and tolerates invalid legacy dates',()=>{
  const p=page();p.sandbox.task={...task(),last_manual_run_at:'bad',routineStatus:{phase:'blocked',reason:'routine_background_unconfirmed'}};
  const text=p.run('_autoTaskCardMeta(task)');expect(text).toContain('personal_bot.routine_reason.routine_background_unconfirmed');expect(text).toContain('last:2026-12-01T03:43:00.000Z');
 });

 it('ignores typed model deltas but refreshes lifecycle notifications with old-event compatibility',async()=>{
  const p=page();p.run('_autoLoadedOnce=true;globalThis.reloads=0;loadAutoList=async()=>{reloads++};_autoManageReceiptWatch()');
  const callback=p.streams['cogseed.dashboard.watch'];
  for(let i=0;i<20;i++)callback({type:'change',change:{eventType:'model.delta'}});
  await Promise.resolve();expect(p.run('reloads')).toBe(0);
  callback({type:'change',change:{eventType:'task.completed'}});await vi.waitFor(()=>expect(p.run('reloads')).toBe(1));
  await p.run('_autoListRefresh?.promise');callback({type:'change'});await vi.waitFor(()=>expect(p.run('reloads')).toBe(2));
 });
 it('keeps visible cards during background reads and on read failure',async()=>{
  const p=page();let resolve!: (value:any)=>void,reject!: (error:Error)=>void;
  p.sandbox.window.cogseed.invoke=vi.fn(()=>new Promise((a,b)=>{resolve=a;reject=b;}));
  p.run("_autoLoadedOnce=true;_autoPageState='list';_autoDisplayedOwner=JSON.stringify([_autoAccount(),'owner']);_autoTasks=[{id:'kept'}];_autoRenderPageHeader=()=>{};globalThis.states=[];_autoRenderPageState=s=>states.push(s);_refreshAutoSyncNotice=async()=>{};_ensureAutoCurrentDevice=async()=>{}");
  const pending=p.run('loadAutoList(true)');await vi.waitFor(()=>expect(p.sandbox.window.cogseed.invoke).toHaveBeenCalled());
  const cleared=p.sandbox.document.getElementById('auto-list').replaceChildren.mock.calls.length,states=p.run('states.slice()');
  reject(new Error('synthetic unavailable'));await pending;
  expect(cleared).toBe(0);expect(states).not.toContain('loading');expect(p.run('_autoTasks[0]?.id')).toBe('kept');
  expect(p.sandbox.document.getElementById('auto-list').replaceChildren).not.toHaveBeenCalled();
 });

});
