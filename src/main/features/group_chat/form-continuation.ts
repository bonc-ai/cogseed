/** Confirmed-form recovery is an explicit replay of host-owned input. Reads
 * never authorize or dispatch work; the original run, ledger and owner must
 * still agree. Legacy submitted forms have no implicit recovery intent. */
import { readJsonl } from '../../storage';
import { conversationMessageFile } from '../../util/project-layout';
import { readState } from './state';
import { readRun } from './run_store';
import { canonicalCogSeedRequestJson } from '../cogseed_backend/request-fingerprint';
import type { GroupMessage } from './visibility';

export const sameFormValues = (a: unknown, b: unknown): boolean =>
  canonicalCogSeedRequestJson(a) === canonicalCogSeedRequestJson(b);

export function confirmedFormAttachments(form: NonNullable<GroupMessage['form']>): string[] {
  return Array.from(new Set(form.fields.filter(field => field.type === 'file').flatMap(field => {
    const value = form.values?.[field.id];
    return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item)
      : typeof value === 'string' && value ? [value] : [];
  })));
}

export async function readOriginalForm(userId: string, cid: string, msgId: string): Promise<GroupMessage | undefined> {
  return (await readJsonl<GroupMessage>(conversationMessageFile(userId, cid), 100_000))
    .find(row => row.id === msgId && !row.deleted_at && !row.dispatch && row.from === row.form?.agent_id);
}

export async function isOriginalFormWaiting(userId: string, cid: string, source: GroupMessage): Promise<boolean> {
  if (!source.form || !source.run_id) return false;
  if(source.native_form_owner){try{return !!await (await import('../cogseed_backend/direct-native-form')).resolveDirectNativeForm(userId,cid,source);}catch{return false;}}
  const state = await readState(userId, cid);
  if (state.status === 'aborted') return false;
  const rootRun = await readRun(userId, cid, source.run_id);
  if (rootRun?.input_snapshot.direct_delivery || rootRun?.input_snapshot.personal_bot_root && source.from === rootRun.input_snapshot.personal_bot_owner_id) return isOriginalRootFormWaiting(userId, cid, source, rootRun);
  const ledger = state.orchestration_ledger;
  if (ledger?.status !== 'waiting_for_form'
    || ledger.owner_agent_id !== source.form.agent_id || ledger.form_id !== source.form.form_id) return false;
  const run = await readRun(userId, cid, source.run_id);
  if (!run || !['running', 'blocked'].includes(run.status)) return false;
  const actor = run.actors.find(row => row.agent_id === source.form!.agent_id);
  if (!actor || !(actor.terminal === 'blocked' && actor.reason === 'waiting_user'
    || actor.terminal === 'pending' && !!source.form.submit_request_id && actor.retry_operation_id === source.form.submit_request_id)) return false;
  const { getConversation } = await import('../chats');
  const conversation = await getConversation(userId, cid);
  if (!conversation || conversation.deleted_at) return false;
  const owner = run.input_snapshot.personal_bot_owner_id;
  if (owner) {
    if (conversation.personal_bot_agent_id !== owner) return false;
    const { getPersonalBotBinding } = await import('../personal_bot');
    const binding = await getPersonalBotBinding(userId, cid);
    if (!binding?.availability.canSend || binding.agentId !== owner
      || !run.input_snapshot.member_agent_ids.includes(source.form.agent_id)) return false;
    if (source.form.submitted && source.form.submission_text) {
      const { resolvePersonalBotFormContinuation } = await import('../personal_bot_collaboration');
      if (!await resolvePersonalBotFormContinuation(userId, cid, owner, source.form.agent_id, source.form.submission_text)) return false;
    }
  }
  return true;
}

