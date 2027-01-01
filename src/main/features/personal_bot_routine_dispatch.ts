/** A2: one reservation owns create/send. Every uncertain outcome is lookup-only.
 * Locks belong to existing stores; none spans conversation/submit effects.
 * A3 owns control adoption/CRUD. Missing persisted control fails closed here.
 */
import * as fs from 'node:fs';
import { userPersonalBotRoutineRunsFile } from '../paths';
import { conversationLayout } from '../util/project-layout';
import { createReadInputProof } from '../util/read-input-proof';
import { canonicalCogSeedRequestJson, cogSeedRequestFingerprint } from './cogseed_backend/request-fingerprint';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { assertAssistantLifecycleAvailable } from './assistant_lifecycle/admission';
import { assistantLifecycleGateFile } from './assistant_lifecycle/store';
import { getTask, readPersonalBotRoutineTaskCurrent, buildAutoTaskSeedText,
  copyAutoTaskAttachmentsForFire, capturePersonalBotRoutineSchedulerFence, getCurrentDevice, type AutoTask } from './auto_tasks';
import { latestRoutineBoundary, latestMissedBoundary, readRoutineRunV2, readRoutineLedger, transitionRoutineRunV2, type RoutineRunV2, type RoutineDecisionConfirmation } from './personal_bot_routine_runs';
import { createPersonalBotRoutineConversation, resolvePersonalBotAgent } from './personal_bot';
import { capturePersonalBotConversationScopeProof, getConversation, getMessages, type Conversation } from './chats';
import {runFileOf,type RoutineSubmissionOrigin} from './group_chat/run_store';

export interface RoutineSubmission {
  routineId: string; runKey: string; generation: number; configFingerprint: string;
}
/** Host-only in-memory binding, never serialized into wire/hash/Run origin. */
export interface RoutineDecisionAdmission { routineId:string; runKey:string; generation:number; confirmation:RoutineDecisionConfirmation }
const decisionContexts=new WeakMap<RoutineSubmission,RoutineDecisionAdmission>();
function confirmed(row:RoutineRunV2,context?:RoutineDecisionAdmission):boolean {
  return !!context && row.trigger.kind==='time' && context.routineId===row.routineId && context.runKey===row.runKey
    && context.generation===row.generation && !!row.decisionConfirmation
    && canonicalCogSeedRequestJson(context.confirmation)===canonicalCogSeedRequestJson(row.decisionConfirmation);
}
const terminal = (row: RoutineRunV2) => ['completed','failed','cancelled','skipped','blocked'].includes(row.phase);

/** Stable executable meaning; display names, receipts and control are not authority. */
export function personalBotRoutineConfigFingerprint(task: AutoTask): string {
  return cogSeedRequestFingerprint('submit', {
    recipient: task.recipient?.kind === 'agent' ? {kind:'agent',id:task.recipient.id} : task.recipient,
    agentId:task.personal_bot?.agentId, space:task.personal_bot?.space_id || null, project:task.project_id || null,
    schedule:task.schedule, content:task.content,
    parts:task.message_parts?.map(p=>p.type==='text'?{type:p.type,text:p.text}:{type:p.type,kind:p.kind,id:p.id}),
    skill:task.skill?.id, connector:task.connector?.id, requirements:task.requirements,
    attachments:task.attachments || [], device:task.device_id || null,
    timezone:task.personal_bot?.timezone, missed:task.personal_bot?.missed_run_policy || 'skip',
    background:task.personal_bot?.background_confirmed === true, grants:task.personal_bot?.grant_refs || [],
  });
}
function assertConfig(task: AutoTask, row: RoutineRunV2, decision?:RoutineDecisionAdmission): void {
  const personal=task.personal_bot, control=personal?.control;
  if (!personal || !control || !Number.isSafeInteger(control.generation) || control.generation<1
    || control.generation!==row.generation || control.configFingerprint!==row.configFingerprint
    || personalBotRoutineConfigFingerprint(task)!==row.configFingerprint)
    throw new Error('routine_adoption_required_or_config_changed');
  if (row.trigger.kind==='task_completed') throw new Error('unsupported_trigger');
  if (task.recipient?.kind!=='agent' || task.recipient.id!==personal.agentId) throw new Error('routine_owner_mismatch');
  if (!task.device_id || task.device_id!==getCurrentDevice().id) throw new Error('routine_device_changed');
  if (personal.timezone!==Intl.DateTimeFormat().resolvedOptions().timeZone) throw new Error('routine_timezone_changed');
  if ((row.source!=='manual_trial' && !task.enabled) || ((row.source==='normal_schedule'||row.source==='resume_catchup') && !personal.background_confirmed && !confirmed(row,decision))) throw new Error('routine_not_enabled');
  if(row.trigger.kind==='time'){
    const at=row.trigger.plannedAtUtc,now=new Date();
    const automatic=!confirmed(row,decision)&&(row.source==='normal_schedule'||row.source==='resume_catchup');
    const latest=automatic?latestRoutineBoundary(task.schedule,now):latestMissedBoundary(task.schedule,now);
    if(latest!==at || latestMissedBoundary(task.schedule,new Date(now.getTime()+1))!==at)throw new Error('routine_time_point_changed');
  }
  // A2 never manufactures or copies grants. Existing implicit personal permission applies.
  if (personal.grant_refs?.length) throw new Error('routine_grant_validation_unavailable');
}
function assertConversation(task:AutoTask,row:RoutineRunV2,conv:Conversation|null): asserts conv is Conversation {
  if (!conv || conv.deleted_at || conv.conversation_id!==row.intendedConversationId
    || conv.personal_bot_agent_id!==task.personal_bot!.agentId || conv.origin_auto_task_id!==task.id
    || (conv.space_id||null)!==(task.personal_bot!.space_id||null) || (conv.project_id||null)!==(task.project_id||null))
    throw new Error('routine_conversation_mismatch');
}
async function requiredRow(uid:string,id:string,key:string):Promise<RoutineRunV2> {
  const ledger=await readRoutineLedger(uid);if(ledger.issues.length)throw new Error('routine_ledger_unreadable');
  const row=await readRoutineRunV2(uid,id,key);if(!row)throw new Error('routine_run_missing');return row;
}
/** Initial owning readers validate policy; the synchronous closure repeats their
 * selected authority at the actual store/queue boundaries. Never trusts caller booleans. */
