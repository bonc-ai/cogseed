import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../../logger";
import { genId12, nowIso, safeId } from "../../storage";
import {
  COMMANDER_ID, RESERVED_IDS, USER_ID, readMembers, readState, setStatus,
  markOrchestrationInterrupted,
} from "./state";
import { parseMentions } from "./router";
import { resolveRequestedResponderId } from "./enqueue-recipients";
import { MEMBER_SCOPE_TEMPLATE } from "./member_scope";
import { onUserMessage } from "../expert_signals/turn_hooks";
import {
  assertEnqueueCurrent, _normalizeUseSelections, rewriteRecipientMentions,
} from "./bus-enqueue-admission";
import { deliverEnqueuedMessage } from "./bus-enqueue-delivery";
import { admitWakeRecipients, ensureRecipientMembers } from "./bus-enqueue-recipients";
import { prepareDispatchScope, validateRecipients } from "./bus-enqueue-scope";
import { publishDispatch, type PublishDispatchRuntime } from "./bus-enqueue-publish";
import { dispatchBackendFollowup, type FollowupRuntime } from "./bus-enqueue-followup";
import { appendMain } from "./bus-message-store";
import type { EnqueueParams } from "./bus";
import type { CidState, WorkerState, GroupEvent } from "./bus-runtime-types";
import type { GroupMessage, ChatUseSelection } from "./visibility";

const log = createLogger('group_chat.bus.enqueue_body');

export type EnqueueBodyRuntime = Pick<typeof import('./bus'),
  | 'continuationAdmissions' | 'nativeFormResumeAdmissions' | 'nativeFormResultAdmissions'
  | 'ensureRuntime'
> & {
  emit: (state: CidState, event: GroupEvent) => void;
  publishDispatchRuntime: PublishDispatchRuntime;
  followupRuntime: FollowupRuntime;
  beforeQueueDispatchForTest: () => (() => void | Promise<void>) | null;
};

