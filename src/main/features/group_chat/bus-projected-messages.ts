import { createLogger } from "../../logger";
import { t } from "../../i18n";
import { fileEditLock } from "../../util/locks";
import { conversationLayout } from "../../util/project-layout";
import {
  findJsonlRecord, genId12, nowIso, safeId,
} from "../../storage";
import { taskLearningMetadata, type TaskLearningMetadata } from "../cogseed_backend/types";
import type { TaskTerminalStatus } from "./execution-event-projection";
import { projectActorRunTerminal, resolveTurnOutcome } from "./turn-terminal";
import {
  COMMANDER_ID, USER_ID, ensureAgentMember, seedReservedActors,
} from "./state";
import { getOrInitCid } from "./bus-runtime-state";
import {
  ensureProjectedSlices,
  type GroupMessage,
  type GroupMessageFailureKind,
} from "./visibility";
import { appendMain } from "./bus-message-store";
import { projectedProducedFiles } from "./bus-message-projection";
import type { CidState, GroupEvent } from "./bus-runtime-types";
import type { GroupChatMessageBroadcast } from "./bus";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.projected_messages');

export interface ProjectedMessageRuntime {
  emit: (state: CidState, event: GroupEvent) => void;
  syncStateStatus: (state: CidState, forceRunning?: boolean) => Promise<void>;
  recordTaskRunOutcome: (state: CidState, status: TaskTerminalStatus) => void;
  enqueue: (input: EnqueueParams) => Promise<GroupMessage>;
  broadcast: (info: GroupChatMessageBroadcast) => void;
}

export interface ProjectedAgentMessageInput extends TaskLearningMetadata {
  /** Exact host-owned source, supplied only by the producing execution. */
  sourceMessageId?: string;
  nativeFormWait?: import('../cogseed_backend/native-form-record').DirectNativeFormWait;
  uid: string;
  cid: string;
  agentId: string;
  turnId: string;
  /** 本条回合所属的协作运行（有则落 run_id，便于按 run 汇总）。 */
  runId?: string;
  text: string;
  process?: GroupMessage['process'];
  /** adapter 透传的回合用量/模型自报（{usage:{...}, model?}，CLI 自报数字
   *  字段）——exec 投影路径与 bus 派单路径同构落 metrics；model 兼作
   *  exec_meta 的回读值（CLI 自报即实际，杜绝"展示≠实际"）。 */
  metrics?: unknown;
  failureKind?: GroupMessageFailureKind;
  failureCode?: string;
  terminalStatus?: 'completed' | 'failed' | 'waiting_input';
  /** LOCAL projection authorizer; ordinary projections retain their path. */
  authorize?:()=>Promise<void | (()=>void)>;
}

export interface ProjectedUserTaskMessageInput {
  uid: string;
  cid: string;
  agentId: string;
  requestId: string;
  text: string;
}

export async function enqueueActorReportIfOwed(
  uid: string,
  cid: string,
  runId: string | undefined,
  actorId: string,
  actorName: string,
  runtime: ProjectedMessageRuntime,
): Promise<void> {
  if (!runId) return;
  try {
    const runStore = await import("./run_store");
    const run = await runStore.readRun(uid, cid, runId);
    const shouldReport = runStore.shouldEnqueueActorReport(run);
    log.info(`actor report decision run=${runId} should=${shouldReport}`, { cid });
    if (!shouldReport) return;
    await runStore.markActorReportEnqueued(uid, cid, runId);
    await runtime.enqueue({
      uid,
      cid,
      fromActorId: actorId,
      text: t("chat.actor_report_ready", { name: actorName || actorId }),
      forceTo: [COMMANDER_ID],
      dispatch: true,
    });
  } catch (err) {
    log.warn(`actor report round enqueue failed cid=${cid}: ${(err as Error).message}`);
  }
}

async function reportActorName(
  uid: string,
  cid: string,
  runId: string | undefined,
  actorId: string,
): Promise<string> {
  if (!runId) return actorId;
  try {
    const { listWakeRequests } = await import("../p3394/wake-service");
    const request = (await listWakeRequests(uid, cid)).find((item) => (
      item.dispatch_payload?.run_id === runId && item.agent_id === actorId
    ));
    return String(request?.agent_name || "").trim() || actorId;
  } catch {
    return actorId;
  }
}