/** UI projection only. Supplied DTO flags/values never establish authority. */
export async function projectFormContinuation<T>(userId: string, cid: string, message: T): Promise<T> {
  const row = message as T & Partial<GroupMessage>;
  if (!row.form) return message;
  const { continuation_pending: _ignored, ...form } = row.form;
  const clean = { ...row, form };
  if (!form.submitted || !form.submit_request_id || !form.submission_text || !row.id) return clean as T;
  try {
    const source = await readOriginalForm(userId, cid, row.id);
    if (!source?.form?.submitted || source.run_id !== row.run_id || source.form.form_id !== form.form_id
      || source.form.submit_request_id !== form.submit_request_id || source.form.submission_text !== form.submission_text
      || !sameFormValues(source.form.values, form.values) || !await isOriginalFormWaiting(userId, cid, source)) return clean as T;
    const snapshot = (await readRun(userId, cid, source.run_id!))?.input_snapshot;
    if (!source.native_form_owner && !snapshot?.personal_bot_owner_id && !snapshot?.direct_delivery) return clean as T;
    const { _readSubmitClaimStrict } = await import('./submit-claims');
    const claim = await _readSubmitClaimStrict(userId, cid, form.submit_request_id);
    if (claim && (claim.state !== 'preparing' || claim.run_id !== source.run_id)) return clean as T;
    return { ...clean, form: { ...form, continuation_pending: true } } as T;
  } catch { return clean as T; }
}

/** Protect the existing append-before-queue gap from orphan finalization and
 * boot closure. This is only a durable wait; explicit send owns recovery. */
export async function hasPendingFormContinuation(userId: string, cid: string, runId: string): Promise<boolean> {
  if(await (await import('../cogseed_backend/direct-native-form')).hasDirectNativeRunProtection(userId,cid,runId))return true;
  const rows = await readJsonl<GroupMessage>(conversationMessageFile(userId, cid), 100_000);
  const run=await readRun(userId,cid,runId);
  for(const e of run?.execution_ledger?.executions || []){
    const form=e.nativeForm;if(!form?.admission)continue;
    if(!rows.some(m=>m.from===e.owner.actorId && m.turn_id===form.admission!.turnId && m.run_id===runId
      && !m.deleted_at && !m.form && m.turn_end && ['completed','failed'].includes(m.terminal_status||'')))continue;
    if(form.receipt && await (await import('../cogseed_backend/task-store')).readCogSeedTaskByRequestId(userId,`req-groupchat-turn-${form.receipt.resumeTurnId}`))continue;
    try{(await captureNativeFormProof(userId,e.owner,form))();return true;}catch{/* Invalid evidence grants no boot protection. */}
  }
  for (const row of rows) {
    if (row.run_id !== runId || !row.form?.submitted || !row.form.submit_request_id || !row.form.submission_text) continue;
    if ((await projectFormContinuation(userId, cid, row)).form?.continuation_pending === true) return true;
  }
  return false;
}

// The original SDK invocation returned a waiting fact. The host links a later
// confirmed input turn separately; generic execution/SDK proof stays strict.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { conversationLayout } from '../../util/project-layout';
import { captureSessionAccountGuard, verifyStoredToolInvocation } from '../../model/core-agent/session-store';
import type { ExecutionOwner, NativeFormContinuation } from './execution-receipts';
import type { RunRecord } from './run_store';
import { matchesRunCoordinator } from '../personal_bot_collaboration';
import type { WorkflowRun } from '../collaboration_control/types';

