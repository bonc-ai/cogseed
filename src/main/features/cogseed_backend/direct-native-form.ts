/** Direct Runtime form authority. Only persisted host source + exact task wait
 * establish an owner. This never selects a latest task or launches on reads. */
import fs from 'node:fs';
import path from 'node:path';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { createLogger } from '../../logger';
const log=createLogger('cogseed-backend:direct-native-form');
import { isDeepStrictEqual as equal } from 'node:util';
import { conversationLayout } from '../../util/project-layout';
import { createReadInputProof } from '../../util/read-input-proof';
import { captureSessionAccountGuard } from '../session-account';
import { cogseedTaskFile } from './paths';
import { readCogSeedTask, ensureCogSeedTaskLifecycleArtifact, listCogSeedTasks } from './task-store';
import { findCogSeedTaskEvent } from './event-store';
import {taskLearningMetadata,type CogSeedTaskRecord} from './types';
import type { GroupMessage } from '../group_chat/visibility';
import type { AgentInput } from '../agents';
import type { RunRecord } from '../group_chat/run_store';
import { validateDirectNativeFormWait } from './native-form-record';

const json = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8'));
const messages = (uid: string, cid: string): GroupMessage[] => fs.readFileSync(conversationLayout(uid,cid).messageFile,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));

export function assertDirectFormValues(fields: AgentInput[], values: unknown): asserts values is Record<string, unknown> {
  if (!values || typeof values !== 'object' || Array.isArray(values) || Buffer.byteLength(JSON.stringify(values)) > 65_536) throw new Error('invalid form values');
  const v = values as Record<string, unknown>;
  if (Object.keys(v).some(k=>!fields.some(f=>f.id===k))) throw new Error('unknown form field');
  for (const f of fields) {
    const x=v[f.id], empty=x===undefined || x===null || typeof x==='string'&&!x.trim() || Array.isArray(x)&&!x.length;
    if (empty) { if(f.required) throw new Error(`required form field: ${f.id}`); continue; }
    if (['text','textarea','directory','select'].includes(f.type) && typeof x!=='string'
      || f.type==='boolean' && typeof x!=='boolean'
      || f.type==='number' && (typeof x!=='number'||!Number.isFinite(x)||(f.min!==undefined&&x<f.min)||(f.max!==undefined&&x>f.max))
      || f.type==='select' && !f.options?.some(o=>o.value===x)
      || f.type==='multiselect' && (!Array.isArray(x)||new Set(x).size!==x.length||x.some(v=>typeof v!=='string'||!f.options?.some(o=>o.value===v)))
      || f.type==='file' && (f.multiple ? !Array.isArray(x)||x.some(v=>typeof v!=='string'||!v.trim()) : typeof x!=='string')) throw new Error(`invalid form field: ${f.id}`);
  }
}

/** Access proof excludes only self-owned conversation activity bytes. Binding,
 * deletion and scope are checked semantically + resource hashes at each write. */
async function captureAccess(uid: string,cid: string,agentId: string): Promise<()=>boolean> {
  const account=captureSessionAccountGuard(uid), layout=conversationLayout(uid,cid), proof=createReadInputProof();
  const resourceProof={...proof,file:(file:string)=>{if(file!==layout.metaFile&&file!==layout.indexFile)proof.file(file);}};
  const {getPersonalBotBinding}=await import('../personal_bot');
  const binding=await getPersonalBotBinding(uid,cid,resourceProof);
  if(!binding?.availability.canSend || binding.agentId!==agentId)throw new Error('native form binding unavailable');
  const metadata=json<Record<string,unknown>>(layout.metaFile);
  const guard=()=>{
    account();proof.assertCurrent();
    const meta=json<Record<string,unknown>>(layout.metaFile);
    if(meta.deleted_at || meta.personal_bot_agent_id!==agentId || meta.space_id!==metadata.space_id)throw new Error('native form binding changed');
    const index=json<any[]>(layout.indexFile);
    // Conversation index is authoritative for deletion; support its native array shape.
    if(!Array.isArray(index)||!index.some(c=>c.conversation_id===cid&&!c.deleted_at&&c.personal_bot_agent_id===agentId&&c.space_id===metadata.space_id))throw new Error('native form conversation unavailable');
    const state=json<{status?:string}>(layout.stateFile);
    if(state.status==='aborted')throw new Error('native form conversation stopped');
    return true;
  };
  guard();return guard;
}