async function captureAuthority(uid:string,task:AutoTask,row:RoutineRunV2,withConversation:boolean,decision?:RoutineDecisionAdmission):Promise<()=>boolean> {
  const account=captureSessionAccountGuard(uid), original=readPersonalBotRoutineTaskCurrent(uid,task.id);
  if(!original)throw new Error('routine_config_missing');
  assertConfig(original.task,row,decision);
  if(decision&&!confirmed(row,decision))throw new Error('routine_confirmation_changed');
  const ledgerFile=userPersonalBotRoutineRunsFile(uid), ledgerReal=fs.realpathSync(ledgerFile);
  const selected=()=>{
    const rows:unknown[]=fs.readFileSync(ledgerFile,'utf8').split(/\r?\n/).filter(l=>l.trim()).map(l=>JSON.parse(l));
    const found=rows.filter((v):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
      && 'routineId' in v && v.routineId===row.routineId && 'runKey' in v && v.runKey===row.runKey);
    if(found.length!==1 || fs.realpathSync(ledgerFile)!==ledgerReal)throw new Error('routine_ledger_changed');
    const candidate=found[0];
    if(!['reserved','creating_conversation','conversation_bound','submitting','awaiting_reconciliation','dispatched'].includes(String(candidate.phase))
      || !Number.isSafeInteger(candidate.revision) || Number(candidate.revision)<row.revision)throw new Error('routine_admission_closed');
    return canonicalCogSeedRequestJson(Object.fromEntries(['schemaVersion','routineId','runKey','trigger','generation','configFingerprint','source','submitRequestId','intendedConversationId','decisionConfirmation'].map(k=>[k,candidate[k]])));
  };
  const expected=selected();
  const proof=withConversation?capturePersonalBotConversationScopeProof(uid,row.intendedConversationId,task.personal_bot!.agentId):createReadInputProof();
  // Missing is itself a captured input. A gate created during any subsequent
  // await invalidates the original final-write/submission fence synchronously.
  proof.file(assistantLifecycleGateFile(uid,task.personal_bot!.agentId));
  await assertAssistantLifecycleAvailable(uid,task.personal_bot!.agentId);
  await resolvePersonalBotAgent(uid,task.personal_bot!.agentId,{submit:true,proof});
  if(task.personal_bot?.space_id){
    const spaces=await import('./spaces');
    if(!await spaces.getSpace(uid,task.personal_bot.space_id))throw new Error('routine_space_unavailable');
    const scope=await spaces.resolveSpaceScope(uid,task.personal_bot.space_id,proof);
    if(!scope || !scope.agents.includes(task.personal_bot.agentId))throw new Error('routine_space_scope_unavailable');
  }
  if(withConversation)assertConversation(task,row,await getConversation(uid,row.intendedConversationId));
  const scheduler=!confirmed(row,decision)&&(row.source==='normal_schedule'||row.source==='resume_catchup')?capturePersonalBotRoutineSchedulerFence():()=>true;
  const current=()=>{
    account();proof.assertCurrent();
    const now=readPersonalBotRoutineTaskCurrent(uid,task.id);
    if(!now || now.file!==original.file || now.task.enabled!==original.task.enabled || !scheduler())throw new Error('routine_authority_changed');
    assertConfig(now.task,row,decision);
    if(selected()!==expected)throw new Error('routine_ledger_changed');
    if(withConversation){
      // The original submit Run can be stopped while native admission awaits.
      // Missing before createRun is not evidence of acceptance; a durable Stop is final.
      const id={uid,cid:row.intendedConversationId,request_id:row.submitRequestId};
      const runId='run_'+cogSeedRequestFingerprint('submit_run',id).slice(0,24);
      const runFile=runFileOf(uid,row.intendedConversationId,runId);
      if(fs.existsSync(runFile) && JSON.parse(fs.readFileSync(runFile,'utf8')).status==='stopped')throw new Error('routine_run_stopped');
    }
    if(withConversation){
      const layout=conversationLayout(uid,row.intendedConversationId);
      const meta:Conversation=JSON.parse(fs.readFileSync(layout.metaFile,'utf8'));
      assertConversation(now.task,row,meta);
      const raw:unknown=JSON.parse(fs.readFileSync(layout.indexFile,'utf8'));
      const rows=Array.isArray(raw)?raw:raw&&typeof raw==='object'&&'items' in raw?raw.items:null;
      if(!Array.isArray(rows))throw new Error('routine_index_invalid');
      const matches=rows.filter(c=>c?.conversation_id===row.intendedConversationId);
      if(matches.length!==1)throw new Error('routine_index_invalid');assertConversation(now.task,row,matches[0]);
    }
    return true;
  };
  current();return current;
}
/** Called by the canonical host send facade under its submit lock. */
export async function capturePersonalBotRoutineSubmission(uid:string,cid:string,requestId:string,text:string,context:RoutineSubmission):Promise<{isCurrent:()=>boolean;origin:RoutineSubmissionOrigin}> {
  const row=await requiredRow(uid,context.routineId,context.runKey),task=await getTask(uid,context.routineId);
  if(!task || row.intendedConversationId!==cid || row.submitRequestId!==requestId
    || row.generation!==context.generation || row.configFingerprint!==context.configFingerprint
    || row.phase!=='submitting'
    || text!==buildAutoTaskSeedText(task))throw new Error('routine_submission_mismatch');
  return {isCurrent:await captureAuthority(uid,task,row,true,decisionContexts.get(context)),origin:{...context,agentId:task.personal_bot!.agentId,
    ...(task.personal_bot!.space_id?{spaceId:task.personal_bot!.space_id}:{}),...(task.project_id?{projectId:task.project_id}:{})}};
}
// A display refresh can reconcile while the host is still preparing send.
// This process-local count only suppresses premature negative evidence. CAS
// still owns admission, and after a restart the ledger is reconciled normally.
const activeDispatches = new Map<string, number>();
const dispatchKey = (uid: string, routineId: string, runKey: string) => JSON.stringify([uid, routineId, runKey]);
function transientRoutineConversationCreate(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code || '') : '';
  const message = error instanceof Error ? error.message : String(error);
  return ['EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(code)
    || /routine conversation binding unavailable|resource temporarily unavailable/i.test(message);
}
async function createRoutineConversationWithWindowsRetry(uid: string, input: Parameters<typeof createPersonalBotRoutineConversation>[1]): Promise<void> {
  const retryDelays = [20, 50, 100, 250, 500, 1000, 2000];
  for (let attempt = 0; ; attempt++) {
    try {
      await createPersonalBotRoutineConversation(uid, input);
      return;
    } catch (error) {
      // Exact-CID creation is idempotent. A bounded retry is safe when Windows
      // is still releasing an index/workspace handle from the preceding write.
      if (!transientRoutineConversationCreate(error) || attempt >= retryDelays.length) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, retryDelays[attempt]));
    }
  }
}