const jsonHash = (value: unknown) => createHash('sha256').update(canonicalCogSeedRequestJson(value)).digest('hex');
const rawJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file,'utf8')) as T;
const rawMessages = (uid: string,cid: string): GroupMessage[] => fs.readFileSync(conversationMessageFile(uid,cid),'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));

/** Operation-local proof; semantic run checks allow only this operation's own
 * writes. Account/access/source/attempt changes invalidate the final rename. */
export async function captureNativeFormProof(uid: string, owner: ExecutionOwner, form: NativeFormContinuation): Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);
  const run=await readRun(uid,owner.cid,owner.runId);
  if(!run)throw new Error('native form run missing');
  const access=await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,owner.cid,run,[owner.actorId]);
  const {collaborationPaths,nestedStepResultSummary}=await import('./collaboration');
  const paths=collaborationPaths(uid,owner.cid), wfFile=paths.runFile(owner.workflowRunId);
  const {cogseedTaskFile}=await import('../cogseed_backend/paths');
  const taskFile=cogseedTaskFile(uid,owner.observedTaskId), rootFile=cogseedTaskFile(uid,owner.rootTaskId), parentFile=cogseedTaskFile(uid,owner.parentInvocation.observedTaskId);
  const { _readSubmitClaimStrict }=await import('./submit-claims');
  const claim=form.admission?await _readSubmitClaimStrict(uid,owner.cid,form.admission.requestId):null;
  if(form.admission){
    // Claim file has a stable identity but its owning state may advance from
    // preparing to accepted. Revalidate the semantic identity synchronously.
    if(!claim || claim.run_id!==owner.runId || claim.message_id!==form.admission.messageId
      || claim.dispatch_turn_ids[owner.actorId]!==form.admission.turnId)throw new Error('native form submit claim mismatch');
  }
  const validate=()=>{
    account();access();
    const current=rawJson<RunRecord>(conversationLayout(uid,owner.cid).groupDir+'/runs/'+owner.runId+'.json');
    const owned=current.execution_ledger?.executions.filter(e=>e.owner.executionId===owner.executionId);
    const actor=current.actors.find(a=>a.agent_id===owner.actorId);
    if(uid!==owner.uid || current.cid!==owner.cid || current.run_id!==owner.runId || !current.input_snapshot.personal_bot_owner_id
      || current.status==='stopped' || current.interruption_reason || current.actors.some(a=>a.reason==='p3394_execution_uncertain')
      || owned?.length!==1 || owned[0].kind!=='native' || owned[0].settlement || !equal(owned[0].owner,owner)
      || owned[0].nativeForm && (owned[0].nativeForm.formId!==form.formId || owned[0].nativeForm.messageId!==form.messageId
        || owned[0].nativeForm.admission && !equal(owned[0].nativeForm.admission,form.admission))
      || !actor || ['stopped','removed'].includes(actor.terminal) || actor.terminal==='failed' && owned[0].nativeForm?.receipt?.status!=='failed'
      || ![owner.turnId,form.admission?.turnId].includes(actor.dispatched.at(-1))
      || actor.retry_operation_id!==owner.retryOperationId && actor.retry_operation_id!==form.admission?.requestId
        && !(actor.retry_operation_id===undefined && owned[0].nativeForm?.receipt && ['done','failed'].includes(actor.terminal))
      || actor.terminal==='done' && !owned[0].nativeForm?.receipt)throw new Error('native form original owner stopped or superseded');
    const active=rawJson<{run_id:string}>(paths.activeFile), wf=rawJson<WorkflowRun>(wfFile);
    const steps=wf.steps.filter(s=>s.id===owner.workflowStepId),s=steps[0],a=s?.attempts?.at(-1);
    if(active.run_id!==owner.workflowRunId || wf.id!==owner.workflowRunId || ['cancelled','failed','completed'].includes(wf.status)
      || steps.length!==1 || s.run_id!==wf.id || s.group_chat_run_id!==owner.runId || s.actor_id!==owner.actorId
      || !s.attempts?.every((a,i)=>a.attempt===i+1&&(a.status!=='running'||i===s.attempts!.length-1))
      || a?.attempt!==owner.workflowAttempt || a.actor_id!==owner.actorId || !['running','completed','failed'].includes(a.status)
      || ['skipped','pending'].includes(s.status))throw new Error('native form original attempt changed');
    const rows=rawMessages(uid,owner.cid), sources=rows.filter(m=>m.id===form.messageId),source=sources[0];
    if(sources.length!==1 || source.deleted_at || source.from!==owner.actorId || source.run_id!==owner.runId
      || source.turn_id!==owner.turnId || source.form?.form_id!==form.formId || source.form.agent_id!==owner.actorId
      || source.turn_end!==true)throw new Error('native form original source changed');
    const terminalRows=form.admission ? rows.filter(m=>m.from===owner.actorId && m.run_id===owner.runId
      && m.turn_id===form.admission!.turnId && !m.deleted_at && !m.form && m.turn_end
      && ['completed','failed'].includes(m.terminal_status||'')) : [];
    if(terminalRows.length>1)throw new Error('native form terminal source ambiguous');
    const terminal=terminalRows[0];
    const terminalSummary=terminal ? nestedStepResultSummary(terminal.terminal_status==='failed'?{error:terminal.text}:{result:terminal.text}) : undefined;
    if(a.status!=='running' && a.status!==terminal?.terminal_status
      || ['completed','failed'].includes(s.status) && (s.status!==terminal?.terminal_status || s.result_summary!==terminalSummary))
      throw new Error('native form terminal attempt has no matching result');
    const task=rawJson<import('../cogseed_backend/types').CogSeedTaskRecord>(taskFile),root=rawJson<import('../cogseed_backend/types').CogSeedTaskRecord>(rootFile),parent=rawJson<import('../cogseed_backend/types').CogSeedTaskRecord>(parentFile);
    if(root.ownerId!==uid || root.conversationId!==owner.cid || root.groupChatRunId!==owner.runId || root.parentTaskId || root.archivedAt || root.status==='cancelled'
      || root.executionKind!=='group-chat' || parent.ownerId!==uid || parent.archivedAt || parent.conversationId!==owner.cid || parent.parentTaskId!==owner.rootTaskId
      || parent.executionKind!=='group-chat' || parent.groupChatRunId!==owner.runId || !matchesRunCoordinator(current,owner.parentInvocation,parent)
      || parent.groupChatTurnId!==owner.parentInvocation.uiTurnId || parent.groupChatSourceMessageId!==owner.parentInvocation.sourceMessageId
      || task.ownerId!==uid || task.archivedAt || task.parentTaskId!==owner.rootTaskId || task.conversationId!==owner.cid || task.agentId!==owner.actorId
      || task.executionKind!=='group-chat' || task.groupChatRunId!==owner.runId || task.groupChatSourceMessageId!==owner.sourceMessageId
      || task.groupChatWorkflowRunId!==owner.workflowRunId || task.groupChatWorkflowStepId!==owner.workflowStepId
      || ![owner.turnId,form.admission?.turnId].includes(task.groupChatTurnId) || task.status==='cancelled')throw new Error('native form original task changed');
    verifyStoredToolInvocation(uid,{toolUseId:owner.parentInvocation.toolUseId,toolName:owner.parentInvocation.toolName,sessionId:owner.parentInvocation.sessionId,turnId:owner.parentInvocation.turnId});
    if(form.admission){
      const admission=form.admission;
      if(!source.form.submitted || source.form.submit_request_id!==admission.requestId || source.form.submission_text!==admission.submissionText
        || canonicalCogSeedRequestJson(source.form.values)!==admission.valuesJson)throw new Error('native form confirmed values changed');
      const canonical=current.execution_ledger?.parentResults.filter(r=>r.invocation.toolUseId===owner.parentInvocation.toolUseId
        && r.invocation.sessionId===owner.parentInvocation.sessionId && r.invocation.turnId===owner.parentInvocation.turnId && r.invocation.toolName===owner.parentInvocation.toolName);
      if(canonical?.length!==1 || canonical[0].result.isError || canonical[0].result.execution
        || !canonical[0].result.content.includes(`<blocked-on-form form_id="${form.formId}" agent_id="${owner.actorId}" />`))throw new Error('native form original canonical missing');
      const parentSource=rows.filter(m=>m.id===owner.parentInvocation.sourceMessageId);
      if(parentSource.length!==1 || parentSource[0].deleted_at || parentSource[0].run_id!==owner.runId)throw new Error('native form parent source changed');
      const inputs=rows.filter(m=>m.id===admission.messageId);
      if(inputs.length ? inputs.length!==1 || inputs[0].deleted_at || inputs[0].from!=='user' || inputs[0].run_id!==owner.runId
        || !equal(inputs[0].to,[owner.actorId]) || inputs[0].action_request_id!==admission.requestId || inputs[0].text!==admission.submissionText
        : task.groupChatTurnId!==owner.turnId || claim?.state!=='preparing')throw new Error('native form submitted input changed');
      const path=conversationLayout(uid,owner.cid).groupDir+'/submit-claims/'+admission.requestId+'.json';
      const currentClaim=rawJson<typeof claim>(path);
      if(!currentClaim || currentClaim.run_id!==owner.runId || currentClaim.message_id!==admission.messageId
        || currentClaim.dispatch_turn_ids[owner.actorId]!==admission.turnId)throw new Error('native form claim changed');
    }
    if(form.receipt){
      const r=form.receipt,admission=form.admission!;
      const finals=rows.filter(m=>m.id===r.messageId),m=finals[0];
      const summary=nestedStepResultSummary(r.status==='failed'?{error:m?.text}:{result:m?.text});
      if(finals.length!==1 || m.deleted_at || m.from!==owner.actorId || m.run_id!==owner.runId || m.turn_id!==admission.turnId
        || m.form || !m.turn_end || m.terminal_status!==r.status || r.status==='completed'&&(m.failure_code||m.failure_kind)
        || task.groupChatTurnId!==admission.turnId || task.status!==r.status || task.groupChatMessageId!==r.messageId
        || s.status!==r.status || a.status!==r.status || s.result_summary!==summary
        || !r.resultSha256 || jsonHash(m)!==r.resultSha256)throw new Error('native form final source mismatch');
    }
    account();access();
  };
  validate();return validate;
}

