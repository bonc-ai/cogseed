/** Learning-only source admission. Availability, history and task execution keep
 * their existing owners. No Run/submit lock is acquired by reads or final guards.
 * All business dereferences are lazy to keep source-control/send initialization acyclic. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { safeId, readJsonl } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import { normalizeTaskLearningDenyRefs, taskLearningMetadata } from '../cogseed_backend/types';
import { cognitionMessageSourceId } from './source-identity';
import type { CognitionSourceRef } from './source-service';
import type { GroupMessage } from '../group_chat/visibility';
export interface TaskScopeDeny { version: 1; conversationId: string; ownerRunId: string; submitRequestId: string; rootMessageId: string }
export interface TaskLearningDenyRef extends TaskScopeDeny { sourceControlId: string }
export interface TaskLearningInputs { sourceRefs: readonly CognitionSourceRef[]; denyRefs?: readonly TaskLearningDenyRef[];
  execution?: { taskId: string; conversationId?: string; runId?: string }; knownDenyUnresolved?: true }
export type TaskLearningBoundary = { state: 'inherit'; refs: TaskLearningDenyRef[] }
  | { state: 'deny'; refs: TaskLearningDenyRef[]; reason: 'task_scope_deny' }
  | { state: 'hold'; refs: TaskLearningDenyRef[]; reason: 'task_scope_source_unverifiable' };
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const holdError = () => new Error('task_scope_source_unverifiable');
export async function resolveTaskLearningBoundary(userId: string, inputs: TaskLearningInputs): Promise<TaskLearningBoundary> {
  return (await inspect(userId, inputs)).decision;
}
async function inspect(userId: string, inputs: TaskLearningInputs, batchRows?:Map<string,Promise<GroupMessage[]>>): Promise<{decision: TaskLearningBoundary; witness: string}> {
  const controls = await import('./source-control');
  const rowCache=batchRows||new Map<string,Promise<GroupMessage[]>>();
  const rowsFor=(cid:string)=>{const key=userId+':'+cid;if(!rowCache.has(key))rowCache.set(key,readJsonl<GroupMessage>(conversationMessageReadFile(userId,cid),0));return rowCache.get(key)!;};
  const refs: TaskLearningDenyRef[] = [], witnesses: unknown[] = []; let held = inputs.knownDenyUnresolved === true;
  const add = (value: unknown) => { if (value === undefined) return; try { refs.push(...normalizeTaskLearningDenyRefs(value)); } catch { held = true; } };
  const metadata = (value: unknown) => { const m=taskLearningMetadata(value); if(m.task_learning_unresolved)held=true;add(m.task_learning_deny_refs); };
  add(inputs.denyRefs);
  const cids = new Set<string>(); const selected = new Map<string,Set<string>>();
  const select = (cid:string, mid:string) => { cids.add(cid); if(!selected.has(cid))selected.set(cid,new Set());selected.get(cid)!.add(mid); };
  for (const ref of inputs.sourceRefs) {
    if (ref.locator) select(ref.locator.conversationId,ref.locator.messageId);
    else if (ref.kind === 'conversation' && ref.subtype === 'session') cids.add(ref.id);
    try {
      if (['conversation','artifact_file','execution_evaluation'].includes(ref.kind)) {
        witnesses.push(controls.cognitionSourceControlSnapshot(userId,ref));
        const control = await controls.readCognitionSourceControl(userId,ref);
        if(control?.task_scope_deny) { const d=control.task_scope_deny; refs.push({...d,sourceControlId:control.id});select(d.conversationId,d.rootMessageId); }
      }
    } catch { held=true; }
  }
  if(inputs.execution) {
    try {
      const task=await(await import('../cogseed_backend/task-store')).readCogSeedTask(userId,inputs.execution.taskId);
      if(!task || task.ownerId!==userId || inputs.execution.conversationId && task.conversationId!==inputs.execution.conversationId
        || inputs.execution.runId && task.groupChatRunId!==inputs.execution.runId) throw holdError();
      metadata(task);witnesses.push(taskLearningMetadata(task),task.conversationId,task.groupChatRunId,task.groupChatSourceMessageId);
      if(task.conversationId && task.groupChatSourceMessageId) select(task.conversationId,task.groupChatSourceMessageId);
      else if(taskLearningMetadata(task).task_learning_deny_refs)held=true;
    } catch {held=true;}
  }
  const checkedRuns = new Set<string>();
  const readRun = async(cid:string,id:string) => {
    const key=cid+':'+id;if(checkedRuns.has(key))return;checkedRuns.add(key);
    const run=await(await import('../group_chat/run_store')).readRun(userId,cid,id);
    // A bare historical run_id is correlation, not a known deny marker.
    if(!run) return;
    metadata(run.input_snapshot);witnesses.push(cid,id,run.input_snapshot);
  };
  for(const cid of cids) {
    if(!safeId(cid)){held=true;continue;}
    try {
      const rows=await rowsFor(cid);
      const wanted=selected.get(cid)||new Set<string>();
      const matches=rows.filter(m=>wanted.has(m.id)||inputs.sourceRefs.some(ref=>ref.kind==='conversation'&&ref.subtype==='message'&&ref.id===cognitionMessageSourceId(cid,m.id)));
      for(const mid of wanted)if(matches.filter(m=>m.id===mid).length!==1)held=true;
      for(const m of matches) {
        metadata(m);witnesses.push(cid,m);
        if(m.run_id)await readRun(cid,m.run_id);
      }
    }catch {held=true;}
  }
  const unique=[...new Map(refs.map(r=>[JSON.stringify(r),r])).values()];
  for(const ref of unique) {
    try {
      const source:CognitionSourceRef={kind:'conversation',subtype:'message',taxonomyVersion:2,id:cognitionMessageSourceId(ref.conversationId,ref.rootMessageId),locator:{conversationId:ref.conversationId,messageId:ref.rootMessageId}};
      if(controls.cognitionSourceControlId(source)!==ref.sourceControlId)throw holdError();
      const control=await controls.readCognitionSourceControl(userId,source);
      const {sourceControlId:_,...fact}=ref;
      if(!control || control.ownerId!==userId || !isDeepStrictEqual(control.task_scope_deny,fact))throw holdError();
      const claim=await(await import('../group_chat'))._readSubmitClaimStrict(userId,ref.conversationId,ref.submitRequestId);
      if(!claim || claim.run_id!==ref.ownerRunId || claim.message_id!==ref.rootMessageId || claim.task_learning_deny!==true
        || !normalizeTaskLearningDenyRefs(claim.task_learning_deny_refs).some(r=>isDeepStrictEqual(r,ref))) throw holdError();
      const run=await(await import('../group_chat/run_store')).readRun(userId,ref.conversationId,ref.ownerRunId);
      if(!run || !normalizeTaskLearningDenyRefs(run.input_snapshot.task_learning_deny_refs).some(r=>isDeepStrictEqual(r,ref)))throw holdError();
      const roots=(await rowsFor(ref.conversationId)).filter(m=>m.id===ref.rootMessageId);
      if(roots.length!==1 || roots[0].from!=='user' || roots[0].run_id!==ref.ownerRunId)throw holdError();
      witnesses.push(control,claim,run.input_snapshot,roots[0]);
    } catch {held=true;}
  }
  const decision:TaskLearningBoundary=held?{state:'hold',refs:unique,reason:'task_scope_source_unverifiable'}:unique.length?{state:'deny',refs:unique,reason:'task_scope_deny'}:{state:'inherit',refs:[]};
  return {decision,witness:digest(witnesses)};
}
export async function assertSecondaryLearningAllowed(userId:string,inputs:TaskLearningInputs):Promise<void>{
  const b=await resolveTaskLearningBoundary(userId,inputs);if(b.state!=='inherit')throw new Error(b.reason);
}
export async function prepareTaskLearningWriteGuard(userId:string,inputs:TaskLearningInputs):Promise<{inputs:TaskLearningInputs;assertCurrent():Promise<void>}>{
  const frozen=structuredClone(inputs);const initial=await inspect(userId,frozen);if(initial.decision.state!=='inherit')throw new Error(initial.decision.reason);
  return {inputs:frozen,async assertCurrent(){const current=await inspect(userId,frozen);if(current.decision.state!=='inherit')throw new Error(current.decision.reason);if(current.witness!==initial.witness)throw holdError();}};
}
/** Discovery skips a permanent deny/hold; paused-source cursor semantics are separate. */
export async function learningExcludedMessageIds(userId:string,cid:string,messages:readonly Pick<GroupMessage,'id'>[]):Promise<Set<string>>{
  const excluded=new Set<string>(),batchRows=new Map<string,Promise<GroupMessage[]>>();for(const m of messages) {
    const source:CognitionSourceRef={kind:'conversation',subtype:'message',taxonomyVersion:2,id:cognitionMessageSourceId(cid,m.id),locator:{conversationId:cid,messageId:m.id}};
    if((await inspect(userId,{sourceRefs:[source]},batchRows)).decision.state!=='inherit')excluded.add(m.id);
  }return excluded;
}
/** All frozen context, not just model-selected direct evidence, belongs to a candidate. */
export async function candidateLearningInputs(userId:string,input:{sourceRefs:readonly CognitionSourceRef[];evidenceRefs?:readonly CognitionSourceRef[];captureProvenance?:{captureId:string}}):Promise<TaskLearningInputs>{
  const sourceRefs=[...input.sourceRefs,...(input.evidenceRefs||[])];let unknown=false;
  if(input.captureProvenance){const capture=await(await import('./store')).readRecallJsonRecord(userId,'captures',input.captureProvenance.captureId);
    if(!capture || typeof capture.conversationId!=='string')unknown=true;
    else for(const id of [...(capture.messageIds as string[]||[]),...(capture.contextMessageIds as string[]||[])])sourceRefs.push({kind:'conversation',subtype:'message',taxonomyVersion:2,id:cognitionMessageSourceId(capture.conversationId,id),locator:{conversationId:capture.conversationId,messageId:id}});
  }
  return {sourceRefs,...(unknown?{knownDenyUnresolved:true as const}:{})};
}

