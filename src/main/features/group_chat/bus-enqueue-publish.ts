import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../../logger";
import { logErrorRef } from "../../util/log-redact";
import { t } from "../../i18n";
import { invalidateOriginalKstarSource, _captureCurrentTaskRunKstarProvenance } from "./kstar-entry";
import { assertEnqueueCurrent } from "./bus-enqueue-admission";
import { USER_ID } from "./state";
import { appendVisible, appendVisibleStrict, projectMessageForActorSlice, readSlice, type GroupMessage } from "./visibility";
import type { CidState, TurnExecutionConfig, GroupEvent } from "./bus-runtime-types";
import type { EnqueueParams } from "./bus";
import type { GroupChatMessageBroadcast } from "./bus";
import type { GroupChatTaskBridge } from "../cogseed_backend/group-chat-task-bridge";

const log = createLogger('group_chat.bus.enqueue_publish');

export interface PublishDispatchRuntime {
  emit: (state: CidState, event: GroupEvent) => void;
  broadcast: (info: GroupChatMessageBroadcast) => void;
  observedTaskBridge: () => GroupChatTaskBridge;
}

export async function publishDispatch(uid: string, {
  nativeExecutionId, params, fromActorId, cid, msg, state, backendFollowupAgentId, continuation,
  allActorIds, externalScope, sliceMsg, msgId
}: {
  nativeExecutionId: string;
  params: EnqueueParams;
  fromActorId: string;
  cid: string;
  msg: GroupMessage;
  state: CidState;
  backendFollowupAgentId: string;
  continuation: { claim: import("./execution-receipts").RunContinuationClaim; retainedToolResults: readonly import("#core-agent").RetainedToolResult[]; validateAdmission?: () => Promise<() => void>; };
  allActorIds: Set<string>;
  externalScope: { externalIds: string[]; sourceConfigs?: Record<string, TurnExecutionConfig>; };
  sliceMsg: GroupMessage;
  msgId: string;
}, runtime: PublishDispatchRuntime) {
  if (nativeExecutionId && params.turn_end && params.turn_id && fromActorId !== USER_ID) {
    try {
      const { bindExecutionResultMessage } = await import('../cognition/execution-result-content');
      await bindExecutionResultMessage(uid, nativeExecutionId, cid, msg);
    } catch (error) {
      log.warn('execution result message binding unavailable', { error: logErrorRef(error) });
    }
  }
  if (state.taskRun && !params.inviteNotice) {
    if (fromActorId === USER_ID && !state.taskRun.anchorMessageId) {
      state.taskRun.anchorMessageId = msg.id;
    }
    if (fromActorId === USER_ID && !params.internalControl
      && (state.taskRun.anchorMessageId !== msg.id || params.runId !== state.taskRun.runId)) {
      invalidateOriginalKstarSource(state.taskRun, 'ambiguous_source');
    }
    state.taskRun.lastMessageId = msg.id;
    const opensObservedRun = !params.internalControl
      && !backendFollowupAgentId
      && !state.taskRun.cogseedTaskId
      && (fromActorId === USER_ID || params.externalInbound === true);
    const personalSubmissionRunId = fromActorId === USER_ID && (params.member_snapshot?.personal_bot_owner_id
      || params.member_snapshot?.direct_delivery) ? params.runId : undefined;
    if (opensObservedRun || personalSubmissionRunId) {
      const observed = await runtime.observedTaskBridge().startRun({
        userId: uid,
        conversationId: cid,
        runId: personalSubmissionRunId || state.taskRun.runId,
        sourceMessageId: msg.id,
        ...(personalSubmissionRunId ? { resumeWaiting: true } : {}),
        ...(personalSubmissionRunId && params.actionRequestId ? { continuationId: params.actionRequestId } : {}),
        ...(params.groupFormTaskOwner ? { exactTaskId: params.groupFormTaskOwner.rootTaskId, isCurrent: params.isCurrent } : {}),
      });
      if (params.groupFormTaskOwner && !observed) throw new Error('original group form root unavailable');
      if (observed && (!personalSubmissionRunId || state.taskRun.runId === personalSubmissionRunId)) state.taskRun.cogseedTaskId = observed.taskId;
    }
    if (!params.internalControl && (fromActorId === USER_ID || params.externalInbound === true)) {
      await _captureCurrentTaskRunKstarProvenance(state);
    }
  }
  // Strip the process trail before writing visibility slices: only the user-
  // facing main jsonl needs it for history reload. Agent workers replay
  // their slice into the LLM session (`buildReplayPrefix`); leaking the
  // process rail there would inflate prompts with noise the LLM doesn't use.
  if (continuation) {
    for (const id of allActorIds) {
      if (id === USER_ID) continue;
      const projected = projectMessageForActorSlice(id,msg,externalScope.externalIds,externalScope.sourceConfigs);
      const prior = (await readSlice(uid,cid,id)).filter(m => m.id === msg.id);
      if (prior.length > 1 || prior.length === 1 && !isDeepStrictEqual(prior[0],projected)) throw new Error('internal continuation visibility conflict');
      if (!prior.length) await appendVisibleStrict(uid,cid,msg,[id],undefined,externalScope.externalIds,externalScope.sourceConfigs);
    }
  } else {
  await appendVisible(
    uid,
    cid,
    sliceMsg,
    Array.from(allActorIds),
    undefined,
    externalScope.externalIds,
    externalScope.sourceConfigs,
    params.isCurrent,
  );
  }
  assertEnqueueCurrent(params);

  // Desktop refresh rail: every persisted group-chat message (in-app sends,
  // external-channel inbound like Feishu, agent replies) notifies the
  // registered broadcaster. The IPC layer wires this to a
  // `conversations:updated` push so the renderer's sidebar and open
  // conversation stay live even when no per-request stream is attached
  // (which is exactly the external-inbound case: nothing in the renderer
  // subscribed to this conversation's bus events).
  runtime.broadcast({
    uid,
    cid,
    msgId,
    from: fromActorId,
    turnEnd: params.turn_end === true,
    ...(params.conversationSpaceChanged ? { spaceChanged: true } : {}),
  });
  log.info(`desktop message broadcast uid=${uid} cid=${cid} msg=${msgId} from=${fromActorId}`);

  runtime.emit(state, {
    type: "message",
    cid,
    msg,
    ...(params.turn_end ? { turn_end: true } : {}),
    ...(params.turn_id ? { turn_id: params.turn_id } : {}),
    ...(params.source_msg_id ? { source_msg_id: params.source_msg_id } : {}),
    ...(params.seg !== undefined ? { seg: params.seg } : {}),
  });
}
