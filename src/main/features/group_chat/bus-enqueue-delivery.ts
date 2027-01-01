import { createLogger } from "../../logger";
import { maskId } from "../../util/log-redact";
import { genId12 } from "../../storage";
import { captureSessionAccountGuard } from "../../model/core-agent/session-store";
import { isAgentEnabled } from "../component_enabled";
import { withAssistantLifecycleAdmission } from "../assistant_lifecycle/admission";
import { composeLlmTurnPayload } from "./turn-model-context";
import { decodeSubmission } from "./router";
import { assertEnqueueCurrent } from "./bus-enqueue-admission";
import { COMMANDER_ID, USER_ID, type MembersFile } from "./state";
import type { CidState, WorkerState, TurnExecutionConfig } from "./bus-runtime-types";
import type { GroupMessage } from "./visibility";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.enqueue_delivery');

export interface EnqueueDeliveryRuntime {
  ensureRuntime: (state: CidState) => WorkerState;
}

const SOURCE_INTERNAL_KEY = 'internal';

export function resolveSourceExecConfig(
  recipientId: string,
  params: EnqueueParams,
): TurnExecutionConfig | undefined {
  const map = params.memberConfigs;
  if (map && typeof map === 'object') {
    const scope = params.memberConfigScope;
    if (scope && Array.isArray(scope.external_ids) && scope.external_ids.includes(recipientId)) {
      // 外接实例：只认自己那份；没配就跟随自身默认（不回落到内部共享）。
      return map[recipientId];
    }
    const exact = map[recipientId];
    if (exact) return exact;
    if (map[SOURCE_INTERNAL_KEY]) return map[SOURCE_INTERNAL_KEY];
  }
  // 没有按来源配置（单成员 / 旧路径）时沿用既有单套广播语义。
  return params.executionConfig;
}

/** Never give an invitee or a retry the intervening conversation. Resolve
 * from the durable dispatch record, including during claim recovery. */
export function frozenPersonalRequest(
  run: import('./run_store').RunRecord, actor: import('./run_store').RunActorRecord, turnId: string, text: string,
) {
  const snapshot = run.input_snapshot;
  if (!snapshot.direct_delivery || !snapshot.personal_bot_owner_id) return;
  const retry = actor.retry_operation_id && turnId.startsWith('turn-run-retry-');
  if (!snapshot.collaboration_invite && !retry) return;
  // An invited form stays isolated, but its confirmed answer is the new input.
  // Form continuations also reserve retry_operation_id and use turn-submit-*.
  return decodeSubmission(text) ? text : snapshot.submitted_text;
}