async function writeNativeForm(
  uid:string,owner:ExecutionOwner,form:NativeFormContinuation,accounting=false,isCurrent?:()=>boolean,
):Promise<void>{
  const assertSource=await captureNativeFormProof(uid,owner,form);
  const fence=()=>{
    if(isCurrent&&!isCurrent())throw new Error('native form continuation authority changed');
    assertSource();
  };
  const {updateRun}=await import('./run_store');
  const saved=await updateRun(uid,owner.cid,owner.runId,run=>{
    fence();const e=run.execution_ledger?.executions.find(e=>e.owner.executionId===owner.executionId);
    if(!e || !equal(e.owner,owner) || e.nativeForm?.receipt && !equal(e.nativeForm,form)
      || e.nativeForm?.admission && !equal(e.nativeForm.admission,form.admission))throw new Error('native form receipt conflict');
    const replay=!!e.nativeForm?.receipt;e.nativeForm=structuredClone(form);
    if(accounting&&!replay){const actor=run.actors.find(a=>a.agent_id===owner.actorId)!;
      if(run.status!=='running'||actor.terminal!=='pending'||actor.dispatched.at(-1)!==form.admission?.turnId)throw new Error('native form terminal order changed');
      actor.terminal=form.receipt!.status==='completed'?'done':'failed';delete actor.reason;delete actor.retry_operation_id;
      const result=rawMessages(uid,owner.cid).find(m=>m.id===form.receipt!.messageId)!;
      actor.produced={messages:(actor.produced?.messages||0)+1,artifacts:[...new Set([...(actor.produced?.artifacts||[]),
        ...(result.produced||[]),...(result.artifacts||[]).map(a=>a.id)])]};}
    return run;
  },undefined,(expected,persisted)=>{fence();if(!equal(expected.execution_ledger,persisted?.execution_ledger)||!equal(expected.actors,persisted?.actors))throw new Error('native form receipt readback conflict');},()=>{fence();return true;});
  if(!saved)throw new Error('native form persistence failed');fence();
}

