import type { MembersFile } from './state';
import { _p3394SenderEpochStore } from './p3394-admission';
import { _recordTaskRunKstarProvenance } from './kstar-entry';
import { messageForVisibility } from './bus-message-projection';
import type { CidState, TurnExecutionConfig } from './bus-runtime-types';
import { composeEnqueuedMessage } from './bus-enqueue-admission';
import { USER_ID, RESERVED_IDS, actorSessionId } from './state';
import type { GroupMessage, ChatUseSelection, WakeRequestSummary } from './visibility';
import { isVisibleTo, projectMessageForActorSlice } from './visibility';
import * as agentsFeat from '../agents';
import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../../logger";
import { maskId } from "../../util/log-redact";
import { readJsonl } from "../../storage";
import { conversationLayout } from "../../util/project-layout";
import { isAgentEnabled } from "../component_enabled";
import { shouldUseRuntimeFollowup } from "../cogseed_backend/followup-routing";
import { allowLegacyGroupChatFormalAgentExecutorForTest } from "../p3394/execution-boundary";
import { filterEnqueueRecipients, resolveEnqueueRecipients } from "./enqueue-recipients";
import { assertEnqueueCurrent } from "./bus-enqueue-admission";
import { readMembers, seedReservedActors } from "./state";
import { decodeSubmission } from "./router";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.enqueue_scope');

