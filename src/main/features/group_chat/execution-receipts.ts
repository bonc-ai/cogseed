/** LOCAL host evidence in the existing run file. No scheduler, transcript
 * writer, transport ACK or startup activation. Unknown/accepted outcomes never
 * authorize continuation. All mutations serialize with actor accounting. */
import { createHash } from 'node:crypto';
import { createReadInputProof } from '../../util/read-input-proof';
import { validPeerReplyParts } from '../p3394_bridge/peer-output-parts';
import { validateP3394Envelope } from '../p3394_bridge/envelope';
import { parseBackgroundFinished } from '../p3394_bridge/background-jobs';
import fs from 'node:fs';
import type { CompletionPolicyCallbacks, CompletionPolicyCapture, CompletionPolicyPlan, CompletionPolicyTransition, PolicyCheckpoint } from '../../model/core-agent/completion-policy';
import { completeHistoricalToolResult, CompletionPolicyError, COMPLETION_POLICY_VERSION } from '../../model/core-agent/completion-policy';
import { createToolFailureGuard } from '../../model/core-agent/tool-failure-guard';
import { resolveSessionPath, toolResultsDirForSession } from '../../model/core-agent/session-store';
import { isDeepStrictEqual as equal } from 'node:util';
import type { RetainedToolResult } from '#core-agent';
import type { CanonicalToolResultReceipt } from '../../model/client';
import { assertSessionActiveAccount, captureSessionAccountGuard, verifyStoredToolInvocation, readStoredSessionFrontier, readStoredToolCluster, assertSessionInitialLoadAvailable } from '../../model/core-agent/session-store';
import { validateHostExecutionBinding, validateParentInvocationBinding,
  type P3394HostExecutionBinding, type P3394ParentInvocationBinding } from '../p3394_bridge/outbound-outbox';
import type { RunActorRecord, RunRecord, RunInputSnapshot } from './run_store';
import { safeId, readJson, readJsonl } from '../../storage';
import { conversationLayout } from '../../util/project-layout';
import { resolveRosterDispatchTarget } from './router';
import { matchesRunCoordinator } from '../personal_bot_collaboration';

export type ExecutionOwner = P3394HostExecutionBinding & {
  runId: string; rootTaskId: string; observedTaskId: string; sourceMessageId: string;
  workflowStepId: string; workflowRunId: string; workflowAttempt: number;
  parentInvocation: Required<P3394ParentInvocationBinding>;
  retryOperationId?: string;
};
/** A confirmed native form is a NEW turn linked to the original execution.
 * It never changes the original owner or the already-returned SDK canonical. */
export interface NativeFormContinuation {
  formId: string;
  messageId: string;
  admission?: { requestId: string; messageId: string; turnId: string; valuesJson: string; submissionText: string };
  // Missing on historical receipts: readable, but never replay authority.
  receipt?: { messageId: string; status: 'completed' | 'failed'; resumeText: string; resumeMessageId: string; resumeTurnId: string; resultSha256?: string };
}
function validNativeForm(v: unknown): v is NativeFormContinuation {
  if (!object(v) || !keys(v,['formId','messageId','admission','receipt']) || !safeId(v.formId) || !safeId(v.messageId)) return false;
  const a=v.admission, r=v.receipt;
  return (a===undefined || object(a) && keys(a,['requestId','messageId','turnId','valuesJson','submissionText'])
    && [a.requestId,a.messageId,a.turnId].every(safeId) && typeof a.valuesJson==='string' && typeof a.submissionText==='string' && !!a.submissionText)
    && (r===undefined || a!==undefined && object(r) && keys(r,['messageId','status','resumeText','resumeMessageId','resumeTurnId','resultSha256'])
      && (r.resultSha256===undefined || typeof r.resultSha256==='string' && /^[a-f0-9]{64}$/.test(r.resultSha256))
      && [r.messageId,r.resumeMessageId,r.resumeTurnId].every(safeId) && ['completed','failed'].includes(r.status) && typeof r.resumeText==='string' && !!r.resumeText);
}
export interface RunExecutionReceipt {
  owner: ExecutionOwner;
  kind: 'native' | 'external';
  nativeForm?: NativeFormContinuation;
  /** Separate LOCAL producer evidence; never part of the transport binding. */
  policy?: { planHash: string; producer: RunExecutionProducer };
  retainedOutcome?: RetainedExternalOutcome;
  progress?: {version:1;backgroundJobId:string;text:string};
  settlement?: { terminal: 'done' | 'failed'; messageId: string; taskStatus: 'completed' | 'failed';
    workflowStatus: 'completed' | 'failed'; artifacts: string[]; backgroundJobId?: string };
}
export interface RunContinuationClaim {
  id: string; messageId: string; dispatchTurnId: string;
  parent: Required<P3394ParentInvocationBinding>;
  owners: ExecutionOwner[];
  inputSnapshot: RunInputSnapshot;
  audience: string[];
  /** consumed is committed plan history, NEVER a final-delivery receipt. */
  state: 'owed' | 'settled' | 'consumed';
  policy?: {planHash:string;messageIndex:number;clusterHash:string;headHash:string;canonicalHash:string};
  consumed?: {messageIndex:number;clusterHash:string;planHash:string};
  receipt?: { taskId: string; messageId: string };
}
export interface RunExecutionLedger {
  executions: RunExecutionReceipt[];
  parentResults: CanonicalToolResultReceipt[];
  continuations: RunContinuationClaim[];
  policyBatches?: RunPolicyBatch[];
}
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: object, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const string = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v === v.trim() && !/[\x00-\x1f]/.test(v);
function persistentParent(v: unknown): v is Required<P3394ParentInvocationBinding> {
  return validateParentInvocationBinding(v) && string(v.actorId) && ['sessionId','uiTurnId','sourceMessageId','actorId','runId','rootTaskId','observedTaskId'].every(k => string((v as any)[k]))
    && Number.isSafeInteger(v.turnId) && v.turnId! > 0;
}
function validOwner(v: unknown): v is ExecutionOwner {
  if (!object(v) || !keys(v, ['uid','cid','actorId','turnId','executionId','runId','rootTaskId','observedTaskId','sourceMessageId','workflowStepId','workflowRunId','workflowAttempt','parentInvocation','fromActorId','nested','outputDelivery','retryOperationId'])) return false;
  const { retryOperationId, ...binding } = v;
  return validateHostExecutionBinding(binding) && persistentParent(v.parentInvocation)
    && ['runId','rootTaskId','observedTaskId','sourceMessageId','workflowStepId','workflowRunId'].every(k => string(v[k]))
    && Number.isSafeInteger(v.workflowAttempt) && v.workflowAttempt > 0
    && v.executionId === `turn-${v.turnId}` && v.nested === true
    && v.parentInvocation.runId === v.runId && v.parentInvocation.rootTaskId === v.rootTaskId
    && (retryOperationId === undefined || string(retryOperationId));
}
function validCanonical(v: unknown): v is CanonicalToolResultReceipt {
  return object(v) && keys(v,['invocation','result']) && object(v.invocation)
    && keys(v.invocation,['toolUseId','toolName','sessionId','turnId'])
    && ['toolUseId','toolName','sessionId'].every(k => string(v.invocation[k]))
    && Number.isSafeInteger(v.invocation.turnId) && v.invocation.turnId > 0
    && object(v.result) && keys(v.result,['content','isError','execution']) && typeof v.result.content === 'string'
    && (v.result.isError === undefined || typeof v.result.isError === 'boolean')
    && (v.result.execution === undefined || object(v.result.execution));
}
/** Strict decoder: declared-invalid data never falls back to an empty ledger. */
export function validExecutionLedger(v: unknown): v is RunExecutionLedger {
  if (!object(v) || !keys(v,['executions','parentResults','continuations','policyBatches'])
    || !Array.isArray(v.executions) || !Array.isArray(v.parentResults) || !Array.isArray(v.continuations)) return false;
  if (!v.executions.every((e: any) => object(e) && keys(e,['owner','kind','settlement','policy','retainedOutcome','progress','nativeForm']) && validOwner(e.owner)
    && (e.nativeForm === undefined || e.kind==='native' && e.settlement===undefined && validNativeForm(e.nativeForm))
    && (e.policy === undefined || validPolicyLink(e.policy,e.owner))
    && (e.progress===undefined || e.kind==='external' && e.policy && object(e.progress) && keys(e.progress,['version','backgroundJobId','text']) && e.progress.version===1 && string(e.progress.backgroundJobId) && typeof e.progress.text==='string')
    && (e.retainedOutcome === undefined || e.kind==='external' && e.policy && validRetainedExternalOutcome(e.retainedOutcome))
    && ['native','external'].includes(e.kind) && (e.settlement === undefined || object(e.settlement)
      && keys(e.settlement,['terminal','messageId','taskStatus','workflowStatus','artifacts','backgroundJobId'])
      && ['done','failed'].includes(e.settlement.terminal) && string(e.settlement.messageId)
      && e.settlement.taskStatus === (e.settlement.terminal === 'done' ? 'completed' : 'failed')
      && e.settlement.workflowStatus === e.settlement.taskStatus && Array.isArray(e.settlement.artifacts)
      && e.settlement.artifacts.every(string) && (e.settlement.backgroundJobId === undefined || string(e.settlement.backgroundJobId))))) return false;
  if (new Set(v.executions.map((e: any) => e.owner.executionId)).size !== v.executions.length
    || !v.parentResults.every(validCanonical)
    || new Set(v.parentResults.map((e: any) => callKey(e.invocation))).size !== v.parentResults.length) return false;
  if (v.policyBatches !== undefined && (!Array.isArray(v.policyBatches) || !v.policyBatches.every(validPolicyBatch)
    || new Set(v.policyBatches.map((b: RunPolicyBatch) => b.plan.sha256)).size !== v.policyBatches.length)) return false;
  // Every policy transition and its canonical projection are one receipt.
  // Extra non-policy A2 results are valid, but a missing/conflicting projection
  // cannot be hidden by a still-valid transition chain.
  if (v.policyBatches?.some((b: RunPolicyBatch) => b.chain.some(t => !equal(
    v.parentResults.find((r: CanonicalToolResultReceipt) => callKey(r.invocation) === callKey(t.invocation)),
    {invocation:t.invocation,result:t.canonical},
  )))) return false;
  if (v.executions.some((e: RunExecutionReceipt) => {
    const retained=e.retainedOutcome;
    if(retained){
      if(e.progress&&(retained.source.kind!=='background'||e.progress.backgroundJobId!==retained.source.jobId))return true;
      if(e.settlement&&e.settlement.taskStatus!==retained.producer.status)return true;
      const transitions=v.policyBatches?.flatMap((b:RunPolicyBatch)=>b.chain).filter((t:CompletionPolicyTransition)=>callKey(t.invocation)===callKey(invocation(e.owner.parentInvocation)))||[];
      if(transitions.some((t:CompletionPolicyTransition)=>t.stage!=='returned'||!equal(t.raw,retained.producer.raw)))return true;
    }
    const known = policyBatchesForInvocation(v.policyBatches,e.owner.parentInvocation);
    if (!known.length) return e.policy !== undefined;
    const b = known[0];
    return known.length !== 1 || !e.policy || b.plan.sha256 !== e.policy.planHash
      || !policyParentMatches(b.context,e.owner.parentInvocation)
      || !b.dispatchTargets.some(t => t.toolUseId === e.owner.parentInvocation.toolUseId && t.actorId === e.owner.actorId)
      || !b.captures.some(c => callKey(c.invocation) === callKey(invocation(e.owner.parentInvocation)));
  })) return false;
  return v.continuations.every((c: any) => object(c) && keys(c,['id','messageId','dispatchTurnId','parent','owners','inputSnapshot','audience','state','receipt','policy','consumed'])
    && [c.id,c.messageId,c.dispatchTurnId].every(safeId) && persistentParent(c.parent)
    && Array.isArray(c.owners) && c.owners.length > 0 && c.owners.every(validOwner)
    && object(c.inputSnapshot) && Array.isArray(c.audience) && c.audience.length === 1 && c.audience[0] === c.parent.actorId
    && (c.policy!==undefined || !c.owners.some((o:ExecutionOwner)=>v.executions.some((e:RunExecutionReceipt)=>e.owner.executionId===o.executionId&&e.policy)))
    && (c.policy===undefined || object(c.policy) && keys(c.policy,['planHash','messageIndex','clusterHash','headHash','canonicalHash'])
      && ['planHash','clusterHash','headHash','canonicalHash'].every(k=>/^[a-f0-9]{64}$/.test(c.policy[k])) && Number.isSafeInteger(c.policy.messageIndex) && c.policy.messageIndex>=0
      && v.policyBatches?.some((b:RunPolicyBatch)=>b.plan.sha256===c.policy.planHash && b.plan.cluster.messageIndex===c.policy.messageIndex && b.plan.cluster.sha256===c.policy.clusterHash
        && b.head.hash===c.policy.headHash && b.captures.length===b.plan.cluster.calls.length && b.chain.length===b.plan.cluster.calls.length
        && b.chain.every(t=>usablePolicySibling(t)) && policyHash(completePolicyCalls(b))===c.policy.canonicalHash && policyParentMatches(b.context,c.parent)
        && equal(c.owners,v.executions.filter((e:RunExecutionReceipt)=>e.policy?.planHash===b.plan.sha256).map((e:RunExecutionReceipt)=>e.owner))))
    && ['owed','settled','consumed'].includes(c.state) && (c.state==='consumed' ? c.policy && c.receipt===undefined && object(c.consumed)
      && keys(c.consumed,['messageIndex','clusterHash','planHash']) && Number.isSafeInteger(c.consumed.messageIndex) && c.consumed.messageIndex>c.policy.messageIndex
      && ['clusterHash','planHash'].every(k=>/^[a-f0-9]{64}$/.test(c.consumed[k]))
      && v.policyBatches?.some((b:RunPolicyBatch)=>b.plan.sha256===c.consumed.planHash && b.plan.cluster.messageIndex===c.consumed.messageIndex
        && b.plan.cluster.sha256===c.consumed.clusterHash && policyParentMatches(b.context,c.parent))
      : c.consumed===undefined)
    && (c.state !== 'settled' ? c.receipt === undefined
      : object(c.receipt) && keys(c.receipt,['taskId','messageId']) && string(c.receipt.taskId) && string(c.receipt.messageId)))
    && new Set(v.continuations.map((c: any) => c.id)).size === v.continuations.length;
}
const invocation = (p: Required<P3394ParentInvocationBinding>) => ({ toolUseId:p.toolUseId, toolName:p.toolName, sessionId:p.sessionId, turnId:p.turnId });
const callKey = (i: CanonicalToolResultReceipt['invocation']) => JSON.stringify([i.sessionId,i.turnId,i.toolUseId,i.toolName]);
const sameParentTurn = (a: Required<P3394ParentInvocationBinding>, b: Required<P3394ParentInvocationBinding>) =>
  equal({ ...a, toolUseId: undefined, toolName: undefined }, { ...b, toolUseId: undefined, toolName: undefined });
function ledger(run: RunRecord): RunExecutionLedger {
  return run.execution_ledger ??= { executions: [], parentResults: [], continuations: [] };
}
function assertRun(uid: string, run: RunRecord, owner: ExecutionOwner, replay = false) {
  assertSessionActiveAccount(uid);
  if (!validOwner(owner) || !matchesRunCoordinator(run, owner.parentInvocation) || owner.uid !== uid || owner.cid !== run.cid || owner.runId !== run.run_id
    || run.status === 'stopped' || run.interruption_reason || run.actors.some(a => a.reason === 'p3394_execution_uncertain')) throw new Error('execution run ownership unavailable');
  const actor = run.actors.find(a => a.agent_id === owner.actorId);
  const receipt = run.execution_ledger?.executions.find(e => e.owner.executionId === owner.executionId);
  if (!actor || actor.dispatched.at(-1) !== owner.turnId || ['stopped','removed'].includes(actor.terminal)
    || (actor.retry_operation_id !== owner.retryOperationId && !(replay && receipt?.settlement && actor.retry_operation_id === undefined))
    || (!replay && (run.status !== 'running' || actor.terminal !== 'pending'))) throw new Error('execution stopped or superseded');
}

/**
 * One ownership decision for settling an actor from an execution receipt:
 * the Run must still be running and this exact retry owner must still hold the
 * actor's current pending attempt. A newer retry or a stop therefore rejects
 * receipts from the previous attempt.
 */
