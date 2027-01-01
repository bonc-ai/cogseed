/**
 * Live group-chat runtime status and collaboration gate facades.
 * Moved out of the group-chat index so the public entry is orchestration only.
 */
import { safeId } from '../../storage';
import { createLogger } from '../../logger';
import { COMMANDER_ID, USER_ID, readState, setStatus } from './state';
import { enqueue, runtimeSnapshot } from './bus';
import { readActiveCollaborationSnapshot, readCollaborationSnapshot, resolveActiveContextConflictForActor, reviewCollaborationGate as reviewGateFeature, type CollaborationSnapshot, type ResolveContextConflictSelectionInput } from './collaboration';
import { _rollbackTombstones, _ensureWritableConversationMessageFile, _tombstoneMessagesEverywhere, _resetConversationModelSessions, _retitleAfterFirstUserMessageEdit } from './message-revisions';
import { _validateAgentIdList, _validateExecutionConfigMapForSources, _executionSourceCapabilities } from './execution-config';
import {
  _submitPersistenceHooksForTest,
  _loadClaimedMessage,
  _submitConversationLockFile,
  _stableSubmitId,
  _readSubmitClaimStrict,
  _readSubmitClaimForSubmit,
  _recoverPersistedSubmit,
} from './submit-claims';

const log = createLogger('group_chat.facade');

interface GroupChatRuntimeStatus {
  processing: boolean;
  processing_since: string | null;
  in_flight: string[];
  active_turns: Array<{ actor: string; turn_id: string; msg_id?: string; started_at_ms: number }>;
  /** The live top-level turn (even while a nested member dispatch hides the
   * suspended commander from active_turns). Used only for mid-turn
   * supplements, which bind to this exact run + turn. */
  steer_turn?: { run_id: string; turn_id: string; actor: string };
  active_recipient?: string;
  /** True while a CogSeed Backend (Mate / local-CLI) task for this
   *  conversation is still executing. Backend tasks run OUTSIDE the
   *  group-chat bus, so without this the renderer's liveness model would
   *  treat a bus-quiescent conversation as idle and finalize the run early. */
  backend_active?: boolean;
  /** True when the only thing preventing this conversation from settling is the
   *  user's wake-approval decision. The run stays `running` and its actor stays
   *  `pending` until then (the bus never finalizes a run that still has pending
   *  or approved wakes, and wake expiry in turn requires an already-terminal
   *  run), so without this flag an awaiting dispatch is indistinguishable from
   *  an endlessly spinning task. Renderer shows "waiting for your decision". */
  waiting_approval?: boolean;
  collaboration?: CollaborationSnapshot;
}

export async function reviewCollaborationGate(
  userId: string,
  cid: string,
  gateId: string,
  input: { decision: 'approve' | 'reject'; reviewed_by?: string; reason?: string },
): Promise<{ ok: true; collaboration: CollaborationSnapshot | null }> {
  if (!safeId(cid)) throw new Error('invalid cid');
  if (!safeId(gateId)) throw new Error('invalid gate id');
  if (input.decision !== 'approve' && input.decision !== 'reject') throw new Error('invalid gate review decision');
  const reviewed = await reviewGateFeature(userId, cid, gateId, {
    decision: input.decision,
    reviewed_by: input.reviewed_by || 'user',
    ...(typeof input.reason === 'string' && input.reason.trim() ? { reason: input.reason.trim() } : {}),
  });
  const collaboration = reviewed.collaboration;
  if (input.decision === 'approve') {
    await enqueue({
      uid: userId,
      cid,
      fromActorId: USER_ID,
      text: 'Continue workflow',
      model_text: [
        '<collaboration-gate-resume>',
        `Gate approved: ${reviewed.gate.name}`,
        `Gate id: ${reviewed.gate.id}`,
        `Workflow run id: ${reviewed.run.id}`,
        'Continue the workflow from the shared task context. Do not repeat completed steps; choose the next unblocked step or explain if nothing remains.',
        '</collaboration-gate-resume>',
      ].join('\n'),
      forceTo: [COMMANDER_ID],
    });
  }
  return { ok: true, collaboration };
}