export async function prepareDispatchScope(uid: string, params: EnqueueParams, cid: string, text: string) {
  // 轻量 RunTrace 真实反馈信号：用户短表态（接受/否定）记入 RunTrace，定时任务不计。
  if (params.fromActorId === USER_ID && !params.origin_auto_task_id && !params.internalControl) {
    const trimmedReaction = String(text || '').replace(/\s+/g, ' ').trim();
    const reaction: 'accepted' | 'rejected' | null = trimmedReaction && trimmedReaction.length <= 40
      ? (/^(不对|错了|不是这样|不是这个|不是我要|不行|重来|重新(做|弄|来|改)|再改|没按|我说的是|有问题|不满意|做错)/.test(trimmedReaction)
        ? 'rejected'
        : (/^(好|可以|没问题|行(?![动吗么])|对(?!比|方|象)|谢谢|多谢|辛苦了|收到|明白|就这样|不错|棒|完美|搞定|(ok|okay|thanks|thank you|great|perfect|good|works|done)\b)/i.test(trimmedReaction)
          ? 'accepted'
          : null))
      : null;
    if (reaction) {
      void import("../kstar/run-trace-store")
        .then(({ appendRunTrace }) => appendRunTrace(uid, {
          schemaVersion: 1,
          ownerId: uid,
          id: `rt-react-${Date.now().toString(36)}`,
          kind: 'user_reaction',
          cid,
          ts: new Date().toISOString(),
          reaction,
          textExcerpt: trimmedReaction.slice(0, 120),
        }))
        .catch(() => undefined);
    }
  }

  await seedReservedActors(uid, cid, undefined, params.isCurrent);
  const members = await readMembers(uid, cid);
  assertEnqueueCurrent(params);

  const recipients = await resolveEnqueueRecipients(uid, params, members);
  const { unknown, fromKind, floorRecipient, structuredUserRoute, userHasExplicitMention } = recipients;
  let to = await filterEnqueueRecipients(uid, params, recipients.to);
  assertEnqueueCurrent(params);

  const directFormSource = fromKind==='user' && decodeSubmission(text)
    ? (await readJsonl<GroupMessage>(conversationLayout(uid,cid).messageFile,100_000)).find(m=>m.native_form_owner && m.form?.submitted && m.form.submission_text===text && m.form.submit_request_id===params.actionRequestId) : undefined;
  if(directFormSource)await (await import('../cogseed_backend/direct-native-form')).resolveDirectNativeForm(uid,cid,directFormSource);
  let backendFollowupAgentId = '';
  let followupAgentId = '';
  let followupTaskId = '';
  // All user continuations of an admitted formal Agent are routed by OWNER:
  // a runtime-owned task continues in the CogSeed Runtime, while a Group Chat
  // projection task stays with the Group Chat executor that produced it.
  // First contact still passes the wake gate below.
  const enqueueRun = params.runId ? await (await import('./run_store')).readRun(uid, cid, params.runId) : null;
  const boundRootTarget = enqueueRun?.input_snapshot.personal_bot_root ? enqueueRun.input_snapshot.personal_bot_owner_id : undefined;
  let admittedMembers: ReadonlySet<string> | undefined;
  if (fromKind === 'user' && params.member_snapshot?.direct_delivery && !enqueueRun?.input_snapshot.direct_delivery) {
    throw new Error('direct execution missing original run');
  }
  if (fromKind === 'user' && enqueueRun?.input_snapshot.direct_delivery) {
    const snapshot = enqueueRun.input_snapshot;
    if (enqueueRun.status !== 'running' || !to.length || !isDeepStrictEqual(to, recipients.to) || !isDeepStrictEqual(to, params.forceTo)
      || to.some(id => !snapshot.mention_agent_ids.includes(id) || !members.actors.some(a => a.kind === 'agent' && a.id === id)
        || !enqueueRun.actors.some(a => a.agent_id === id && a.terminal === 'pending'))) {
      throw new Error('direct recipients unavailable');
    }
    await (await import('./message-routing')).assertDirectRecipients(uid, cid, enqueueRun, to);
    admittedMembers = new Set(to);
  }
  if (fromKind === 'user' && !admittedMembers && !boundRootTarget && !allowLegacyGroupChatFormalAgentExecutorForTest()
    && to.length === 1 && !RESERVED_IDS.has(to[0])) {
    const target = to[0];
    try {
      const formalAgent = await agentsFeat.getAgentForChatDispatch(uid, target);
      const {
        isRuntimeOwnedCogSeedTask,
        readLatestCogSeedTaskForAgent,
      } = await import('../cogseed_backend/task-store');
      const prior = await readLatestCogSeedTaskForAgent(uid, cid, target);
      const implicitFloor = target === floorRecipient && !userHasExplicitMention
        && !params.forceTo?.length && !structuredUserRoute;
      if (formalAgent && isAgentEnabled(uid, target)) {
        followupAgentId = target;
        followupTaskId = prior?.taskId || '';
        const priorIsRuntimeOwned = !!prior && isRuntimeOwnedCogSeedTask(prior);
        // A fresh routine must reject old lineage in the native owning seam,
        // before ordinary group-owned fallback can select another executor.
        if (directFormSource || params.requireFreshRoot || params.browserTask || shouldUseRuntimeFollowup({
          hasPriorTask: !!prior,
          priorIsRuntimeOwned,
          implicitFloor,
        })) {
          backendFollowupAgentId = target;
        } else if (prior && !priorIsRuntimeOwned) {
          log.info('group-chat owned follow-up keeps the Group Chat executor', {
            cid: maskId(cid),
            agent: maskId(target),
            task: maskId(prior.taskId),
          });
        }
      }
    } catch (err) {
      log.warn(`interactive Backend follow-up target failed cid=${cid}: ${(err as Error).message}`);
    }
  }

  if (params.browserTask && !backendFollowupAgentId) throw new Error('browser executor unavailable');

  // Reporting belongs to an asynchronous parent dispatch, not merely to a run
  // with completed Agents. Persist that ownership before Wake can start work.
  // A direct user → Agent request must never summon Commander to repeat it.
  if (params.runId && fromKind === 'commander' && params.dispatch === true
    && to.some((recipientId) => !RESERVED_IDS.has(recipientId))) {
    const { requestActorReport } = await import('./run_store');
    const recorded = await requestActorReport(uid, cid, params.runId);
    if (recorded?.status !== 'running' || recorded.actor_report_requested !== true) {
      throw new Error(`collaboration report ownership unavailable: ${params.runId}`);
    }
  }
  return {
    fromKind, boundRootTarget, structuredUserRoute, userHasExplicitMention, to, recipients: { ...recipients, admittedMembers },
    backendFollowupAgentId, followupTaskId, followupAgentId, unknown, members, directFormSource
  };
}