export async function retainNativeFormWait(uid:string,owner:ExecutionOwner,messageId:string):Promise<void>{
  const source=await readOriginalForm(uid,owner.cid,messageId);
  if(!source?.form)throw new Error('native form wait source missing');
  const form:NativeFormContinuation={messageId,formId:source.form.form_id};
  const {withNativeFormWorkflow}=await import('./collaboration');
  await withNativeFormWorkflow(uid,owner.cid,owner,undefined,()=>captureNativeFormProof(uid,owner,form),()=>writeNativeForm(uid,owner,form));
}

/** Called only with owning durable submit-claim IDs, before FIFO admission. */
export async function admitNativeFormAnswer(
  uid:string,cid:string,runId:string,source:GroupMessage,requestId:string,messageId:string,turnId:string,isCurrent?:()=>boolean,
):Promise<void>{
  const run=await readRun(uid,cid,runId);
  const matches=run?.execution_ledger?.executions.filter(e=>e.kind==='native'&&e.nativeForm?.messageId===source.id);
  if(!matches?.length)return; // legacy forms retain their established path
  if(matches.length!==1 || !source.form?.submitted || source.form.submit_request_id!==requestId || !source.form.submission_text)throw new Error('native form admission mismatch');
  const e=matches[0],form:NativeFormContinuation={...e.nativeForm!,admission:{requestId,messageId,turnId,valuesJson:canonicalCogSeedRequestJson(source.form.values),submissionText:source.form.submission_text}};
  await writeNativeForm(uid,e.owner,form,false,isCurrent);
}