export async function listCollaborationConflicts(userId: string, cid: string) {
  if (!safeId(cid)) throw new Error('invalid cid');
  const collaboration = await readActiveCollaborationSnapshot(userId, cid);
  return {
    ok: true as const,
    conflicts: collaboration?.active_conflicts || [],
  };
}

export async function resolveCollaborationConflict(
  userId: string,
  cid: string,
  conflictId: string,
  input: ResolveContextConflictSelectionInput,
): Promise<{ ok: true; collaboration: CollaborationSnapshot | null }> {
  return resolveCollaborationConflictForActor(userId, cid, conflictId, input, USER_ID);
}

export async function resolveCollaborationConflictForActor(
  userId: string,
  cid: string,
  conflictId: string,
  input: ResolveContextConflictSelectionInput,
  resolvedBy: string,
): Promise<{ ok: true; collaboration: CollaborationSnapshot | null }> {
  if (!safeId(cid)) throw new Error('invalid cid');
  if (!safeId(conflictId)) throw new Error('invalid conflict id');
  if (!input || typeof input !== 'object') throw new Error('invalid conflict resolution input');
  const { decision, selected_proposal_ids, text, reason } = input;
  const resolved = await resolveActiveContextConflictForActor(userId, cid, conflictId, {
    decision,
    selected_proposal_ids,
    text,
    ...(typeof reason === 'string' ? { reason } : {}),
  }, resolvedBy);
  return { ok: true, collaboration: resolved.collaboration };
}