export async function classifyRecipientRuntimes(
  uid: string,
  recipientIds: Iterable<string>,
): Promise<{ externalIds: string[] }> {
  const externalIds: string[] = [];
  for (const recipientId of new Set(recipientIds)) {
    if (RESERVED_IDS.has(recipientId)) continue;
    try {
      const agent = await agentsFeat.getAgentForChatDispatch(uid, recipientId);
      if (!agent) throw new Error('agent spec unavailable');
      const kind = agent.runtime?.kind;
      if (kind === 'cli' || kind === 'p3394-gateway') externalIds.push(recipientId);
    } catch {
      throw new Error(`recipient classification unavailable: ${recipientId}`);
    }
  }
  return { externalIds };
}

export async function resolveExternalRecipientScope(
  uid: string,
  recipientIds: Iterable<string>,
  frozenExternalIds: Iterable<string> = [],
): Promise<string[]> {
  const classified = await classifyRecipientRuntimes(uid, recipientIds);
  return Array.from(new Set([
    ...frozenExternalIds,
    ...classified.externalIds,
  ]));
}

export async function resolveSliceOnlyExternalScope(
  uid: string,
  actorIds: Iterable<string>,
  frozenExternalIds: Iterable<string> = [],
): Promise<string[]> {
  const externalIds = new Set<string>(frozenExternalIds);
  for (const actorId of new Set(actorIds)) {
    if (RESERVED_IDS.has(actorId) || externalIds.has(actorId)) continue;
    try {
      const { externalIds: classified } = await classifyRecipientRuntimes(uid, [actorId]);
      for (const id of classified) externalIds.add(id);
    } catch {
      externalIds.add(actorId);
    }
  }
  return Array.from(externalIds);
}

export function projectMessageForRecipientBoundary(
  recipientId: string,
  msg: GroupMessage,
  externalIds: string[],
  sourceConfigs?: Record<string, TurnExecutionConfig>,
): GroupMessage {
  return externalIds.includes(recipientId)
    ? projectMessageForActorSlice(recipientId, msg, externalIds, sourceConfigs)
    : msg;
}

export async function _authoritativeExternalScope(
  uid: string,
  cid: string,
  msg: GroupMessage,
  params: EnqueueParams,
  actorIds: Iterable<string>,
): Promise<{
  externalIds: string[];
  sourceConfigs?: Record<string, TurnExecutionConfig>;
}> {
  let externalIds = new Set<string>();
  let sourceConfigs = params.memberConfigs;
  const runId = params.runId || msg.run_id;
  if (runId) {
    const { readRun } = await import('./run_store');
    const run = await readRun(uid, cid, runId);
    if (!run) throw new Error(`collaboration run ledger unavailable: ${runId}`);
    externalIds = new Set(run.input_snapshot.external_agent_ids || []);
    sourceConfigs = run.input_snapshot.source_configs;
  } else {
    externalIds = new Set(params.memberConfigScope?.external_ids || []);
  }
  externalIds = new Set(await resolveExternalRecipientScope(uid, actorIds, externalIds));
  return {
    externalIds: Array.from(externalIds),
    ...(sourceConfigs ? { sourceConfigs } : {}),
  };
}

export async function _actorTurnIsExternal(
  uid: string,
  cid: string,
  actorId: string,
  runId?: string,
): Promise<boolean> {
  if (RESERVED_IDS.has(actorId)) return false;
  if (runId) {
    try {
      const { readRun } = await import('./run_store');
      const run = await readRun(uid, cid, runId);
      if (run?.input_snapshot?.external_agent_ids?.includes(actorId)) return true;
    } catch (err) {
      log.warn(
        `actor turn external classification: run read failed cid=${cid} run=${runId}: ${(err as Error).message}`,
      );
    }
  }
  try {
    const { externalIds } = await classifyRecipientRuntimes(uid, [actorId]);
    return externalIds.includes(actorId);
  } catch (err) {
    log.warn(
      `actor turn external classification unavailable cid=${cid} actor=${actorId}: ${(err as Error).message}`,
    );
    return true;
  }
}