export async function resolveDirectNativeForm(uid:string,cid:string,source:GroupMessage,admissionRequestId?:string) {
  const owner=source.native_form_owner;
  if(!owner)return null;
  const task=await readCogSeedTask(uid,owner.taskId),wait=task?.nativeFormWait;
  if(!task||!wait)throw new Error('native form task wait missing');
  validateDirectNativeFormWait(task,wait);
  const access=await captureAccess(uid,cid,source.from);
  const check=()=>{
    access();
    const current=json<CogSeedTaskRecord>(cogseedTaskFile(uid,owner.taskId)),w=current.nativeFormWait;
    if(current.ownerId!==uid||current.conversationId!==cid||current.agentId!==source.from||current.executionKind!=='cogseed-native'
      || current.executionId!==owner.executionId || current.archivedAt || !(current.status==='waiting_user'||current.status==='queued'&&!!admissionRequestId)
      || !w || (w.closedByRequestId ? w.closedByRequestId!==admissionRequestId || current.lastResumeRequestId!==admissionRequestId : false) || !equal({...w,closedByRequestId:undefined},{...wait,closedByRequestId:undefined}) || w.requestId!==owner.requestId
      || !source.form || source.deleted_at || source.dispatch || source.from!==source.form.agent_id || source.id!==w.messageId
      || source.run_id!==w.runId || source.turn_id!==w.turnId || !source.turn_end || source.form.form_id!==w.formId || !equal(source.form.fields,w.fields))throw new Error('native form original wait changed');
    const rows=messages(uid,cid),matching=rows.filter(m=>m.id===source.id);
    if(matching.length!==1||!equal(matching[0],source))throw new Error('native form original source changed');
    const roots=rows.filter(m=>m.id===w.sourceMessageId);
    if(roots.length!==1||roots[0].deleted_at||roots[0].from!=='user'||roots[0].run_id!==w.runId)throw new Error('native form original input unavailable');
    const run=json<RunRecord>(conversationLayout(uid,cid).groupDir+'/runs/'+w.runId+'.json'),actor=run.actors.find(a=>a.agent_id===source.from);
    if(run.cid!==cid||run.run_id!==w.runId||!['running','blocked'].includes(run.status)||run.interruption_reason||run.input_snapshot.personal_bot_owner_id
      || !actor || !(actor.terminal==='blocked'&&actor.reason==='waiting_user'||actor.terminal==='pending'&&source.form.submit_request_id===actor.retry_operation_id))throw new Error('native form original run changed');
    return true;
  };
  check();
  return {task,run:await (await import('../group_chat/run_store')).readRun(uid,cid,wait.runId) as RunRecord,actorId:source.from,isCurrent:check};
}