export async function readNativeFormTurn(uid:string,cid:string,runId:string,turnId:string):Promise<{owner:ExecutionOwner;form:NativeFormContinuation}|undefined>{
  const run=await readRun(uid,cid,runId),matches=run?.execution_ledger?.executions.filter(e=>e.nativeForm?.admission?.turnId===turnId);
  if(!matches?.length)return;
  if(matches.length!==1)throw new Error('ambiguous native form continuation');
  const e=matches[0];await captureNativeFormProof(uid,e.owner,e.nativeForm!);return {owner:e.owner,form:e.nativeForm!};
}

/** Task and workflow close before the separate continuation receipt/accounting.
 * Recovery consumes only a durable result message; it never reruns the agent. */
export async function settleNativeFormAnswer(uid:string,owner:ExecutionOwner,form:NativeFormContinuation,message:GroupMessage,resumeText:string):Promise<NativeFormContinuation>{
  const a=form.admission;
  if(!a || message.form || message.from!==owner.actorId || message.run_id!==owner.runId || message.turn_id!==a.turnId || !message.turn_end
    || !['completed','failed'].includes(message.terminal_status||''))throw new Error('native form terminal source missing');
  const status=message.terminal_status;
  if(status!=='completed'&&status!=='failed')throw new Error('native form terminal status missing');
  const hash=jsonHash([owner.executionId,a.requestId]);
  const next:NativeFormContinuation={...form,receipt:{messageId:message.id,status,resumeText,
    // Hash only the actual JSON wire meaning. This is created at owning
    // settlement, never attested/backfilled by a receipt read or replay.
    resultSha256:jsonHash(JSON.parse(JSON.stringify(message))),resumeMessageId:'form-resume-'+hash.slice(0,24),resumeTurnId:'form-resume-turn-'+hash.slice(0,24)}};
  const {withNativeFormWorkflow}=await import('./collaboration');
  // The pre-receipt proof allows the task/step's own ordered writes; the final
  // receipt proof additionally demands their exact terminal source identity.
  const terminalProof=async()=>{
    const base=await captureNativeFormProof(uid,owner,form);
    const check=()=>{base();const actual=rawMessages(uid,owner.cid).filter(m=>m.id===message.id);
      if(actual.length!==1 || !equal(actual[0],message))throw new Error('native form result changed before settlement');};
    check();return check;
  };
  await withNativeFormWorkflow(uid,owner.cid,owner,{text:message.text,status},terminalProof,async()=>{
    await (await import('../cogseed_backend/group-chat-task-bridge')).finishNativeFormGroupChatTask(uid,owner,a,message.id,status,terminalProof);
    await writeNativeForm(uid,owner,next,true);
  });
  return next;
}

