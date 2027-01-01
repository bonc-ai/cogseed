import { logErrorRef, maskId } from "../../util/log-redact";
import { safeId } from "../../storage";
import { listWakeRequests, rejectWakeRequest, resetWakeApproval } from "../p3394/wake-service";
import { createLogger } from '../../logger';
import type { RunRecord } from './run_store';

const log = createLogger('group_chat.run-stop');

// ── Abort ────────────────────────────────────────────────────────────────

export interface AbortRunOptions {
  runId: string;
  agentIds?: string[];
  reason?: 'member_removed' | 'user_stopped';
}

/**
 * Whether a conversation-wide stop owns this Run. Running work is always
 * included; a `blocked` Run is only included while its blocked actor can still
 * be waiting for the user (a suspended form is not a finished outcome).
 * Completed/failed Runs keep their outcome and are never retroactively stopped.
 */
export function conversationStopApplies(
  record: Pick<RunRecord, "status" | "actors"> | null | undefined,
): boolean {
  return !!record && (
    record.status === "running"
    || (record.status === "blocked"
      && record.actors.some(
        (actor) => actor.terminal === "blocked" && actor.reason === "waiting_user",
      ))
  );
}

export async function blockMemberRemovedDependents(
  uid: string,
  cid: string,
  runId: string,
  removedAgentIds: string[],
): Promise<void> {
  if (!removedAgentIds.length) return;
  const collaboration = await import('./collaboration');
  const workflow = await collaboration.readActiveWorkflowRun(uid, cid);
  if (!workflow) return;
  const scopedSteps = workflow.steps.filter((step) => step.group_chat_run_id === runId);
  if (!scopedSteps.length) return;
  const removedAgents = new Set(removedAgentIds);
  const removedStepIds = new Set(
    scopedSteps
      .filter((step) => !!step.actor_id && removedAgents.has(step.actor_id))
      .map((step) => step.id),
  );
  if (!removedStepIds.size) return;

  const blockedStepIds = new Set<string>();
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const step of scopedSteps) {
      if (removedStepIds.has(step.id) || blockedStepIds.has(step.id)) continue;
      if (step.status !== 'pending' && step.status !== 'blocked') continue;
      if (!(step.depends_on || []).some((id) => removedStepIds.has(id) || blockedStepIds.has(id))) continue;
      blockedStepIds.add(step.id);
      expanded = true;
    }
  }

  const { recordRunActorTerminal } = await import('./run_store');
  for (const step of scopedSteps) {
    const directlyRemoved = removedStepIds.has(step.id);
    const downstreamBlocked = blockedStepIds.has(step.id);
    if (!directlyRemoved && !downstreamBlocked) continue;
    if (step.status === 'pending' || step.status === 'blocked') {
      await collaboration.skipWorkflowStep(uid, cid, workflow.id, step.id, 'member_removed');
    }
    if (downstreamBlocked && step.actor_id && safeId(step.actor_id)) {
      await recordRunActorTerminal(uid, cid, runId, step.actor_id, {
        terminal: 'blocked',
        reason: 'member_removed',
        messages: 0,
        artifacts: [],
      });
    }
  }
}

async function rejectRunWakeRequests(
  uid: string,
  cid: string,
  runId: string,
  targets: ReadonlySet<string>,
  reason: string,
): Promise<void> {
  const wakes = await listWakeRequests(uid, cid);
  for (const request of wakes) {
    if (request.dispatch_payload.run_id !== runId) continue;
    if (targets.size > 0 && !targets.has(request.agent_id)) continue;
    if (request.status !== 'pending' && request.status !== 'approved') continue;
    if (request.status === 'approved') {
      await resetWakeApproval(uid, request.id, reason);
    }
    await rejectWakeRequest(uid, request.id, reason);
  }
}

export async function persistScopedStop(uid: string, cid: string, options: AbortRunOptions, finishInProgress: boolean) {
  const runId = options.runId;
  if (!safeId(runId)) throw new Error('invalid run id');
  const agentIds = Array.from(new Set(options.agentIds));
  if (agentIds.some(id => !safeId(id)) || (options.reason === 'member_removed' && !agentIds.length)) {
    throw new Error('invalid run abort actors');
  }
  const fullRun = agentIds.length === 0;
  const targets = new Set(agentIds);
  const { canStopRun, readRun, stopRun } = await import('./run_store');
  const record = await readRun(uid, cid, runId);
  if (!record) throw new Error(`collaboration durable stop persistence failed: ${runId}`);
  // A replay of a full stop may need to finish the original run's cleanup.
  if (!canStopRun(record, fullRun, finishInProgress) && !(fullRun && record.status === 'stopped')) return;
  const { captureOriginalBackgroundStop } = await import('../p3394_bridge/background-recovery');
  const deliverOriginalStop = await captureOriginalBackgroundStop(uid, cid, runId, targets);
  const stopReason = options.reason || (agentIds.length ? 'member_removed' : 'user_stopped');
  // 先拒 Wake、再停 run：唤醒对账会把「run 已终态 / actor 已终态」的请求判成
  // expired（那是系统自动判死的语义），若先停 run 就会盖掉这里更准确的用户决定
  // 理由（user_stopped / member_removed）。此刻 run 还是 running、actor 还是
  // pending，所以显式拒绝不会被自动判死抢走。
  try {
    await rejectRunWakeRequests(uid, cid, runId, targets, stopReason);
  } catch (err) {
    log.warn('run-scoped Wake rejection failed', { error: logErrorRef(err) });
  }
  const stopped = await stopRun(uid, cid, runId, {
    ...(agentIds.length ? { agentIds } : {}),
    reason: stopReason,
    terminal: options.reason === 'member_removed' ? 'removed' : 'stopped',
    finishInProgress,
  });
  if (!stopped) throw new Error(`collaboration durable stop persistence failed: ${runId}`);
  // A one-off invitation is represented by a waiting Run plus durable
  // pending_collaboration_invite state. Stopping that Run must retire the
  // invitation too; otherwise later "确认/取消" messages are rejected as
  // stale submissions and the waiting prompt stays actionable in the UI.
  if (record.input_snapshot.collaboration_invite && !record.input_snapshot.direct_delivery) {
    try {
      const { clearPendingCollaborationInviteForRun } = await import('./state');
      await clearPendingCollaborationInviteForRun(uid, cid, runId);
    } catch (err) {
      log.warn('stopped invitation cleanup failed', { cid: maskId(cid), run_id: maskId(runId), error: logErrorRef(err) });
    }
  }
  if (stopped.status !== (fullRun ? 'stopped' : 'running')) return;
  return { runId, agentIds, fullRun, targets, deliverOriginalStop };
}