export async function deliverEnqueuedMessage(uid: string, {
  continuation, nativeFormResume, params, dispatchMembers, to, backendFollowupHandled,
  backendFollowupAgentId, cid, state, recipientMessages, msg, externalScope, boundRootTarget,
  fromActorId, accountFence, msgId, requestedResponderId, memberScopeTemplate
}: {
  continuation: { claim: import("./execution-receipts").RunContinuationClaim; retainedToolResults: readonly import("#core-agent").RetainedToolResult[]; validateAdmission?: () => Promise<() => void>; };
  nativeFormResume: () => Promise<() => void>;
  params: EnqueueParams;
  dispatchMembers: MembersFile;
  to: string[];
  backendFollowupHandled: boolean;
  backendFollowupAgentId: string;
  cid: string;
  state: CidState;
  recipientMessages: Map<string, GroupMessage>;
  msg: GroupMessage;
  externalScope: { externalIds: string[]; sourceConfigs?: Record<string, TurnExecutionConfig>; };
  boundRootTarget: string;
  fromActorId: string;
  accountFence: () => void;
  msgId: string;
  requestedResponderId: string;
  memberScopeTemplate: string;
}, runtime: EnqueueDeliveryRuntime) {
  let queueFence=await continuation?.validateAdmission?.() || await nativeFormResume?.();
  assertEnqueueCurrent(params);
  const refreshed = dispatchMembers;
  for (const recipientId of to) {
    if (recipientId === USER_ID) continue;
    if (backendFollowupHandled && recipientId === backendFollowupAgentId) continue;
    const actor = refreshed.actors.find((a) => a.id === recipientId);
    if (!actor) {
      log.warn(`recipient ${recipientId} not in roster (cid=${cid})`);
      continue;
    }
    if (actor.kind === "agent" && !isAgentEnabled(uid, actor.id)) {
      log.warn(`agent ${actor.id} disabled — skipping dispatch (cid=${cid})`);
      continue;
    }
    const w = runtime.ensureRuntime(state);
    const recipientMsg = recipientMessages.get(recipientId) || msg;
    const sourceExecConfig = resolveSourceExecConfig(recipientId, {
      ...params,
      ...(externalScope.sourceConfigs ? { memberConfigs: externalScope.sourceConfigs } : {}),
      memberConfigScope: { external_ids: externalScope.externalIds },
    });
    const dispatchTurnId = params.dispatchTurnIds?.[recipientId]
      || params.dispatchTurnId
      || genId12();
    // The queue item's explicit run id is the only attribution authority.
    // Wake-approved and nested dispatch paths must pass it forward themselves;
    // conversation caches are only discovery aids for finalization.
    let frozenRequest: string | undefined;
    const ledgerRunId = params.runId;
    if (ledgerRunId) {
      const { readRun, recordRunDispatch } = await import('./run_store');
      if (recipientId === COMMANDER_ID) {
        const ledger = await readRun(uid, cid, ledgerRunId);
        if (!ledger) throw new Error(`collaboration run unavailable: ${ledgerRunId}`);
        if (ledger.status !== 'running') {
          log.info('run-scoped dispatch skipped', {
            cid: maskId(cid),
            run_id: maskId(ledgerRunId),
            actor_id: maskId(recipientId),
          });
          continue;
        }
      } else {
        const recorded = await recordRunDispatch(
          uid,
          cid,
          ledgerRunId,
          recipientId,
          dispatchTurnId,
          undefined,
          { ownerFinalDelivery: boundRootTarget === recipientId, isCurrent: params.groupFormTaskOwner || params.member_snapshot?.direct_delivery ? params.isCurrent : undefined },
        );
        if (!recorded) {
          throw new Error(`collaboration run unavailable: ${ledgerRunId}`);
        }
        const recordedActor = recorded.actors.find(
          (entry) => entry.agent_id === recipientId,
        );
        if (recorded.status !== 'running' || recordedActor?.terminal !== 'pending') {
          log.info('run-scoped dispatch skipped', {
            cid: maskId(cid),
            run_id: maskId(ledgerRunId),
            actor_id: maskId(recipientId),
          });
          continue;
        }
        if (fromActorId === USER_ID) frozenRequest = frozenPersonalRequest(recorded, recordedActor, dispatchTurnId, msg.text);
        if (!recordedActor.dispatched.includes(dispatchTurnId)) {
          throw new Error(`collaboration dispatch persistence failed: ${ledgerRunId}`);
        }
        // Unlike Commander, a bound personal BOT records its turn in the Run.
        // This write invalidates the pre-dispatch proof of those same bytes.
        // Recheck the original claim and all retained results after the write
        // and carry the new proof to the synchronous FIFO insertion below.
        if (continuation?.validateAdmission && recipientId === boundRootTarget) {
          queueFence = await continuation.validateAdmission();
        }
      }
    }
    const conversationSpaceMove = fromActorId === USER_ID && recipientId === COMMANDER_ID
      && params.structuredUserSubmission && !params.internalControl && !params.externalInbound
      ? params.conversationSpaceMove : undefined;
    const capturedAccount = accountFence || captureSessionAccountGuard(uid);
    const queueItem = {
      executionFence: () => { capturedAccount(); assertEnqueueCurrent(params); },
      ...(params.groupFormTaskOwner ? { groupFormTaskOwner: params.groupFormTaskOwner } : {}),
      ...(params.serviceExecutionAdmission && params.isCurrent ? { serviceExecutionFence: () => {
        if (!params.isCurrent!()) throw new Error('service_execution_admission_changed');
      } } : {}),
      actor,
      turnId: dispatchTurnId,
      msgId:continuation ? continuation.claim.parent.sourceMessageId : msgId,
      fromActorId,
      ...(continuation ? { continuationClaim:structuredClone(continuation.claim),retainedToolResults:structuredClone(continuation.retainedToolResults) } : {}),
      ...(params.externalInbound && fromActorId.startsWith('a2a_')
        ? { receptionSourceActorId: fromActorId } : {}),
      ...(frozenRequest !== undefined ? { frozenPersonalInput: true as const } : {}),
      ...(params.internalControl ? { internalControl: true } : {}),
      ...(params.origin_auto_task_id ? { originAutoTaskId: params.origin_auto_task_id } : {}),
      ...(fromActorId === USER_ID ? { sourceMessageText: frozenRequest ?? conversationSpaceMove?.followUp ?? msg.text } : {}),
      ...(requestedResponderId ? { requestedResponderId } : {}),
      ...(params.responderUpdate?.next ? { temporaryResponderId: params.responderUpdate.next.agentId } : {}),
      ...(conversationSpaceMove ? { conversationSpaceMove } : {}),
      llmPayload: composeLlmTurnPayload(uid, fromActorId,
        frozenRequest !== undefined ? { ...recipientMsg, text: frozenRequest, model_text: frozenRequest } : recipientMsg, recipientId, memberScopeTemplate),
      ...(recipientMsg.p3394?.recipient_epochs[recipientId] !== undefined
        ? { incomingEpoch: recipientMsg.p3394.recipient_epochs[recipientId] }
        : {}),
      ...(recipientMsg.attachments && recipientMsg.attachments.length
        ? { attachments: recipientMsg.attachments.slice() }
        : {}),
      ...(recipientMsg.references && recipientMsg.references.length
        ? { references: recipientMsg.references.slice() }
        : {}),
      ...(recipientMsg.use_selections && recipientMsg.use_selections.length
        ? { useSelections: recipientMsg.use_selections.slice() }
        : {}),
      ...(params.committedProjectionId ? { committedProjectionId: params.committedProjectionId } : {}),
      ...(params.forecastId ? { forecastId: params.forecastId } : {}),
      ...(params.resumeActiveTurn ? { resumeActiveTurn: true } : {}),
      ...(sourceExecConfig ? { execConfig: sourceExecConfig } : {}),
      ...(ledgerRunId ? { runId: ledgerRunId } : {}),
      ...(params.workflow_step_id
        ? { workflow_step_id: params.workflow_step_id }
        : {}),
      ...(params.kstarDecision?.required
        ? { kstarDecision: params.kstarDecision }
        : {}),
    };
    // Final queue admission: the lifecycle lock is held across the queue
    // insertion, so a concurrent deletion gate cannot slip between check and
    // dispatch. Commander/user are not lifecycle targets.
    await withAssistantLifecycleAdmission(
      uid,
      recipientId === COMMANDER_ID || recipientId === USER_ID ? undefined : recipientId,
      async () => {
        queueItem.executionFence();
        queueFence?.();
        w.queue.push(queueItem);
      },
    );
    const wake = w.wake;
    w.wake = null;
    wake?.();
  }
}