export function executionOwnerHoldsPendingActor(
  run: Pick<RunRecord, 'status'>,
  actor: Pick<RunActorRecord, 'terminal' | 'retry_operation_id'> | undefined,
  owner: Pick<ExecutionOwner, 'retryOperationId'>,
): boolean {
  return run.status === 'running' && !!actor && actor.terminal === 'pending'
    && actor.retry_operation_id === owner.retryOperationId;
}
async function receiptAccess(uid: string, run: RunRecord, targetIds: readonly string[]): Promise<void> {
  await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationAccess(uid,run.cid,run,targetIds);
}
async function mutate(uid: string, cid: string, runId: string, change: (run: RunRecord) => Promise<boolean>, authorize?: (run: RunRecord) => Promise<void | (()=>void)>) {
  const accountGuard = captureSessionAccountGuard(uid);
  const { updateRun } = await import('./run_store'); let failure: unknown;
  const verified: { run?: RunRecord } = {};
  let fence: void | (()=>void);
  const current=()=>{accountGuard();if(typeof fence==='function')fence();return true;};
  const result = await updateRun(uid,cid,runId,async run => {
    try { const changed = await change(run); fence=await authorize?.(run); current(); return changed ? run : null; } catch (error) { failure = error; return null; }
  },undefined,async (expected,persisted) => {
    if (failure) return;
    try {
      // Verify the whole atomic accounting/receipt snapshot before the same
      // run lock admits another owner. A later legitimate write is no conflict.
      if (!persisted || !equal(persisted.execution_ledger,expected.execution_ledger) || !equal(persisted.actors,expected.actors)) {
        throw new Error('execution ledger readback conflict');
      }
      fence=await authorize?.(persisted); current(); verified.run = persisted;
    } catch (error) { failure = error; throw error; }
  },current);
  if (failure) throw failure;
  if (!result || !verified.run) throw new Error('execution ledger persistence failed');
  accountGuard(); return verified.run;
}
async function proof(uid: string, run: RunRecord, owner: ExecutionOwner, terminal?: 'completed'|'failed', messageId?: string, mode: 'current' | 'diagnostic' | 'historical' = 'current') {
  const diagnosticOnly = mode === 'diagnostic';
  const historical = mode === 'historical';
  if (!diagnosticOnly) await receiptAccess(uid,run,[owner.actorId]);
  verifyStoredToolInvocation(uid,invocation(owner.parentInvocation));
  const { readCogSeedTask: readTask } = await import('../cogseed_backend/task-store');
  const { readReceiptWorkflowSnapshot } = await import('./collaboration');
  const actor = await (await import('../agents')).getAgentForChatDispatch(uid,owner.actorId);
  const conversation = await (await import('../chats')).getConversation(uid,owner.cid);
  if (!actor || actor.enabled === false || !conversation || conversation.deleted_at
    || !matchesRunCoordinator(run, owner.parentInvocation)) throw new Error('execution authorization unavailable');
  const [root, parent, task, { workflow, rawWorkflow }] = await Promise.all([
    readTask(uid,owner.rootTaskId), readTask(uid,owner.parentInvocation.observedTaskId), readTask(uid,owner.observedTaskId),
    readReceiptWorkflowSnapshot(uid,owner.cid,owner.workflowRunId),
  ]);
  // The compatibility reader normalizes/renumbers malformed attempt arrays.
  // Receipt authority also checks the raw durable latest identity; a dropped
  // running sibling or renumbered attempt cannot become restart proof.
  const rawSteps = object(rawWorkflow) && Array.isArray(rawWorkflow.steps)
    ? rawWorkflow.steps.filter((s: any) => s.id === owner.workflowStepId) : [];
  const step = workflow.steps.find(s => s.id === owner.workflowStepId);
  const rawStep = rawSteps[0]; const rawAttempts = rawStep?.attempts;
  const rawLatest = Array.isArray(rawAttempts) ? (historical ? rawAttempts[owner.workflowAttempt-1] : rawAttempts.at(-1)) : undefined;
  if (rawSteps.length !== 1 || !Array.isArray(rawAttempts) || !rawAttempts.length
    || rawAttempts.length !== step?.attempts?.length
    || !rawAttempts.every((a: any,i: number) => object(a) && a.attempt === i+1
      && ['running','completed','failed','cancelled'].includes(a.status) && (a.status !== 'running' || i === rawAttempts.length-1))
    || rawLatest?.attempt !== owner.workflowAttempt || rawLatest.actor_id !== owner.actorId
    || (terminal && rawLatest.status !== terminal)) throw new Error('raw workflow latest attempt mismatch');
  const p = owner.parentInvocation;
  const matches = (t: any) => t && !t.archivedAt && t.ownerId === uid && t.conversationId === owner.cid && t.executionKind === 'group-chat' && t.groupChatRunId === owner.runId;
  const attempt = historical ? step?.attempts?.[owner.workflowAttempt-1] : step?.attempts?.at(-1);
  if (!matches(root) || root!.parentTaskId || !diagnosticOnly && ['cancelled','failed'].includes(root!.status)
    || !matches(parent) || parent!.parentTaskId !== root!.taskId || parent!.groupChatTurnId !== p.uiTurnId
    || parent!.groupChatSourceMessageId !== p.sourceMessageId || !matchesRunCoordinator(run, p, parent!)
    || !matches(task) || task!.parentTaskId !== root!.taskId || task!.agentId !== owner.actorId
    || task!.groupChatTurnId !== owner.turnId || task!.groupChatSourceMessageId !== owner.sourceMessageId
    || task!.groupChatWorkflowStepId !== owner.workflowStepId || task!.groupChatWorkflowRunId !== owner.workflowRunId
    || workflow?.id !== owner.workflowRunId || step?.group_chat_run_id !== owner.runId || step.run_id !== owner.workflowRunId
    || attempt?.attempt !== owner.workflowAttempt || attempt.actor_id !== owner.actorId
    || !diagnosticOnly && (task!.status !== (terminal || 'running') || attempt.status !== (terminal || 'running'))
    || (terminal && ((!historical && step.status !== terminal) || task!.groupChatMessageId !== messageId))) throw new Error('execution task/workflow proof mismatch');
  // Authority uses exact IDs across durable history, never the UI tail window.
  const rows = await readJsonl<any>(conversationLayout(uid,owner.cid).messageFile,0);
  const source = rows.filter(m => m.id === p.sourceMessageId);
  if (source.length !== 1 || source[0].deleted_at || source[0].run_id !== owner.runId) throw new Error('original parent source unavailable');
  let artifacts: string[] = [];
  if (terminal) {
    const messages = rows.filter(m => m.id === messageId);
    if (messages.length !== 1 || messages[0].deleted_at || messages[0].from !== owner.actorId || messages[0].run_id !== owner.runId
      || messages[0].turn_id !== owner.turnId || messages[0].turn_end !== true || (messages[0].terminal_status !== undefined && messages[0].terminal_status !== terminal)
      || messages[0].failure_code === 'p3394_execution_uncertain' || messages[0].form
      || terminal === 'completed' && (messages[0].failure_kind || messages[0].failure_code)) throw new Error('execution result message proof mismatch');
    artifacts = [...new Set<string>([...(messages[0].produced || []), ...(messages[0].artifacts || []).map((a: any) => a.id)])];
  }
  assertSessionActiveAccount(uid); return artifacts;
}
export async function admitRunExecution(uid: string, binding: ExecutionOwner, kind: RunExecutionReceipt['kind'], producer?: RunExecutionProducer): Promise<void> {
  const owner = structuredClone(binding);
  const descriptor = producer === undefined ? undefined : structuredClone(producer);
  // Operation-local intent comes from the initial locked record, never the
  // post-mutation candidate (which also contains a newly inserted receipt).
  let replay = false;
  await mutate(uid,owner.cid,owner.runId,async run => {
    if (!['native','external'].includes(kind)) throw new Error('execution kind invalid');
    if (run.input_snapshot.external_agent_ids.includes(owner.actorId) !== (kind === 'external')) throw new Error('execution kind conflicts with frozen scope');
    const existing = ledger(run).executions.find(e => e.owner.executionId === owner.executionId);
    if (existing && (!equal(existing.owner,owner) || existing.kind !== kind
      || existing.policy && !equal(existing.policy.producer,descriptor))) throw new Error('execution admission conflict');
    replay = existing !== undefined;
    assertRun(uid,run,owner,!!existing?.settlement);
    const policy = await linkExecutionPolicy(uid,run,owner,descriptor,replay);
    if (existing) { if (!equal(existing.owner,owner) || existing.kind !== kind || !equal(existing.policy,policy)) throw new Error('execution admission conflict'); return false; }
    await proof(uid,run,owner); ledger(run).executions.push({ owner,kind,...(policy ? { policy } : {}) }); return true;
  }, async run => {
    await receiptAccess(uid,run,[owner.actorId]);
    const policy = await linkExecutionPolicy(uid,run,owner,descriptor,replay);
    const receipt = run.execution_ledger?.executions.find(e => e.owner.executionId === owner.executionId);
    if (!equal(receipt?.policy,policy)) throw new Error('execution policy linkage changed');
    if (policy) {
      // Read-only and phase appropriate, under the existing run lock both
      // before persistence and during exact readback. Never reacquire it.
      assertRun(uid,run,owner,!!receipt?.settlement);
      await proof(uid,run,owner,receipt?.settlement?.taskStatus,receipt?.settlement?.messageId);
    }
  });
}
/** B may call the same atomic seam with an actual bound, known-terminal job.
 * A legacy accepted message, even if its task was marked completed, cannot
 * settle an external execution without this independent phase-2 evidence. */
export async function settleRunExecution(uid: string, binding: ExecutionOwner, messageId: string, external?: { backgroundJobId: string;foregroundMessageId?:never } | {foregroundMessageId:string;backgroundJobId?:never}): Promise<void> {
  const owner = structuredClone(binding);
  await mutate(uid,owner.cid,owner.runId,async run => {
    assertRun(uid,run,owner,true);
    const e = ledger(run).executions.find(e => e.owner.executionId === owner.executionId);
    if (!e || !equal(e.owner,owner)) throw new Error('execution settlement owner conflict');
    const { readCogSeedTask: readTask } = await import('../cogseed_backend/task-store'); const task = await readTask(uid,owner.observedTaskId);
    if (!task || !['completed','failed'].includes(task.status)) throw new Error('execution task not terminal');
    const status = task.status as 'completed'|'failed'; const artifacts = await proof(uid,run,owner,status,messageId);
    if (e.kind === 'external') {
      const { getBackgroundJob } = await import('../p3394_bridge/background-job-store');
      const job = external?.backgroundJobId ? getBackgroundJob(uid,external.backgroundJobId) : undefined;
      if(external?.foregroundMessageId) {
        if(!e.policy)throw new Error('foreground settlement missing original producer');
        const retained=await actualExternalOutcome(uid,owner,e.policy.producer);
        const rows=await readJsonl<any>(conversationLayout(uid,owner.cid).messageFile,0);
        if(retained.source.kind!=='foreground'||retained.source.messageId!==external.foregroundMessageId || retained.producer.status!==status
          || rows.find(m=>m.id===messageId)?.text!==retained.producer.messageText || !equal(artifacts,retained.producer.produced ?? []))throw new Error('foreground terminal/message conflict');
        if(e.retainedOutcome&&!equal(e.retainedOutcome,retained))throw new Error('foreground original producer conflict');
        e.retainedOutcome=retained;
      } else {
      const { retryOperationId: _retry, ...hostBinding } = owner;
      if (!job || job.hostBindingError || !equal(job.hostBinding,hostBinding) || !job.result
        || job.state !== 'finished' && job.state !== 'delivered' || job.result.outcome !== status) throw new Error('external terminal evidence unavailable');
      }
    } else if (external) throw new Error('native settlement authority conflict');
    const settlement: NonNullable<RunExecutionReceipt['settlement']> = { terminal: status === 'completed' ? 'done':'failed', messageId,
      taskStatus:status,workflowStatus:status,artifacts, ...(external?.backgroundJobId ? { backgroundJobId: external.backgroundJobId } : {}) };
    if (e.settlement) { if (!equal(e.settlement,settlement)) throw new Error('execution settlement conflict'); return false; }
    const actor = run.actors.find(a => a.agent_id === owner.actorId)!;
    if (!executionOwnerHoldsPendingActor(run, actor, owner)) throw new Error('execution terminal out of order');
    e.settlement = settlement; actor.terminal = settlement.terminal; delete actor.retry_operation_id;
    actor.produced = { messages:(actor.produced?.messages || 0)+1,artifacts:[...new Set([...(actor.produced?.artifacts || []),...artifacts])] };
    delete actor.reason; return true;
  },async run=>{
    await receiptAccess(uid,run,[owner.actorId]);
    if(external?.foregroundMessageId){assertRun(uid,run,owner,true);const e=run.execution_ledger?.executions.find(e=>e.owner.executionId===owner.executionId);
      await proof(uid,run,owner,e?.settlement?.taskStatus,messageId);
      if(!e?.policy||!equal(e.retainedOutcome,await actualExternalOutcome(uid,owner,e.policy.producer)))throw new Error('foreground settlement proof changed');}
  });
}
export async function retainRunParentResult(uid: string, cid: string, runId: string, value: CanonicalToolResultReceipt): Promise<void> {
  const receipt = structuredClone(value);
  await mutate(uid,cid,runId,async run => {
    if (!validCanonical(receipt)) throw new Error('invalid canonical result');
    verifyStoredToolInvocation(uid,receipt.invocation);
    const owned = run.execution_ledger?.executions.filter(e => callKey(invocation(e.owner.parentInvocation)) === callKey(receipt.invocation)) || [];
    if (!owned.length) return false; // actual tool with no owned admitted execution grants nothing
    for (const e of owned) {
      const actor = run.actors.find(a => a.agent_id === e.owner.actorId);
      if (e.owner.uid !== uid || e.owner.cid !== cid || e.owner.runId !== runId || !actor
        || actor.dispatched.at(-1) !== e.owner.turnId
        || (actor.retry_operation_id !== e.owner.retryOperationId && !(e.settlement && actor.retry_operation_id === undefined && actor.terminal === e.settlement.terminal))) {
        throw new Error('canonical result owner superseded');
      }
      // Metadata-only capture may retain the SDK unknown payload after stop;
      // it never changes terminal/accounting or grants continuation authority.
      await proof(uid,run,e.owner,undefined,undefined,'diagnostic');
    }
    const prior = ledger(run).parentResults.find(r => callKey(r.invocation) === callKey(receipt.invocation));
    if (prior) { if (!equal(prior,receipt)) throw new Error('canonical parent result conflict'); return false; }
    ledger(run).parentResults.push(receipt); return true;
  });
}
/** Exact-plan proof is anchored in the admitted owner, never in caller prose.
 * Earlier committed plans may be read historically ONLY to retire metadata;
 * normal execution settlement/admission still requires the latest actor/attempt. */