export async function dispatchPersonalBotRoutineRun(uid:string,routineId:string,runKey:string,decision?:RoutineDecisionAdmission):Promise<{ok:boolean;cid?:string;runKey:string;rootTaskId?:string;error?:string}> {
  let row:RoutineRunV2|undefined;
  let ownsAdmission=false;
  const key = dispatchKey(uid, routineId, runKey);
  let active = false;
  const release = () => {
    if (!active) return;
    active = false;
    const count = activeDispatches.get(key)!;
    if (count === 1) activeDispatches.delete(key);
    else activeDispatches.set(key, count - 1);
  };
  try {
    row=await requiredRow(uid,routineId,runKey);
    if(row.phase!=='reserved'){
      row=await reconcilePersonalBotRoutineRun(uid,routineId,runKey);
      return {ok:!!row.rootTaskId,cid:row.intendedConversationId,runKey,rootTaskId:row.rootTaskId,...(!row.rootTaskId?{error:'awaiting_reconciliation'}:{})};
    }
    const task=await getTask(uid,routineId);if(!task)throw new Error('routine_config_missing');
    let current=await captureAuthority(uid,task,row,false,decision);current();
    activeDispatches.set(key, (activeDispatches.get(key) ?? 0) + 1);
    active = true;
    row=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,{phase:'creating_conversation'});
    ownsAdmission=true;
    current=await captureAuthority(uid,task,row,false,decision);current();
    const title=task.title?.trim() || (task.content.split(/\r?\n/)[0]||'').slice(0,40);
    await createRoutineConversationWithWindowsRetry(uid,{agentId:task.personal_bot!.agentId,spaceId:task.personal_bot!.space_id||null,
      projectId:task.project_id,conversationId:row.intendedConversationId,routineId,title,isCurrent:current});
    current();
    row=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,{phase:'conversation_bound',conversationId:row.intendedConversationId});
    current=await captureAuthority(uid,task,row,true,decision);
    const attachments=await copyAutoTaskAttachmentsForFire(uid,task,row.intendedConversationId,current);current();
    row=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,{phase:'submitting'});
    current=await captureAuthority(uid,task,row,true,decision);current();
    const submission:RoutineSubmission={routineId,runKey,generation:row.generation,configFingerprint:row.configFingerprint};
    if(decision)decisionContexts.set(submission,decision);
    const result=await (await import('./group_chat')).send({userId:uid,cid:row.intendedConversationId,text:buildAutoTaskSeedText(task),
      attachments,submit_request_id:row.submitRequestId,isCurrent:current,
      routineSubmission:submission});
    release();
    if(!result.ok)throw new Error(result.error||'routine_submit_uncertain');
    row=await reconcilePersonalBotRoutineRun(uid,routineId,runKey);
    return {ok:true,cid:row.intendedConversationId,runKey,rootTaskId:row.rootTaskId};
  } catch(error) {
    // An uncertain stage grants no next effect. Even a lost CAS acknowledgement
    // is read back, never compensated by deleting/recreating/resending.
    if(row && ownsAdmission && !terminal(row))try{
      // Only this invocation's last acknowledged revision is ours to update.
      // A CAS loser never changes the winner or a newer reconciled receipt.
      row=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,{phase:'awaiting_reconciliation',reason:'effect_or_receipt_uncertain'});
    }catch{/* Preserve the winning/newer stage on uncertain ledger writes. */}
    return {ok:false,runKey,...(row?{cid:row.intendedConversationId}:{}),error:error instanceof Error?error.message:'routine_dispatch_uncertain'};
  } finally {
    release();
  }
}
/** Current readable scope of an original host source, independent of new config admission. */
async function captureReceiptScope(uid:string,row:RoutineRunV2,origin:RoutineSubmissionOrigin):Promise<()=>boolean> {
  if(origin.routineId!==row.routineId || origin.runKey!==row.runKey || origin.generation!==row.generation
    || origin.configFingerprint!==row.configFingerprint)throw new Error('routine_original_source_conflict');
  const account=captureSessionAccountGuard(uid),proof=capturePersonalBotConversationScopeProof(uid,row.intendedConversationId,origin.agentId);
  // Disabled remains readable; removed/non-native/space-inaccessible does not.
  await resolvePersonalBotAgent(uid,origin.agentId,{proof});
  const exact=(conv:Conversation|null)=>{
    if(!conv || conv.deleted_at || conv.personal_bot_agent_id!==origin.agentId || conv.origin_auto_task_id!==row.routineId
      || conv.space_id!==origin.spaceId || conv.project_id!==origin.projectId)throw new Error('routine_original_conversation_conflict');
  };
  exact(await getConversation(uid,row.intendedConversationId));
  if(origin.spaceId){const spaces=await import('./spaces');if(!await spaces.getSpace(uid,origin.spaceId))throw new Error('routine_history_space_unavailable');
    const scope=await spaces.resolveSpaceScope(uid,origin.spaceId,proof);if(scope&&!scope.agents.includes(origin.agentId))throw new Error('routine_history_space_scope_changed');}
  const current=()=>{account();proof.assertCurrent();
    const layout=conversationLayout(uid,row.intendedConversationId);exact(JSON.parse(fs.readFileSync(layout.metaFile,'utf8')));
    const raw:unknown=JSON.parse(fs.readFileSync(layout.indexFile,'utf8')),rows=Array.isArray(raw)?raw:raw&&typeof raw==='object'&&'items' in raw?raw.items:null;
    if(!Array.isArray(rows))throw new Error('routine_history_index_invalid');const selected=rows.filter(r=>r?.conversation_id===row.intendedConversationId);
    if(selected.length!==1)throw new Error('routine_history_index_invalid');exact(selected[0]);return true;};
  current();return current;
}
async function nativeReceipt(uid:string,row:RoutineRunV2):Promise<{patch:Partial<RoutineRunV2>;current:()=>boolean;executionStartedAt?:string}> {
  const facade=await import('./group_chat'),claim=await facade._readSubmitClaimStrict(uid,row.intendedConversationId,row.submitRequestId);
  if(!claim || !['accepted','preparing','message_persisted'].includes(claim.state) || claim.request_id!==row.submitRequestId)throw new Error('routine_claim_pending');
  if(row.acceptedRunId&&row.acceptedRunId!==claim.run_id || row.acceptedMessageId&&row.acceptedMessageId!==claim.message_id)throw new Error('routine_claim_conflict');
  const message=(await getMessages(uid,row.intendedConversationId,100000)).find(m=>m.id===claim.message_id);
  if(!message || message.deleted_at || message.from!=='user' || message.action_request_id!==row.submitRequestId || message.run_id!==claim.run_id)throw new Error('routine_claim_source_mismatch');
  const run=await (await import('./group_chat/run_store')).readRun(uid,row.intendedConversationId,claim.run_id),origin=run?.input_snapshot.routine_submission;
  if(!run || run.cid!==row.intendedConversationId || !origin || run.input_snapshot.submitted_text!==message.text
    || message.to.length!==1 || message.to[0]!==origin.agentId)throw new Error('routine_frozen_source_mismatch');
  const current=await captureReceiptScope(uid,row,origin);
  const expectedPayload=cogSeedRequestFingerprint('submit',{cid:row.intendedConversationId,text:message.text,model_text:'',attachments:message.attachments||[],
    use_selections:[],references:[],recipient_agent_id:'',recipient_origin:'',execution_config:null,member_agent_ids:[],mention_agent_ids:[],execution_configs:null,
    recall_projection_card:null,kstar_review_card:null,p3394_envelope:null,routineSubmission:{routineId:row.routineId,runKey:row.runKey,generation:row.generation,configFingerprint:row.configFingerprint}});
  if(claim.payload_hash!==expectedPayload)throw new Error('routine_submit_fingerprint_conflict');
  const rootRequestId='req-followup-'+claim.message_id,store=await import('./cogseed_backend/task-store');
  const root=await store.readCogSeedTaskByRequestIdStrict(uid,rootRequestId);
  const exact=(task:Awaited<ReturnType<typeof store.readCogSeedTask>>)=>!!task && task.ownerId===uid && task.requestId===rootRequestId
    && task.conversationId===row.intendedConversationId && task.agentId===origin.agentId && task.executionKind==='cogseed-native'
    && task.groupChatSourceMessageId===claim.message_id && !task.parentTaskId;
  if(!root && claim.state==='accepted')return {current,patch:{phase:'awaiting_reconciliation',reason:'native_root_unavailable',
    conversationId:row.intendedConversationId,acceptedRunId:claim.run_id,acceptedMessageId:claim.message_id}};
  if(!exact(root))throw new Error('routine_root_missing_or_conflict');
  const stored=await store.readCogSeedTask(uid,row.rootTaskId||root!.taskId);
  if(!exact(stored)||stored!.taskId!==root!.taskId||stored!.requestFingerprint!==root!.requestFingerprint)throw new Error('routine_root_readback_conflict');
  const { findCogSeedTaskEvent } = await import('./cogseed_backend/event-store');
  const firstQueued = await findCogSeedTaskEvent(uid, stored!.taskId, event => event.type === 'task.queued');
  if(!firstQueued || firstQueued.taskId!==stored!.taskId || firstQueued.sessionId!==stored!.sessionId
    || firstQueued.runId!==claim.run_id || firstQueued.conversationId!==row.intendedConversationId || firstQueued.agentId!==origin.agentId)
    throw new Error('routine_first_admission_unproven');
  const session=await (await import('./cogseed_backend/session-store')).readCogSeedSession(uid,stored!.sessionId);
  if(!session || session.ownerId!==uid || session.conversationId!==row.intendedConversationId || session.agentId!==origin.agentId
    || session.runtimeSessionId!==stored!.runtimeSessionId)throw new Error('routine_session_conflict');
  current();
  const status=stored!.status;if(status==='planned')throw new Error('routine_not_admitted');
  return {current,executionStartedAt:stored!.executionStartedAt,patch:{phase:status==='completed'||status==='failed'||status==='cancelled'?status:'dispatched',conversationId:row.intendedConversationId,
    acceptedRunId:claim.run_id,acceptedMessageId:claim.message_id,rootRequestId,rootTaskId:stored!.taskId,executionStatus:status}};
}
/** Fresh exact queued evidence for execution-consumption. A cached root or
 * canonical ok/cid alone is never sufficient. Caller uses current at its write. */