export async function validateRecipients(uid: string, {
  to, dispatchMembers, recipientEpochs, fromActorId, cid, params, sourceScope, msgId, ts, unknown,
  pendingWakeRequests, mentions, rewrittenText, useSelections, members, state
}: {
  to: string[];
  dispatchMembers: MembersFile;
  recipientEpochs: Record<string, number>;
  fromActorId: string;
  cid: string;
  params: EnqueueParams;
  sourceScope: { version: 1; assistant_id: string; workspace_id: string | null; project_id?: string; };
  msgId: string;
  ts: string;
  unknown: string[];
  pendingWakeRequests: WakeRequestSummary[];
  mentions: string[];
  rewrittenText: string;
  useSelections: ChatUseSelection[];
  members: MembersFile;
  state: CidState;
}) {
  for (const recipientId of to) {
    if (recipientId === USER_ID) continue;
    const actor = dispatchMembers.actors.find((candidate) => candidate.id === recipientId);
    if (!actor) continue;
    try {
      recipientEpochs[recipientId] = await _p3394SenderEpochStore.next(
        uid,
        fromActorId,
        actorSessionId(cid, actor),
      );
    } catch (err) {
      log.warn('p3394 sender epoch allocation failed, degraded delivery', {
        uid,
        cid,
        sender: fromActorId,
        recipient: recipientId,
        error: (err as Error).message,
      });
    }
  }

  let msg = composeEnqueuedMessage(params, sourceScope, {
    msgId, ts, to, unknown, pendingWakeRequests, mentions, recipientEpochs, rewrittenText, useSelections,
  });

  // Resolve every server-owned privacy boundary before the first transcript
  // write. A missing run ledger or unreadable recipient spec must leave no
  // unprojected main row that a later recovery could accidentally expose.
  const sliceMsg: GroupMessage = messageForVisibility(msg);
  const allActorIds = new Set<string>([
    fromActorId,
    ...to,
    ...members.actors.map((a) => a.id),
  ]);
  const visibleRecipientIds = new Set<string>(to);
  const externalScope = await _authoritativeExternalScope(
    uid,
    cid,
    msg,
    params,
    visibleRecipientIds,
  );
  const senderIsFormalAgent = members.actors.some((actor) => (
    actor.id === fromActorId && actor.kind === 'agent'
  ));
  // Every actor that can receive a slice or a prompt must be classified, not
  // just the dispatch recipients in `to`: `msg.mentions` alone admits an actor
  // to a slice (visibility.isVisibleTo), so a persisted mention of a roster
  // member that is not a recipient is still a privacy boundary. Dispatch
  // recipients stay strict (an unreadable spec rejects before persistence),
  // while this slice-only set is fail-closed because those actors never run
  // this turn and cannot reject the message.
  const sliceOnlyActorIds = new Set<string>();
  if (senderIsFormalAgent) sliceOnlyActorIds.add(fromActorId);
  const rosterActorIds = new Set(members.actors.map((actor) => actor.id));
  for (const mentionId of mentions) {
    if (rosterActorIds.has(mentionId)) sliceOnlyActorIds.add(mentionId);
  }
  externalScope.externalIds = await resolveSliceOnlyExternalScope(
    uid,
    sliceOnlyActorIds,
    externalScope.externalIds,
  );
  const recipientMessages = new Map<string, GroupMessage>();
  for (const recipientId of to) {
    if (!externalScope.externalIds.includes(recipientId)) continue;
    recipientMessages.set(
      recipientId,
      projectMessageForRecipientBoundary(
        recipientId,
        sliceMsg,
        externalScope.externalIds,
        externalScope.sourceConfigs,
      ),
    );
  }

  if (state.taskRun && params.kstarTerminalProvenance) {
    const provenance = params.kstarTerminalProvenance;
    _recordTaskRunKstarProvenance(state, {
      ...(provenance.taskId || provenance.logicalRunId
        ? { taskId: provenance.taskId || provenance.logicalRunId }
        : {}),
      ...(provenance.requirementId ? { requirementId: provenance.requirementId } : {}),
      ...(provenance.executionId ? { executionId: provenance.executionId } : {}),
      ...(provenance.projectionId ? { projectionId: provenance.projectionId } : {}),
      ...(provenance.forecastId ? { forecastId: provenance.forecastId } : {}),
      ...(provenance.wakeRequestId ? { wakeRequestId: provenance.wakeRequestId } : {}),
    });
  }
  return { msg, allActorIds, externalScope, sliceMsg, recipientMessages };
}