function originalPolicyBatch(run: RunRecord, parent: Required<P3394ParentInvocationBinding>): RunPolicyBatch | undefined {
  const batches=policyBatchesForInvocation(run.execution_ledger?.policyBatches,parent);
  if(!batches.length)return undefined;
  const owned=run.execution_ledger?.executions.filter(e=>equal(e.owner.parentInvocation,parent));
  if(batches.length!==1||!policyParentMatches(batches[0].context,parent)||!owned?.length
    || owned.some(e=>e.policy?.planHash!==batches[0].plan.sha256))throw new Error('unproved exact policy owner/parent');
  return batches[0];
}
// A returned tool error is a committed result the model can respond to. It
// grants no execution authority. Dispatch errors and uncertain/denied outcomes
// still cannot establish a continuation.
function usablePolicySibling(t: CompletionPolicyTransition): boolean {
  return t.stage === 'returned' && t.canonical.execution === undefined
    && (!t.canonical.isError || !['dispatch_to', 'hand_off_to'].includes(t.invocation.toolName));
}
function completePolicyCalls(batch: RunPolicyBatch): RetainedToolResult[] {
  if(batch.captures.length!==batch.plan.cluster.calls.length||batch.chain.length!==batch.plan.cluster.calls.length)throw new Error('partial pending original policy batch');
  return batch.plan.cluster.calls.map(c=>{
    const t=batch.chain.find(t=>t.invocation.toolUseId===c.toolUseId&&t.invocation.toolName===c.toolName);
    if(!t||!usablePolicySibling(t))throw new Error('unknown or failed original policy batch');
    return {toolUseId:c.toolUseId,toolName:c.toolName,turnId:batch.plan.cluster.turnId,input:structuredClone(c.input),result:structuredClone(t.canonical)};
  });
}
async function exactPolicyFrontier(uid:string,run:RunRecord,batch:RunPolicyBatch) {
  await assertPolicyParent(uid,run,batch.context,batch.plan,true,batch.dispatchTargets);
  if(!equal(batch.inputSnapshot,run.input_snapshot))throw new Error('original policy input changed');
  const messages=await readJsonl<any>(conversationLayout(uid,run.cid).messageFile,0);
  const sourceIndex=messages.findIndex(m=>m.id===batch.context.sourceMessageId);
  if(sourceIndex<0||messages.slice(sourceIndex+1).some(m=>m.from==='user'&&!m.deleted_at))throw new Error('new user turn superseded original frontier');
  const frontier=readStoredSessionFrontier(uid,batch.context.sessionId);
  const declared=(b:RunPolicyBatch)=>b.plan.cluster.calls.map(({executionMode:_mode,...c})=>c);
  const actual=frontier.assistants.find(a=>a.messageIndex===batch.plan.cluster.messageIndex);
  if(!actual||actual.turnId!==batch.plan.cluster.turnId||actual.sha256!==batch.plan.cluster.sha256
    ||!equal(actual.calls.map(({result:_result,...c})=>c),declared(batch)))throw new Error('exact original frontier cluster conflict');
  // A new user turn (including a sidecar-only advance) never resumes this one.
  if(frontier.activeTurnId!==undefined && frontier.activeTurnId!==batch.plan.cluster.turnId
    || frontier.activeTurnId!==batch.plan.cluster.turnId && !frontier.completedTurnIds.includes(batch.plan.cluster.turnId)
    || frontier.assistants.some(a=>a.messageIndex>actual.messageIndex&&a.turnId!==actual.turnId))throw new Error('original durable frontier turn changed');
  const same=frontier.assistants.filter(a=>a.turnId===actual.turnId);
  const plans=new Map<number,RunPolicyBatch>();
  let previous: RunPolicyBatch | undefined;
  for(const row of same.filter(a=>a.calls.length)) {
    const candidates=run.execution_ledger!.policyBatches?.filter(b=>b.plan.scope.sessionId===batch.context.sessionId
      && b.plan.cluster.messageIndex===row.messageIndex&&b.plan.cluster.sha256===row.sha256&&b.plan.cluster.turnId===row.turnId)||[];
    if(candidates.length!==1||!equal(candidates[0].inputSnapshot,run.input_snapshot)
      ||!equal(row.calls.map(({result:_result,...c})=>c),declared(candidates[0])))throw new Error('unproved durable assistant frontier');
    const b=candidates[0];
    // A fresh HOST resumes the same SDK turn through the existing deterministic
    // FIFO claim. Its Commander task/UI turn changes; source/root/session do
    // not. Equal-context live batches remain the ordinary path. A changed
    // context needs the actual preceding plan's claim, internal message and
    // request-indexed task, never just a matching SDK turn or resume prefix.
    const stableContext=(c:RunPolicyParentContext)=>({...c,uiTurnId:undefined,observedTaskId:undefined});
    if(!equal(stableContext(b.context),stableContext(batch.context)))throw new Error('foreign durable assistant context');
    if(previous&&!equal(previous.context,b.context)) {
      const owned=run.execution_ledger!.executions.filter(e=>e.policy?.planHash===previous!.plan.sha256);
      const retained=completePolicyCalls(previous);
      const policy={planHash:previous.plan.sha256,messageIndex:previous.plan.cluster.messageIndex,
        clusterHash:previous.plan.cluster.sha256,headHash:previous.head.hash,canonicalHash:policyHash(retained)};
      const digest=policyHash([uid,run.cid,run.run_id,previous.context,policy,owned.map(e=>e.owner)]).slice(0,32);
      const claims=run.execution_ledger!.continuations.filter(c=>c.id===`continuation-${digest}`);
      const claim=claims[0];
      const internal=messages.filter(m=>m.id===`internal-${digest}`);
      const task=await(await import('../cogseed_backend/task-store')).readCogSeedTask(uid,b.context.observedTaskId);
      if(claims.length!==1||!claim.policy||!equal(claim.policy,policy)||!owned.length
        ||!policyParentMatches(previous.context,claim.parent)||!equal(claim.owners,owned.map(e=>e.owner))
        ||!equal(claim.inputSnapshot,run.input_snapshot)||!equal(claim.audience,[previous.context.actorId])
        ||claim.messageId!==`internal-${digest}`||claim.dispatchTurnId!==`resume-${digest}`
        ||b.context.uiTurnId!==claim.dispatchTurnId||task?.requestId!==`req-groupchat-turn-${claim.dispatchTurnId}`
        ||internal.length!==1||internal[0].deleted_at||internal[0].dispatch!==true
        ||internal[0].action_request_id!==claim.id||internal[0].run_id!==run.run_id
        ||internal[0].from!==previous.context.actorId||!equal(internal[0].to,claim.audience))throw new Error('unproved recovered assistant context');
    }
    plans.set(row.messageIndex,b);
    await assertPolicyParent(uid,run,b.context,b.plan,true,b.dispatchTargets);
    previous=b;
    for(const c of row.calls){const t=b.chain.find(t=>t.invocation.toolUseId===c.toolUseId);
      if(c.result&&(!t||!equal(t.canonical,c.result)))throw new Error('committed frontier canonical conflict');}
    // Every earlier declaration must have been completely committed before a
    // later assistant can witness consumption. A later capture alone is not proof.
    if(row.messageIndex<frontier.latestAssistantIndex) {
      const results=completePolicyCalls(b);
      if(row.calls.some((c,i)=>!c.result||!equal(c.result,results[i].result)))throw new Error('uncommitted earlier policy frontier');
    }
  }
  const later=same.find(a=>a.messageIndex>actual.messageIndex);
  if(later&&!later.calls.length) {
    // Final prose alone does not retire an owed claim: actual task/message or
    // owner-final receipt is required by settleRunContinuation.
    if(!frontier.completedTurnIds.includes(actual.turnId))throw new Error('unproved final assistant frontier');
  }
  const latest=same.at(-1);
  if(!latest||latest.messageIndex!==frontier.latestAssistantIndex)throw new Error('original frontier unavailable');
  return {frontier,actual,later,plans};
}
/** Async proof readers own their schemas. Seal their existing durable inputs
 * across the await window, then compare synchronously at the authority boundary.
 * This is operation-local read evidence, not a new store/lock or permission. */
async function capturePolicyProofStability(uid:string,run:RunRecord,batch:RunPolicyBatch,completionTaskId?:string):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);
  const [{cogseedTaskFile},{collaborationPaths}]=await Promise.all([import('../cogseed_backend/paths'),import('./collaboration')]);account();
  const layout=conversationLayout(uid,run.cid),workflow=collaborationPaths(uid,run.cid);
  const owners=run.execution_ledger!.executions.filter(e=>policyParentMatches(batch.context,e.owner.parentInvocation)).map(e=>e.owner);
  const files=new Set([layout.messageFile,layout.metaFile,layout.membersFile,workflow.activeFile,
    ...[batch.context.rootTaskId,batch.context.observedTaskId,...owners.map(o=>o.observedTaskId),...(completionTaskId?[completionTaskId]:[])].map(id=>cogseedTaskFile(uid,id)),
    ...owners.map(o=>workflow.runFile(o.workflowRunId))]);
  const digest=(file:string)=>{try{return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}};
  const before=[...files].map(file=>[file,digest(file)] as const);
  const access=await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,run.cid,run,owners.map(o=>o.actorId));
  return()=>{account();access();if(before.some(([file,hash])=>digest(file)!==hash))throw new Error('original policy proof changed during awaited validation');};
}
async function policyClaimProof(uid:string,run:RunRecord,batch:RunPolicyBatch,allowCompleted=false) {
  const stable=await capturePolicyProofStability(uid,run,batch);
  const evidence=await exactPolicyFrontier(uid,run,batch), retained=completePolicyCalls(batch);
  const consumed=!!evidence.later;
  if(!consumed&&!allowCompleted&&evidence.frontier.activeTurnId!==batch.plan.cluster.turnId)throw new Error('original SDK frontier no longer active');
  if(consumed && evidence.actual.calls.some((c,i)=>!c.result||!equal(c.result,retained[i].result)))throw new Error('original consumed canonical not committed');
  const owned=run.execution_ledger!.executions.filter(e=>e.policy?.planHash===batch.plan.sha256);
  if(!owned.length||owned.some(e=>!policyParentMatches(batch.context,e.owner.parentInvocation)))throw new Error('unproved exact plan owned set');
  for(const target of batch.dispatchTargets) {
    const matching=owned.filter(e=>e.owner.parentInvocation.toolUseId===target.toolUseId&&e.owner.actorId===target.actorId);
    if(matching.length!==1||!matching[0].policy||!validPolicyLink(matching[0].policy,matching[0].owner))throw new Error('unproved original producer target');
  }
  if(owned.length!==batch.dispatchTargets.length)throw new Error('conflicting original owned set');
  await receiptAccess(uid,run,owned.map(e=>e.owner.actorId));
  const members=await (await import('./state')).readMembers(uid,run.cid);
  if([...new Set([...owned.map(e=>e.owner.actorId),...(run.input_snapshot.personal_bot_owner_id?[run.input_snapshot.personal_bot_owner_id]:[])])].some(id=>!members.actors.some(a=>a.kind==='agent'&&a.id===id)))throw new Error('original claim member removed');
  for(const e of owned) {
    if(!e.settlement)throw new Error('pending execution in original policy batch');
    if(consumed||allowCompleted) {
      const a=run.actors.find(a=>a.agent_id===e.owner.actorId);
      if(e.owner.uid!==uid||e.owner.runId!==run.run_id||e.owner.cid!==run.cid||!a?.dispatched.includes(e.owner.turnId)
        ||['stopped','removed'].includes(a.terminal)||a.retry_operation_id||run.status==='stopped'||run.interruption_reason)throw new Error('original consumed owner stopped or superseded');
      await proof(uid,run,e.owner,e.settlement.taskStatus,e.settlement.messageId,'historical');
    }else{assertRun(uid,run,e.owner,true);await proof(uid,run,e.owner,e.settlement.taskStatus,e.settlement.messageId);}
  }
  const policy:NonNullable<RunContinuationClaim['policy']>={planHash:batch.plan.sha256,messageIndex:batch.plan.cluster.messageIndex,
    clusterHash:batch.plan.cluster.sha256,headHash:batch.head.hash,canonicalHash:policyHash(retained)};
  await receiptAccess(uid,run,owned.map(e=>e.owner.actorId));
  const latest=readStoredSessionFrontier(uid,batch.context.sessionId);
  if(latest.transcriptSha256!==evidence.frontier.transcriptSha256||latest.contextSha256!==evidence.frontier.contextSha256)throw new Error('durable frontier changed during proof');
  stable();return {owned,retained,policy,evidence,consumed};
}
async function preparePolicyContinuation(uid:string,cid:string,runId:string,parent:Required<P3394ParentInvocationBinding>) {
  const account=captureSessionAccountGuard(uid);let prepared!:{claim:RunContinuationClaim;retainedToolResults:RetainedToolResult[]};
  const authorize=async(run:RunRecord)=>{
    account();const batch=originalPolicyBatch(run,parent);if(!batch)throw new Error('original policy disappeared');
    const p=await policyClaimProof(uid,run,batch);
    if(prepared&&(!equal(p.policy,prepared.claim.policy)||prepared.claim.state==='owed'&&p.consumed))throw new Error('original claim proof changed');account();
  };
  await mutate(uid,cid,runId,async run=>{
    const b=originalPolicyBatch(run,parent);if(!b)throw new Error('missing original policy batch');
    const p=await policyClaimProof(uid,run,b);
    const digest=policyHash([uid,cid,runId,b.context,p.policy,p.owned.map(e=>e.owner)]).slice(0,32);
    const base:RunContinuationClaim={id:`continuation-${digest}`,messageId:`internal-${digest}`,dispatchTurnId:`resume-${digest}`,
      parent:structuredClone(p.owned[0].owner.parentInvocation),owners:p.owned.map(e=>structuredClone(e.owner)),inputSnapshot:structuredClone(run.input_snapshot),audience:[b.context.actorId],state:'owed',policy:p.policy};
    const l=ledger(run),prior=l.continuations.find(c=>c.id===base.id);
    if(l.continuations.some(c=>c.policy?.planHash===b.plan.sha256&&c.id!==base.id)
      || prior&&!equal({...prior,state:'owed',receipt:undefined,consumed:undefined},{...base,receipt:undefined,consumed:undefined}))throw new Error('exact continuation claim conflict');
    const claim=prior||base;let changed=!prior;
    if(prior?.state==='consumed'){const witness=p.evidence.frontier.assistants.find(a=>a.messageIndex===prior.consumed?.messageIndex);
      if(!witness||witness.sha256!==prior.consumed?.clusterHash||p.evidence.plans.get(witness.messageIndex)?.plan.sha256!==prior.consumed?.planHash)throw new Error('consumed frontier witness changed');
    }
    if(p.consumed&&claim.state==='owed') {
      const witness=p.evidence.later!;const witnessPlan=p.evidence.plans.get(witness.messageIndex);
      if(!witnessPlan)throw new Error('unproved consuming frontier');
      claim.state='consumed';claim.consumed={messageIndex:witness.messageIndex,clusterHash:witness.sha256,planHash:witnessPlan.plan.sha256};changed=true;
    }
    if(!prior)l.continuations.push(claim);
    prepared={claim:structuredClone(claim),retainedToolResults:p.retained};return changed;
  },authorize);account();return prepared;
}

/** Read-only, operation-local admission proof for the existing message/FIFO
 * owners. The returned fence must run synchronously after their final await.
 * It has no cache/session/queue side effect and holds no run lock. */
export async function captureRunContinuationAdmission(uid:string,cid:string,runId:string,expected:RunContinuationClaim,retained:readonly RetainedToolResult[]):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);
  const {readRun,runFileOf}=await import('./run_store');account();
  const inputs=createReadInputProof();inputs.file(runFileOf(uid,cid,runId));
  const run=await readRun(uid,cid,runId);account();
  const claim=run?.execution_ledger?.continuations.find(c=>c.id===expected.id);
  if(!run||!claim||claim.state!=='owed'||!claim.policy||!equal(claim,expected))throw new Error('original continuation admission changed');
  const batch=originalPolicyBatch(run,claim.parent);if(!batch)throw new Error('original admission plan unavailable');
  inputs.file(resolveSessionPath(uid,claim.parent.sessionId));inputs.file(`${resolveSessionPath(uid,claim.parent.sessionId)}.context.json`);
  const stable=await capturePolicyProofStability(uid,run,batch);
  const proof=await policyClaimProof(uid,run,batch);
  if(proof.consumed||!equal(proof.policy,claim.policy)||!equal(proof.retained,retained))throw new Error('original continuation frontier changed');
  const fence=()=>{account();inputs.assertCurrent();stable();};fence();return fence;
}

const known = (r: RetainedToolResult['result']) => !r.isError && r.execution === undefined;
/** Pure preparation never opens a session or dispatches. A full original
 * cluster (including unsupported siblings' already-durable results) is needed. */