export async function readDirectFormResumeReceipt(uid:string,cid:string,source:GroupMessage,messageId:string):Promise<boolean>{
  const owner=source.native_form_owner;
  if(!owner||!source.form?.submitted||!source.form.submit_request_id||!source.form.submission_text)return false;
  const task=await readCogSeedTask(uid,owner.taskId);
  if(!task||task.ownerId!==uid||task.agentId!==source.from||task.conversationId!==cid||task.executionId!==owner.executionId
    ||task.groupChatRunId!==source.run_id||task.archivedAt||task.status==='cancelled')throw new Error('native form receipt owner changed');
  const access=await captureAccess(uid,cid,source.from);access();
  const rows=messages(uid,cid),original=rows.filter(m=>m.id===source.id),answer=rows.filter(m=>m.id===messageId);
  if(original.length!==1||!equal(original[0],source)||answer.length!==1||answer[0].deleted_at||answer[0].from!=='user'
    ||answer[0].run_id!==source.run_id||answer[0].action_request_id!==source.form.submit_request_id||answer[0].text!==source.form.submission_text)throw new Error('native form receipt source mismatch');
  if (task.status === 'queued' && task.nativeFormWait?.closedByRequestId) {
    await repairDirectNativeQueuedAdmission(uid, task);
  }
  return !!await findCogSeedTaskEvent(uid,task.taskId,e=>e.type==='task.queued'&&e.taskId===task.taskId&&e.sessionId===task.sessionId
    &&e.conversationId===cid&&e.agentId===source.from&&e.runId===source.run_id
    &&e.payload.continuationRequestId===`req-followup-${messageId}`&&e.payload.nativeFormMessageId===source.id);
}

/** The queued JSON rename already committed admission. Only the original
 * confirmed form, answer and claim may repair its missing event; never run. */
async function repairDirectNativeQueuedAdmission(uid: string, task: CogSeedTaskRecord): Promise<void> {
  const w = validateDirectNativeFormWait(task, task.nativeFormWait);
  const requestId = w.closedByRequestId;
  if (task.status !== 'queued' || !requestId || requestId !== task.lastResumeRequestId
    || !requestId.startsWith('req-followup-')) throw new Error('native queued wait identity mismatch');
  const messageId = requestId.slice('req-followup-'.length);
  const rows = messages(uid, w.conversationId);
  const source = rows.find(m => m.id === w.messageId), answer = rows.find(m => m.id === messageId);
  if (!source?.form?.submitted || !source.form.submit_request_id || !answer || answer.deleted_at
    || answer.from !== 'user' || answer.run_id !== w.runId || !equal(answer.to, [w.agentId])
    || answer.action_request_id !== source.form.submit_request_id || answer.text !== source.form.submission_text) throw new Error('native queued confirmed source mismatch');
  assertDirectFormValues(source.form.fields, source.form.values);
  const owner = await resolveDirectNativeForm(uid, w.conversationId, source, requestId);
  if (!owner) throw new Error('native queued owner unavailable');
  const { _readSubmitClaimStrict } = await import('../group_chat/index');
  const claim = await _readSubmitClaimStrict(uid, w.conversationId, source.form.submit_request_id);
  if (!claim || claim.message_id !== messageId || claim.run_id !== w.runId
    || !['preparing', 'message_persisted', 'accepted'].includes(claim.state)) throw new Error('native queued original claim mismatch');
  const current = async () => {
    owner.isCurrent();
    const now = messages(uid, w.conversationId).filter(m => m.id === messageId);
    if (now.length !== 1 || !equal(now[0], answer)) throw new Error('native queued answer changed');
    const latestClaim = await _readSubmitClaimStrict(uid, w.conversationId, source.form!.submit_request_id!);
    if (!latestClaim || latestClaim.message_id !== messageId || latestClaim.run_id !== w.runId
      || !['preparing', 'message_persisted', 'accepted'].includes(latestClaim.state)) throw new Error('native queued claim changed');
  };
  await ensureCogSeedTaskLifecycleArtifact(uid, task.taskId,
    { nativeFormMessageId: w.messageId, continuationRequestId: requestId }, current);
  if (!await findCogSeedTaskEvent(uid, task.taskId, e => e.type === 'task.queued'
    && e.sessionId === task.sessionId && e.agentId === task.agentId && e.conversationId === w.conversationId
    && e.runId === w.runId && e.payload.nativeFormMessageId === w.messageId
    && e.payload.continuationRequestId === requestId)) throw new Error('native queued event identity unavailable');
}

