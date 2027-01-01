import type { RunExecutionConfig } from './run_store';
import type { EnqueueParams } from './bus';
import type { GroupChatTaskBridge, GroupChatFormTaskOwner } from '../cogseed_backend/group-chat-task-bridge';
import type { Actor } from './state';
import {
  COMMANDER_ID,
  USER_ID,
  RESERVED_IDS,
  ensureAgentMember,
  readMembers,
  seedReservedActors,
  readState,
  takeOrchestrationLedgerForForm,
} from './state';
import type { StateFile } from './state';
import type { CidState, QueueItem, WorkerState, TurnExecutionConfig } from './bus-runtime-types';
import { isVisibleTo, projectMessageForActorSlice, type GroupMessage } from './visibility';
import { appendJsonlByIdIdempotent, findJsonlRecord, readJsonl, safeId } from '../../storage';
import { fileEditLock, sessionLock } from '../../util/locks';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { conversationLayout } from '../../util/project-layout';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { withAssistantLifecycleAdmission } from '../assistant_lifecycle/admission';
import { isAgentEnabled } from '../component_enabled';
import * as agentsFeat from '../agents';
import { startNativeFollowup } from './bus-enqueue-followup';
import {
  resolveExternalRecipientScope,
  resolveSliceOnlyExternalScope,
  projectMessageForRecipientBoundary,
} from './bus-enqueue-scope';
import { releasePendingEnqueue } from './bus-enqueue-admission';
import { composeLlmTurnPayload } from './turn-model-context';
import { frozenPersonalRequest, resolveSourceExecConfig } from './bus-enqueue-delivery';
import { decodeSubmission } from './router';
import { MEMBER_SCOPE_TEMPLATE } from './member_scope';
import {
  type RecoverPersistedUserDispatchInput,
  type PersistedUserDispatchRecoveryDisposition,
  type RecoverPersistedUserDispatchResult,
  stableRecoveredTaskRunId,
  recoverPersistedDispatchReuseTurnIds,
  recoverPersistedDispatchKstarProvenance,
  readRecoverySource,
} from './dispatch-recovery';
import { _clipForOrchestration } from './handoff-finalization';

export interface BusRecoveryRuntime {
  enqueue(params: EnqueueParams): Promise<GroupMessage>;
  ensureRuntime(state: CidState): WorkerState;
  getOrInitCid(uid: string, cid: string): CidState;
  observedTaskBridge(): GroupChatTaskBridge;
  syncStateStatus(state: CidState): Promise<void>;
  trackBackgroundWrite(state: CidState, work: Promise<void>, label: string): void;
  continuationAdmissions: WeakMap<EnqueueParams, {
    claim: import('./execution-receipts').RunContinuationClaim;
    retainedToolResults: readonly import('#core-agent').RetainedToolResult[];
    validateAdmission?: () => Promise<() => void>;
  }>;
  nativeFormResumeAdmissions: WeakMap<EnqueueParams, () => Promise<() => void>>;
}

const RUNTIME_KEY = '__runtime__';

/** Existing FIFO support refuses other current coordinator writers/queued user
 * turns. No eviction, force-idle or wait under a run lock. */
function assertPolicyContinuationIdle(runtime: BusRecoveryRuntime, uid:string,cid:string,claim:import('./execution-receipts').RunContinuationClaim):void {
  const state=runtime.getOrInitCid(uid,cid);
  if(state.terminating || state.pendingEnqueues>1 || sessionLock(claim.parent.sessionId).isLocked()
    || [...state.workers.values()].some(w=>w.running||w.queue.some(q=>q.turnId!==claim.dispatchTurnId)))throw new Error('original policy session writer/queue still live');
}

/** Explicit support API for B/C. No boot/history hook calls this. It repairs
 * only one already-owed original continuation through the existing FIFO. */