export async function readPersonalBotRoutineAdmission(uid:string,id:string,key:string,mode:'native'|'projection'='native'):Promise<{row:RoutineRunV2;isCurrent:()=>boolean;executionStartedAt?:string}|null>{
  try{
    const row=await requiredRow(uid,id,key);
    // Explicit original shape only. Native proof failure never tries a group owner.
    // A3 config consumption keeps the native-only default.
    const group=mode==='projection'&&isGroupReceipt(row);
    const proof=await (group?groupReceipt(uid,row):nativeReceipt(uid,row));
    if(group ? !row.rootTaskId||!row.rootRequestId : !proof.patch.rootTaskId||!proof.patch.rootRequestId)return null;
    proof.current();return {row:{...row,...proof.patch},isCurrent:proof.current,executionStartedAt:proof.executionStartedAt};
  }catch{return null;}
}
/** Existing policy reader for A3 CRUD/trial/replay; all proof work is outside ledger locks. */
export async function validatePersonalBotRoutineTask(uid:string,task:AutoTask):Promise<()=>boolean>{
  const account=captureSessionAccountGuard(uid),personal=task.personal_bot,proof=createReadInputProof();
  if(!personal || task.recipient?.kind!=='agent'||task.recipient.id!==personal.agentId)throw new Error('invalid_personal_bot');
  if(!task.device_id||task.device_id!==getCurrentDevice().id)throw new Error('device_mismatch');
  if(personal.timezone!==Intl.DateTimeFormat().resolvedOptions().timeZone)throw new Error('timezone_changed');
  await resolvePersonalBotAgent(uid,personal.agentId,{submit:true,proof});
  if(personal.space_id){const spaces=await import('./spaces');if(!await spaces.getSpace(uid,personal.space_id))throw new Error('routine_space_unavailable');
    const scope=await spaces.resolveSpaceScope(uid,personal.space_id,proof);if(!scope?.agents.includes(personal.agentId))throw new Error('routine_space_unavailable');}
  const current=()=>{account();proof.assertCurrent();return true;};current();return current;
}
/** Legacy group receipts have their own exact shape; never a native fallback.
 * Without a frozen origin, only equality of the SAME executable fingerprint
 * can recover the old config meaning. Enabled/control/metadata are not admission
 * here. Missing/changed config is explicitly unverified and never rewritten. */