export interface HostTaskInstruction { cid?:string; sourceMessageId?:string; sourceMessageFromUser?:boolean; taskText?:string }
export interface TaskActionSource { cid:string; sourceMessageId:string; sourceHash:string; targetId:string; targetName?:string; targetHome:'ontology'|'skill' }
/** No new permit system: this reads the existing owned user source and uses
 * the existing task-action decision. Raw actor/manual/task_action labels never enter. */
export async function captureHostTaskAction(userId:string,host:HostTaskInstruction,target:{id:string;name?:string;home:'ontology'|'skill'}):Promise<TaskActionSource>{
  if(!host.cid || !host.sourceMessageId || host.sourceMessageFromUser!==true || !host.taskText)throw new Error('task_action_not_instructed');
  const p=await import('../cognition/human-instruction-provenance');
  const message=await p.readHumanInstructionSource(userId,host.cid,host.sourceMessageId);
  if(message.text.trim()!==host.taskText.trim())throw new Error('task_action_not_instructed');
  const proof:TaskActionSource={cid:host.cid,sourceMessageId:host.sourceMessageId,sourceHash:p.humanInstructionDigest(message.text),targetId:target.id,
    ...(target.name?{targetName:target.name}:{}),targetHome:target.home};
  await assertHostTaskAction(userId,proof);return proof;
}
export async function assertHostTaskAction(userId:string,proof:TaskActionSource):Promise<void>{
  const p=await import('../cognition/human-instruction-provenance');
  const message=await p.readHumanInstructionSource(userId,proof.cid,proof.sourceMessageId);
  if(p.humanInstructionDigest(message.text)!==proof.sourceHash || !safeId(proof.targetId) || !['ontology','skill'].includes(proof.targetHome))throw new Error('task_action_not_instructed');
  const auth=await(await import('../kstar/authorization-adapter')).readCurrentAuthorization(userId,{source:'existing_nightly'});
  const decision=(await import('../kstar/learning-admission')).admitTaskActionWrite({authorization:auth,instruction:{source:'user',instructionRef:cognitionMessageSourceId(proof.cid,proof.sourceMessageId)},targetHome:proof.targetHome});
  if(decision.status!=='pending')throw new Error(decision.reasons[0]||'task_action_not_instructed');
}
/** The existing exact human-creation proof is the only candidate task-action
 * route. A later manual confirmation of a learned candidate cannot enter it. */