export async function recoverOwedRunContinuation(uid: string, cid: string, runId: string, claimId: string, runtime: BusRecoveryRuntime): Promise<'admitted'|'active'|'settled'|'consumed'> {
  const sessions = await import('../../model/core-agent/session-store');
  const accountGuard = sessions.captureSessionAccountGuard(uid);
  if (!safeId(claimId)) throw new Error('invalid continuation claim id');
  const lock = fileEditLock(path.join(conversationLayout(uid,cid).groupDir,`claim-${claimId}`));
  return lock.runExclusive(async () => {
    accountGuard();
    const { readRun } = await import('./run_store');
    const run = await readRun(uid,cid,runId);
    const existing = run?.execution_ledger?.continuations.find(c => c.id === claimId);
    if (!existing || !safeId(claimId)) throw new Error('owed continuation claim unavailable');
    const { prepareRunContinuation,settleRunContinuation } = await import('./execution-receipts');
    if (existing.state === 'settled') {
      if (!existing.receipt) throw new Error('continuation receipt unavailable');
      await settleRunContinuation(uid,cid,runId,claimId,existing.receipt.taskId,existing.receipt.messageId); return 'settled';
    }
    if(existing.state==='consumed'){
      const verified=await prepareRunContinuation(uid,cid,runId,existing.parent);
      if(verified.claim.id!==claimId||verified.claim.state!=='consumed')throw new Error('consumed continuation changed');return 'consumed';
    }
    if(existing.policy){
      const original=await (await import('../cogseed_backend/task-store')).readCogSeedTask(uid,existing.parent.observedTaskId);
      if(original?.status==='completed'){await settleRunContinuation(uid,cid,runId,claimId,original.taskId,original.groupChatMessageId);return 'settled';}
    }
    const { readCogSeedTaskByRequestId } = await import('../cogseed_backend/task-store');
    const priorTurn = await readCogSeedTaskByRequestId(uid,`req-groupchat-turn-${existing.dispatchTurnId}`);
    if (priorTurn?.status === 'completed') {
      await settleRunContinuation(uid,cid,runId,claimId,priorTurn.taskId,priorTurn.groupChatMessageId); return 'settled';
    }
    const prepared = await prepareRunContinuation(uid,cid,runId,existing.parent);
    if (prepared.claim.id !== claimId) throw new Error('continuation identity changed');
    if (prepared.claim.state === 'settled') return 'settled';
    if (prepared.claim.state === 'consumed') return 'consumed';
    const state = runtime.getOrInitCid(uid,cid);
    const active = [...state.workers.values()].some(w => w.currentTurnId === existing.dispatchTurnId
      || w.queue.some(q => q.turnId === existing.dispatchTurnId));
    if (active) return 'active';
    if (state.terminating || [...state.workers.values()].some(w => w.running && w.currentTurnId === existing.parent.uiTurnId)
      || [...state.nestedWorkers.values()].some(n => n.runId === runId)
      || (await import('../../model/core-agent/client')).hasActiveSession(existing.parent.sessionId)) throw new Error('original execution still live');
    if (priorTurn && priorTurn.status !== 'running') throw new Error('continuation outcome not automatically resumable');
    if(existing.policy)assertPolicyContinuationIdle(runtime,uid,cid,existing);
    sessions.assertSessionInitialLoadAvailable(uid,existing.parent.sessionId);
    const snap = prepared.claim.inputSnapshot;
    const params:EnqueueParams = { uid,cid,fromActorId:existing.parent.actorId,internalControl:true,
      text:'Continue the original task using its retained tool results.',forceTo:prepared.claim.audience.slice(),
      messageId:existing.messageId,dispatchTurnId:existing.dispatchTurnId,actionRequestId:claimId,
      runId,resumeActiveTurn:true,dispatch:true,
      member_snapshot:{ member_agent_ids:snap.member_agent_ids,mention_agent_ids:snap.mention_agent_ids,
        mention_order:snap.mention_order,external_agent_ids:snap.external_agent_ids,requires_sequential:snap.requires_sequential,
        ...(snap.personal_bot_owner_id ? { personal_bot_owner_id:snap.personal_bot_owner_id } : {}),
        ...(snap.personal_bot_root ? { personal_bot_root:true as const } : {}),
        ...(snap.source_configs ? { execution_configs:snap.source_configs } : {}) },
      ...(snap.source_configs ? { memberConfigs:snap.source_configs,memberConfigScope:{ external_ids:snap.external_agent_ids } } : {}),
      isCurrent:() => { try { accountGuard(); return true; } catch { return false; } },
    };
    const validateAdmission=existing.policy?async()=>{
      accountGuard();assertPolicyContinuationIdle(runtime,uid,cid,existing);sessions.assertSessionInitialLoadAvailable(uid,existing.parent.sessionId);
      const current=await prepareRunContinuation(uid,cid,runId,existing.parent);accountGuard();
      if(current.claim.id!==claimId||current.claim.state!=='owed'||!isDeepStrictEqual(current.retainedToolResults,prepared.retainedToolResults))throw new Error('original continuation frontier changed');
      const proof=await (await import('./execution-receipts')).captureRunContinuationAdmission(uid,cid,runId,current.claim,current.retainedToolResults);
      const fence=()=>{accountGuard();proof();assertPolicyContinuationIdle(runtime,uid,cid,existing);sessions.assertSessionInitialLoadAvailable(uid,existing.parent.sessionId);};
      fence();return fence;
    }:undefined;
    runtime.continuationAdmissions.set(params,{...prepared,validateAdmission});
    try { await runtime.enqueue(params); } finally { runtime.continuationAdmissions.delete(params); }
    accountGuard();
    if (![...state.workers.values()].some(w => w.currentTurnId === existing.dispatchTurnId || w.queue.some(q => q.turnId === existing.dispatchTurnId))) {
      const persisted = await readRun(uid,cid,runId);
      if (persisted?.execution_ledger?.continuations.find(c => c.id === claimId)?.state === 'settled') return 'settled';
      throw new Error('continuation FIFO admission not confirmed');
    }
    return 'admitted';
  });
}
/** Repair the narrow crash window where a host-owned user message reached the
 * main JSONL but its QueueItem did not reach the in-memory runtime. The caller
 * supplies identities derived from a durable retry claim; this function never
 * creates or rewrites the source message. */