export async function prepareRunContinuation(uid: string, cid: string, runId: string, value: Required<P3394ParentInvocationBinding>): Promise<{ claim: RunContinuationClaim; retainedToolResults: RetainedToolResult[] }> {
  const selectionAccount=captureSessionAccountGuard(uid);
  const initial=await (await import('./run_store')).readRun(uid,cid,runId);selectionAccount();
  if(initial && originalPolicyBatch(initial,value))return preparePolicyContinuation(uid,cid,runId,structuredClone(value));
  const parent = structuredClone(value); let prepared!: { claim:RunContinuationClaim; retainedToolResults: RetainedToolResult[] };
  await mutate(uid,cid,runId,async run => {
    if (!persistentParent(parent) || parent.runId !== runId) throw new Error('invalid continuation parent');
    if (run.input_snapshot.personal_bot_owner_id && !run.execution_ledger?.continuations.some(c => sameParentTurn(c.parent,parent) && c.state === 'settled')) {
      await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(uid,cid,runId,run.input_snapshot.personal_bot_owner_id);
    }
    const l = ledger(run); const owned = l.executions.filter(e => sameParentTurn(e.owner.parentInvocation,parent));
    if (!owned.length) throw new Error('unproved parent cluster');
    if(owned.some(e=>e.policy))throw new Error('unproved exact policy continuation parent');
    for (const e of owned) {
      assertRun(uid,run,e.owner,true);
      if (!e.settlement) throw new Error('pending execution in original cluster');
      await proof(uid,run,e.owner,e.settlement.taskStatus,e.settlement.messageId);
    }
    const retained = l.parentResults.filter(r => r.invocation.sessionId === parent.sessionId && r.invocation.turnId === parent.turnId);
    const cluster = readStoredToolCluster(uid,invocation(parent),retained.map(r => ({ ...r.invocation, result:r.result })));
    for (const call of cluster) {
      const owners = owned.filter(e => e.owner.parentInvocation.toolUseId === call.toolUseId && e.owner.parentInvocation.toolName === call.toolName);
      if (['dispatch_to','hand_off_to'].includes(call.toolName) && !owners.length) throw new Error('unproved owned sibling');
      if (!known(call.result)) throw new Error('unknown or failed cluster result cannot continue');
    }
    const digest = createHash('sha256').update(JSON.stringify([uid,cid,runId,parent.sessionId,parent.turnId,parent.uiTurnId,parent.sourceMessageId,parent.rootTaskId,owned.map(e => e.owner)])).digest('hex').slice(0,32);
    const claim:RunContinuationClaim = { id:`continuation-${digest}`,messageId:`internal-${digest}`,dispatchTurnId:`resume-${digest}`,parent:owned[0].owner.parentInvocation,
      owners:owned.map(e => e.owner),inputSnapshot:structuredClone(run.input_snapshot),audience:[parent.actorId],state:'owed' };
    if (l.continuations.some(c => sameParentTurn(c.parent,parent) && c.id !== claim.id)) throw new Error('original continuation superseded');
    const prior = l.continuations.find(c => c.id === claim.id);
    if (prior && !equal({ ...prior,state:'owed',receipt:undefined },{ ...claim,receipt:undefined })) throw new Error('continuation claim conflict');
    prepared = { claim:structuredClone(prior || claim),retainedToolResults:cluster };
    if (prior) return false;
    l.continuations.push(claim); return true;
  }, run => receiptAccess(uid,run,run.execution_ledger?.executions.filter(e => sameParentTurn(e.owner.parentInvocation,parent)).map(e => e.owner.actorId) || []));
  return prepared;
}

async function continuationCompletionReceipt(uid:string,cid:string,runId:string,run:RunRecord,claim:RunContinuationClaim,taskId:string,messageId?:string,beforeOriginalCompletion=false) {
    const { readCogSeedTask } = await import('../cogseed_backend/task-store');
    const task = await readCogSeedTask(uid,taskId);
    const original=!!claim.policy && taskId===claim.parent.observedTaskId;
    const completedTurnId=original?claim.parent.uiTurnId:claim.dispatchTurnId;
    if (!task || task.ownerId !== uid || task.archivedAt || task.conversationId !== cid
      || task.executionKind !== 'group-chat' || task.groupChatRunId !== runId || task.parentTaskId !== claim.parent.rootTaskId
      || !matchesRunCoordinator(run, claim.parent, task) || task.groupChatTurnId !== completedTurnId
      || task.groupChatSourceMessageId !== claim.parent.sourceMessageId || task.status !== (beforeOriginalCompletion && original ? 'running':'completed')) {
      throw new Error('continuation task proof unavailable');
    }
    // A successful hand_off_to intentionally leaves the coordinator silent.
    // Its exact original final receipt is the alternate final-message proof.
    // Personal runs retain the native-owner/final-step contract. Ordinary
    // handoffs may deliver through their actual policy-backed external owner.
    const finals = run.execution_ledger!.executions.filter(e => e.settlement?.terminal === 'done'
      && (run.input_snapshot.personal_bot_owner_id ? e.kind === 'native'
        && e.owner.actorId === run.input_snapshot.personal_bot_owner_id && e.owner.workflowStepId === run.owner_final_delivery_step_id : !!e.policy)
      && e.owner.outputDelivery === 'final' && e.owner.parentInvocation.toolName === 'hand_off_to'
      && e.owner.parentInvocation.uiTurnId === completedTurnId && e.owner.parentInvocation.observedTaskId === taskId
      && e.owner.parentInvocation.sourceMessageId === claim.parent.sourceMessageId
      && e.owner.parentInvocation.sessionId === claim.parent.sessionId && e.owner.parentInvocation.turnId === claim.parent.turnId
      && e.owner.rootTaskId === claim.parent.rootTaskId);
    const ownerFinal = task.groupChatMessageId === undefined && finals.length === 1 ? finals[0] : undefined;
    if(beforeOriginalCompletion && (!original||!ownerFinal))throw new Error('original silent final proof unavailable');
    let resolvedMessageId = messageId || task.groupChatMessageId;
    if (ownerFinal) {
      if (messageId !== undefined && messageId !== ownerFinal.settlement!.messageId) throw new Error('owner final message conflict');
      resolvedMessageId = ownerFinal.settlement!.messageId;
      assertRun(uid,run,ownerFinal.owner,true);
      await proof(uid,run,ownerFinal.owner,'completed',resolvedMessageId);
    }
    for (const owner of claim.policy ? [] : claim.owners) {
      const original = run.execution_ledger!.executions.find(e => e.owner.executionId === owner.executionId);
      if (!original?.settlement || !equal(original.owner,owner)) throw new Error('continuation original receipt conflict');
      const latest = run.actors.find(a => a.agent_id === owner.actorId)?.dispatched.at(-1);
      if (latest !== owner.turnId && ownerFinal?.owner.actorId === owner.actorId) assertRun(uid,run,ownerFinal.owner,true);
      else assertRun(uid,run,owner,true);
    }
    const messages = (await readJsonl<any>(conversationLayout(uid,cid).messageFile,0)).filter(m => m.id === resolvedMessageId);
    if (!resolvedMessageId || (!ownerFinal && task.groupChatMessageId !== resolvedMessageId)
      || messages.length !== 1 || messages[0].deleted_at || messages[0].run_id !== runId || messages[0].turn_end !== true
      || (!ownerFinal && (messages[0].from !== claim.parent.actorId || messages[0].turn_id !== completedTurnId))
      || (messages[0].terminal_status !== undefined && messages[0].terminal_status !== 'completed')
      || messages[0].failure_kind || messages[0].failure_code || messages[0].form) throw new Error('continuation settlement proof unavailable');
    const receipt = { taskId,messageId:resolvedMessageId };
    const again=await readCogSeedTask(uid,taskId);
    if(!equal(again,task))throw new Error('continuation task changed during final proof');
    return receipt;
}

/** HOST-only preflight for Main's synthetic empty tail after a successful
 * original handoff. Reuses H3b's exact SDK/claim/final-owner receipt proof while
 * the original parent task is still running. No task completion is inferred. */
export async function captureOriginalSilentDelivery(uid:string,cid:string,runId:string,taskId:string):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);let fence!:()=>void;
  await mutate(uid,cid,runId,async()=>false,async run=>{
    account();
    const claims=run.execution_ledger?.continuations.filter(c=>c.policy&&c.parent.observedTaskId===taskId&&c.state==='owed')||[];
    const claim=claims.sort((a,b)=>b.policy!.messageIndex-a.policy!.messageIndex)[0];
    if(!claim)throw new Error('original silent claim unavailable');
    const batch=originalPolicyBatch(run,claim.parent);if(!batch)throw new Error('original silent plan unavailable');
    const stable=await capturePolicyProofStability(uid,run,batch,taskId);
    const p=await policyClaimProof(uid,run,batch,true);
    if(!equal(p.policy,claim.policy)||!p.evidence.frontier.completedTurnIds.includes(batch.plan.cluster.turnId))throw new Error('original silent SDK completion unavailable');
    for(const row of p.evidence.frontier.assistants.filter(a=>a.turnId===batch.plan.cluster.turnId&&a.calls.length)) {
      const original=p.evidence.plans.get(row.messageIndex);
      if(!original||row.calls.some((c,i)=>!c.result||!equal(c.result,completePolicyCalls(original)[i].result)))throw new Error('original silent frontier incomplete');
    }
    await continuationCompletionReceipt(uid,cid,runId,run,claim,taskId,undefined,true);
    stable();account();fence=()=>{account();stable();};return fence;
  });fence();return fence;
}

/** Non-destructive completion of an owed FIFO continuation. Read back the
 * actual task and final message; Promise resolution/null finish is no proof. */
export async function settleRunContinuation(uid: string, cid: string, runId: string, claimId: string,
  taskId: string, messageId?: string): Promise<void> {
  const account=captureSessionAccountGuard(uid);
  const authorize=async(run:RunRecord)=>{
    account();const claim=run.execution_ledger?.continuations.find(c=>c.id===claimId);
    if(!claim)throw new Error('continuation claim unavailable');
    await receiptAccess(uid,run,claim.owners.map(o=>o.actorId));
    const b=claim.policy?originalPolicyBatch(run,claim.parent):undefined;
    const stable=b?await capturePolicyProofStability(uid,run,b,taskId):undefined;
    if(claim.policy){if(!b)throw new Error('original plan unavailable');
      const p=await policyClaimProof(uid,run,b,true);if(!equal(p.policy,claim.policy)||!equal(p.owned.map(e=>e.owner),claim.owners))throw new Error('original completion plan changed');
      if(!p.evidence.frontier.completedTurnIds.includes(b.plan.cluster.turnId))throw new Error('original SDK completion not durable');
      for(const row of p.evidence.frontier.assistants.filter(a=>a.turnId===b.plan.cluster.turnId&&a.calls.length)){
        const batch=p.evidence.plans.get(row.messageIndex);if(!batch||row.calls.some((c,i)=>!c.result||!equal(c.result,completePolicyCalls(batch)[i].result)))throw new Error('completion has unresolved frontier');
      }
    }
    const receipt=await continuationCompletionReceipt(uid,cid,runId,run,claim,taskId,messageId);
    if(claim.state==='settled'&&!equal(claim.receipt,receipt))throw new Error('continuation final receipt changed');
    stable?.();account();
  };
  await mutate(uid,cid,runId,async run => {
    await authorize(run);
    const claim = run.execution_ledger?.continuations.find(c => c.id === claimId);
    if (!claim || !equal(claim.inputSnapshot,run.input_snapshot)) throw new Error('continuation claim unavailable');
    const receipt=await continuationCompletionReceipt(uid,cid,runId,run,claim,taskId,messageId);
    if (claim.state === 'settled') { if (!equal(claim.receipt,receipt)) throw new Error('continuation receipt conflict'); return false; }
    claim.state = 'settled';delete claim.consumed; claim.receipt = receipt; return true;
  },authorize);account();
}

/** Parent-stage policy support. These records precede child workflow/task
 * creation; an original UI/SDK call is not a fabricated child execution. */
export interface RunPolicyParentContext {
  cid: string; runId: string; sessionId: string; uiTurnId: string;
  sourceMessageId: string; actorId: string; rootTaskId: string;
  observedTaskId: string; workingDir?: string;
}
export interface RunExecutionProducer {
  workerName: string; workflowStepId: string; outputDelivery: 'process'|'final'; fromActorId?: string;
  /** Optional dispatch-time exact normal failure producer + visible outcome. */
  failureText?:string;failureMessageText?:string;
}
export interface RunPolicyBatch {
  context: RunPolicyParentContext;
  inputSnapshot: RunInputSnapshot;
  plan: CompletionPolicyPlan;
  dispatchTargets: Array<{toolUseId:string;actorId:string}>;
  captures: CompletionPolicyCapture[];
  chain: CompletionPolicyTransition[];
  head: { order: number; hash: string; state: PolicyCheckpoint };
}
const contextKeys = ['cid','runId','sessionId','uiTurnId','sourceMessageId','actorId','rootTaskId','observedTaskId','workingDir'];
function validPolicyContext(v: unknown): v is RunPolicyParentContext {
  return object(v) && keys(v,contextKeys) && string(v.actorId)
    && contextKeys.filter(k => k !== 'workingDir').every(k => string(v[k]))
    && (v.workingDir === undefined || string(v.workingDir));
}
/** Same stable JSON seal as the generic policy; a seal is integrity data,
 * never authority. Account, actual tagged row, tasks and scope are checked below. */
function policyHash(v: unknown): string {
  const stable = (x: any): any => Array.isArray(x) ? x.map(stable) : object(x)
    ? Object.fromEntries(Object.keys(x).sort().filter(k => x[k] !== undefined).map(k => [k,stable(x[k])])) : x;
  return createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
}
function sealed(v: unknown): boolean {
  if (!object(v) || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)) return false;
  const { sha256, ...body } = v; return policyHash(body) === sha256;
}
function validCheckpoint(v: unknown): v is PolicyCheckpoint {
  if (!object(v) || !keys(v,['inline','failure']) || !object(v.inline)
    || !keys(v.inline,['initialTokens','remainingTokens']) || !Number.isSafeInteger(v.inline.initialTokens)
    || !Number.isSafeInteger(v.inline.remainingTokens) || v.inline.initialTokens < 0
    || v.inline.remainingTokens < 0 || v.inline.remainingTokens > v.inline.initialTokens || !object(v.failure)) return false;
  try { return equal(createToolFailureGuard({},v.failure as any).checkpoint(),v.failure); } catch { return false; }
}
function validPolicyInvocation(v: unknown): v is CanonicalToolResultReceipt['invocation'] {
  return object(v) && keys(v,['toolUseId','toolName','sessionId','turnId']) && ['toolUseId','toolName','sessionId'].every(k => string(v[k]))
    && Number.isSafeInteger(v.turnId) && v.turnId > 0;
}
function validPolicyPlan(v: unknown): v is CompletionPolicyPlan {
  return object(v) && keys(v,['version','scope','options','cluster','workingDir','initial','sha256']) && sealed(v)
    && v.version === COMPLETION_POLICY_VERSION && object(v.scope) && keys(v.scope,['accountId','sessionId','toolResultsDir'])
    && ['accountId','sessionId','toolResultsDir'].every(k => string(v.scope[k]))
    && equal(v.options,{maxInlineTokens:8000,endTurnInParallel:false}) && (v.workingDir === undefined || string(v.workingDir))
    && validCheckpoint(v.initial) && v.initial.inline.initialTokens === v.initial.inline.remainingTokens
    && object(v.cluster) && keys(v.cluster,['messageIndex','turnId','sha256','calls'])
    && Number.isSafeInteger(v.cluster.messageIndex) && v.cluster.messageIndex >= 0
    && Number.isSafeInteger(v.cluster.turnId) && v.cluster.turnId > 0 && /^[a-f0-9]{64}$/.test(v.cluster.sha256)
    && Array.isArray(v.cluster.calls) && v.cluster.calls.length > 0
    && v.cluster.calls.every((c: any) => object(c) && keys(c,['toolUseId','toolName','input','executionMode'])
      && string(c.toolUseId) && string(c.toolName) && object(c.input) && ['sequential','parallel'].includes(c.executionMode))
    && new Set(v.cluster.calls.map((c: any) => c.toolUseId)).size === v.cluster.calls.length;
}
function validProducer(v: unknown): v is RunExecutionProducer {
  return object(v) && keys(v,['workerName','workflowStepId','outputDelivery','fromActorId','failureText','failureMessageText']) && string(v.workerName) && string(v.workflowStepId)
    && ['process','final'].includes(v.outputDelivery) && (v.fromActorId === undefined || string(v.fromActorId))
    && (v.failureText===undefined && v.failureMessageText===undefined || string(v.failureText) && string(v.failureMessageText));
}
function validPolicyLink(v: unknown, owner: ExecutionOwner): boolean {
  return object(v) && keys(v,['planHash','producer']) && /^[a-f0-9]{64}$/.test(v.planHash) && validProducer(v.producer)
    && v.producer.workflowStepId === owner.workflowStepId && v.producer.outputDelivery === owner.outputDelivery
    && v.producer.fromActorId === owner.fromActorId;
}
function policyParentMatches(c: RunPolicyParentContext, p: Required<P3394ParentInvocationBinding>): boolean {
  return ['runId','sessionId','uiTurnId','sourceMessageId','actorId','rootTaskId','observedTaskId'].every(k => (c as any)[k] === (p as any)[k]);
}
function validPolicyBatch(v: unknown): v is RunPolicyBatch {
  if (!object(v) || !keys(v,['context','inputSnapshot','plan','dispatchTargets','captures','chain','head']) || !validPolicyContext(v.context)
    || !object(v.inputSnapshot) || !validPolicyPlan(v.plan) || !Array.isArray(v.captures) || !v.captures.length || !Array.isArray(v.chain)) return false;
  const plan = v.plan;
  const dispatchCalls = plan.cluster.calls.filter(c => ['dispatch_to','hand_off_to'].includes(c.toolName));
  if (!Array.isArray(v.dispatchTargets) || v.dispatchTargets.length !== dispatchCalls.length
    || !v.dispatchTargets.every((t: any,i: number) => object(t) && keys(t,['toolUseId','actorId'])
      && t.toolUseId === dispatchCalls[i].toolUseId && string(t.actorId) && v.inputSnapshot.member_agent_ids?.includes(t.actorId))) return false;
  const matches = (i: unknown) => validPolicyInvocation(i) && i.sessionId === plan.scope.sessionId && i.turnId === plan.cluster.turnId
    && plan.cluster.calls.some(c => c.toolUseId === i.toolUseId && c.toolName === i.toolName);
  const states: PolicyCheckpoint[] = [plan.initial]; const hashes = [plan.sha256]; const seen = new Set<string>();
  for (const [i,t] of v.chain.entries()) {
    if (!object(t) || !keys(t,['planHash','invocation','order','previous','stage','raw','normalized','transientNetworkError','policyResult','capped','before','after','canonical','sha256'])
      || !sealed(t) || !matches(t.invocation) || t.planHash !== plan.sha256 || t.order !== i+1 || t.previous !== hashes[i]
      || !equal(t.before,states[i]) || !validCheckpoint(t.after) || t.after.inline.initialTokens !== plan.initial.inline.initialTokens
      || !['returned','exception','denied','unknown'].includes(t.stage) || seen.has(callKey(t.invocation))
      || !['raw','normalized','policyResult','capped'].every(k => object(t[k]) && typeof t[k].content === 'string')
      || !validCanonical({invocation:t.invocation,result:t.canonical})
      || !equal(t.canonical,{content:t.capped.content,...(t.capped.isError !== undefined ? {isError:t.capped.isError}:{}),...(t.capped.execution !== undefined ? {execution:t.capped.execution}:{})})
      || (t.stage === 'exception' ? typeof t.transientNetworkError !== 'boolean' : t.transientNetworkError !== undefined)) return false;
    states.push(t.after);hashes.push(t.sha256);seen.add(callKey(t.invocation));
  }
  const captures = new Set<string>();
  for (const c of v.captures) {
    if (!object(c) || !keys(c,['plan','invocation','before','priorOrder','priorHash']) || !equal(c.plan,plan) || !matches(c.invocation)
      || captures.has(callKey(c.invocation)) || !Number.isSafeInteger(c.priorOrder) || c.priorOrder < 0 || c.priorOrder > v.chain.length
      || c.priorHash !== hashes[c.priorOrder] || !equal(c.before,states[c.priorOrder])) return false;
    const finished = v.chain.findIndex((t: CompletionPolicyTransition) => callKey(t.invocation) === callKey(c.invocation));
    if (finished >= 0 && c.priorOrder > finished) return false;
    captures.add(callKey(c.invocation));
  }
  return v.context.sessionId === plan.scope.sessionId && v.context.workingDir === plan.workingDir
    && v.chain.every((t: CompletionPolicyTransition) => captures.has(callKey(t.invocation)))
    && equal(v.head,{order:v.chain.length,hash:hashes.at(-1),state:states.at(-1)});
}

