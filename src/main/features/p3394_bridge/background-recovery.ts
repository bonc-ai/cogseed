/** Precise LOCAL original-execution protection, shared by pre-bridge task and
 * actor recovery and the independent quiescent finalizer. Pure reads only;
 * published bridge bootstrap alone may request the existing FIFO recovery. */
import * as fs from 'node:fs';
import { t } from '../../i18n';
import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { readRun, hasRunExecutionUncertainty } from '../group_chat/run_store';
import { loadBackgroundJobs } from './background-job-store';
import { backgroundExecutionIsUnknown } from './background-jobs';

const log=createLogger('p3394-bridge:background-recovery');

export interface OriginalBackgroundProtection {
  taskIds:string[];
  actorIds:string[];
  claimIds:string[];
  isCurrent:()=>void;
}
export async function readOriginalBackgroundProtection(uid:string,cid:string,runId:string):Promise<OriginalBackgroundProtection> {
  const run=await readRun(uid,cid,runId),jobs=loadBackgroundJobs(uid).filter(j=>j.hostBinding?.uid===uid&&j.hostBinding.cid===cid&&j.hostBinding.runId===runId);
  const hasOriginal=jobs.length||run?.execution_ledger?.continuations.some(c=>c.policy&&c.state==='owed')
    ||run?.execution_ledger?.executions.some(e=>e.kind==='external'&&e.policy&&(e.retainedOutcome||e.settlement));
  if(!hasOriginal)return{taskIds:[],actorIds:[],claimIds:[],isCurrent:()=>{}};
  const account=captureSessionAccountGuard(uid);account();
  const taskIds=new Set<string>(),actorIds=new Set<string>(),claimIds=new Set<string>(),fences:Array<()=>void>=[];
  const empty=()=>({taskIds:[],actorIds:[],claimIds:[],isCurrent:account});
  if(!run||run.status!=='running'||run.interruption_reason||hasRunExecutionUncertainty(run))return empty();
  const wiring=await import('./app-wiring');account();
  for(const job of jobs) {
    const b=job.hostBinding;
    if(job.hostBindingError||!b||b.uid!==uid||b.cid!==cid||b.runId!==runId||!b.rootTaskId||!b.observedTaskId
      ||!['pending','finished'].includes(job.state)||job.result&&backgroundExecutionIsUnknown(job.result)
      ||job.state==='pending'&&(!Number.isFinite(Date.parse(job.deadline))||Date.parse(job.deadline)<=Date.now()))continue;
    try {
      const fence=await wiring.captureBackgroundCallbackOwner(uid,job);account();fence();
      // A settled child never remains a pending actor/task. Its original parent
      // obligation is proved separately below, not inferred from this job id.
      const actor=run.actors.find(a=>a.agent_id===b.actorId);
      if(actor?.terminal==='pending'&&actor.dispatched.at(-1)===b.turnId) {
        taskIds.add(b.rootTaskId);taskIds.add(b.observedTaskId);actorIds.add(b.actorId);
        if(b.parentInvocation?.observedTaskId) {
          taskIds.add(b.parentInvocation.observedTaskId);
          const parent=run.actors.find(a=>a.agent_id===b.parentInvocation!.actorId&&a.terminal==='pending'&&a.dispatched.at(-1)===b.parentInvocation!.uiTurnId);
          if(parent)actorIds.add(parent.agent_id);
        }
        fences.push(fence);
      }
    } catch { account(); /* unrelated/malformed/stopped originals confer no protection */ }
  }
  const receipts=await import('../group_chat/execution-receipts');account();
  for(const execution of run.execution_ledger?.executions||[]) {
    if(execution.kind!=='external'||!(execution.retainedOutcome||execution.settlement)||!execution.policy)continue;
    try {
      const p=await receipts.captureOriginalStagedExternalProtection(uid,cid,runId,execution.owner.executionId);account();p.isCurrent();
      p.taskIds.forEach(id=>taskIds.add(id));p.actorIds.forEach(id=>actorIds.add(id));fences.push(p.isCurrent);
    }catch{account();}
  }
  for(const claim of run.execution_ledger?.continuations||[]) {
    if(claim.state!=='owed'||!claim.policy)continue;
    try {
      const p=await receipts.captureOwedRunContinuationProtection(uid,cid,runId,claim.id);account();p.isCurrent();
      p.taskIds.forEach(id=>taskIds.add(id));p.actorIds.forEach(id=>actorIds.add(id));claimIds.add(claim.id);fences.push(p.isCurrent);
    } catch { account(); }
  }
  const isCurrent=()=>{account();fences.forEach(f=>f());};isCurrent();
  return {taskIds:[...taskIds],actorIds:[...actorIds],claimIds:[...claimIds],isCurrent};
}