export async function recoverPersistedUserDispatch(
  input: RecoverPersistedUserDispatchInput,
  runtime: BusRecoveryRuntime,
): Promise<RecoverPersistedUserDispatchResult> {
  const account = captureSessionAccountGuard(input.uid);
  let collaborationAccess: (() => void) | undefined;
  const accountFence = () => {
    account();
    collaborationAccess?.();
    if (input.isCurrent && !input.isCurrent()) throw new Error('persisted continuation authority changed');
  };
  accountFence();
  for (const id of [input.cid, input.messageId, input.actionRequestId, input.recipientId, input.turnId]) {
    if (!safeId(id)) throw new Error('invalid persisted dispatch identity');
  }
  const state = runtime.getOrInitCid(input.uid, input.cid);
  if (state.terminating) {
    throw Object.assign(new Error('conversation runtime is terminating'), {
      code: 'E_CONVERSATION_TERMINATING',
    });
  }

  let recoveredTerminal = false;
  state.pendingEnqueues += 1;
  try {
    const recovery = await readRecoverySource(input, accountFence, () => state.workers.get(RUNTIME_KEY));
    accountFence();
    if ('disposition' in recovery) {
      recoveredTerminal = recovery.disposition === 'already-completed'
        && !!recovery.msg.run_id && state.memberRunIds.has(recovery.msg.run_id);
      return recovery;
    }
    const { msg, recoveredRun } = recovery;
    const ledgerRunId = msg.run_id;
    const snapshot = recoveredRun?.input_snapshot;
    if (snapshot?.personal_bot_owner_id && snapshot.direct_delivery) {
      if (snapshot.collaboration_invite) {
        const answer = decodeSubmission(msg.text);
        let attachments = snapshot.attachment_ids;
        if (answer) {
          // Only the exact host-confirmed form can replace the original file selection.
          const { confirmedFormAttachments, sameFormValues } = await import('./form-continuation');
          const source = await findJsonlRecord<GroupMessage>(conversationLayout(input.uid, input.cid).messageFile,
            row => row.form?.submit_request_id === input.actionRequestId);
          if (recoveredRun.actors[0]?.retry_operation_id !== input.actionRequestId || !input.turnId.startsWith('turn-submit-')
            || !source?.form?.submitted || source.deleted_at || source.deleted_by_user || source.dispatch
            || source.run_id !== ledgerRunId || source.from !== input.recipientId || answer.agent_id !== source.from
            || source.form.agent_id !== answer.agent_id || source.form.form_id !== answer.form_id
            || source.form.submission_text !== msg.text || !sameFormValues(source.form.values, answer.values)) {
            throw new Error('invitation form changed');
          }
          attachments = confirmedFormAttachments(source.form);
        }
        if (!isDeepStrictEqual(msg.to, snapshot.mention_agent_ids)
          || !isDeepStrictEqual(msg.attachments ?? [], attachments)
          || !isDeepStrictEqual(msg.references ?? [], answer ? [] : snapshot.references)) throw new Error('invitation dispatch changed');
      }
      collaborationAccess = await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(
        input.uid, input.cid, recoveredRun, [input.recipientId]);
      accountFence();
    }
    if (ledgerRunId) {
      state.memberRunId = ledgerRunId;
      state.memberRunIds.add(ledgerRunId);
    }

    if (input.browserOwner) {
      const binding = await (await import('../personal_bot')).getPersonalBotBinding(input.uid, input.cid);
      if (!recoveredRun || !input.isCurrent || !binding?.availability.canSend || msg.to.length !== 1
        || binding.agentId !== input.recipientId || binding.agentId !== input.browserOwner.agentId
        || (binding.spaceId ?? null) !== input.browserOwner.spaceId
        || !(await import('../cogseed_backend/browser-intent')).requestsBrowserTask(msg.text)) {
        throw new Error('browser recovery scope changed');
      }
      accountFence();
      await startNativeFollowup(input.uid, input.cid, input.recipientId, msg, {
        runId: ledgerRunId, browserTask: true, isCurrent: input.isCurrent,
      });
      return { msg, disposition: 'redispatched' };
    }

    let recoveredExternalIds = recoveredRun?.input_snapshot.external_agent_ids || [];
    const recoveredSourceConfigs = recoveredRun?.input_snapshot.source_configs;

    await seedReservedActors(input.uid, input.cid);
    if (recoveredRun?.input_snapshot.direct_delivery) {
      if (!collaborationAccess) await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(
        input.uid, input.cid, ledgerRunId, input.recipientId,
      );
    } else if (!RESERVED_IDS.has(input.recipientId)) {
      await ensureAgentMember(input.uid, input.cid, input.recipientId);
    }
    const members = await readMembers(input.uid, input.cid);
    const actor = members.actors.find((candidate) => candidate.id === input.recipientId);
    if (!actor || actor.kind === 'user' || actor.kind === 'worker') {
      throw new Error('persisted retry actor is unavailable');
    }
    if (actor.kind === 'agent') {
      const available = isAgentEnabled(input.uid, actor.id)
        && !!await agentsFeat.getAgentForChatDispatch(input.uid, actor.id);
      if (!available) throw new Error('persisted retry actor is unavailable');
    }

    const sliceMsg: GroupMessage = msg.process
      ? (() => {
          const { process: _drop, ...rest } = msg;
          return rest as GroupMessage;
        })()
      : msg;
    const actorIds = Array.from(new Set([
      USER_ID,
      COMMANDER_ID,
      input.recipientId,
      ...members.actors.map((member) => member.id),
    ]));
    // The dispatched recipient is validated above, so strict classification is
    // guaranteed to resolve for it and stays authoritative. The rest of the
    // slice audience (persisted mentions, recovery-only and stale roster actors)
    // never runs this turn, so an unreadable spec must be projected fail-closed
    // instead of rejecting the whole recovery (`members.json` is append-only,
    // so one deleted Agent would otherwise block every retry in the roster).
    const recipientExternalIds = await resolveExternalRecipientScope(
      input.uid,
      [input.recipientId],
      recoveredExternalIds,
    );
    recoveredExternalIds = await resolveSliceOnlyExternalScope(
      input.uid,
      actorIds,
      recipientExternalIds,
    );
    const recoveredScopeMessage: GroupMessage = recoveredRun
      ? {
          ...msg,
          member_snapshot: {
            member_agent_ids: recoveredRun.input_snapshot.member_agent_ids,
            ...(recoveredRun.input_snapshot.direct_delivery ? { direct_delivery: true as const } : {}),
            ...(recoveredRun.input_snapshot.personal_bot_owner_id
              ? { personal_bot_owner_id: recoveredRun.input_snapshot.personal_bot_owner_id } : {}),
            ...(recoveredRun.input_snapshot.personal_bot_root ? { personal_bot_root:true as const } : {}),
            ...(recoveredRun.input_snapshot.mention_agent_ids.length
              ? {
                  mention_agent_ids: recoveredRun.input_snapshot.mention_agent_ids,
                  mention_order: recoveredRun.input_snapshot.mention_order,
                }
              : {}),
            ...(recoveredExternalIds.length ? { external_agent_ids: recoveredExternalIds } : {}),
            ...(recoveredRun.input_snapshot.requires_sequential ? { requires_sequential: true } : {}),
            ...(recoveredSourceConfigs ? { execution_configs: recoveredSourceConfigs } : {}),
          },
        }
      : msg;
    const recoveredRecipientMsg = projectMessageForRecipientBoundary(
      input.recipientId,
      sliceMsg,
      recoveredExternalIds,
      recoveredSourceConfigs,
    );
    for (const actorId of actorIds) {
      if (actorId === USER_ID) continue;
      if (!isVisibleTo(actorId, sliceMsg)) continue;
      const projected = projectMessageForActorSlice(actorId, sliceMsg, recoveredExternalIds, recoveredSourceConfigs);
      accountFence();
      await appendJsonlByIdIdempotent(conversationLayout(input.uid, input.cid).visibilityFile(actorId),
        projected, undefined, () => { accountFence(); return true; });
    }

    if (!state.taskRun) {
      const persistedStartedAtMs = Date.parse(msg.ts);
      const [reuseTurnIds, kstarProvenance] = await Promise.all([
        recoverPersistedDispatchReuseTurnIds(input.uid, input.cid, actor, input.turnId),
        recoverPersistedDispatchKstarProvenance(input.uid, input.cid, msg.id),
      ]);
      state.taskRun = {
        runId: (recoveredRun?.input_snapshot.personal_bot_owner_id || recoveredRun?.input_snapshot.direct_delivery) && ledgerRunId ? ledgerRunId : stableRecoveredTaskRunId(input),
        ...((recoveredRun?.input_snapshot.personal_bot_owner_id || recoveredRun?.input_snapshot.direct_delivery) ? { personalBotRun: true as const } : {}),
        startedAtMs: Number.isFinite(persistedStartedAtMs)
          ? persistedStartedAtMs
          : Date.now(),
        status: null,
        anchorMessageId: msg.id,
        lastMessageId: msg.id,
        ...(reuseTurnIds !== undefined ? { reuseTurnIds } : {}),
        ...kstarProvenance,
      };
      const recovered = state.taskRun;
      void import('../product_analytics/tracker')
        .then(({ ensureRunStarted }) => ensureRunStarted({
          userId: input.uid,
          rootRunId: recovered.runId,
          entryKind: 'conversation',
          occurredAtMs: recovered.startedAtMs,
          resumed: true,
        }))
        .catch(() => undefined);
      if ((recoveredRun?.input_snapshot.personal_bot_owner_id || recoveredRun?.input_snapshot.direct_delivery) && recoveredRun.status === 'running' && ledgerRunId) {
        const observed = await runtime.observedTaskBridge().startRun({ userId: input.uid, conversationId: input.cid,
          runId: ledgerRunId, sourceMessageId: msg.id, resumeWaiting: true,
          ...(input.groupFormTaskOwner ? { exactTaskId: input.groupFormTaskOwner.rootTaskId, isCurrent: input.isCurrent } : {}),
          ...(msg.action_request_id ? { continuationId: msg.action_request_id } : {}) });
        if (input.groupFormTaskOwner && !observed) throw new Error('original group form root unavailable');
        if (observed) state.taskRun.cogseedTaskId = observed.taskId;
      }
    }
    const sourceExecConfig = resolveSourceExecConfig(input.recipientId, {
      uid: input.uid,
      cid: input.cid,
      fromActorId: USER_ID,
      text: msg.text,
      ...(recoveredSourceConfigs
        ? { memberConfigs: recoveredSourceConfigs }
        : {}),
      ...(recoveredExternalIds.length
        ? { memberConfigScope: { external_ids: recoveredExternalIds } }
        : {}),
    });
    const memberScopeTemplate = recoveredRun
      ? (await import('../../prompts/loader')).prompts.load(MEMBER_SCOPE_TEMPLATE)
      : '';
    const runtimeForTurn = runtime.ensureRuntime(state);
    const disposition = await resumePersistedTurn({
      runtime: runtimeForTurn, input, ledgerRunId, accountFence, actor, msg, recoveredScopeMessage, recoveredExternalIds,
      recoveredSourceConfigs, memberScopeTemplate, recoveredRecipientMsg, sourceExecConfig
    });
    return { msg, disposition };
  } finally {
    releasePendingEnqueue(state);
    // A recovered terminal can have no live task aggregate. Its member Run
    // could not finalize while the pending enqueue held the bus open.
    if (state.taskRun || recoveredTerminal) {
      runtime.trackBackgroundWrite(state, runtime.syncStateStatus(state), 'post-recovery syncStateStatus');
    }
  }
}

