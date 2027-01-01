import type { GroupMessage, ChatUseSelection } from './visibility';
import type { GroupEvent, CidState, QueueItem, WorkerState } from './bus-runtime-types';
import type { Actor } from './state';
import type { ActorTurnResult } from './bus-turn-types';
import type { CoordinatorTurnContext } from './bus-actor-turn-entry';
import type { EnqueueParams } from './bus';
import { USER_ID, actorSessionId } from './state';
import { taskLearningMetadata } from '../cogseed_backend/types';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { _actorTurnIsExternal } from './bus-enqueue-scope';
import { createKstarTaskSource, prepareOriginalKstarSource, type KstarTaskSource } from './kstar-entry';
import { prepareTurnWorkspace } from './turn-workspace';
import { prepareTurnInput } from './turn-input';
import { appendProcessItem, type ProcessItem } from './turn-process';
import { decodeSubmission } from './router';
import { continueGovernedAgentBuilderFlow } from './agent-builder-governed-flow';
import { t } from '../../i18n';
import { escapeHtmlForBubble } from './commander-containers';
import { createLogger } from '../../logger';

export interface PrepareActorContextRuntime {
  applyConversationSpaceMove(state: CidState, worker: WorkerState, item: QueueItem, move: NonNullable<QueueItem['conversationSpaceMove']>): Promise<ActorTurnResult | null>;
  findDisabledSkillUseRequest(uid: string, text: string, selections?: readonly ChatUseSelection[]): Promise<{ id: string; name: string; hubDisabled: boolean } | null>;
  enqueue(params: EnqueueParams): Promise<GroupMessage>;
  markInFlight(uid: string, cid: string, actorId: string, running: boolean): Promise<unknown>;
  emit(state: CidState, event: GroupEvent): void;
  emitStateChanged(state: CidState): Promise<void>;
  syncStateStatus(state: CidState): Promise<void>;
}

const log = createLogger('group_chat.bus.turn-preparation');

