import { createLogger } from "../../logger";
import * as agentsFeat from "../agents";
import { isAgentEnabled } from "../component_enabled";
import { allowLegacyGroupChatFormalAgentExecutorForTest } from "../p3394/execution-boundary";
import { evaluateWake } from "../p3394/wake-service";
import { RESERVED_IDS, USER_ID, ensureAgentMember, readMembers } from "./state";
import type { prepareDispatchScope } from "./bus-enqueue-scope";
import type { CidState, GroupEvent } from "./bus-runtime-types";
import type { EnqueueParams } from "./bus";
import type { WakeRequestSummary } from "./visibility";

const log = createLogger('group_chat.bus.enqueue_recipients');

export interface EnqueueRecipientsRuntime {
  emit: (state: CidState, event: GroupEvent) => void;
}

export async function ensureRecipientMembers(uid: string, cid: string, to: string[], state: CidState, runtime: EnqueueRecipientsRuntime) {
  // Auto-add any non-reserved recipient that isn't already a member.
  // Two paths converge here: name → id resolved by `agentNameToId` (via
  // resolveRecipients) and unknown id → agent resolved by the async pass
  // above. Both end up with an agent_id in `to` but neither path
  // necessarily added the actor to the roster — the previous logic only
  // added inside the unknown-resolve branch, so a routed name resolved
  // via agentNameToId left `members.json` unchanged and the dispatch
  // loop bailed with "recipient not in roster". Centralizing the
  // membership write here keeps the invariant "anything in `to` for a
  // group dispatch is a roster member" true regardless of resolve path.
  // Map agent_id → display_name for the post-resolve sweep below — we
  // need it both for member registration and for the `@<id>` → `@<name>`
  // text rewrite that follows.
  const idToName = new Map<string, string>();
  for (const recipientId of to) {
    if (RESERVED_IDS.has(recipientId)) continue;
    try {
      const ag = await agentsFeat.getAgentForChatDispatch(uid, recipientId);
      if (!ag || !isAgentEnabled(uid, ag.agent_id)) continue;
      if (ag.name) idToName.set(ag.agent_id, ag.name);
      const added = await ensureAgentMember(uid, cid, ag.agent_id, ag.name);
      if (added) {
        const updated = await readMembers(uid, cid);
        const newActor = updated.actors.find((a) => a.id === ag.agent_id);
        if (newActor)
          runtime.emit(state, { type: "member_joined", cid, actor: newActor });
      }
    } catch (err) {
      log.warn(
        `auto-add member failed token=${recipientId}: ${(err as Error).message}`,
      );
    }
  }

  return idToName;
}

export async function admitWakeRecipients(
  params: EnqueueParams, state: CidState, msgId: string, to: string[],
  recipients: Awaited<ReturnType<typeof prepareDispatchScope>>['recipients'],
  boundRootTarget: string | undefined, backendFollowupAgentId: string,
  followupTaskId: string, followupAgentId: string,
  runtime: EnqueueRecipientsRuntime,
) {
  const { uid, cid, fromActorId, text } = params;
  const { fromKind, structuredUserRoute } = recipients;
  // P3394 Wake Gate: a human mention is a dispatch intent, not implicit
  // permission to join the roster or start an Agent. Preserve the visible user
  // message, but route it to the human-only sink until an explicit approval
  // resumes the original dispatch through this same enqueue choke point.
  const pendingWakeRequests: WakeRequestSummary[] = [];
  const enqueueWakeSource =
    fromKind === "user"
      ? ("user_mention" as const)
      : fromKind === "commander" && params.dispatch
        ? ("plan_step" as const)
        : null;
  if (enqueueWakeSource && !allowLegacyGroupChatFormalAgentExecutorForTest()) {
    const admitted: string[] = [];
    for (const recipientId of to) {
      if (RESERVED_IDS.has(recipientId)) {
        admitted.push(recipientId);
        continue;
      }
      // A direct route was checked against the authoritative run, current
      // membership and execution scope in prepareDispatchScope. A renderer
      // mention alone never qualifies as an admitted member.
      if (recipients.admittedMembers?.has(recipientId)
        || recipientId === boundRootTarget
        || recipientId === backendFollowupAgentId
        // An Agent that already owns a turn/task in this conversation has
        // joined it: a user follow-up (e.g. a submitted input form) continues
        // that turn instead of asking for a new wake approval. This mirrors
        // the membership rule used for nested dispatch.
        || (followupTaskId && recipientId === followupAgentId)
        || (structuredUserRoute && recipientId === structuredUserRoute.agentId)) {
        admitted.push(recipientId);
        continue;
      }
      try {
        const agent = await agentsFeat.getAgentForChatDispatch(uid, recipientId);
        if (!agent || !isAgentEnabled(uid, recipientId)) continue;
        const decision = await evaluateWake(uid, {
          conversationId: cid,
          agentId: recipientId,
          ...(agent.name ? { agentName: agent.name } : {}),
          source: enqueueWakeSource,
          sourceActorId: fromActorId,
          sourceMessageId: msgId,
          objective: text,
          dispatchPayload: {
            text,
            ...(params.model_text ? { model_text: params.model_text } : {}),
            // 关闸成员的派发发生在批准之后、且不经 enqueue：把 run id 存进载荷，
            // 批准后的 backend 派发才能把这次执行记回本次运行。
            ...(params.runId ? { run_id: params.runId } : {}),
            ...(params.attachments?.length
              ? { attachments: [...params.attachments] }
              : {}),
            ...(params.references?.length
              ? {
                  references: params.references.map((ref) => ({
                    source_cid: ref.source_cid,
                    source_msg_id: ref.source_msg_id,
                  })),
                }
              : {}),
          },
        });
        if ("approval" in decision) {
          admitted.push(recipientId);
          continue;
        }
        const summary: WakeRequestSummary = {
          id: decision.request.id,
          agent_id: decision.request.agent_id,
          ...(decision.request.agent_name
            ? { agent_name: decision.request.agent_name }
            : {}),
          source: decision.request.source,
          objective: decision.request.objective,
          status: decision.request.status,
        };
        pendingWakeRequests.push(summary);
        runtime.emit(state, { type: "wake_request", cid, request: summary });
      } catch (err) {
        log.warn(
          `wake gate evaluation failed cid=${cid} agent=${recipientId}: ${(err as Error).message}`,
        );
      }
    }
    to = admitted;
    if (!to.length && pendingWakeRequests.length) to = [USER_ID];
  }

  return { admitted: to, pendingWakeRequests };
}