export async function stopConversationRuns(uid: string, cid: string): Promise<void> {
  // 会话 Stop 同时耐久停止仍在运行的 run，不能只清内存。复用 run 作用域的
  // 停止与 Wake 拒绝，使会话级和 run 级停止保持一致。
  try {
    const { listRunIds, readRun, stopRun } = await import('./run_store');
    const runIds = await listRunIds(uid, cid);
    for (const runId of runIds) {
      const record = await readRun(uid, cid, runId);
      if (!conversationStopApplies(record)) continue;
      // 与 run 作用域同一顺序：先拒 Wake（保住 user_stopped 这个用户决定理由），
      // 再停 run；否则「run 已终态」的自动判死会盖掉它。
      try {
        await rejectRunWakeRequests(uid, cid, runId, new Set(), 'user_stopped');
      } catch (err) {
        log.warn('session abort Wake rejection failed', { error: logErrorRef(err) });
      }
      const deliverOriginalStop=await(await import('../p3394_bridge/background-recovery')).captureOriginalBackgroundStop(uid,cid,runId,new Set());
      const stopped = await stopRun(uid, cid, runId, {
        reason: 'user_stopped',
        terminal: 'stopped',
      });
      if (!stopped) {
        log.warn('session abort durable run stop failed', { run_id: maskId(runId) });
        continue;
      }
      if (record?.input_snapshot.collaboration_invite && !record.input_snapshot.direct_delivery) {
        try {
          const { clearPendingCollaborationInviteForRun } = await import('./state');
          await clearPendingCollaborationInviteForRun(uid, cid, runId);
        } catch (err) {
          log.warn('session abort invitation cleanup failed', { cid: maskId(cid), run_id: maskId(runId), error: logErrorRef(err) });
        }
      }
      if (stopped.status === 'stopped') await deliverOriginalStop();
    }
  } catch (err) {
    log.warn('session abort durable run stop failed', { error: logErrorRef(err) });
  }
}

export async function cancelConversationSessions(cid: string): Promise<number> {
  let abortedModelSessions = 0;
  // The worker map may no longer expose a live model controller. Also abort the
  // model client's active session registry for this conversation: gconv-<cid>
  // and every gmember-<cid>-<agent>.
  try {
    const model = await import("../../model/client");
    const abortByCid = (
      model as {
        abortActiveSessionsForConversation?: (cid: string) => number;
      }
    ).abortActiveSessionsForConversation;
    if (typeof abortByCid === "function")
      abortedModelSessions = abortByCid(cid);
  } catch (err) {
    log.warn(
      `abort model-session fallback failed cid=${cid}: ${(err as Error).message}`,
    );
  }
  // Abandon any pending custom-connector install confirmation for this
  // conversation — the agent that requested it is being stopped.
  try {
    const installConfirm = await import("../connectors/install_confirm");
    installConfirm.cancelForCid(cid);
  } catch {
    /* feature stripped / not loaded */
  }
  // Abandon any pending bash risk-permission prompt for this conversation and
  // drop its run-scoped grants — the agent that requested it is being stopped.
  try {
    const bashPermissions =
      await import("../../model/core-agent/bash-permissions");
    bashPermissions.cancelForCid(cid);
  } catch {
    /* not loaded */
  }
  return abortedModelSessions;
}

export async function cancelRunTasks(
  uid: string, cid: string, runId: string, targets: ReadonlySet<string>,
): Promise<boolean> {
  try {
    const [{ listCogSeedTasks }, { cogseedRuntimeController }] = await Promise.all([
      import('../cogseed_backend/task-store'),
      import('../cogseed_backend/runtime-controller'),
    ]);
    const tasks = await listCogSeedTasks(uid);
    const activeStatuses = new Set(['planned', 'created', 'queued', 'running', 'background', 'waiting_user', 'recoverable']);
    const matches = tasks.filter((task) => (
      task.conversationId === cid
      && task.groupChatRunId === runId
      && activeStatuses.has(task.status)
      && (!targets.size || (!!task.agentId && targets.has(task.agentId)))
    ));
    const results = await Promise.allSettled(matches.map((task) => (
      cogseedRuntimeController.cancelCogSeedTask(uid, task.taskId)
    )));
    const failed = results.filter((result, index) => result.status === 'rejected'
      || result.value?.taskId !== matches[index].taskId || result.value.ownerId !== uid
      || !['cancelled', 'completed', 'failed'].includes(result.value.status)).length;
    if (failed) log.warn('run-scoped backend cancellation incomplete', { failed, total: matches.length });
    return failed === 0;
  } catch (err) {
    log.warn('run-scoped backend cancellation failed', { error: logErrorRef(err) });
    return false;
  }
}