async function resumePersistedTurn({
  runtime, input, ledgerRunId, accountFence, actor, msg, recoveredScopeMessage, recoveredExternalIds,
  recoveredSourceConfigs, memberScopeTemplate, recoveredRecipientMsg, sourceExecConfig
}: {
  runtime: WorkerState;
  input: RecoverPersistedUserDispatchInput;
  ledgerRunId: string;
  accountFence: () => void;
  actor: Actor;
  msg: GroupMessage;
  recoveredScopeMessage: GroupMessage;
  recoveredExternalIds: string[];
  recoveredSourceConfigs: Record<string, RunExecutionConfig>;
  memberScopeTemplate: string;
  recoveredRecipientMsg: GroupMessage;
  sourceExecConfig: TurnExecutionConfig;
}): Promise<PersistedUserDispatchRecoveryDisposition> {
  let disposition: PersistedUserDispatchRecoveryDisposition = 'already-active';
  if (runtime.currentTurnId !== input.turnId
    && !runtime.queue.some((item) => item.turnId === input.turnId)) {
    let frozenRequest: string | undefined;
    if (ledgerRunId && input.recipientId !== COMMANDER_ID) {
      const { recordRunDispatch } = await import('./run_store');
      const recorded = await recordRunDispatch(
        input.uid,
        input.cid,
        ledgerRunId,
        input.recipientId,
        input.turnId,
        undefined,
        { isCurrent: () => { accountFence(); return true; } },
      );
      const recordedActor = recorded?.actors.find((entry) => entry.agent_id === input.recipientId);
      // The recovery source and this dispatch admission are separate reads.
      // A live turn can settle the Run between them, leaving recordRunDispatch
      // with the authoritative terminal record instead of a pending actor.
      // That is a completed recovery race, so do not turn it into a duplicate
      // dispatch or report a persistence failure. Missing actors and a pending
      // actor without this turn remain hard failures below.
      if (recordedActor
        && recordedActor.dispatched.includes(input.turnId)
        && recordedActor.terminal !== 'pending') {
        return 'already-completed';
      }
      if (recorded?.status !== 'running'
        || recordedActor?.terminal !== 'pending'
        || !recordedActor.dispatched.includes(input.turnId)) {
        throw new Error(`collaboration dispatch persistence failed: ${ledgerRunId}`);
      }
      frozenRequest = frozenPersonalRequest(recorded, recordedActor, input.turnId, msg.text);
    }
    const conversationSpaceMove = input.recipientId === COMMANDER_ID ? input.conversationSpaceMove : undefined;
    const followUp = frozenRequest ?? conversationSpaceMove?.followUp;
    const recoveredQueueItem = {
      executionFence: accountFence,
      ...(frozenRequest !== undefined ? { frozenPersonalInput: true as const } : {}),
      ...(input.groupFormTaskOwner ? { groupFormTaskOwner: input.groupFormTaskOwner } : {}),
      actor,
      turnId: input.turnId,
      msgId: msg.id,
      fromActorId: USER_ID,
      sourceMessageText: followUp ?? msg.text,
      ...(conversationSpaceMove ? { conversationSpaceMove } : {}),
      llmPayload: composeLlmTurnPayload(
        input.uid,
        USER_ID,
        projectMessageForRecipientBoundary(
          input.recipientId,
          followUp !== undefined ? { ...recoveredScopeMessage, ...(frozenRequest !== undefined ? { text: frozenRequest } : {}), model_text: followUp } : recoveredScopeMessage,
          recoveredExternalIds,
          recoveredSourceConfigs,
        ),
        input.recipientId,
        memberScopeTemplate,
      ),
      ...(msg.p3394?.recipient_epochs[input.recipientId] !== undefined
        ? { incomingEpoch: msg.p3394.recipient_epochs[input.recipientId] }
        : {}),
      ...(recoveredRecipientMsg.attachments?.length
        ? { attachments: recoveredRecipientMsg.attachments.slice() }
        : {}),
      ...(recoveredRecipientMsg.references?.length
        ? { references: recoveredRecipientMsg.references.slice() }
        : {}),
      ...(recoveredRecipientMsg.use_selections?.length
        ? { useSelections: recoveredRecipientMsg.use_selections.slice() }
        : {}),
      ...(input.resumeActiveTurn ? { resumeActiveTurn: true } : {}),
      ...(sourceExecConfig ? { execConfig: sourceExecConfig } : {}),
      ...(ledgerRunId ? { runId: ledgerRunId } : {}),
    };
    await withAssistantLifecycleAdmission(
      input.uid,
      input.recipientId === COMMANDER_ID || input.recipientId === USER_ID ? undefined : input.recipientId,
      async () => { accountFence(); runtime.queue.push(recoveredQueueItem); },
    );
    const wake = runtime.wake;
    runtime.wake = null;
    wake?.();
    disposition = 'redispatched';
  }
  return disposition;
}
function _buildOrchestrationResumeModelText(
  ledger: NonNullable<StateFile["orchestration_ledger"]>,
  agentResult: string,
): string {
  return [
    "<orchestration-resume>",
    JSON.stringify(
      {
        id: ledger.id,
        kind: ledger.kind,
        status: ledger.status,
        blocked_on: ledger.blocked_on,
        source_tool: ledger.source_tool || "",
        owner_agent_id: ledger.owner_agent_id,
        owner_agent_name: ledger.owner_agent_name || "",
        form_id: ledger.form_id || "",
        user_goal: ledger.user_goal,
        handoff_message: ledger.handoff_message,
        resume_instruction: ledger.resume_instruction,
        agent_result: _clipForOrchestration(agentResult),
      },
      null,
      2,
    ),
    "</orchestration-resume>",
    "",
    "Continue the suspended original task from this state. Do not re-ask for information already supplied by the agent or form. If the blocking outcome completed, run any remaining independent agent/tool work or synthesize the final answer. If the agent reported a blocker or out-of-scope result, decide whether to retry, route to a different owner, answer directly with caveats, or ask the user for the smallest missing input.",
  ].join("\n");
}