export async function _enqueueBody(
  params: EnqueueParams,
  state: CidState,
  runtime: EnqueueBodyRuntime,
  accountFence?: () => void,
  sourceScope?: GroupMessage['source_scope'],
  nativeExecutionId?: string,
): Promise<GroupMessage> {
  const { uid, cid, fromActorId, text } = params;
  const continuation = runtime.continuationAdmissions.get(params);
  const nativeFormResume = runtime.nativeFormResumeAdmissions.get(params);
  const nativeFormResult = runtime.nativeFormResultAdmissions.get(params);
  await continuation?.validateAdmission?.();
  assertEnqueueCurrent(params);

  // Reset the sticky `aborted` flag ONLY when the human (user) sends
  // a fresh message — or when a trusted external channel (P3394 peer)
  // delivers a fresh inbound, which resumes the conversation the same way.
  // Worker-emitted enqueues (commander/agent post-turn replies, including
  // the abort-cleanup "(stopped)" message) must NOT clear the abort —
  // otherwise a worker's own post-abort message would silently un-stick the
  // conversation and the next state_changed would flip back to 'idle'/'running'.
  if (params.fromActorId === USER_ID || params.externalInbound === true) {
    const cur = await readState(uid, cid);
    if (cur.status === "aborted") {
      await setStatus(uid, cid, "idle");
    }
  }
  // KSTAR 复盘的用户反应结算与轻量 RunTrace 真实反馈信号：
  // 对话型交付收口时复盘多为「未验证」，用户的下一条消息是真实表态。定时任务不视作用户本人表态。
  const dispatchScope = await prepareDispatchScope(uid, params, cid, text);
  let { to } = dispatchScope;
  const {
    fromKind, boundRootTarget, structuredUserRoute, userHasExplicitMention, recipients,
    backendFollowupAgentId, followupTaskId, followupAgentId, unknown, members, directFormSource
  } = dispatchScope;

  if (params.messageId && !safeId(params.messageId)) throw new Error('invalid stable message id');
  const msgId = params.messageId || genId12();
  // A one-off @ may authorize this task, never a persistent route. Do not
  // leave a promotion target for a late Wake approval of that mention.
  const mentioned = fromKind === 'user' && !boundRootTarget && !structuredUserRoute
    && (userHasExplicitMention || !!params.member_snapshot?.mention_agent_ids?.length);
  const requestedResponderId = fromKind === 'user' && !recipients.admittedMembers && !boundRootTarget && !params.internalControl
    && !params.origin_auto_task_id && !params.externalInbound && !params.model_text && !continuation
    && !params.suppressResponderInstruction
    && !params.groupFormTaskOwner && !params.form && !structuredUserRoute
    ? await resolveRequestedResponderId(uid, text, params.member_snapshot?.mention_agent_ids) : undefined;
  const once = !!recipients.admittedMembers || mentioned && !(to.length === 1 && requestedResponderId === to[0]);
  const targetId = to.length !== 1 ? undefined : to[0] === COMMANDER_ID
    ? requestedResponderId : !once && !RESERVED_IDS.has(to[0]) ? to[0] : undefined;
  const userRecipientIntent = fromKind === 'user' && (!params.internalControl || params.inviteNotice)
    ? { messageId: msgId, ...(targetId ? { targetId } : {}) } : undefined;

  const { admitted, pendingWakeRequests } = await admitWakeRecipients(
    params, state, msgId, to, recipients, boundRootTarget, backendFollowupAgentId, followupTaskId, followupAgentId,
    runtime,
  );
  to = admitted;
  if (params.inviteNotice && (!params.internalControl || to.length !== 1 || to[0] !== USER_ID)) {
    throw new Error('invalid collaboration notice audience');
  }
  // Default fallback: if nothing resolved (and no force), use sender-default.
  // Mirror router.ts's rule: user → commander; commander/agent → user.
  if (!to.length) {
    if (fromKind === "user") to = [COMMANDER_ID];
    else to = [USER_ID];
  }
  if (params.dispatchTurnId && to.filter((recipientId) => recipientId !== USER_ID).length !== 1) {
    throw new Error('stable dispatch turn id requires exactly one executable recipient');
  }
  if (params.dispatchTurnIds && to.some((recipientId) => (
    recipientId !== USER_ID && !params.dispatchTurnIds?.[recipientId]
  ))) {
    throw new Error('stable dispatch turn ids do not cover every executable recipient');
  }

  // Frozen routes have already checked their roster. A concurrent removal
  // must never be undone by the legacy name-resolution enrollment helper.
  const frozen = fromKind === 'user' && (!!recipients.admittedMembers || !!boundRootTarget);
  const idToName = frozen
    ? new Map(members.actors.map(actor => [actor.id, actor.name || actor.id]))
    : await ensureRecipientMembers(uid, cid, to, state, runtime);
  const rewrittenText = params.inviteNotice && fromKind === 'user'
    ? text : rewriteRecipientMentions(text, to, idToName);
  const ts = nowIso();
  // A name in a personal answer (e.g. the candidate list) grants no
  // visibility to a previous task's participants.
  const mentions = params.inviteNotice || (boundRootTarget && fromKind === 'agent')
    ? [] : frozen ? to.filter(id => !RESERVED_IDS.has(id)) : parseMentions(rewrittenText);
  const useSelections = _normalizeUseSelections(params.use_selections);
  const dispatchMembers = await readMembers(uid, cid);
  if (frozen && to.some(id => !dispatchMembers.actors.some(actor => actor.id === id))) throw new Error('recipient removed');
  const recipientEpochs: Record<string, number> = {};
  // 协作范围模板只在本次提交带成员快照时读取（无成员＝完全维持现状）。
  const memberScopeTemplate = params.member_snapshot
    ? (await import("../../prompts/loader")).prompts.load(MEMBER_SCOPE_TEMPLATE)
    : "";
  const validated = await validateRecipients(uid, {
    to, dispatchMembers, recipientEpochs, fromActorId, cid, params, sourceScope, msgId, ts, unknown,
    pendingWakeRequests, mentions, rewrittenText, useSelections, members, state
  });

  let { msg } = validated;
  const { allActorIds, externalScope, sliceMsg, recipientMessages } = validated;
  // Persist: main jsonl + each recipient + sender (so sender sees own history
  // when re-loading). Visibility module filters by isVisibleTo so passing
  // the union covers both groups.
  assertEnqueueCurrent(params);
  if (params.authorizeComposerReferences && (continuation || nativeFormResult || fromActorId !== USER_ID)) {
    throw new Error('invalid composer admission');
  }
  const append = () => appendMain(uid, cid, msg, {
    senderKind: fromKind,
    senderId: fromActorId,
    agentIds: to.filter((id) => !RESERVED_IDS.has(id)),
  }, params.skipConversationActivityBump === true, !!params.messageId, params.isCurrent, continuation?.validateAdmission || nativeFormResult || params.authorizeComposerReferences);
  const agentRecipients = to.filter(id => !RESERVED_IDS.has(id));
  const nextUserFloor = recipients.admittedMembers ? boundRootTarget : to.includes(COMMANDER_ID) ? COMMANDER_ID
    : !once && agentRecipients.length === 1 ? agentRecipients[0] : undefined;
  const update = params.collaborationInviteUpdate;
  // Compete with scoped Stop under the source Run lock. Never take that
  // lock from inside the state mutex or the JSONL writer lock.
  if (update?.reason === 'invite_confirmed') {
    if (!userRecipientIntent || !update.previous || !params.actionRequestId || !params.runId) {
      throw new Error('invitation consumption identity missing');
    }
    await (await import('./run_store')).settleCollaborationInvite(uid, cid, update.previous, update.reason,
      { submitRequestId: params.actionRequestId, deliveryRunId: params.runId }, params.isCurrent);
  }
  const persistence = userRecipientIntent
    ? await (await import('./state')).recordUserRecipientIntent(uid, cid, userRecipientIntent, append, nextUserFloor,
      params.isCurrent, params.responderUpdate, params.collaborationInviteUpdate, params.onRetiringInvite)
    : { duplicate: await append(), previousFloor: undefined };
  const duplicate = persistence.duplicate;
  if (persistence.retiredInvite) {
    const reason = params.collaborationInviteUpdate?.previous?.inviteId === persistence.retiredInvite.inviteId
      && params.collaborationInviteUpdate.reason !== undefined ? params.collaborationInviteUpdate.reason
      : Date.parse(persistence.retiredInvite.expiresAt) <= Date.now() ? 'invite_expired' : 'invite_superseded';
    if (reason !== 'invite_confirmed') {
      await (await import('./run_store')).settleCollaborationInvite(uid, cid, persistence.retiredInvite, reason);
    }
  }
  // A failed append must not put a still-preparing run into the idle
  // finalizer. Register only the committed turn, before scheduling its actors.
  if (!duplicate && params.runId && fromActorId === USER_ID && !params.inviteNotice) {
    state.memberRunId = params.runId;
    state.memberRunIds.add(params.runId);
  }
  assertEnqueueCurrent(params);
  // A persisted stable ID is a receipt, not permission to replay model/tool
  // work. A crash after this insertion remains uncertain to its caller.
  if (duplicate) {
    if (!continuation && !nativeFormResume) return duplicate;
    if (nativeFormResume) {
      if(duplicate.deleted_at || duplicate.run_id!==params.runId || duplicate.action_request_id!==params.actionRequestId
        || duplicate.from!==fromActorId || !isDeepStrictEqual(duplicate.to,params.forceTo) || duplicate.model_text!==params.model_text
        || !isDeepStrictEqual(duplicate.member_snapshot,params.member_snapshot))throw new Error('native form resume message conflict');
    } else if (continuation && (duplicate.deleted_at || duplicate.run_id !== params.runId || duplicate.action_request_id !== continuation.claim.id
      || !isDeepStrictEqual(duplicate.member_snapshot,params.member_snapshot)
      || duplicate.from !== continuation.claim.parent.actorId || !isDeepStrictEqual(duplicate.to,continuation.claim.audience))) {
      throw new Error('internal continuation message conflict');
    }
    msg = duplicate;
  }
  if (!duplicate && userRecipientIntent && persistence.previousFloor && nextUserFloor !== undefined
    && persistence.previousFloor !== nextUserFloor) {
    await markOrchestrationInterrupted(uid, cid, text, persistence.previousFloor);
  }
  // Only the official host-settled reply may bind a completed execution. The
  // helper rechecks actor/turn identity; no paths are accepted from model text.
  await publishDispatch(uid, {
    nativeExecutionId, params, fromActorId, cid, msg, state, backendFollowupAgentId, continuation,
    allActorIds, externalScope, sliceMsg, msgId
  }, runtime.publishDispatchRuntime);
  log.info(
    `enqueue user=${uid} cid=${cid} msg=${msgId} from=${fromActorId} to=${to.join(",")} len=${rewrittenText.length}${params.turn_end ? " turn_end=1" : ""}${unknown.length ? ` unknown=${unknown.join(",")}` : ""}`,
  );

  // Dispatch to non-user recipients. User routing remains the ordinary
  // group-chat rule (user -> Commander unless an explicit floor/mention
  // chooses another actor). KStar bookkeeping is host-governed (routing /
  // projection / forecast / closure all host-side) and cannot gate this turn.


  // Transcript glossary confirmations resolve a text reply against a pending
  // confirmation scoped to the task that emitted it. Which executor owns the
  // continuation is a separate question, so the hook runs for both owners. It
  // is best-effort: a broken recovery hook must never fail the user's message.
  if (fromKind === 'user' && followupAgentId && followupTaskId) {
    const { restoreMeetingContinuationBeforeDispatch } = await import('./business-continuation');
    await restoreMeetingContinuationBeforeDispatch({
      uid, cid, agentId: followupAgentId, taskId: followupTaskId, text: String(msg.text || ''),
    }, (message) => log.warn(message));
  }
  const backendFollowupHandled = await dispatchBackendFollowup(uid, { backendFollowupAgentId, params, directFormSource, cid, msg }, runtime.followupRuntime);

  // Dispatch to non-user recipients.
  if (runtime.beforeQueueDispatchForTest() && to.some((recipientId) => recipientId !== USER_ID)) {
    await runtime.beforeQueueDispatchForTest()();
  }
  await deliverEnqueuedMessage(uid, {
    continuation, nativeFormResume, params, dispatchMembers, to, backendFollowupHandled,
    backendFollowupAgentId, cid, state, recipientMessages, msg, externalScope, boundRootTarget,
    fromActorId, accountFence, msgId, requestedResponderId, memberScopeTemplate
  }, { ensureRuntime: runtime.ensureRuntime });

  // (No shadow-tap on agent → user replies anymore.) The plan_executor's
  // `reconcile` hook in runTurn already wakes commander deterministically
  // for plan-driven flows — by marking the just-finished step done and
  // dispatching the next step (or `<plan-complete>` synthesis turn) when
  // the DAG demands. Adding a shadow-tap on top was double-firing: it
  // created an extra commander turn whose only output (per prompt) was an
  // empty final (silently dropped), wasting one LLM call per agent reply.
  // For non-plan flows (direct @-mention dispatch), commander has no
  // orchestration role at all — letting it stay asleep keeps the chat
  // clean and avoids prompt-driven mistakes (the model second-guessing the
  // agent's form / re-dispatching for "polish").
  // Edge case: an agent explicitly mentions the commander to escalate
  // (e.g. `@commander` / `@指挥官`). That message has
  // commander in `to`, so it goes through the regular dispatch loop above.

  // User-driven reconcile: when user enqueues, plan_executor needs a chance
  // to mark a `user`-assignee step as done and dispatch downstream. This is
  // part of the send transaction, not a background side effect: the IPC
  // send-stream subscribes before calling send(), and it must not return until
  // the immediate plan handoff (user step → next agent / commander) has queued
  // its work. Otherwise the renderer can close the stream between the user
  // echo and the downstream dispatch, which is exactly how form submissions
  // ended up as fake loading bubbles until history polling caught up.
  if (fromActorId === USER_ID) {
    // Cancel the pending silence check and extract accept/correction/reject/edit
    // signals against the cached last agent message. Signal emission is owned
    // by onUserMessage; this caller does not consume its return value.
    onUserMessage({
      uid,
      cid,
      userMsg: { id: msgId, text: rewrittenText },
    }).catch((err) =>
      log.warn(`onUserMessage threw cid=${cid}: ${(err as Error).message}`),
    );
  }

  return msg;
}