function isGroupReceipt(row:RoutineRunV2):boolean {
  return !!row.acceptedRunId && row.rootRequestId===`req-groupchat-run-${row.acceptedRunId}`;
}
async function groupReceipt(uid:string,row:RoutineRunV2):Promise<{patch:Partial<RoutineRunV2>;current:()=>boolean;executionStartedAt?:string}> {
  if(!isGroupReceipt(row) || !row.rootTaskId || row.acceptedMessageId)throw new Error('routine_group_receipt_shape_invalid');
  const initial=readPersonalBotRoutineTaskCurrent(uid,row.routineId);
  if(!initial?.task.personal_bot || personalBotRoutineConfigFingerprint(initial.task)!==row.configFingerprint)
    throw new Error('routine_historical_origin_unverified');
  const config=initial.task,owner=config.personal_bot!.agentId;
  const scope=await captureReceiptScope(uid,row,{routineId:row.routineId,runKey:row.runKey,generation:row.generation,configFingerprint:row.configFingerprint,
    agentId:owner,...(config.personal_bot!.space_id?{spaceId:config.personal_bot!.space_id}:{}),...(config.project_id?{projectId:config.project_id}:{})});
  const current=()=>{
    scope();const now=readPersonalBotRoutineTaskCurrent(uid,row.routineId);
    if(!now || now.file!==initial.file || personalBotRoutineConfigFingerprint(now.task)!==row.configFingerprint)
      throw new Error('routine_historical_origin_unverified');
    return true;
  };
  const claim=await (await import('./group_chat'))._readSubmitClaimStrict(uid,row.intendedConversationId,row.submitRequestId);
  if(!claim || claim.state!=='accepted' || claim.request_id!==row.submitRequestId || claim.run_id!==row.acceptedRunId)throw new Error('routine_group_claim_conflict');
  const message=(await getMessages(uid,row.intendedConversationId,100000)).find(m=>m.id===claim.message_id);
  if(!message || message.deleted_at || message.from!=='user' || message.run_id!==claim.run_id || message.action_request_id!==row.submitRequestId
    || canonicalCogSeedRequestJson(message.to)!==canonicalCogSeedRequestJson(claim.recipient_ids))throw new Error('routine_group_source_conflict');
  const run=await (await import('./group_chat/run_store')).readRun(uid,row.intendedConversationId,claim.run_id),input=run?.input_snapshot;
  if(!run || run.cid!==row.intendedConversationId || run.run_id!==claim.run_id || !input || input.submitted_text!==message.text
    || input.personal_bot_owner_id!==undefined && input.personal_bot_owner_id!==owner
    || !input.member_agent_ids.includes(owner) || input.external_agent_ids.length
    || canonicalCogSeedRequestJson(input.attachment_ids)!==canonicalCogSeedRequestJson(message.attachments||[]))throw new Error('routine_group_run_conflict');
  if(input.routine_submission){
    const origin=input.routine_submission;
    if(origin.routineId!==row.routineId || origin.runKey!==row.runKey || origin.generation!==row.generation || origin.configFingerprint!==row.configFingerprint
      || origin.agentId!==owner || origin.spaceId!==config.personal_bot!.space_id || origin.projectId!==config.project_id)throw new Error('routine_group_origin_conflict');
  }
  // This proved subset has reconstructable exact ordinary group wire fields.
  // Ref/model projections whose original wire cannot be recovered stay unknown.
  if(message.model_text || message.references?.length || input.references.length || message.use_selections?.length)
    throw new Error('routine_group_wire_unverified');
  const snapshot=message.member_snapshot;
  if(!snapshot || canonicalCogSeedRequestJson(snapshot.member_agent_ids)!==canonicalCogSeedRequestJson(input.member_agent_ids)
    || canonicalCogSeedRequestJson(snapshot.mention_agent_ids||[])!==canonicalCogSeedRequestJson(input.mention_agent_ids)
    || snapshot.personal_bot_owner_id!==input.personal_bot_owner_id)throw new Error('routine_group_snapshot_conflict');
  const payload={cid:row.intendedConversationId,text:message.text,model_text:'',attachments:message.attachments||[],use_selections:[],references:[],
    recipient_agent_id:'',recipient_origin:'',execution_config:null,member_agent_ids:input.member_agent_ids,mention_agent_ids:input.mention_agent_ids,
    execution_configs:input.source_configs||null,recall_projection_card:null,kstar_review_card:null,p3394_envelope:null};
  const routine={routineId:row.routineId,runKey:row.runKey,generation:row.generation,configFingerprint:row.configFingerprint};
  // Both are exact known canonical submit schemas. Neither missing context nor
  // matching prose grants origin; the immutable root shape+fingerprint do.
  if(claim.payload_hash!==cogSeedRequestFingerprint('submit',payload)
    && claim.payload_hash!==cogSeedRequestFingerprint('submit',{...payload,routineSubmission:routine}))throw new Error('routine_group_submit_fingerprint_conflict');
  const store=await import('./cogseed_backend/task-store'),rootRequestId=row.rootRequestId!;
  const root=await store.readCogSeedTaskByRequestIdStrict(uid,rootRequestId);
  const exact=(task:Awaited<ReturnType<typeof store.readCogSeedTask>>)=>!!task && task.ownerId===uid && task.taskId===row.rootTaskId && task.requestId===rootRequestId
    && task.executionKind==='group-chat' && task.conversationId===row.intendedConversationId && task.groupChatRunId===claim.run_id
    && task.groupChatSourceMessageId===claim.message_id && !task.parentTaskId;
  if(!exact(root))throw new Error('routine_group_root_conflict');
  const task=await store.readCogSeedTask(uid,row.rootTaskId);
  if(!exact(task) || task!.requestFingerprint!==root!.requestFingerprint || task!.sessionId!==root!.sessionId
    || task!.runtimeSessionId!==root!.runtimeSessionId)throw new Error('routine_group_root_readback_conflict');
  const session=await (await import('./cogseed_backend/session-store')).readCogSeedSession(uid,task!.sessionId);
  const validCommander=session?.sessionKind==='commander' && session.actorRole==='commander';
  const validBoundOwner=input.personal_bot_root===true && task!.agentId===owner && session?.sessionKind==='member' && session.agentId===owner;
  if(!session || session.ownerId!==uid || session.conversationId!==row.intendedConversationId || session.runtimeSessionId!==task!.runtimeSessionId
    || (!validCommander && !validBoundOwner))throw new Error('routine_group_session_conflict');
  const status=task!.status;
  if(status==='planned')throw new Error('routine_group_not_dispatched');
  const settledPhase=row.phase;
  if((settledPhase==='completed'||settledPhase==='failed'||settledPhase==='cancelled') && status!==settledPhase){
    // Group retries can advance the original host task beyond a failed attempt.
    // Verify the old terminal event before displaying that occurrence's receipt.
    const event=await (await import('./cogseed_backend/event-store')).findCogSeedTaskEvent(uid,task!.taskId,event=>
      event.type===`task.${settledPhase}` && event.sessionId===task!.sessionId
      && event.conversationId===row.intendedConversationId && event.runId===claim.run_id,{readOnly:true});
    if(!event)throw new Error('routine_group_terminal_unverified');
    current();
    return {current,patch:{phase:settledPhase,executionStatus:settledPhase}};
  }
  current();
  return {current,patch:{phase:status==='completed'||status==='failed'||status==='cancelled'?status:'dispatched',executionStatus:status}};
}
/** Existing routine sends are read-only receipts, never generic recovery. */
export async function validatePersonalBotRoutineReplay(uid:string,cid:string,requestId:string,text:string,context:RoutineSubmission):Promise<boolean> {
  const row=await requiredRow(uid,context.routineId,context.runKey);
  if(row.intendedConversationId!==cid || row.submitRequestId!==requestId || row.generation!==context.generation || row.configFingerprint!==context.configFingerprint)return false;
  const message=(await getMessages(uid,cid,100000)).find(m=>m.action_request_id===requestId && m.from==='user'&&!m.deleted_at);
  if(!message||message.text!==text)return false;
  const proof=await (isGroupReceipt(row)?groupReceipt(uid,row):nativeReceipt(uid,row));return proof.current();
}
/** A verified identical receipt is a read, not a new ledger revision. */
function sameReceiptPatch(row:RoutineRunV2,patch:Partial<RoutineRunV2>):boolean {
  return Object.entries(patch).every(([key,value])=>Object.is(row[key as keyof RoutineRunV2],value));
}
export async function reconcilePersonalBotRoutineRun(uid:string,routineId:string,runKey:string,lifecycleCurrent?:()=>boolean):Promise<RoutineRunV2> {
  const accountGuard=captureSessionAccountGuard(uid);
  const account=()=>{accountGuard();if(lifecycleCurrent&&!lifecycleCurrent())throw new Error('routine_reconciliation_cancelled');};
  let row=await requiredRow(uid,routineId,runKey);account();
  if(row.phase==='reserved'||row.phase==='waiting_decision'||row.phase==='blocked'||row.phase==='skipped')return row;
  if(isGroupReceipt(row)){
    // No catch/native fallback and no mutation at all on unverified history.
    const proof=await groupReceipt(uid,row),current=()=>{account();proof.current();return true;};current();
    if(terminal(row)||sameReceiptPatch(row,proof.patch))return row;
    try{const next=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,proof.patch,current);current();return next;}
    catch{return requiredRow(uid,routineId,runKey);}
  }
  // Known receipts still require today's readable historical scope, even when
  // a later task/claim lookup is unavailable. Config enabled/generation is not read.
  let originalScope:(()=>boolean)|undefined;
  if(row.acceptedRunId){
    const original=await (await import('./group_chat/run_store')).readRun(uid,row.intendedConversationId,row.acceptedRunId);
    if(!original?.input_snapshot.routine_submission)throw new Error('routine_original_scope_unavailable');
    originalScope=await captureReceiptScope(uid,row,original.input_snapshot.routine_submission);originalScope();
  }
  let patch:Partial<RoutineRunV2>={phase:'awaiting_reconciliation',reason:'exact_receipt_unavailable'};
  let current:(()=>boolean)|undefined;
  try { const proof=await nativeReceipt(uid,row);patch=proof.patch;current=proof.current; }
  catch { /* An unavailable execution lookup still requires readable original scope. */ }
  const isCurrent=()=>{account();originalScope?.();current?.();return true;};isCurrent();
  if(terminal(row))return row;
  const preparing = ['creating_conversation','conversation_bound','submitting'].includes(row.phase);
  if (preparing && !current && activeDispatches.has(dispatchKey(uid, routineId, runKey))) return row;
  if(preparing&&patch.rootTaskId&&patch.rootRequestId){
    // Queued/root/session proof may already be terminal. Bridge the existing
    // graph without inventing an execution state or calling valid proof absent.
    let bridge:RoutineRunV2;
    try{bridge=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,{phase:'awaiting_reconciliation'},isCurrent);isCurrent();}
    catch{return requiredRow(uid,routineId,runKey);} // CAS loser / lost ack only reads.
    row=await requiredRow(uid,routineId,runKey);account();
    if(row.revision!==bridge.revision||row.phase!=='awaiting_reconciliation')return row;
    // Lock is released. Re-prove the exact original owner before the next CAS;
    // the first scope closure alone does not re-read native root evidence.
    try{
      const fresh=await nativeReceipt(uid,row);account();fresh.current();
      if(!fresh.patch.rootTaskId||!fresh.patch.rootRequestId)return row;
      patch=fresh.patch;current=fresh.current;
    }catch{return requiredRow(uid,routineId,runKey);}
  }
  if(sameReceiptPatch(row,patch))return row;
  try{const next=await transitionRoutineRunV2(uid,routineId,runKey,row.revision,patch,isCurrent);isCurrent();return next;}
  catch{return requiredRow(uid,routineId,runKey);}
}