export async function prepareActorContext(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  coordinator: CoordinatorTurnContext,
  runtime: PrepareActorContextRuntime,
) {
  const { uid, cid, actor } = w;
  const rulePointerAccountFence = item.executionFence || w.executionFence || captureSessionAccountGuard(uid);
  const { processItems, lease: coordinatorLease } = coordinator;
  const sessionId = actorSessionId(cid, actor);
  const isCommander = actor.kind === "commander";
  const isPersonalRoot = await (await import('../personal_bot_collaboration')).resolvePersonalBotRootRole(
    uid, cid, item.runId, actor.id, !!item.nested,
  );
  if (isCommander && item.conversationSpaceMove) {
    const result = await runtime.applyConversationSpaceMove(state, w, item, item.conversationSpaceMove);
    if (result) return { ready: false as const, result };
  }
  const kstarTaskSource = createKstarTaskSource(w, actor, item);
  const workspace = await prepareTurnWorkspace(uid, cid, actor, item);
  const {
    workingDir, turnProjectId, turnSpaceId, turnConversationKind, terminalSourceScope,
    turnPermissionMode, turnWriteApproval, turnShellApproval, turnReceptionScope, turnToolExtraRoots,
  } = workspace;
  const { messageText: originalMessage, turnImages, turnAttachmentMetadata, turnHistoryResources, replayReferences } =
    await prepareTurnInput(uid, {
      cid, actor, item, sessionId, turnProjectId, reception: !!turnReceptionScope,
      isExternal: () => _actorTurnIsExternal(uid, cid, actor.id, item.runId),
      onSkipped(event) {
        const data = { type: 'event' as const, event };
        appendProcessItem(processItems, data);
        runtime.emit(state, { type: 'process', cid, actor: actor.id, turn_id: item.turnId, data });
      },
    });

  const runSnapshot = item.runId
    ? (await (await import('./run_store')).readRun(uid, cid, item.runId).catch(() => null))?.input_snapshot
    : undefined;
  const personalRelay = runSnapshot?.direct_delivery && runSnapshot.personal_bot_owner_id && runSnapshot.requires_sequential;
  const relay = (turnConversationKind === 'group' || personalRelay) && actor.kind === 'agent' && item.runId && !item.nested
    && !turnReceptionScope && item.fromActorId === USER_ID && !decodeSubmission(item.llmPayload)
    ? await (await import('./group-relay')).resolveGroupRelay(
      uid, cid, item.runId, actor.id, item.msgId, undefined, item.turnId,
    ) : undefined;
  if (relay?.blocked) {
    return { ready: false as const, result: { kind: 'early' as const, failureCode: `group_dependency_${relay.blocked}` } };
  }
  const messageText = relay?.text ? relay.text + originalMessage : originalMessage;
  // A pending governed Agent Builder flow is host-owned. Handle the user's
  // confirmation/cancellation before dispatching another model turn so plain
  // text cannot bypass its lifecycle gates.
  if (item.fromActorId === USER_ID && cid) {
    const governed = await continueGovernedAgentBuilderFlow(
      uid,
      cid,
      item.sourceMessageText ?? "",
      w.abortController?.signal,
    );
    if (governed.handled) {
      const reply = governed.message || "治理流程已处理当前消息。";
      await runtime.markInFlight(uid, cid, actor.id, false);
      await runtime.emitStateChanged(state);
      await runtime.enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: reply,
        forceTo: [USER_ID],
        turn_end: true,
        turn_id: item.turnId,
      });
      await runtime.syncStateStatus(state);
      return { ready: false as const, result: { kind: "early" as const } };
    }
  }

  if (isCommander && item.fromActorId === USER_ID) {
    const disabledSkill = await runtime.findDisabledSkillUseRequest(
      uid,
      item.llmPayload,
      item.useSelections,
    );
    if (disabledSkill) {
      const reply = `<span style="color:var(--danger)">${escapeHtmlForBubble(t(disabledSkill.hubDisabled ? "component.skill_hub_disabled_request" : "component.skill_disabled_request", { name: disabledSkill.name || disabledSkill.id }))}</span>`;
      log.info(
        `blocked disabled skill request cid=${cid} skill=${disabledSkill.id}`,
      );
      await runtime.markInFlight(uid, cid, actor.id, false);
      await runtime.emitStateChanged(state);
      await runtime.enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: reply,
        failure_kind: "dependency",
        failure_code: "skill_disabled",
        forceTo: [USER_ID],
        turn_end: true,
        ...(item.runId ? { runId: item.runId } : {}),
        turn_id: item.turnId,

      });
      await runtime.syncStateStatus(state);
      log.info(
        `turn-end user=${uid} cid=${cid} actor=${actor.id} ms=${Date.now() - turnStartedAt} outcome=disabled_skill_request`,
      );
      return { ready: false as const, result: { kind: "early" as const } };
    }
  }

  // Build system prompt + extra tools per role.
  // Trusted inbound A2A reception: host-private task/plan/KStar blocks are
  // removed from the system prompt (see the two prompt builders below). Derived
  // from the scope frozen earlier in this turn; local turns keep them.
  const receptionTurn = !!turnReceptionScope;
  const rootCognitionFence = isPersonalRoot && !receptionTurn
    ? await (await import('../personal_bot_collaboration')).capturePersonalBotRootCognition(uid, cid, {
      runId: item.runId!, turnId: item.turnId, actorId: actor.id, sessionId, reception: receptionTurn, nested: !!item.nested,
    }) : undefined;
  const runLearningMeta = taskLearningMetadata(runSnapshot);
  // A directly addressed responder is interactive without acquiring the owner's role.
  const directUserTurn = item.fromActorId === USER_ID && !item.nested
    && runSnapshot?.direct_delivery === true && runSnapshot.mention_agent_ids.includes(actor.id);
  const itemLearningMeta = taskLearningMetadata(item);
  const serviceGuestCid = (await import('../a2a/service-execution-context')).isServiceGuestConversationId(cid);
  const turnLearningDenied = Boolean(
    runLearningMeta.task_learning_deny_refs
    || runLearningMeta.task_learning_unresolved
    || itemLearningMeta.task_learning_deny_refs
    || itemLearningMeta.task_learning_unresolved
    || serviceGuestCid,
  );
  const rootTaskTracking = !!rootCognitionFence && !turnLearningDenied && item.fromActorId === USER_ID && !item.internalControl;
  if (rootCognitionFence) { await prepareOriginalKstarSource(state, actor, item); rootCognitionFence(); }
  return {
    ready: true as const, uid, cid, terminalSourceScope, receptionTurn, workingDir, turnToolExtraRoots,
    actor, processItems, workspace, turnAttachmentMetadata, rootCognitionFence, rootTaskTracking,
    isPersonalRoot, kstarTaskSource, sessionId, turnProjectId, turnSpaceId, turnConversationKind,
    rulePointerAccountFence, turnReceptionScope, replayReferences, coordinatorLease, messageText, relay,
    turnImages, turnPermissionMode, turnWriteApproval, turnShellApproval, isCommander,
    turnHistoryResources, serviceGuestCid, turnLearningDenied, directUserTurn,
  };
}