/** Capture before bus.abort's durable Stop; control delivery is a capability
 * only for that stopped original. It never starts/heals a gateway. */
export async function captureOriginalBackgroundStop(uid:string,cid:string,runId:string,targets:ReadonlySet<string>):Promise<()=>Promise<void>> {
  const jobs=loadBackgroundJobs(uid).filter(j=>j.hostBinding?.uid===uid&&j.hostBinding.cid===cid&&j.hostBinding.runId===runId);
  if(!jobs.length)return async()=>{};
  const account=captureSessionAccountGuard(uid);account();const run=await readRun(uid,cid,runId);account();
  const selected:Array<{job:ReturnType<typeof loadBackgroundJobs>[number];retry?:string;authorize:()=>void}>=[];
  if(run&&run.status!=='stopped') {
    const wiring=await import('./app-wiring'),receipts=await import('../group_chat/execution-receipts');account();
    for(const job of jobs) {
      const b=job.hostBinding;
      if(!b||job.hostBindingError||b.uid!==uid||b.cid!==cid||b.runId!==runId||targets.size&&!targets.has(b.actorId)
        ||job.state!=='pending'&&!(job.result&&backgroundExecutionIsUnknown(job.result)))continue;
      try {
        const authorize=b.parentInvocation?await receipts.captureOriginalExternalCancellationOwnership(uid,b):await wiring.captureFlatBackgroundCancellation(uid,job);
        account();authorize();const actor=run.actors.find(a=>a.agent_id===b.actorId);if(!actor)continue;
        selected.push({job:structuredClone(job),retry:actor.retry_operation_id,authorize});
      }catch(error){account();log.warn('original Stop ownership unavailable',{error:logErrorRef(error)});}
    }
  }
  return async()=>{
    account();const wiring=await import('./app-wiring'),store=await import('../group_chat/run_store');account();
    const hub=wiring.getP3394OutboundHub();if(!hub)return;
    for(const item of selected) {
      const b=item.job.hostBinding!;
      try {
        const current=await readRun(uid,cid,runId);account();
        if(!current||JSON.stringify(current.input_snapshot)!==JSON.stringify(run!.input_snapshot))continue;
        const access=await(await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,cid,current,[b.actorId]);account();
        const flat=!b.parentInvocation?await wiring.captureFlatBackgroundCancellation(uid,item.job):null;account();
        const authorize=()=>{
          account();if(b.parentInvocation)item.authorize();access();flat?.();
          const raw=JSON.parse(fs.readFileSync(store.runFileOf(uid,cid,runId),'utf8'));
          const own=raw.actors?.find((a:any)=>a.agent_id===b.actorId);
          if(!own||!['stopped','removed'].includes(own.terminal)||own.dispatched.at(-1)!==b.turnId||own.retry_operation_id!==item.retry
            ||JSON.stringify(raw.input_snapshot)!==JSON.stringify(run!.input_snapshot))throw new Error('original Stop changed');
        };
        authorize();await hub.cancelPersistedBackground(b,item.job.job_id,authorize);account();
      }catch(error){
        account();log.warn('original control delivery deferred',{error:logErrorRef(error)});
        // Job diagnostic only; never a kill claim, actor transition or retry.
        try{(await import('./background-job-store')).patchBackgroundJob(uid,item.job.job_id,{last_error:'p3394_cancel_delivery_unconfirmed'});}catch{/* original receipt remains */}
      }
    }
  };
}