/** Root-owned forms do not fabricate a delegated execution or a Commander
 * ledger. Their exact observed root turn and durable source own the wait. */
export async function isOriginalRootFormWaiting(uid: string, cid: string, source: GroupMessage, run: RunRecord): Promise<boolean> {
  const primary = run.input_snapshot.personal_bot_owner_id;
  const direct = run.input_snapshot.direct_delivery;
  const owner = direct ? source.from : primary;
  if (direct && !run.input_snapshot.mention_agent_ids.includes(source.from)) return false;
  if ((!run.input_snapshot.personal_bot_root && !direct) || !owner || source.from !== owner || !source.form
    || source.form.agent_id !== owner || source.run_id !== run.run_id || !source.turn_id || !source.turn_end
    || !['running', 'blocked'].includes(run.status) || (await readState(uid, cid)).status === 'aborted') return false;
  const stored = await readOriginalForm(uid, cid, source.id);
  if (!stored || !equal(stored, source)) return false;
  const actor = run.actors.find(a => a.agent_id === owner);
  const pending = actor?.terminal === 'pending' && !!source.form.submit_request_id && actor.retry_operation_id === source.form.submit_request_id;
  if (!actor || !(actor.terminal === 'blocked' && actor.reason === 'waiting_user' || pending)
    || ![source.turn_id, ...(pending ? actor.dispatched.slice(-1) : [])].includes(actor.dispatched.at(-1)!)) return false;
  const tasks = await import('../cogseed_backend/task-store');
  const turnIds = [source.turn_id];
  let pendingBeforeDispatch = false;
  if (pending) {
    // Only the original host-confirmed submit claim may explain a dispatch
    // advancing beyond this form's turn during append/queue recovery.
    if (!source.form.submitted || !source.form.submit_request_id || !source.form.submission_text) return false;
    const claim = await (await import('./submit-claims'))._readSubmitClaimStrict(uid, cid, source.form.submit_request_id);
    const nextTurn = claim?.dispatch_turn_ids[owner];
    if (!claim || claim.run_id !== run.run_id || !nextTurn) return false;
    const lastDispatched = actor.dispatched.at(-1);
    if (lastDispatched === source.turn_id) {
      if (claim.state !== 'preparing') return false;
      pendingBeforeDispatch = true;
    } else if (lastDispatched === nextTurn) {
      turnIds.push(nextTurn);
    } else return false;
  }
  const task = await tasks.readCogSeedGroupChatTurnTask(uid, {
    conversationId: cid, runId: run.run_id, agentId: owner, turnIds,
  });
  const root = task?.parentTaskId ? await tasks.readCogSeedTask(uid, task.parentTaskId) : null;
  if (!task || task.ownerId !== uid || task.archivedAt || task.agentId !== owner || task.conversationId !== cid
    || task.executionKind !== 'group-chat' || task.groupChatActorKind !== 'agent' || task.groupChatRunId !== run.run_id
    || task.groupChatMessageId !== source.id
    || !['waiting_user', ...(pending && !pendingBeforeDispatch ? ['running'] : [])].includes(task.status)
    || !root || root.parentTaskId || root.ownerId !== uid || root.conversationId !== cid || root.groupChatRunId !== run.run_id
    || primary && root.agentId !== primary || root.archivedAt || ['cancelled', 'completed'].includes(root.status)) return false;
  try {
    if (direct) await (await import('./message-routing')).assertDirectRecipients(uid, cid, run, [owner]);
    else await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationAccess(uid, cid, run, [owner]);
    return true;
  }
  catch { return false; }
}