/** Parent proof intentionally has NO child task/step. The actual nested
 * admission below later links those separately, before any outbound send. */
async function assertPolicyParent(uid: string, run: RunRecord, c: RunPolicyParentContext, plan: CompletionPolicyPlan, mode: boolean | 'pending-background' = false, dispatchTargets?: RunPolicyBatch['dispatchTargets']): Promise<RunPolicyBatch['dispatchTargets']> {
  const replay = mode === true;
  assertSessionActiveAccount(uid);
  if (!validPolicyContext(c) || !validPolicyPlan(plan) || c.cid !== run.cid || c.runId !== run.run_id
    || run.status !== 'running' && !(replay && run.status === 'completed') || run.interruption_reason
    || run.actors.some(a => a.reason === 'p3394_execution_uncertain')
    || plan.scope.accountId !== uid || plan.scope.sessionId !== c.sessionId || plan.workingDir !== c.workingDir
    || !matchesRunCoordinator(run, c)
    || plan.scope.toolResultsDir !== toolResultsDirForSession(uid,c.sessionId)) throw new Error('policy parent ownership unavailable');
  const { readCogSeedTask } = await import('../cogseed_backend/task-store');
  const [root,parent,conversation] = await Promise.all([readCogSeedTask(uid,c.rootTaskId),readCogSeedTask(uid,c.observedTaskId),(await import('../chats')).getConversation(uid,c.cid)]);
  const taskScope = (t: typeof root) => t && t.ownerId === uid && !t.archivedAt && t.executionKind === 'group-chat'
    && t.conversationId === c.cid && t.groupChatRunId === c.runId;
  if (!conversation || conversation.deleted_at || !taskScope(root) || root!.parentTaskId
    || !['running',...(replay ? ['completed'] : [])].includes(root!.status)
    || !taskScope(parent) || parent!.parentTaskId !== root!.taskId || !matchesRunCoordinator(run, c, parent!)
    || parent!.groupChatTurnId !== c.uiTurnId || parent!.groupChatSourceMessageId !== c.sourceMessageId
    // A coordinator can finish its own turn while its original external job
    // remains pending. The Run and root must still be live for recovery.
    || !['running',...(replay || mode === 'pending-background' ? ['completed'] : [])].includes(parent!.status)) throw new Error('policy original parent task proof unavailable');
  const sources = (await readJsonl<any>(conversationLayout(uid,c.cid).messageFile,0)).filter(m => m.id === c.sourceMessageId);
  if (sources.length !== 1 || sources[0].deleted_at || sources[0].run_id !== c.runId) throw new Error('policy original source unavailable');
  const rows = fs.readFileSync(resolveSessionPath(uid,c.sessionId),'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  const row = rows[plan.cluster.messageIndex];
  const declared = row?.content?.filter((b: any) => b.type === 'tool_use');
  if (row?.role !== 'assistant' || row.turnId !== plan.cluster.turnId || policyHash(row) !== plan.cluster.sha256
    || !equal(declared?.map((b: any) => ({toolUseId:b.id,toolName:b.name,input:b.input})),plan.cluster.calls.map(({executionMode:_mode,...call}) => call))) {
    throw new Error('policy original assistant cluster conflict');
  }
  for (const call of plan.cluster.calls) verifyStoredToolInvocation(uid,{sessionId:c.sessionId,turnId:plan.cluster.turnId,toolUseId:call.toolUseId,toolName:call.toolName});
  const targets: RunPolicyBatch['dispatchTargets'] = [];
  const agents = await Promise.all(run.input_snapshot.member_agent_ids.map(async id => ({id,agent:await (await import('../agents')).getAgentForChatDispatch(uid,id)})));
  for (const call of plan.cluster.calls.filter(call => ['dispatch_to','hand_off_to'].includes(call.toolName))) {
    const to = typeof call.input.to === 'string' ? call.input.to.trim() : '';
    const prior = dispatchTargets?.find(t => t.toolUseId === call.toolUseId);
    // Never redirect a replay after rename. New admissions use the same
    // ID-first, unique-alias rule within the frozen roster as live tools.
    const selected = prior?.actorId ?? resolveRosterDispatchTarget(to, agents);
    const matches = agents.filter(({id,agent}) => id === selected && agent && agent.enabled !== false);
    if (!to || matches.length !== 1 || dispatchTargets && !prior) throw new Error('policy dispatch target outside frozen scope');
    targets.push({toolUseId:call.toolUseId,actorId:matches[0].id});
  }
  if (dispatchTargets && !equal(dispatchTargets,targets)) throw new Error('policy original target identity conflict');
  await receiptAccess(uid,run,targets.map(t => t.actorId));assertSessionActiveAccount(uid);return targets;
}

/** Explicit opt-in support only. No production caller installs these yet.
 * The callback closure captures the account generation of the original turn;
 * a bridge-boot UID is not current-account authorization. */
export function createRunCompletionPolicyCallbacks(uid: string, parentContext: RunPolicyParentContext): CompletionPolicyCallbacks {
  const context = structuredClone(parentContext); const accountGuard = captureSessionAccountGuard(uid);
  if (!validPolicyContext(context)) throw new Error('invalid policy parent context');
  const authorize = async (run: RunRecord, replay: boolean) => {
    accountGuard();await receiptAccess(uid,run,[]);
    for (const batch of run.execution_ledger?.policyBatches?.filter(b => equal(b.context,context)) || []) {
      if (!equal(batch.inputSnapshot,run.input_snapshot)) throw new Error('policy frozen input conflict');
      await assertPolicyParent(uid,run,context,batch.plan,replay,batch.dispatchTargets);
    }
    const access=await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,context.cid,run,run.execution_ledger?.policyBatches?.filter(b=>equal(b.context,context)).flatMap(b=>b.dispatchTargets.map(t=>t.actorId))||[]);
    accountGuard();access();return ()=>{accountGuard();access();};
  };
  const callbacks:CompletionPolicyCallbacks = {
    async beforeInvocation(value) {
      const capture = structuredClone(value);accountGuard();
      let replay = false;
      await mutate(uid,context.cid,context.runId,async run => {
        const batches = ledger(run).policyBatches ??= [];
        let batch = batches.find(b => b.plan.sha256 === capture.plan?.sha256);
        const prior = batch?.captures.find(c => callKey(c.invocation) === callKey(capture.invocation));
        if (batch && (!equal(batch.context,context) || !equal(batch.inputSnapshot,run.input_snapshot))) throw new Error('policy immutable parent conflict');
        if (prior && !equal(prior,capture)) throw new Error('policy capture conflict');
        replay = prior !== undefined;
        const dispatchTargets = await assertPolicyParent(uid,run,context,capture.plan,replay,batch?.dispatchTargets);
        if (prior) return false;
        if (batches.some(b => b.plan.scope.sessionId === capture.plan.scope.sessionId
          && b.plan.cluster.messageIndex === capture.plan.cluster.messageIndex && b.plan.sha256 !== capture.plan.sha256)) throw new Error('policy cluster plan conflict');
        if (!batch) {
          batch = {context,inputSnapshot:structuredClone(run.input_snapshot),plan:capture.plan,dispatchTargets,captures:[],chain:[],head:{order:0,hash:capture.plan.sha256,state:capture.plan.initial}};
          batches.push(batch);
        }
        batch.captures.push(capture);
        if (!validPolicyBatch(batch)) throw new Error('invalid policy capture/checkpoint');
        return true;
      },run => authorize(run,replay));accountGuard();
    },
    async onCompletion(value) {
      const transition = structuredClone(value);accountGuard();
      let replay = false;
      await mutate(uid,context.cid,context.runId,async run => {
        const l = ledger(run);const batch = l.policyBatches?.find(b => b.plan.sha256 === transition.planHash);
        if (!batch || !equal(batch.context,context) || !equal(batch.inputSnapshot,run.input_snapshot)) throw new Error('policy completion has no original plan');
        const prior = batch.chain.find(t => callKey(t.invocation) === callKey(transition.invocation));
        const receipt = {invocation:transition.invocation,result:transition.canonical};
        const canonical = l.parentResults.find(r => callKey(r.invocation) === callKey(receipt.invocation));
        if (prior) {
          if (!equal(prior,transition)) throw new Error('policy completion conflict');
          if (!equal(canonical,receipt)) throw new Error('policy canonical result missing or conflicting');
        }
        replay = prior !== undefined;
        await assertPolicyParent(uid,run,context,batch.plan,replay,batch.dispatchTargets);
        if (prior) return false;
        batch.chain.push(transition);batch.head={order:transition.order,hash:transition.sha256,state:transition.after};
        if (!validPolicyBatch(batch)) throw new Error('policy completion chain conflict');
        if (canonical && !equal(canonical,receipt)) throw new Error('policy canonical result conflict');
        if (!canonical) l.parentResults.push(receipt);
        return true;
      },run => authorize(run,replay));accountGuard();
    },
  };
  return {
    beforeInvocation:async value=>{try{await callbacks.beforeInvocation(value);}finally{signalOriginalReceipt(uid,context.cid,context.runId);}},
    onCompletion:async value=>{
      try {
        await callbacks.onCompletion(value);

      } finally {signalOriginalReceipt(uid,context.cid,context.runId);}
    },
  };
}
function policyBatchesForInvocation(batches: readonly RunPolicyBatch[] | undefined, parent: Required<P3394ParentInvocationBinding>): RunPolicyBatch[] {
  return batches?.filter(b => b.plan.scope.sessionId === parent.sessionId && b.plan.cluster.turnId === parent.turnId
    && b.plan.cluster.calls.some(c => c.toolUseId === parent.toolUseId)) || [];
}
async function linkExecutionPolicy(uid: string, run: RunRecord, owner: ExecutionOwner, producer: RunExecutionProducer | undefined, replay: boolean): Promise<RunExecutionReceipt['policy']> {
  // Recognize the actual declared SDK call BEFORE checking UI/task metadata.
  // Changing to another otherwise-valid parent cannot erase its policy owner.
  const candidates = policyBatchesForInvocation(run.execution_ledger?.policyBatches,owner.parentInvocation);
  if (!candidates.length) return undefined; // only truly unrecorded legacy/A2
  if (candidates.length !== 1 || !policyParentMatches(candidates[0].context,owner.parentInvocation)) throw new Error('execution original policy parent conflict');
  const matches = candidates.filter(b => b.captures.some(c => callKey(c.invocation) === callKey(invocation(owner.parentInvocation))));
  if (matches.length !== 1 || !validProducer(producer)) throw new Error('execution missing original policy capture/producer');
  const batch = matches[0];
  if (!batch.dispatchTargets.some(t => t.toolUseId === owner.parentInvocation.toolUseId && t.actorId === owner.actorId)) throw new Error('execution does not own original policy target');
  const link = {planHash:batch.plan.sha256,producer:structuredClone(producer)};
  if (!validPolicyLink(link,owner) || !equal(batch.inputSnapshot,run.input_snapshot)) throw new Error('execution producer routing conflict');
  await assertPolicyParent(uid,run,batch.context,batch.plan,replay,batch.dispatchTargets);
  return link;
}

export interface RetainedExternalOutcome {
  version:1;
  source: {kind:'foreground';messageId:string;wire:import('../p3394_bridge/outbound-outbox').P3394ForegroundTerminal}
    | {kind:'background';jobId:string;result:NonNullable<import('../p3394_bridge/background-job-store').P3394BackgroundJobRecord['result']>;outboundWire:unknown;resultWire:unknown};
  text:string;
  producer: {version:1;raw:{content:string};text:string;messageText:string;produced?:string[];error?:string;status:'completed'|'failed'};
}
function validRetainedExternalOutcome(v:unknown):v is RetainedExternalOutcome {
  if(!object(v)||!keys(v,['version','source','text','producer'])||v.version!==1||typeof v.text!=='string'||!object(v.source)||!object(v.producer)
    ||!keys(v.producer,['version','raw','text','messageText','error','status','produced'])||v.producer.version!==1||!object(v.producer.raw)||!keys(v.producer.raw,['content'])
    ||(v.producer.produced!==undefined && (v.source.kind!=='foreground' || !Array.isArray(v.producer.produced)
      || !v.producer.produced.length || !v.producer.produced.every(string)))
    ||typeof v.producer.messageText!=='string'||typeof v.producer.raw.content!=='string'||typeof v.producer.text!=='string'||!['completed','failed'].includes(v.producer.status)
    ||(v.producer.status==='failed'?typeof v.producer.error!=='string':v.producer.error!==undefined))return false;
  if(v.source.kind==='foreground') {
    const w=v.source.wire;
    return keys(v.source,['kind','messageId','wire'])&&string(v.source.messageId)&&object(w)&&keys(w,['version','envelope','text'])&&w.version===1
      && validateP3394Envelope(w.envelope).ok && w.envelope.kind==='message' && ['inform','response'].includes(w.envelope.performative)
      && w.envelope.reply_to===v.source.messageId && validPeerReplyParts(w.envelope.payload.parts)
      && !!v.producer.produced === w.envelope.payload.parts.some((p:any)=>p.type!=='text')
      && !w.envelope.extensions?.background && !w.envelope.payload.metadata?.stream_event
      && typeof w.text==='string' && w.text===w.envelope.payload.parts.filter((p:any)=>p.type==='text'&&typeof p.text==='string'&&p.text.trim()).map((p:any)=>p.text).join('\n').trim() && v.text===w.text;
  }
  const src=v.source;
  if(src.kind!=='background'||!keys(src,['kind','jobId','result','outboundWire','resultWire'])||!string(src.jobId)||!object(src.result)||!equal(parseBackgroundFinished(src.result),src.result)
    ||src.result.job_id!==src.jobId||!object(src.outboundWire)||!keys(src.outboundWire,['message_id','session_id','task_id','sender_id','recipient_ids'])
    ||!['message_id','session_id','task_id','sender_id'].every(k=>string(src.outboundWire[k]))||!Array.isArray(src.outboundWire.recipient_ids)||src.outboundWire.recipient_ids.length!==1||!src.outboundWire.recipient_ids.every(string)
    ||!object(src.resultWire)||!keys(src.resultWire,['message_id','idempotency_key'])||!string(src.resultWire.message_id)||!string(src.resultWire.idempotency_key))return false;
  return !src.result.artifacts?.length&&!src.result.log_tail && (src.result.outcome==='completed'&&v.text===src.result.summary
    ||src.result.outcome==='failed'&&typeof src.result.error?.message==='string'&&v.text==='[p3394_gateway_error] '+src.result.error.message);
}
function unsupported(message:string):never {throw new CompletionPolicyError('unsupported',message);}
/** LOCAL immutable transport correlation shared by normal receipt readback
 * and passive recovery. It never reconstructs producer routing/side effects. */