async function recordProjectedMemberRunTerminal(
  input: ProjectedAgentMessageInput,
  message: GroupMessage | null,
): Promise<void> {
  if (!input.runId) return;
  const { recordRunActorTerminal } = await import('./run_store');
  const terminal = projectActorRunTerminal(input);
  await recordRunActorTerminal(input.uid, input.cid, input.runId, input.agentId, {
    ...terminal,
    messages: message ? 1 : 0,
    artifacts: message?.produced || [],
  });
}

export async function appendProjectedUserTaskMessageWithRuntime(
  input: ProjectedUserTaskMessageInput,
  runtime: ProjectedMessageRuntime,
): Promise<GroupMessage | null> {
  if (!safeId(input.cid) || !safeId(input.agentId) || !safeId(input.requestId)) {
    throw new Error('invalid CogSeed Run Center message projection');
  }
  const text = String(input.text || '').trim();
  if (!text) throw new Error('CogSeed Run Center task text is required');
  const chats = await import('../chats');
  const conversation = await chats.getConversation(input.uid, input.cid);
  if (!conversation) return null;
  const messageFile = conversationLayout(input.uid, input.cid, conversation.project_id || null).messageFile;
  const projected = await fileEditLock(messageFile).runExclusive(async () => {
    const existing = await findJsonlRecord<GroupMessage>(messageFile, (row) => (
      row.from === USER_ID
      && row.action_request_id === input.requestId
    ));
    if (existing) {
      if (existing.deleted_at) throw new Error('CogSeed task projection deleted');
      if (existing.text !== text || existing.to.length !== 1 || existing.to[0] !== input.agentId) {
        throw new Error('CogSeed request ID payload conflict');
      }
      return { msg: existing, created: false };
    }
    await seedReservedActors(input.uid, input.cid, conversation.project_id || null);
    await ensureAgentMember(input.uid, input.cid, input.agentId);
    const msg: GroupMessage = {
      id: genId12(),
      ts: nowIso(),
      from: USER_ID,
      to: [input.agentId],
      text,
      action_request_id: input.requestId,
    };
    await appendMain(input.uid, input.cid, msg, {
      senderKind: 'user',
      senderId: USER_ID,
      agentIds: [input.agentId],
    });
    return { msg, created: true };
  });
  const { msg, created } = projected;
  await ensureProjectedSlices(input.uid, input.cid, msg, input.agentId, conversation.project_id || null);
  if (created) runtime.broadcast({
    uid: input.uid,
    cid: input.cid,
    msgId: msg.id,
    from: USER_ID,
    turnEnd: false,
  });
  if (created) runtime.emit(getOrInitCid(input.uid, input.cid), { type: 'message', cid: input.cid, msg });
  return msg;
}