// Process-local capability for one live SDK progress object. Serialized history
// or peer/model metadata cannot mint it; it is not a ledger or a scheduler.
const originalProgressLeases=new WeakMap<object,{uid:string;sessionId:string;callId:string;deadline:number;isCurrent:()=>void}>();
export async function createOriginalBackgroundProgress(uid:string,job:ReturnType<typeof loadBackgroundJobs>[number]):Promise<{phase:string;message:string;data:Readonly<Record<string,unknown>>}> {
  const account=captureSessionAccountGuard(uid);account();const b=job.hostBinding;
  const started=Date.parse(job.accepted_at),deadline=Date.parse(job.deadline),timeoutMs=deadline-started;
  if(!b?.parentInvocation?.sessionId||!b.parentInvocation.toolUseId||job.state!=='pending'||job.result
    ||!Number.isFinite(timeoutMs)||timeoutMs<=0||deadline-Date.now()>60*60*1000||deadline<=Date.now())throw new Error('original background lease unavailable');
  const isCurrent=await(await import('./app-wiring')).captureBackgroundCallbackOwner(uid,job);account();isCurrent();
  const data=Object.freeze({heartbeat:true,timeoutMs,elapsedMs:Math.max(0,Date.now()-started)});
  originalProgressLeases.set(data,{uid,sessionId:b.parentInvocation.sessionId,callId:b.parentInvocation.toolUseId,deadline,isCurrent:()=>{account();isCurrent();}});
  return {phase:'background_wait',message:t('p3394.background.accepted',{job_id:job.job_id}),data};
}
export function readOriginalBackgroundProgressLease(uid:string,sessionId:string,callId:string,data:unknown):number|null {
  if(!data||typeof data!=='object')return null;
  const lease=originalProgressLeases.get(data);
  if(!lease||lease.uid!==uid||lease.sessionId!==sessionId||lease.callId!==callId||lease.deadline<=Date.now())return null;
  try{lease.isCurrent();return lease.deadline;}catch{return null;}
}

/** Pre-bridge and native replay use the same existing local deadline. No
 * network, executor, retry or provider is invoked to diagnose its expiration. */
export async function retainExpiredOriginalBackgrounds(uid:string):Promise<void> {
  const candidates=loadBackgroundJobs(uid).filter(j=>!j.hostBindingError&&j.hostBinding?.uid===uid);
  if(!candidates.length)return;
  const account=captureSessionAccountGuard(uid);account();const jobs=await import('./background-job-store');account();
  const {backgroundTimeoutResult}=await import('./background-job-store'),wiring=await import('./app-wiring');account();
  for(const saved of candidates) {
    if(saved.hostBindingError||!saved.hostBinding||saved.hostBinding.uid!==uid)continue;
    if(!(saved.state==='timeout'&&saved.result)||saved.result&&!backgroundExecutionIsUnknown(saved.result)) {
      if(saved.state!=='pending'||!Number.isFinite(Date.parse(saved.deadline))||Date.parse(saved.deadline)>Date.now())continue;
    }
    try{
      account();const job=saved.state==='pending'?jobs.patchBackgroundJob(uid,saved.job_id,{state:'timeout',result:backgroundTimeoutResult(saved.job_id)}):saved;
      if(job)await wiring.retainLocalBackgroundUncertainty(uid,job);account();
    }catch(error){account();log.warn('original deadline diagnosis retained without authority',{error:logErrorRef(error)});}
  }
}

/** Ordinary no-Run direct turns have an exact completed acceptance task/source,
 * not a persistent collaboration Run. Stop uses that existing authority and
 * the original outbox cancellation marker; it never fabricates a Run. */
export async function stopOriginalFlatBackgroundsWithoutRun(uid:string,cid:string):Promise<void> {
  const candidates=loadBackgroundJobs(uid).filter(j=>!j.hostBindingError&&j.hostBinding?.uid===uid&&j.hostBinding.cid===cid&&!('parentInvocation' in j.hostBinding));
  if(!candidates.length)return;
  const account=captureSessionAccountGuard(uid);account();const wiring=await import('./app-wiring');account();
  const hub=wiring.getP3394OutboundHub();if(!hub)return;
  for(const job of candidates) {
    const b=job.hostBinding;
    if(job.hostBindingError||!b||b.uid!==uid||b.cid!==cid||'parentInvocation' in b
      ||job.state!=='pending'&&!(job.result&&backgroundExecutionIsUnknown(job.result)))continue;
    if(b.runId&&await readRun(uid,cid,b.runId))continue;account();
    try{const proof=await wiring.captureFlatBackgroundCancellation(uid,job);account();proof();await hub.cancelPersistedBackground(b,job.job_id,()=>{account();proof();});account();}
    catch(error){account();log.warn('flat original Stop delivery unconfirmed',{error:logErrorRef(error)});}
  }
}