async function readOriginalExternalTerminal(uid:string,owner:ExecutionOwner):Promise<{source:RetainedExternalOutcome['source'];text:string}> {
  const transport=await import('../p3394_bridge/outbound-outbox');
  const {retryOperationId:_retry,...binding}=owner;
  const record=transport.outboxFindHostExecution(binding);
  if(!record||record.status!=='completed'||!equal(record.hostBinding,binding))throw new Error('known original terminal outbox unavailable');
  let source:RetainedExternalOutcome['source'];let text:string;
  if(record.foreground) {
    const wire=record.foreground;
    const actualText=(await import('../p3394_bridge/outbound-hub')).p3394EnvelopeReplyText(wire.envelope);
    if(wire.text!==actualText || !transport.foregroundReplyMatches(wire.envelope,record.envelope,record.peer))throw new Error('original foreground terminal conflict');
    source={kind:'foreground',messageId:record.message_id,wire};text=wire.text;
  }else {
    const jobs=(await import('../p3394_bridge/background-job-store')).loadBackgroundJobs(uid).filter(j=>equal(j.hostBinding,binding));
    if(jobs.length!==1)throw new Error('original terminal job unavailable');const job=jobs[0];
    const expectedWire=(await import('../p3394_bridge/background-job-store')).backgroundOutboundWire(record.envelope);
    if(job.hostBindingError||job.peer!==record.peer||!['finished','delivered'].includes(job.state)||!job.result||!job.resultWire
      ||!equal(job.outboundWire,expectedWire)||job.result.job_id!==job.job_id)throw new Error('original terminal job conflict');
    if(!['completed','failed'].includes(job.result.outcome))unsupported('unknown original background terminal');
    if(job.result.outcome==='completed'&&!job.result.summary || job.result.outcome==='failed'&&!job.result.error?.message)unsupported('missing original background plaintext outcome');
    text=job.result.outcome==='completed'?job.result.summary!:'[p3394_gateway_error] '+job.result.error!.message;
    source={kind:'background',jobId:job.job_id,result:job.result,outboundWire:job.outboundWire,resultWire:job.resultWire};
  }
  return {source:structuredClone(source),text};
}
async function actualExternalOutcome(uid:string,owner:ExecutionOwner,producer:RunExecutionProducer):Promise<RetainedExternalOutcome> {
  const {source,text}=await readOriginalExternalTerminal(uid,owner);
  if(source.kind==='background'&&(source.result.artifacts?.length||source.result.log_tail))unsupported('rich or unknown original background terminal');
  if(owner.parentInvocation.toolName!=='dispatch_to'||producer.outputDelivery!=='process'||producer.fromActorId!==owner.parentInvocation.actorId
    || (await import('./turn-reply-controls')).originalExternalOutputRequiresLiveProcessing(text, owner.actorId))unsupported('missing original rich/routing/handoff producer proof');
  const produced = source.kind === 'foreground' && source.wire.envelope.payload.parts.some(p => p.type !== 'text')
    ? await (await import('../p3394_bridge/peer-outputs')).verifyPeerOutputs(uid, owner.cid,
      source.wire.envelope.payload.parts, captureSessionAccountGuard(uid)) : [];
  const materialized=await (await import('./bus')).materializeOriginalExternalProducer(producer,text,produced);
  if(Object.keys(materialized.raw).some(k=>k!=='content'))unsupported('rich original producer requires live policy proof');
  return {version:1,source:structuredClone(source),text,producer:{version:1,...materialized,...(produced.length ? { produced } : {}),raw:{content:materialized.raw.content}}};
}
export interface PassiveExternalSettlementReceipt {
  status:'settled';owner:ExecutionOwner;settlement:NonNullable<RunExecutionReceipt['settlement']>;
  canonical:CanonicalToolResultReceipt;planHash:string;remainingOriginalBatchCalls:string[];
}

/** Explicit PASSIVE feature entry. No history/boot caller or transport consumer
 * installs it. No tool/SDK/provider/session load, new task/root, wake or ACK.
 * The original session must be genuinely absent, never forcibly evicted here. */
export async function settleRetainedRunExternalExecution(uid:string,cid:string,runId:string,executionId:string):Promise<PassiveExternalSettlementReceipt> {
  const account=captureSessionAccountGuard(uid);const {readRun}=await import('./run_store');
  const initial=await readRun(uid,cid,runId);const first=initial?.execution_ledger?.executions.find(e=>e.owner.executionId===executionId);
  if(!first||first.kind!=='external'||!first.policy)unsupported('missing original policy-backed external admission');
  const owner=structuredClone(first.owner);const descriptor=structuredClone(first.policy.producer);
  const bus=await import('./bus');const {sessionLock}=await import('../../util/locks');const lock=sessionLock(owner.parentInvocation.sessionId);
  if(lock.isLocked())throw new Error('original execution still live');
  return lock.runExclusive(async()=>{
    let routeCurrent:(()=>void)|undefined;
    const inactive=()=>{account();routeCurrent?.();bus.assertOriginalExternalTurnInactive(uid,owner);(assertSessionInitialLoadAvailable)(uid,owner.parentInvocation.sessionId);};
    inactive();routeCurrent=await captureOriginalExternalActorRoute(uid,first);inactive();
    const retained=await actualExternalOutcome(uid,owner,descriptor);inactive();
    let messageId:string|undefined=first.settlement?.messageId || (await (await import('../cogseed_backend/task-store')).readCogSeedTask(uid,owner.observedTaskId))?.groupChatMessageId;
    const authorize=async(lockedRun?:RunRecord)=>{
      inactive();const run=lockedRun||await readRun(uid,cid,runId);
      if(!run)throw new Error('original run unavailable');assertRun(uid,run,owner,true);
      const e=run.execution_ledger?.executions.find(e=>e.owner.executionId===executionId);
      if(!e||e.kind!=='external'||!equal(e.owner,owner)||!equal(e.policy,first.policy))throw new Error('original execution binding conflict');
      if(e.retainedOutcome&&!equal(e.retainedOutcome,retained))throw new Error('original retained producer/outcome conflict');
      const batch=run.execution_ledger?.policyBatches?.find(b=>b.plan.sha256===e.policy!.planHash);
      if(!batch||!equal(batch.inputSnapshot,run.input_snapshot))throw new Error('original policy plan unavailable');
      const canonical=run.execution_ledger!.parentResults.find(r=>callKey(r.invocation)===callKey(invocation(owner.parentInvocation)));
      const originalTransition=batch.chain.find(t=>callKey(t.invocation)===callKey(invocation(owner.parentInvocation)));
      if(canonical && (!originalTransition || !equal(originalTransition.raw,retained.producer.raw) || originalTransition.stage!=='returned'))throw new Error('original canonical producer conflict');
      await assertPolicyParent(uid,run,batch.context,batch.plan,true,batch.dispatchTargets);
      await receiptAccess(uid,run,[owner.actorId]);
      const members=await (await import('./state')).readMembers(uid,cid);
      if(!members.actors.some(a=>a.kind==='agent'&&a.id===owner.actorId)||run.input_snapshot.personal_bot_owner_id&&!members.actors.some(a=>a.kind==='agent'&&a.id===run.input_snapshot.personal_bot_owner_id))throw new Error('original member removed');
      await proof(uid,run,owner,undefined,undefined,'diagnostic');
      const task=await (await import('../cogseed_backend/task-store')).readCogSeedTask(uid,owner.observedTaskId);
      const raw=await readJson<any>((await import('./collaboration')).collaborationPaths(uid,cid).runFile(owner.workflowRunId),{strict:true});
      const step=raw.steps?.find((s:any)=>s.id===owner.workflowStepId);const latest=step?.attempts?.at(-1);
      if(!task||!['running',retained.producer.status].includes(task.status)||!['running',retained.producer.status].includes(latest?.status)
        || !['running',retained.producer.status].includes(step?.status)
        || task.groupChatMessageId && task.groupChatMessageId!==messageId && !e.settlement)throw new Error('original terminal stage conflict');
      if(step.status!=='running' && step.result_summary!==(await import('./collaboration')).nestedStepResultSummary({result:retained.producer.text,error:retained.producer.error}))throw new Error('conflicting old workflow terminal');
      if(task.status!=='running'){
        const rows=await readJsonl<any>(conversationLayout(uid,cid).messageFile,0);const messages=rows.filter(m=>m.id===task.groupChatMessageId);
        if(messages.length!==1||messages[0].deleted_at||messages[0].text!==retained.producer.messageText||messages[0].turn_id!==owner.turnId||messages[0].from!==owner.actorId||messages[0].run_id!==runId)throw new Error('conflicting old task terminal');
      }
      if(!equal(await actualExternalOutcome(uid,owner,descriptor),retained))throw new Error('original terminal proof changed');
      inactive();
    };
    const authorizeWrite=async(run:RunRecord)=>{await authorize(run);return inactive;};
    await authorize();
    // Persist facts separately BEFORE message/workflow/task side effects. The
    // existing Run lock is released before any of those existing choke points.
    await mutate(uid,cid,runId,async run=>{
      await authorize(run);const e=run.execution_ledger!.executions.find(e=>e.owner.executionId===executionId)!;
      if(e.retainedOutcome)return false;e.retainedOutcome=retained;return true;
    },authorizeWrite);

    await (await import('./collaboration')).settleOriginalExternalWorkflow(uid,cid,owner,
      {result:retained.producer.text,...(retained.producer.error?{error:retained.producer.error}:{})},()=>authorize(),async()=>{
        messageId=await bus.persistOriginalExternalTurn(uid,owner,retained.producer,()=>authorize(),first.progress?.text);
        await (await import('../cogseed_backend/group-chat-task-bridge')).finishOriginalGroupChatTask(uid,owner,messageId,retained.producer.status,()=>authorize());
      });
    let result!:PassiveExternalSettlementReceipt;
    await mutate(uid,cid,runId,async run=>{
      await authorize(run);const l=ledger(run);const e=l.executions.find(e=>e.owner.executionId===executionId)!;
      const artifacts=await proof(uid,run,owner,retained.producer.status,messageId);
      if(!equal(artifacts, retained.producer.produced ?? []))unsupported('remote artifacts are not host deliverables');
      const settlement:NonNullable<RunExecutionReceipt['settlement']>={terminal:retained.producer.status==='completed'?'done':'failed',messageId:messageId!,taskStatus:retained.producer.status,workflowStatus:retained.producer.status,artifacts,...(retained.source.kind==='background'?{backgroundJobId:retained.source.jobId}:{})};
      if(e.settlement&&!equal(e.settlement,settlement))throw new Error('original settlement conflict');
      let changed=false;
      if(!e.settlement){
        const actor=run.actors.find(a=>a.agent_id===owner.actorId)!;
        if(!executionOwnerHoldsPendingActor(run,actor,owner))throw new Error('original actor already settled');
        e.settlement=settlement;actor.terminal=settlement.terminal;delete actor.retry_operation_id;delete actor.reason;
        actor.produced={messages:(actor.produced?.messages||0)+1,artifacts:[...new Set([...(actor.produced?.artifacts || []), ...artifacts])]};changed=true;
      }
      const batch=l.policyBatches!.find(b=>b.plan.sha256===e.policy!.planHash)!;const i=invocation(owner.parentInvocation);
      const canonical=l.parentResults.find(r=>callKey(r.invocation)===callKey(i));
      const complete=await completeHistoricalToolResult({plan:batch.plan,captures:batch.captures,chain:batch.chain,invocation:i,
        outcome:{stage:'returned',raw:retained.producer.raw},expected:{scope:batch.plan.scope,planHash:batch.plan.sha256,head:batch.head},existingCanonical:canonical?.result,validateScope:()=>authorize(run)});
      if(complete.status==='diagnostic_unknown')throw new Error('unknown cannot settle original execution');
      const prior=batch.chain.find(t=>callKey(t.invocation)===callKey(i));
      if(prior){if(!equal(prior,complete.transition)||!equal(canonical,complete.receipt))throw new Error('original canonical conflict');}
      else{batch.chain.push(complete.transition);batch.head={order:complete.transition.order,hash:complete.transition.sha256,state:complete.transition.after};l.parentResults.push(complete.receipt);changed=true;}
      result={status:'settled',owner,settlement,canonical:complete.receipt,planHash:batch.plan.sha256,
        remainingOriginalBatchCalls:batch.plan.cluster.calls.filter(c=>!batch.chain.some(t=>t.invocation.toolUseId===c.toolUseId)).map(c=>c.toolUseId)};
      if(!validExecutionLedger(l))throw new Error('original settlement ledger conflict');return changed;
    },authorizeWrite);
    inactive();return structuredClone(result);
  });
}

/** Gateway transport binding is correlation only: resolve its exact admitted
 * LOCAL full owner, including retry identity, before calling strict retention.
 * Never synthesize ownership from the current actor's retry field. */
export async function retainOriginalExternalAcceptanceForBinding(uid:string,value:P3394HostExecutionBinding,text:string,backgroundJobId:string):Promise<boolean> {
  const binding=structuredClone(value),account=captureSessionAccountGuard(uid);account();
  if(!validateHostExecutionBinding(binding)||binding.uid!==uid||!binding.runId)throw new Error('acceptance original binding unavailable');
  const run=await (await import('./run_store')).readRun(uid,binding.cid,binding.runId);account();
  const original=run?.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
  if(!run||!original?.policy||original.kind!=='external'||!boundOwner(binding,original))throw new Error('acceptance original admitted owner unavailable');
  const owner=structuredClone(original.owner);assertRun(uid,run,owner);account();
  const retained=await retainOriginalExternalAcceptance(uid,owner,text,backgroundJobId);account();
  if(!retained)throw new Error('acceptance original policy disappeared');return retained;
}

/** Original live Gateway acceptance facts, retained only for H1-backed calls.
 * Progress is never terminal authority and never completes actor accounting. */
export async function retainOriginalExternalAcceptance(uid:string,binding:ExecutionOwner,text:string,backgroundJobId:string):Promise<boolean> {
  const owner=structuredClone(binding);const progress={version:1 as const,backgroundJobId,text};
  const saved=await mutate(uid,owner.cid,owner.runId,async run=>{
    const e=run.execution_ledger?.executions.find(e=>e.owner.executionId===owner.executionId);
    if(!e?.policy)return false;assertRun(uid,run,owner);await proof(uid,run,owner);
    if(e.kind!=='external'||!equal(e.owner,owner))throw new Error('acceptance original owner conflict');
    const job=(await import('../p3394_bridge/background-job-store')).getBackgroundJob(uid,backgroundJobId);
    const {retryOperationId:_retry,...hostBinding}=owner;
    if(!job||job.hostBindingError||!equal(job.hostBinding,hostBinding)||!job.outboundWire)throw new Error('actual acceptance origin unavailable');
    if(e.progress){if(!equal(e.progress,progress))throw new Error('original acceptance conflict');return false;}
    e.progress=progress;return true;
  },run=>receiptAccess(uid,run,[owner.actorId]));
  return !!saved.execution_ledger?.executions.find(e=>e.owner.executionId===owner.executionId)?.progress;
}