export async function appendProjectedAgentMessageWithRuntime(input: ProjectedAgentMessageInput, runtime: ProjectedMessageRuntime): Promise<GroupMessage | null> {
  if (!safeId(input.cid) || !safeId(input.agentId) || !safeId(input.turnId)) {
    throw new Error('invalid CogSeed Group Chat message projection');
  }
  if(input.authorize){const fence=await input.authorize();if(typeof fence==='function')fence();}
  const text = String(input.text || '').trim();
  const chats = await import('../chats');
  const conversation = await chats.getConversation(input.uid, input.cid);
  if (!conversation) return null;
  const state = getOrInitCid(input.uid, input.cid);
  if (input.runId) {
    state.memberRunId = input.runId;
    state.memberRunIds.add(input.runId);
  }
  const outcome = resolveTurnOutcome(input);
  if (!text && !input.nativeFormWait) {
    // A successful Runtime may legitimately produce no visible text. The
    // terminal projection still owns lifecycle cleanup, but must not create an
    // empty Agent bubble or leave the IPC stream waiting forever.
    state.backendTurns.delete(input.turnId);
    runtime.recordTaskRunOutcome(state, outcome);
    await recordProjectedMemberRunTerminal(input, null);
    await runtime.syncStateStatus(state);
    // 工人（含唤醒派发）交付后把 commander 叫回来汇报一轮。必须放在
    // _syncStateStatus 之后——收尾要求 isQuiescent，先入队会让运行一直不 finalize。
    await enqueueActorReportIfOwed(
      input.uid,
      input.cid,
      input.runId,
      input.agentId,
      await reportActorName(input.uid, input.cid, input.runId, input.agentId),
      runtime,
    );
    return null;
  }
  const produced = projectedProducedFiles(input.process);
  const candidate: GroupMessage = {
    ...taskLearningMetadata(input),
    id: input.nativeFormWait?.messageId || genId12(),
    ...(input.nativeFormWait ? { form: { form_id: input.nativeFormWait.formId, agent_id: input.agentId, fields: input.nativeFormWait.fields, submitted: false },
      native_form_owner: { taskId: input.nativeFormWait.taskId, executionId: input.nativeFormWait.executionId, requestId: input.nativeFormWait.requestId } } : {}),
    ts: nowIso(),
    from: input.agentId,
    to: [USER_ID],
    text,
    turn_id: input.turnId,
    ...(produced.length ? { produced } : {}),
    terminal_status: outcome,
    ...(input.runId ? { run_id: input.runId } : {}),
    // 终态投影本身就是该回合的结束消息：落库也带 turn_end，让重放路径
    // （history reload / 轮询 reconcile）与实时 emit 语义一致，渲染层据此
    // 消费 actor 占位而不是留下悬空的三点气泡。
    turn_end: true,
    ...(input.process?.length ? { process: input.process } : {}),
    // 用量/模型自报落 metrics（宽松透传：{usage:{...}, model?}），CLI 自报
    // model 兼作 exec_meta.model（回读语义——实际用了什么就展示什么）。
    ...(input.metrics && typeof input.metrics === 'object'
      ? {
          metrics: input.metrics as GroupMessage['metrics'],
          ...((input.metrics as { model?: unknown }).model
            ? { exec_meta: { model: String((input.metrics as { model?: unknown }).model) } }
            : {}),
        }
      : {}),
    ...(input.failureKind ? { failure_kind: input.failureKind } : {}),
    ...(input.failureCode ? { failure_code: input.failureCode } : {}),
  };
  const existing = await appendMain(input.uid, input.cid, candidate, {
    senderKind: 'agent',
    senderId: input.agentId,
    agentIds: [input.agentId],
  }, false, 'projected-turn', undefined, input.authorize);
  if (existing?.deleted_at) {
    // A tombstone owns the original turn even outside the display window.
    state.backendTurns.delete(input.turnId);
    runtime.recordTaskRunOutcome(state, outcome);
    await runtime.syncStateStatus(state);
    return existing;
  }
  const msg = existing ?? candidate;
  await seedReservedActors(input.uid, input.cid, conversation.project_id || null);
  await ensureAgentMember(input.uid, input.cid, input.agentId);
  const { process: _process, ...sliceRow } = msg;
  await ensureProjectedSlices(input.uid, input.cid, sliceRow as GroupMessage, input.agentId, conversation.project_id || null);
  // A short native continuation can finish before its live subscriber
  // attaches. Invalidate the same host-filtered history as ordinary messages.
  if (!existing) runtime.broadcast({ uid: input.uid, cid: input.cid, msgId: msg.id, from: input.agentId, turnEnd: true });
  if (!existing || state.backendTurns.has(input.turnId)) {
    runtime.emit(state, {
      type: 'message',
      cid: input.cid,
      msg,
      turn_end: true,
      turn_id: input.turnId,
      ...(input.sourceMessageId ? { source_msg_id: input.sourceMessageId } : {}),
    });
  }
  state.backendTurns.delete(input.turnId);
  runtime.recordTaskRunOutcome(state, outcome);
  // Bind the durable reply before terminal projection can run. The projection
  // may finalize the observed root asynchronously, and it must carry the exact
  // reply id into the parent task rather than racing this assignment.
  if (state.taskRun) state.taskRun.lastMessageId = msg.id;
  await recordProjectedMemberRunTerminal(input, msg);
  await runtime.syncStateStatus(state);
  // 先完成终态同步，再叫 commander 汇报，避免排队中的汇报阻止运行完成。
  await enqueueActorReportIfOwed(
    input.uid,
    input.cid,
    input.runId,
    input.agentId,
    await reportActorName(input.uid, input.cid, input.runId, input.agentId),
    runtime,
  );
  if(input.authorize){const fence=await input.authorize();if(typeof fence==='function')fence();}
  return msg;
}