export async function prepareCandidateLearningGuard(userId:string,input:import('./candidate-service').SaveRecallCandidateInput|import('./candidate-service').RecallCandidateRecord,newWrite=false):Promise<{assertCurrent():Promise<void>}>{
  if(input.humanInstructionProvenance){
    const verify=async()=>{await(await import('../cognition/human-instruction-provenance')).verifyHumanInstructionCandidate(userId,input,{newWrite});};
    await verify();return {assertCurrent:verify};
  }
  const initial=await candidateLearningInputs(userId,input as Parameters<typeof candidateLearningInputs>[1]);
  const guard=await prepareTaskLearningWriteGuard(userId,initial);
  return {async assertCurrent(){const current=await candidateLearningInputs(userId,input as Parameters<typeof candidateLearningInputs>[1]);
    if(!isDeepStrictEqual(current,initial))throw holdError();await guard.assertCurrent();}};
}

export async function readOwnedTaskInstruction(userId:string,host:HostTaskInstruction):Promise<GroupMessage>{
  if(!host.cid || !host.sourceMessageId || host.sourceMessageFromUser!==true || !host.taskText)throw new Error('task_action_not_instructed');
  const message=await(await import('../cognition/human-instruction-provenance')).readHumanInstructionSource(userId,host.cid,host.sourceMessageId);
  if(message.text.trim()!==host.taskText.trim())throw new Error('task_action_not_instructed');return message;
}