/** Process-local change notification only. A resolved wait confers no receipt,
 * liveness or permission; every consumer repeats durable proof afterwards. */
const originalReceiptSignals = new Map<string,Set<()=>void>>();
const receiptSignalKey=(uid:string,cid:string,runId:string)=>JSON.stringify([uid,cid,runId]);
export function signalOriginalReceipt(uid:string,cid:string,runId:string):void {
  for(const notify of originalReceiptSignals.get(receiptSignalKey(uid,cid,runId))||[])notify();
}
function observeOriginalReceipt(uid:string,cid:string,runId:string) {
  const key=receiptSignalKey(uid,cid,runId);let resolve!:()=>void;
  const changed=new Promise<void>(r=>resolve=r);
  const set=originalReceiptSignals.get(key)||new Set<()=>void>();set.add(resolve);originalReceiptSignals.set(key,set);
  return{changed,close(){set.delete(resolve);if(!set.size)originalReceiptSignals.delete(key);}};
}
function boundOwner(binding:P3394HostExecutionBinding,e:RunExecutionReceipt):boolean {
  const {retryOperationId:_retry,...host}=e.owner;return equal(host,binding);
}

/** Actual declared parent routes must have their original installed policy.
 * This read-only proof is repeated after channel negotiation before wire. */
export async function assertOriginalExternalAdmission(uid:string,binding:P3394HostExecutionBinding):Promise<()=>void> {
  return captureExternalAdmission(uid, binding, 'dispatch');
}

async function captureExternalAdmission(uid:string,binding:P3394HostExecutionBinding,mode:'dispatch'|'pending-background'):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid),inputs=createReadInputProof();account();
  const store=await import('./run_store');account();
  if(!binding.runId)throw new Error('original policy run unavailable');
  const run=await store.readRun(uid,binding.cid,binding.runId);account();
  const e=run?.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
  if(!run||!e?.policy||e.kind!=='external'||!boundOwner(binding,e))throw new Error('original policy-backed admission unavailable');
  const originalFence=await captureOriginalReceiptFence(uid,run,e);account();
  assertRun(uid,run,e.owner);await proof(uid,run,e.owner);account();
  const batch=run.execution_ledger!.policyBatches?.find(b=>b.plan.sha256===e.policy!.planHash);
  if(!batch)throw new Error('original policy unavailable');
  const access=await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,binding.cid,run,[e.owner.actorId]);account();
  await assertPolicyParent(uid,run,batch.context,batch.plan,mode === 'dispatch' ? false : mode,batch.dispatchTargets);account();
  const fence=()=>{
    account();inputs.assertCurrent();access();originalFence();
    // Sibling admissions/completions legitimately mutate the same Run. Check
    // the actual original identity rather than freezing unrelated ledger bytes.
    const current=JSON.parse(fs.readFileSync(store.runFileOf(uid,binding.cid,binding.runId!),'utf8')) as RunRecord;
    const original=current.execution_ledger?.executions.find(x=>x.owner.executionId===binding.executionId);
    if(!validExecutionLedger(current.execution_ledger)||!original||!equal(original.owner,e.owner)||!equal(original.policy,e.policy)
      ||!equal(current.input_snapshot,run.input_snapshot))throw new Error('original admission changed');
    assertRun(uid,current,e.owner);
  };fence();return fence;
}

/** Operation-local original input fence, using only the exact source/owner
 * and own attempt/task. Sibling message/task updates are outside this read set. */
async function captureOriginalReceiptFence(uid:string,run:RunRecord,e:RunExecutionReceipt):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid),owner=e.owner;
  const [{cogseedTaskFile},{collaborationPaths},store]=await Promise.all([import('../cogseed_backend/paths'),import('./collaboration'),import('./run_store')]);account();
  const file=conversationLayout(uid,owner.cid).messageFile;
  const currentSource=()=>{
    const rows=fs.readFileSync(file,'utf8').split('\n').filter(l=>l.trim()).map(l=>JSON.parse(l));
    const sources=rows.filter(m=>m.id===owner.parentInvocation.sourceMessageId);
    if(sources.length!==1||sources[0].deleted_at||sources[0].run_id!==owner.runId)throw new Error('original parent source unavailable');
    const index=rows.findIndex(m=>m.id===owner.parentInvocation.sourceMessageId);
    const result=e.settlement ? rows.filter(m=>m.id===e.settlement!.messageId) : undefined;
    if(result && (result.length!==1 || result[0].deleted_at))throw new Error('original own result unavailable');
    return {source:sources[0],result,laterUsers:rows.slice(index+1).filter(m=>m.from==='user'&&!m.deleted_at)};
  };
  const workflow=collaborationPaths(uid,owner.cid),read=()=>({source:currentSource(),
    task:JSON.parse(fs.readFileSync(cogseedTaskFile(uid,owner.observedTaskId),'utf8')),
    step:JSON.parse(fs.readFileSync(workflow.runFile(owner.workflowRunId),'utf8')).steps.filter((s:any)=>s.id===owner.workflowStepId),
    active:JSON.parse(fs.readFileSync(workflow.activeFile,'utf8'))});
  const completion=(r:RunRecord)=>e.settlement && e.policy ? {
    transition:r.execution_ledger?.policyBatches?.find(b=>b.plan.sha256===e.policy!.planHash)?.chain.filter(t=>callKey(t.invocation)===callKey(invocation(owner.parentInvocation))),
    canonical:r.execution_ledger?.parentResults.filter(p=>callKey(p.invocation)===callKey(invocation(owner.parentInvocation))),
  } : undefined;
  const before=read(),originalCompletion=completion(run);
  return()=>{
    account();if(!equal(before,read()))throw new Error('original own receipt inputs changed');
    const current=JSON.parse(fs.readFileSync(store.runFileOf(uid,owner.cid,owner.runId),'utf8')) as RunRecord;
    const original=current.execution_ledger?.executions.find(x=>x.owner.executionId===owner.executionId);
    if(!validExecutionLedger(current.execution_ledger)||!original||!equal(original.owner,e.owner)||!equal(original.policy,e.policy)
      ||!equal(original.settlement,e.settlement)||!equal(current.input_snapshot,run.input_snapshot)
      ||!equal(completion(current),originalCompletion))throw new Error('original own receipt changed');
    assertRun(uid,current,owner,true);
  };
}

/** Readback of this call's normal original execution + exact P canonical.
 * Unfinished siblings remain a durable, non-runnable original batch obligation.
 * No session construction, healing, rerun or coordinator admission occurs here. */
export async function readOriginalExternalDelivery(uid:string,binding:P3394HostExecutionBinding):Promise<PassiveExternalSettlementReceipt> {
  const account=captureSessionAccountGuard(uid);account();
  let receipt!:PassiveExternalSettlementReceipt;
  if(!binding.runId)throw new Error('original delivery run unavailable');
  const store=await import('./run_store');account();
  const authorize=async(run:RunRecord)=>{
    const e=run.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
    if(!e?.policy||e.kind!=='external'||!boundOwner(binding,e)||!e.settlement)throw new Error('original delivery receipt unavailable');
    assertRun(uid,run,e.owner,true);
    const batch=run.execution_ledger!.policyBatches?.find(b=>b.plan.sha256===e.policy!.planHash);
    if(!batch||!validPolicyBatch(batch)||batch.captures.length!==batch.plan.cluster.calls.length||!equal(batch.inputSnapshot,run.input_snapshot))throw new Error('original remaining batch obligation unavailable');
    const i=invocation(e.owner.parentInvocation),t=batch.chain.find(t=>callKey(t.invocation)===callKey(i));
    const canonical=run.execution_ledger!.parentResults.find(r=>callKey(r.invocation)===callKey(i));
    // Observe raw original declaration/context and own committed result BEFORE
    // async business readers. Do not freeze unrelated sibling results, a later
    // SDK assistant, or the active-to-completed context transition. P may have
    // committed just before its normal SDK append: a missing result may advance
    // to its exact canonical, but an observed committed result cannot disappear.
    const sdkEvidence=()=>{
      account();
      // A sibling may commit while own permission proof awaits. Validate its
      // SDK result against the CURRENT durable same-plan chain, preserving the
      // exact captured plan/captures and original chain/head prefix. This only
      // observes existing P evidence; own business/access proof remains below.
      const current=JSON.parse(fs.readFileSync(store.runFileOf(uid,binding.cid,binding.runId!),'utf8')) as RunRecord;
      const currentBatch=current.execution_ledger?.policyBatches?.find(b=>b.plan.sha256===batch.plan.sha256);
      if(!validExecutionLedger(current.execution_ledger)||!currentBatch
        ||!equal(current.input_snapshot,run.input_snapshot)||!equal(currentBatch.inputSnapshot,batch.inputSnapshot)
        ||!equal(currentBatch.plan,batch.plan)||!equal(currentBatch.context,batch.context)
        ||!equal(currentBatch.dispatchTargets,batch.dispatchTargets)||!equal(currentBatch.captures,batch.captures)
        ||currentBatch.chain.length<batch.chain.length||!equal(currentBatch.chain.slice(0,batch.chain.length),batch.chain)
        ||(batch.head.order===0 ? currentBatch.plan.sha256!==batch.head.hash : currentBatch.chain[batch.head.order-1]?.sha256!==batch.head.hash))throw new Error('original per-call policy prefix changed');
      assertRun(uid,current,e.owner,true);
      const frontier=readStoredSessionFrontier(uid,batch.context.sessionId);
      const original=frontier.assistants.find(a=>a.messageIndex===batch.plan.cluster.messageIndex);
      const own=original?.calls.find(c=>c.toolUseId===i.toolUseId&&c.toolName===i.toolName);
      if(!original||original.sha256!==batch.plan.cluster.sha256||original.turnId!==batch.plan.cluster.turnId||!own
        ||frontier.activeTurnId!==original.turnId&&!frontier.completedTurnIds.includes(original.turnId)
        ||original.calls.some(c=>c.result&&!equal(c.result,currentBatch.chain.find(t=>t.invocation.toolUseId===c.toolUseId)?.canonical))
        ||frontier.latestAssistantIndex>original.messageIndex&&original.calls.some(c=>!c.result))throw new Error('original per-call SDK commitment conflict');
      return own.result;
    };
    const committed=sdkEvidence();
    const sdkFence=()=>{const current=sdkEvidence();if(committed&&!equal(committed,current))throw new Error('original own SDK result changed');};
    const stable=await captureOriginalReceiptFence(uid,run,e);
    await assertPolicyParent(uid,run,batch.context,batch.plan,true,batch.dispatchTargets);
    await proof(uid,run,e.owner,e.settlement.taskStatus,e.settlement.messageId);
    const outcome=await readOriginalExternalTerminal(uid,e.owner);
    if(!t||t.stage!=='returned'||!known(t.canonical)||!canonical||!equal(t.canonical,canonical.result)
      ||outcome.source.kind!=='background'||outcome.source.jobId!==e.settlement.backgroundJobId
      ||outcome.source.result.outcome!==e.settlement.taskStatus
      ||e.progress?.backgroundJobId!==outcome.source.jobId
      ||e.retainedOutcome&&(!equal(e.retainedOutcome.source,outcome.source)||!equal(t.raw,e.retainedOutcome.producer.raw)))throw new Error('original own canonical proof unavailable');
    sdkFence();
    receipt={status:'settled',owner:structuredClone(e.owner),settlement:structuredClone(e.settlement),canonical:structuredClone(canonical),planHash:batch.plan.sha256,
      remainingOriginalBatchCalls:batch.plan.cluster.calls.filter(c=>!batch.chain.some(t=>t.invocation.toolUseId===c.toolUseId)).map(c=>c.toolUseId)};
    const access=await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,binding.cid,run,[e.owner.actorId]);
    stable();access();sdkFence();return ()=>{stable();access();sdkFence();};
  };
  // This is a read-only receipt, not a Run mutation. Parent summary publication
  // may legitimately hold the Run lock while awaiting an unrelated message
  // write. Observe durable inputs and run the exact own-evidence sync fence
  // after the last await instead of blocking ACK behind that writer.
  const run=await store.readRun(uid,binding.cid,binding.runId);account();
  if(!run)throw new Error('original delivery run unavailable');
  const fence=await authorize(run);account();fence();
  return receipt;
}

/** Installed HOST consumer path. Wait only for this original call, never for
 * sibling readiness/model synthesis. Passive H2 is reserved for real retirement. */
export async function consumeOriginalExternalDelivery(uid:string,binding:P3394HostExecutionBinding):Promise<PassiveExternalSettlementReceipt> {
  const account=captureSessionAccountGuard(uid);account();
  if(!binding.runId)throw new Error('original delivery run unavailable');
  for(;;) {
    const observation=observeOriginalReceipt(uid,binding.cid,binding.runId);
    try {
      const run=await (await import('./run_store')).readRun(uid,binding.cid,binding.runId);account();
      const e=run?.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
      if(!run||!e?.policy||!boundOwner(binding,e))throw new Error('original owned delivery unavailable');
      assertRun(uid,run,e.owner,true);
      await proof(uid,run,e.owner,undefined,undefined,'diagnostic');account();
      await readOriginalExternalTerminal(uid,e.owner);account();
      const canonical=run.execution_ledger!.parentResults.some(r=>callKey(r.invocation)===callKey(invocation(e.owner.parentInvocation)));
      if(e.settlement && canonical){const result=await readOriginalExternalDelivery(uid,binding);account();return result;}
      const bus=await import('./bus');account();
      if(bus.isOriginalExternalTurnLive(uid,e.owner)) {await observation.changed;account();continue;}
      // H2 independently rejects any active/cached/loading writer. No eviction.
      const result=await settleRetainedRunExternalExecution(uid,binding.cid,binding.runId,binding.executionId);account();
      await readOriginalExternalDelivery(uid,binding);account();return result;
    } finally {observation.close();}
  }
}

/** Read-only C ownership proof. This grants callback refresh only, never
 * settlement, a session load or FIFO admission. Reuse the installed B2 live
 * admission / original durable-delivery proof; do not reconstruct producers. */
export async function captureOriginalExternalRecoveryOwnership(uid:string,binding:P3394HostExecutionBinding):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);account();
  const {readRun}=await import('./run_store');account();
  const run=binding.runId ? await readRun(uid,binding.cid,binding.runId) : null;account();
  const e=run?.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
  if(!run||!validExecutionLedger(run.execution_ledger)||!e?.policy||e.kind!=='external'||!boundOwner(binding,e))throw new Error('original recovery owner unavailable');
  const required=[...new Set([e.owner.actorId,...(run.input_snapshot.personal_bot_owner_id?[run.input_snapshot.personal_bot_owner_id]:[])])];
  const memberFile=conversationLayout(uid,binding.cid).membersFile;
  const membership=()=>{
    const value=JSON.parse(fs.readFileSync(memberFile,'utf8'));
    if(!Array.isArray(value?.actors))throw new Error('original recovery members invalid');
    const selected=value.actors.filter((a:any)=>a.kind==='agent'&&required.includes(a.id)).map((a:any)=>a.id).sort();
    if(selected.length!==required.length||new Set(selected).size!==required.length)throw new Error('original recovery member removed');
    return JSON.stringify([fs.realpathSync(memberFile),selected]);
  };
  const expectedMembers=membership();
  const members=await(await import('./state')).readMembers(uid,binding.cid);account();
  if(required.some(id=>!members.actors.some(a=>a.kind==='agent'&&a.id===id)))throw new Error('original recovery member removed');
  const membersCurrent=()=>{if(membership()!==expectedMembers)throw new Error('original recovery membership changed');};
  const agentCurrent=await captureOriginalExternalActorRoute(uid,e);account();
  const foreground=e.retainedOutcome?.source.kind==='foreground';
  if(!e.settlement) {
    const admission=await captureExternalAdmission(uid,binding,'pending-background');account();
    const fence=()=>{account();membersCurrent();agentCurrent();admission();};fence();return fence;
  }
  const fence=await captureOriginalReceiptFence(uid,run,e);account();
  if(foreground)await readRetainedForegroundCanonical(uid,run,e);
  else await readOriginalExternalDelivery(uid,binding);
  account();fence();
  // Receipt validation checks access at its own return. Callback bootstrap may
  // await other candidates afterwards: retain fresh semantic access through
  // that final boundary, rather than treating an earlier receipt as authority.
  const access=await(await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,binding.cid,run,[e.owner.actorId]);account();
  const current=()=>{account();membersCurrent();agentCurrent();fence();access();};current();return current;
}