/** Recovery replays only durable wait facts and projections. Never launches. */
export async function recoverDirectNativeFormWaits(uid:string,cid?:string):Promise<void>{
  for(const task of await listCogSeedTasks(uid)){
    if (task.status === 'queued' && task.nativeFormWait?.closedByRequestId && (!cid || task.conversationId === cid)) {
      try { await repairDirectNativeQueuedAdmission(uid, task); }
      catch { log.warn('native queued admission recovery unavailable', { taskId: task.taskId, conversationId: task.conversationId }); }
      continue;
    }
    if(task.status!=='waiting_user'||!task.nativeFormWait||task.nativeFormWait.closedByRequestId||cid&&task.conversationId!==cid)continue;
    const w=task.nativeFormWait;
    try {
    const access=await captureAccess(uid,w.conversationId,w.agentId);access();
    await ensureCogSeedTaskLifecycleArtifact(uid,task.taskId,{nativeFormMessageId:w.messageId,...(task.lastResumeRequestId?{continuationRequestId:task.lastResumeRequestId}:{})});
    await (await import('./group-chat-projection')).cogseedGroupChatProjection.project({...taskLearningMetadata(task),userId:uid,conversationId:w.conversationId,agentId:w.agentId,taskId:task.taskId,
      executionId:task.executionId,groupChatRunId:w.runId,sessionId:task.sessionId,event:{eventId:`native-form-wait-${w.messageId}`,type:'task.waiting_user',payload:{nativeFormMessageId:w.messageId,text:w.cleanText,...(task.lastResumeRequestId?{continuationRequestId:task.lastResumeRequestId}:{})}}});
    } catch {log.warn('native wait recovery unavailable',{taskId:task.taskId,conversationId:task.conversationId});}
  }
}

/** Called only by canonical explicit send/retry with its durable user message. */
export async function resumeDirectFormMessage(uid:string,cid:string,source:GroupMessage,answer:GroupMessage,onAccepted?:()=>void,hostCurrent?:()=>boolean):Promise<void>{
  if(!source.native_form_owner||!source.form?.submitted||answer.from!=='user'||answer.deleted_at||answer.run_id!==source.run_id
    ||answer.action_request_id!==source.form.submit_request_id||answer.text!==source.form.submission_text||!equal(answer.to,[source.from]))throw new Error('native form answer identity mismatch');
  assertDirectFormValues(source.form.fields,source.form.values);
  if(await readDirectFormResumeReceipt(uid,cid,source,answer.id)){onAccepted?.();return;}
  const owner=await resolveDirectNativeForm(uid,cid,source,`req-followup-${answer.id}`);
  if(!owner)throw new Error('native form exact owner missing');
  const conversation=await (await import('../chats')).getConversation(uid,cid);
  const account=captureSessionAccountGuard(uid);
  let accepted=false;
  const current=()=>{if(accepted){account();return true;}if(hostCurrent&&!hostCurrent())throw new Error('native form admission changed');return owner.isCurrent();};
  await (await import('./interactive-turn')).startCogSeedInteractiveFollowup(uid,{
    exactTaskId:owner.task.taskId,nativeFormMessageId:source.id,conversationId:cid,agentId:source.from,requestId:`req-followup-${answer.id}`,
    task:answer.text,groupChatRunId:source.run_id,isCurrent:current,onAccepted:()=>{accepted=true;onAccepted?.();},
    ...(answer.attachments?.length?{attachments:answer.attachments.map(name=>({type:'file',name,path:path.join(chatAttachmentDirForConversation(uid,cid,conversation?.project_id,conversation?.space_id),name)}))}:{}),

  });
}

/** Projection owns no new execution. Check the original user source and live
 * task/access under the append owner, including retries after lock waits. */