function _defaultResumeInstructionForBlockedForm(agentName: string): string {
  return `After ${agentName || "the agent"} receives the required form input and completes, continue the original user goal. Use the agent's completed result, then run any remaining agent/tool work or synthesize the final answer.`;
}
/** Repairs only result->receipt->FIFO gaps for an already admitted native
 * form. No new source/user message, SDK invocation, or model replay. */
export async function recoverNativeFormResult(uid:string,cid:string,runId:string,requestId:string,runtime: BusRecoveryRuntime):Promise<boolean>{
  const run=await (await import('./run_store')).readRun(uid,cid,runId);
  const owned=run?.execution_ledger?.executions.filter(e=>e.nativeForm?.admission?.requestId===requestId);
  if(!owned?.length)return false;
  if(owned.length!==1)throw new Error('native form recovery owner ambiguous');
  const e=owned[0], form=e.nativeForm!,rows=await readJsonl<GroupMessage>(conversationLayout(uid,cid).messageFile,0);
  const results=rows.filter(m=>m.from===e.owner.actorId&&m.turn_id===form.admission!.turnId&&m.turn_end&&!m.deleted_at&&!m.form
    && ['completed','failed'].includes(m.terminal_status||''));
  if(!results.length)return false;
  if(results.length!==1)throw new Error('native form recovery result ambiguous');
  await completeNativeFormTurn(runtime.getOrInitCid(uid,cid),{owner:e.owner,form},results[0],runtime);return true;
}
export async function completeNativeFormTurn(state:CidState,binding:NonNullable<QueueItem['nativeFormTurn']>,message:GroupMessage,runtime: BusRecoveryRuntime):Promise<void>{
  const {owner}=binding,a=binding.form.admission!;
  // Serialize explicit duplicate sends and the live result using the existing
  // claim-file lock. Never retain a Run lock across task/session/FIFO awaits.
  await fileEditLock(conversationLayout(state.uid,state.cid).groupDir+'/submit-claims/'+a.requestId+'.json').runExclusive(async()=>{
    const forms=await import('./form-continuation');
    const current=await forms.readNativeFormTurn(state.uid,state.cid,owner.runId,a.turnId);
    if(!current || !isDeepStrictEqual(current.owner,owner))throw new Error('native form continuation superseded');
    let form=current.form;
    if(!form.receipt){
      const ledger=(await readState(state.uid,state.cid)).orchestration_ledger;
      if(ledger?.status!=='waiting_for_form'||ledger.owner_agent_id!==owner.actorId||ledger.form_id!==form.formId)throw new Error('native form resume ledger changed');
      form=await forms.settleNativeFormAnswer(state.uid,owner,form,message,_buildOrchestrationResumeModelText(ledger,message.text));
    }else if(form.receipt.messageId!==message.id)throw new Error('native form duplicate result conflict');
    const receipt=form.receipt!;
    const fence=await forms.captureNativeFormProof(state.uid,owner,form);fence();
    const workerRuntime=state.workers.get(RUNTIME_KEY);
    const task=await (await import('../cogseed_backend/task-store')).readCogSeedTaskByRequestId(state.uid,`req-groupchat-turn-${receipt.resumeTurnId}`);
    if(task || workerRuntime?.currentTurnId===receipt.resumeTurnId || workerRuntime?.queue.some(q=>q.turnId===receipt.resumeTurnId))return;
    const run=await (await import('./run_store')).readRun(state.uid,state.cid,owner.runId);
    if(!run || run.status!=='running')return;
    const snapshot=run.input_snapshot;
    const params:EnqueueParams={uid:state.uid,cid:state.cid,fromActorId:owner.actorId,text:`Orchestration resume from @${owner.actorId}.`,model_text:receipt.resumeText,
      forceTo:[snapshot.personal_bot_root ? snapshot.personal_bot_owner_id! : COMMANDER_ID],dispatch:true,runId:owner.runId,messageId:receipt.resumeMessageId,dispatchTurnId:receipt.resumeTurnId,actionRequestId:a.requestId,
      member_snapshot:{member_agent_ids:snapshot.member_agent_ids,personal_bot_owner_id:snapshot.personal_bot_owner_id,
        ...(snapshot.personal_bot_root ? {personal_bot_root:true as const}:{}),
        mention_agent_ids:snapshot.mention_agent_ids,external_agent_ids:snapshot.external_agent_ids},
      ...(snapshot.source_configs?{memberConfigs:snapshot.source_configs,memberConfigScope:{external_ids:snapshot.external_agent_ids}}:{}),
      isCurrent:()=>{fence();return !state.terminating;}};
    runtime.nativeFormResumeAdmissions.set(params,()=>forms.captureNativeFormProof(state.uid,owner,form));
    try{await runtime.enqueue(params);}finally{runtime.nativeFormResumeAdmissions.delete(params);}
    fence();
    // Consume the existing wait only AFTER a durable, idempotent FIFO request.
    await takeOrchestrationLedgerForForm(state.uid,state.cid,owner.actorId,form.formId);
  });
}
export async function enqueueOrchestrationResumeFromAgent(params: {
  state: CidState;
  fromActorId: string;
  fromActorName?: string;
  ledger: NonNullable<StateFile["orchestration_ledger"]>;
  agentResult: string;
  runId?: string;
  isCurrent?: () => boolean;
}, runtime: BusRecoveryRuntime): Promise<void> {
  const targetName =
    params.ledger.owner_agent_name ||
    params.fromActorName ||
    params.fromActorId;
  const run = params.runId ? await (await import('./run_store')).readRun(params.state.uid, params.state.cid, params.runId) : null;
  const snapshot = run?.input_snapshot.personal_bot_owner_id ? run.input_snapshot : null;
  await runtime.enqueue({
    uid: params.state.uid,
    cid: params.state.cid,
    fromActorId: params.fromActorId,
    isCurrent: params.isCurrent,
    text: `Orchestration resume from @${targetName}.`,
    model_text: _buildOrchestrationResumeModelText(
      params.ledger,
      params.agentResult,
    ),
    forceTo: [snapshot?.personal_bot_root ? snapshot.personal_bot_owner_id! : COMMANDER_ID],
    dispatch: true,
    ...(snapshot && params.runId ? { runId: params.runId, member_snapshot: {
      member_agent_ids: snapshot.member_agent_ids,
      personal_bot_owner_id: snapshot.personal_bot_owner_id,
      ...(snapshot.personal_bot_root ? {personal_bot_root:true as const}:{}),
      mention_agent_ids: snapshot.mention_agent_ids,
      external_agent_ids: snapshot.external_agent_ids,
    }, ...(snapshot.source_configs ? { memberConfigs: snapshot.source_configs,
      memberConfigScope: { external_ids: snapshot.external_agent_ids } } : {}) } : {}),
  });
}