/** Current dispatch/runtime route to the exact LOCAL original. Shared by C
 * pending/canonical ownership, precanonical stage proof and H2 writes. No
 * canonical reader is called here: a missing P result must not create a cycle.
 * Owning Agent semantics grant authority; its read set and account/origin
 * fences retain those verified inputs through the actual write/readback. */
async function captureOriginalExternalActorRoute(uid:string,e:RunExecutionReceipt):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);account();
  const {retryOperationId:_retry,...binding}=e.owner;
  if(e.kind!=='external'||!e.policy||e.owner.uid!==uid||!validateHostExecutionBinding(binding))throw new Error('original recovery owner unavailable');
  const agentInputs=createReadInputProof(),agents=await import('../agents');account();
  const actor=await agents.getAgentForChatDispatch(uid,e.owner.actorId,agentInputs);account();
  if(!actor||!agents.isAgentChatDispatchable(actor)||actor.runtime?.kind!=='p3394-gateway')throw new Error('original recovery agent unavailable');
  const {p3394ExternalGatewayIdFor}=await import('../p3394_bridge/external-gateways'),{outboxFindBackgroundOrigin,outboxFindHostExecution}=await import('../p3394_bridge/outbound-outbox'),{loadBackgroundJobs}=await import('../p3394_bridge/background-job-store');account();
  // The same owning narrow reader used by callback validation isolates other
  // accounts' parseable invalid rows. Only a trusted per-UID bound job supplies
  // the original message id; no whole-outbox validation/adoption or tuple parser.
  const foreground=e.retainedOutcome?.source.kind==='foreground'?e.retainedOutcome.source:undefined;
  const ownedJobs=foreground?[]:loadBackgroundJobs(uid).filter(job=>equal(job.hostBinding,binding));
  const job=ownedJobs.length===1?ownedJobs[0]:undefined;
  // The first H2 completion has not retained an outcome yet. A real LOCAL
  // completed foreground can prove its origin without a background job. Keep
  // existing bound jobs on the narrow reader: unrelated invalid outbox rows
  // must not introduce a whole-ledger dependency into pending C recovery.
  const readForeground=!!foreground||e.retainedOutcome===undefined&&ownedJobs.length===0;
  if(!readForeground&&(!job||job.hostBindingError||!job.outboundWire))throw new Error('original recovery origin unavailable');
  const readOrigin=()=>readForeground?outboxFindHostExecution(binding)
    :outboxFindBackgroundOrigin({session_id:job!.session_id,task_id:job!.task_id} as import('../p3394_bridge/envelope').P3394Envelope,job!.outboundWire!.message_id);
  const original=readOrigin();
  // Absence of a job is never terminal proof. Declared retained foreground
  // source must still match the exact current LOCAL terminal; a conflict does
  // not fall back to background/legacy or generate a replacement source.
  if(readForeground&&(!original?.foreground||original.status!=='completed'
    ||foreground&&(original.message_id!==foreground.messageId||!equal(original.foreground,foreground.wire))))throw new Error('original foreground recovery origin unavailable');
  const peer=p3394ExternalGatewayIdFor(actor.runtime.cli)??String(actor.runtime.cli||'').trim();
  if(!original||!equal(original.hostBinding,binding)||!peer||original.peer!==peer)throw new Error('original recovery runtime changed');
  const agentCurrent=()=>{
    account();agentInputs.assertCurrent();
    if(!equal(readOrigin(),original))throw new Error('original recovery wire changed');
  };agentCurrent();return agentCurrent;
}

/** Existing narrow H2 producer/canonical proof for a real no-job foreground
 * stage. Read-only: an original transition MUST already exist before generic
 * historical verification, so no completion/spill/producer is synthesized.
 * This does not extend the H3 live/rich background delivery reader. */
async function readRetainedForegroundCanonical(uid:string,run:RunRecord,e:RunExecutionReceipt):Promise<void> {
  const account=captureSessionAccountGuard(uid),owner=e.owner;
  if(e.kind!=='external'||!e.policy||!e.settlement||e.retainedOutcome?.source.kind!=='foreground'
    ||e.settlement.backgroundJobId!==undefined||e.progress!==undefined)throw new Error('original foreground canonical unavailable');
  const batch=originalPolicyBatch(run,owner.parentInvocation),i=invocation(owner.parentInvocation);
  const transition=batch?.chain.find(t=>callKey(t.invocation)===callKey(i));
  const canonical=run.execution_ledger!.parentResults.find(r=>callKey(r.invocation)===callKey(i));
  if(!batch||!transition||transition.stage!=='returned'||!known(transition.canonical)||!canonical
    ||!equal(transition.canonical,canonical.result))throw new Error('original foreground canonical missing or conflicting');
  const stable=await captureOriginalReceiptFence(uid,run,e);account();
  await assertPolicyParent(uid,run,batch.context,batch.plan,true,batch.dispatchTargets);account();
  await proof(uid,run,owner,e.settlement.taskStatus,e.settlement.messageId);account();
  const retained=await actualExternalOutcome(uid,owner,e.policy.producer);account();
  if(!equal(retained,e.retainedOutcome)||!equal(transition.raw,retained.producer.raw)
    ||e.settlement.taskStatus!==retained.producer.status||!equal(e.settlement.artifacts,retained.producer.produced ?? []))throw new Error('original foreground producer conflict');
  const verified=await completeHistoricalToolResult({plan:batch.plan,captures:batch.captures,chain:batch.chain,invocation:i,
    outcome:{stage:'returned',raw:retained.producer.raw},expected:{scope:batch.plan.scope,planHash:batch.plan.sha256,head:batch.head},
    existingCanonical:canonical.result,validateScope:async()=>{account();stable();}});
  if(verified.status!=='already_canonical'||!equal(verified.receipt,canonical))throw new Error('original foreground policy conflict');
  const access=await(await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,run.cid,run,[owner.actorId]);
  account();stable();access();
}

/** Exact already-owed original claim, read-only. No preparation, session
 * construction/healing or queue admission is allowed from history/boot probes. */
export async function captureOwedRunContinuationProtection(uid:string,cid:string,runId:string,claimId:string):Promise<{taskIds:string[];actorIds:string[];isCurrent:()=>void}> {
  const account=captureSessionAccountGuard(uid);account();
  const run=await(await import('./run_store')).readRun(uid,cid,runId);account();
  const claim=run?.execution_ledger?.continuations.find(c=>c.id===claimId);
  if(!run||run.status!=='running'||run.interruption_reason||!validExecutionLedger(run.execution_ledger)
    ||!claim?.policy||claim.state!=='owed'||!equal(claim.inputSnapshot,run.input_snapshot))throw new Error('original owed protection unavailable');
  const batch=originalPolicyBatch(run,claim.parent);if(!batch)throw new Error('original owed plan unavailable');
  const p=await policyClaimProof(uid,run,batch);account();
  if(p.consumed||!equal(p.policy,claim.policy)||!equal(p.owned.map(e=>e.owner),claim.owners)
    ||!equal(claim.audience,[batch.context.actorId]))throw new Error('original owed frontier unavailable');
  const fence=await captureRunContinuationAdmission(uid,cid,runId,claim,p.retained);account();fence();
  return {taskIds:[claim.parent.rootTaskId,claim.parent.observedTaskId],
    actorIds:run.actors.filter(a=>a.agent_id===claim.parent.actorId&&a.terminal==='pending'&&a.dispatched.at(-1)===claim.parent.uiTurnId).map(a=>a.agent_id),
    isCurrent:()=>{account();fence();}};
}

/** User Stop may cancel an unconfirmed original, but never dispatch/resume it.
 * Prove original tasks/latest attempt/source and current private scope without
 * treating an existing unknown diagnostic as execution/retry authority. */
export async function captureOriginalExternalCancellationOwnership(uid:string,binding:P3394HostExecutionBinding):Promise<()=>void> {
  const account=captureSessionAccountGuard(uid);account();const inputs=createReadInputProof();
  const {readRun}=await import('./run_store');account();const run=binding.runId?await readRun(uid,binding.cid,binding.runId):null;account();
  const e=run?.execution_ledger?.executions.find(e=>e.owner.executionId===binding.executionId);
  if(!run||!e?.policy||e.kind!=='external'||!boundOwner(binding,e)||!validExecutionLedger(run.execution_ledger)
    ||run.status==='stopped'||run.interruption_reason)throw new Error('original cancellation owner unavailable');
  const actor=run.actors.find(a=>a.agent_id===e.owner.actorId);
  if(!actor||actor.dispatched.at(-1)!==e.owner.turnId||actor.retry_operation_id!==e.owner.retryOperationId
    ||['stopped','removed','done'].includes(actor.terminal))throw new Error('original cancellation superseded');
  const {cogseedTaskFile}=await import('../cogseed_backend/paths'),{collaborationPaths}=await import('./collaboration');account();
  for(const id of [e.owner.rootTaskId,e.owner.observedTaskId,e.owner.parentInvocation.observedTaskId])inputs.file(cogseedTaskFile(uid,id));
  inputs.file(collaborationPaths(uid,binding.cid).runFile(e.owner.workflowRunId));
  inputs.file(conversationLayout(uid,binding.cid).messageFile);inputs.file(conversationLayout(uid,binding.cid).membersFile);
  await proof(uid,run,e.owner,undefined,undefined,'diagnostic');account();
  const members=await(await import('./state')).readMembers(uid,binding.cid);account();
  if(!members.actors.some(a=>a.kind==='agent'&&a.id===e.owner.actorId))throw new Error('original cancellation member unavailable');
  const access=await(await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,binding.cid,run,[e.owner.actorId]);account();
  const fence=()=>{account();inputs.assertCurrent();access();};fence();return fence;
}

/** A known original may have persisted its real message/task/workflow before
 * the atomic canonical receipt. Protect that exact staged H2 obligation only;
 * producer reconstruction remains the unchanged narrow passive H2 contract. */
export async function captureOriginalStagedExternalProtection(uid:string,cid:string,runId:string,executionId:string):Promise<{taskIds:string[];actorIds:string[];isCurrent:()=>void}> {
  const account=captureSessionAccountGuard(uid);account();
  const run=await(await import('./run_store')).readRun(uid,cid,runId);account();
  const e=run?.execution_ledger?.executions.find(e=>e.owner.executionId===executionId);
  if(!run||run.status!=='running'||!validExecutionLedger(run.execution_ledger)||!e?.policy||e.kind!=='external')throw new Error('original staged obligation unavailable');
  // The personal BOT is both the parent and a Run actor. Protect only the
  // pending turn that owns this invocation while its task is protected.
  const parentCall=e.owner.parentInvocation;
  const parentActors=run.actors.filter(a=>run.input_snapshot.personal_bot_root
    && a.agent_id===run.input_snapshot.personal_bot_owner_id && a.agent_id===parentCall.actorId
    && a.terminal==='pending' && a.dispatched.at(-1)===parentCall.uiTurnId).map(a=>a.agent_id);
  // Foreground settlement precedes P completion. A settlement alone must
  // remain eligible for the original strict staged proof. Declared own
  // canonical evidence selects strict canonical validation, never a downgrade
  // on a conflicting receipt/chain (the ledger decoder also rejects bad P).
  const hasOwnCanonical=run.execution_ledger!.parentResults.some(r=>callKey(r.invocation)===callKey(invocation(e.owner.parentInvocation)));
  if(e.settlement&&hasOwnCanonical) {
    // An actual own canonical can be durable before the installed consumer
    // creates its owed claim. This is still the exact original parent task's
    // obligation, including a partially committed batch. Protect parent tasks
    // only; never revive a done child or manufacture a claim/final receipt.
    const {retryOperationId:_retry,...binding}=e.owner;
    const owner=await captureOriginalExternalRecoveryOwnership(uid,binding);account();
    const batch=originalPolicyBatch(run,e.owner.parentInvocation);
    if(!batch)throw new Error('original canonical parent plan unavailable');
    const evidence=await exactPolicyFrontier(uid,run,batch);account();
    if(evidence.later||evidence.frontier.activeTurnId!==batch.plan.cluster.turnId)throw new Error('original parent already advanced');
    const {cogseedTaskFile}=await import('../cogseed_backend/paths'),{readCogSeedTask}=await import('../cogseed_backend/task-store'),store=await import('./run_store');account();
    const inputs=createReadInputProof();for(const id of [e.owner.rootTaskId,e.owner.parentInvocation.observedTaskId])inputs.file(cogseedTaskFile(uid,id));
    const [root,parent]=await Promise.all([readCogSeedTask(uid,e.owner.rootTaskId),readCogSeedTask(uid,e.owner.parentInvocation.observedTaskId)]);account();
    if(root?.status!=='running'||parent?.status!=='running')throw new Error('original canonical parent task no longer pending');
    const current=()=>{
      account();owner();inputs.assertCurrent();
      const latest=readStoredSessionFrontier(uid,batch.context.sessionId),original=latest.assistants.find(a=>a.messageIndex===batch.plan.cluster.messageIndex);
      if(latest.activeTurnId!==batch.plan.cluster.turnId||latest.latestAssistantIndex!==batch.plan.cluster.messageIndex
        ||original?.sha256!==batch.plan.cluster.sha256||original.turnId!==batch.plan.cluster.turnId)throw new Error('original canonical parent frontier advanced');
      const saved=JSON.parse(fs.readFileSync(store.runFileOf(uid,cid,runId),'utf8')) as RunRecord;
      if(saved.execution_ledger?.continuations.some(c=>c.policy?.planHash===batch.plan.sha256&&c.state!=='owed'))throw new Error('original parent obligation retired');
    };current();return{taskIds:[e.owner.rootTaskId,e.owner.parentInvocation.observedTaskId],actorIds:parentActors,isCurrent:current};
  }
  if(!e.retainedOutcome||!e.policy.producer
    ||run.execution_ledger!.parentResults.some(r=>callKey(r.invocation)===callKey(invocation(e.owner.parentInvocation))))throw new Error('original staged obligation unavailable');
  assertRun(uid,run,e.owner,true);
  const routeCurrent=await captureOriginalExternalActorRoute(uid,e);account();
  const fence=await captureOriginalReceiptFence(uid,run,e);account();
  const batch=run.execution_ledger!.policyBatches?.find(b=>b.plan.sha256===e.policy!.planHash);if(!batch)throw new Error('original staged plan unavailable');
  await assertPolicyParent(uid,run,batch.context,batch.plan,true,batch.dispatchTargets);
  await proof(uid,run,e.owner,undefined,undefined,'diagnostic');account();
  if(!equal(await actualExternalOutcome(uid,e.owner,e.policy.producer),e.retainedOutcome))throw new Error('original staged producer changed');account();
  const tasks=await import('../cogseed_backend/task-store');account();
  const [root,parent,task]=await Promise.all([tasks.readCogSeedTask(uid,e.owner.rootTaskId),tasks.readCogSeedTask(uid,e.owner.parentInvocation.observedTaskId),tasks.readCogSeedTask(uid,e.owner.observedTaskId)]);account();
  if(!root||!parent||!task||['cancelled','failed'].includes(root.status)||['cancelled','failed'].includes(parent.status)
    ||!['running',e.retainedOutcome.producer.status].includes(task.status))throw new Error('original staged task stopped');
  const messages=await readJsonl<any>(conversationLayout(uid,cid).messageFile,0);account();
  if(task.status!=='running') {
    const result=messages.filter(m=>m.id===task.groupChatMessageId);
    if(result.length!==1||result[0].deleted_at||result[0].from!==e.owner.actorId||result[0].turn_id!==e.owner.turnId
      ||result[0].run_id!==runId||result[0].text!==e.retainedOutcome.producer.messageText)throw new Error('original staged message unavailable');
  }
  const inputs=createReadInputProof();inputs.file(conversationLayout(uid,cid).membersFile);
  const members=await(await import('./state')).readMembers(uid,cid);account();
  if(!members.actors.some(a=>a.kind==='agent'&&a.id===e.owner.actorId))throw new Error('original staged member removed');
  const access=await(await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(uid,cid,run,[e.owner.actorId]);account();routeCurrent();fence();access();
  return{taskIds:[e.owner.rootTaskId,e.owner.parentInvocation.observedTaskId,e.owner.observedTaskId],
    actorIds:parentActors.concat(run.actors.filter(a=>a.agent_id===e.owner.actorId&&a.terminal==='pending').map(a=>a.agent_id)),
    isCurrent:()=>{account();routeCurrent();inputs.assertCurrent();access();fence();}};
}