export async function captureDirectWaitProjection(uid:string,taskId:string,messageId:string):Promise<()=>boolean>{
  const task=await readCogSeedTask(uid,taskId),w=task?.nativeFormWait;
  if(!task||!w||w.messageId!==messageId)throw new Error('native wait projection missing');
  validateDirectNativeFormWait(task,w);
  const access=await captureAccess(uid,w.conversationId,w.agentId);
  const check=()=>{
    access();const t=json<CogSeedTaskRecord>(cogseedTaskFile(uid,taskId));
    if(t.ownerId!==uid||t.executionId!==w.executionId||t.status!=='waiting_user'||t.archivedAt||w.closedByRequestId||!equal(t.nativeFormWait,w))throw new Error('native wait projection changed');
    const rows=messages(uid,w.conversationId),sources=rows.filter(m=>m.id===w.sourceMessageId);
    if(sources.length!==1||sources[0].deleted_at||sources[0].from!=='user'||!sources[0].to.includes(w.agentId)||sources[0].run_id!==w.runId)throw new Error('native wait input unavailable');
    const run=json<RunRecord>(conversationLayout(uid,w.conversationId).groupDir+'/runs/'+w.runId+'.json');
    const actor=run.actors.find(a=>a.agent_id===w.agentId);
    if(run.cid!==w.conversationId||run.run_id!==w.runId||!['running','blocked'].includes(run.status)||run.interruption_reason||run.input_snapshot.personal_bot_owner_id

      ||actor && (!['pending','blocked'].includes(actor.terminal)||actor.terminal==='blocked'&&actor.reason!=='waiting_user'))throw new Error('native wait original run unavailable');
    const projected=rows.filter(m=>m.id===w.messageId);
    if(projected.length>1||projected.length===1&&(projected[0].deleted_at||projected[0].from!==w.agentId||projected[0].run_id!==w.runId
      ||projected[0].turn_id!==w.turnId||projected[0].form?.form_id!==w.formId||!equal(projected[0].form?.fields,w.fields)))throw new Error('native wait projection source conflict');
    return true;
  };
  check();return check;
}

/** Lifecycle veto, never execution authority. A missing started/form projection
 * cannot make an exact admitted native task look like an empty completed Run. */
export async function hasDirectNativeRunProtection(uid:string,cid:string,runId:string):Promise<boolean>{
  for(const task of await listCogSeedTasks(uid)){
    if(task.ownerId!==uid||task.conversationId!==cid||task.groupChatRunId!==runId||task.executionKind!=='cogseed-native'
      ||!task.agentId||!task.executionId||!task.groupChatSourceMessageId||task.archivedAt
      ||!['created','queued','running','waiting_user'].includes(task.status))continue;
    if(task.status==='waiting_user'&&(!task.nativeFormWait||task.nativeFormWait.closedByRequestId))continue;
    try{
      const access=await captureAccess(uid,cid,task.agentId);access();
      const current=json<CogSeedTaskRecord>(cogseedTaskFile(uid,task.taskId));
      if(current.executionId!==task.executionId||current.status!==task.status||current.archivedAt||!equal(current.nativeFormWait,task.nativeFormWait))continue;
      const source=messages(uid,cid).filter(m=>m.id===task.groupChatSourceMessageId);
      if(source.length!==1||source[0].from!=='user'||source[0].deleted_at||source[0].run_id!==runId||!source[0].to.includes(task.agentId))continue;
      const run=json<RunRecord>(conversationLayout(uid,cid).groupDir+'/runs/'+runId+'.json'),actor=run.actors.find(a=>a.agent_id===task.agentId);
      if(run.cid!==cid||run.run_id!==runId||!['running','blocked'].includes(run.status)||run.interruption_reason||run.input_snapshot.personal_bot_owner_id
        ||actor&&(['stopped','removed','done','failed'].includes(actor.terminal)||actor.terminal==='blocked'&&actor.reason!=='waiting_user'))continue;
      return true;
    }catch{/* Revoked or unreadable owner grants no lifecycle protection. */}
  }
  return false;
}