export async function runtimeStatus(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<GroupChatRuntimeStatus> {
  if (!safeId(cid)) return { processing: false, processing_since: null, in_flight: [], active_turns: [], backend_active: false, waiting_approval: false };
  try {
    const state = await readState(userId, cid, projectIdHint);
    const runtime = runtimeSnapshot(userId, cid);
    const diskInFlight = Array.isArray(state.in_flight)
      ? state.in_flight.filter(Boolean)
      : [];
    // CogSeed Backend (Mate / local-CLI) tasks run OUTSIDE the group-chat
    // bus: while one is active for this conversation the bus can be quiescent
    // even though the turn is still executing (imported-session continuation
    // dispatches long work there). This endpoint feeds the renderer's
    // liveness model (`/runtime` polling + history `processing`), so surface
    // backend tasks here or the UI finalizes the run prematurely, drops the
    // running indicator, and never rediscovers the in-flight turn.
    let backendActive = false;
    let backendAgents: string[] = [];
    let backendTurns: Array<{ actor: string; turn_id: string; started_at_ms: number }> = [];
    // 等待唤醒批准 ≠ 执行中（真机症状：用户以为会话已结束，侧栏一直转圈）。
    // 互相等待的证据链：bus 的收口门槛在本 run 还有 pending/approved 唤醒时
    // **直接 return**（bus.ts 收口段），wake-service 又只在 run 已终态时才判死
    // （expireUndispatchableWakeRequests）——run 停在 running、actor 停在 pending。
    // 此时该 run 的 backend task 仍处 running：backendActive=true 让 processing
    // 恒真，并且挡住下面的孤儿自愈，于是永远转圈、重启也不消。
    // 口径与既有的 `waiting_user` 修复一致：等用户决定不是"在跑"。
    // 「等用户批准」：只读索引（wake-store 里按 TTL 缓存整文件解析，热路径安全），
    // 刻意不用 wake-service 的 listWakeRequests——它会跑 reconcile（写盘 + 对账），
    // 读端点不该有副作用。**不要求同时有执行中任务**：run/actor/wake 互等的会话
    // 可能一个任务都不在执行（本机就有挂了三天、彻底安静的存量），那种情况更要
    // 如实显示"在等你"，而不是什么都不说。
    let approvalIndex: { conversations: Set<string>; runs: Set<string> } =
      { conversations: new Set<string>(), runs: new Set<string>() };
    try {
      const { pendingApprovalIndex } = await import('../p3394/wake-store');
      approvalIndex = await pendingApprovalIndex(userId);
    } catch { /* 读不到：按原口径（不豁免），宁可显示活跃 */ }
    const waitingApproval = approvalIndex.conversations.has(cid);
    const isRunWaitingApproval = (task: unknown): boolean => {
      const runId = String((task as { groupChatRunId?: string }).groupChatRunId || '');
      return !!runId && approvalIndex.runs.has(runId);
    };
    try {
      const { listCogSeedTasks } = await import('../cogseed_backend/task-store');
      const { isCogSeedTaskExecutingStatus } = await import('../cogseed_backend/lifecycle');
      const tasks = await listCogSeedTasks(userId);
      // 只认「执行中」（created/queued/running）。此前按"非终态"黑名单过滤，
      // 把 `waiting_user`（已停止、等用户回话）也算作活跃，导致会话
      // processing 恒为 true：发送按钮卡在停止态、后续消息被排队
      // （2026-09-11 claude spawn 失败后实机复现）。
      const executing = (Array.isArray(tasks) ? tasks : []).filter((t) => (
        t && t.conversationId === cid
        && isCogSeedTaskExecutingStatus(t.status)
      ));
      // 只把"真的在执行"的任务算作活跃：绑定的 run 正等唤醒批准的那些不算
      // （见上方 waitingApproval 注释），否则 processing 恒真、侧栏一直转圈。
      const active = executing.filter((t) => !isRunWaitingApproval(t));
      backendActive = active.length > 0;
      backendAgents = Array.from(new Set(
        active.map((t) => t.agentId).filter((a): a is string => !!a),
      ));
      backendTurns = active.map((t) => {
        const startedMs = Date.parse(String(t.executionStartedAt || (t.lastResumeRequestId ? t.updatedAt : t.createdAt) || ''));
        return {
          actor: String(t.agentId || ''),
          turn_id: (t.executionId || t.taskId) + (t.lastResumeRequestId ? '-' + t.lastResumeRequestId : ''),
          started_at_ms: Number.isFinite(startedMs) ? startedMs : 0,
        };
      }).filter((t) => t.actor && t.turn_id);
    } catch (err) {
      log.warn(`backend task status unavailable user=${userId} cid=${cid}: ${(err as Error).message}`);
    }
    const collaboration = await readCollaborationSnapshot(userId, cid).catch((err) => {
      log.warn(`collaboration snapshot unavailable user=${userId} cid=${cid}: ${(err as Error).message}`);
      return null;
    });
    const collaborationPart = collaboration ? { collaboration } : {};
    // The conversation floor — included so a renderer reload / recovery poll
    // restores the composer target (the agent the commander handed off to)
    // instead of dropping back to the commander until the next state_changed.
    const floor = state.active_recipient ? { active_recipient: state.active_recipient } : {};
    if ((state.status === 'running' || diskInFlight.length > 0) && !runtime.processing && !backendActive) {
      log.warn(`healing orphan running state user=${userId} cid=${cid} status=${state.status} in_flight=${diskInFlight.join(',')}`);
      await setStatus(userId, cid, 'idle');
      return { processing: false, processing_since: null, in_flight: [], active_turns: [], backend_active: false, waiting_approval: waitingApproval, ...collaborationPart, ...floor };
    }
    const inFlight = Array.from(new Set([
      ...diskInFlight,
      ...runtime.inFlight,
      ...backendAgents,
    ].filter(Boolean)));
    const processing = state.status === 'running' || inFlight.length > 0 || runtime.processing || backendActive;
    return {
      processing,
      processing_since: processing ? (state.last_active_at || null) : null,
      in_flight: inFlight,
      active_turns: [...runtime.activeTurns, ...backendTurns],
      ...(runtime.topTurn ? { steer_turn: runtime.topTurn } : {}),
      backend_active: backendActive,
      waiting_approval: waitingApproval,
      ...collaborationPart,
      ...floor,
    };
  } catch {
    return { processing: false, processing_since: null, in_flight: [], active_turns: [], backend_active: false, waiting_approval: false };
  }
}
