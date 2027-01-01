import { createLogger } from "../../logger";
import { maskId } from "../../util/log-redact";
import { type Actor, COMMANDER_ID, readMembers } from "./state";
import type { PreparedNestedDispatchStep } from "./collaboration";
import { sequentialViolationMessage, verifySequentialStepStart } from "./member_scope";
import { evaluateWake } from "../p3394/wake-service";
import { allowLegacyGroupChatFormalAgentExecutorForTest } from "../p3394/execution-boundary";
import type { KStarDecisionRecord } from "../kstar/dispatch-decision";
import type { WakeRequestSummary } from "./visibility";
import type { CidState, GroupEvent } from "./bus";

const log = createLogger('group_chat.bus.guards');

export async function _guardSequentialPlanBeforeStart(
  state: CidState,
  prepared: PreparedNestedDispatchStep,
  runId?: string,
): Promise<{ content: string } | null> {
  if (!runId) return null;
  try {
    const { readRun, updateRun } = await import('./run_store');
    const run = await readRun(state.uid, state.cid, runId);
    if (!run || !run.requires_sequential || run.mention_order.length < 2) return null;
    const scopedSteps = (prepared.run.steps || []).filter(
      (step) => step.group_chat_run_id === runId,
    );
    const scopedStepIds = new Set(scopedSteps.map((step) => step.id));
    const foreignDependency = (prepared.step.depends_on || []).find(
      (dependencyId) => !scopedStepIds.has(dependencyId),
    );
    const plan = scopedSteps.map((step) => ({
      step_id: step.id,
      agent_id: step.actor_id || '',
      depends_on: step.depends_on || [],
    }));
    // 逐步启动校验：只看"这一步该不该放行"，
    // 不再用完整计划链去卡第一步。
    const verdict = prepared.step.group_chat_run_id !== runId
      ? {
          ok: false as const,
          reason: 'run_binding' as const,
          detail: `${prepared.step.id} is not bound to ${runId}`,
        }
      : foreignDependency
        ? {
            ok: false as const,
            reason: 'run_binding' as const,
            detail: `${prepared.step.id}<-${foreignDependency}（依赖属于其他协作运行）`,
          }
        : verifySequentialStepStart({
            requiresSequential: true,
            steps: plan,
            stepToStart: {
              step_id: prepared.step.id,
              agent_id: prepared.step.actor_id || '',
              depends_on: prepared.step.depends_on || [],
            },
          });
    if (verdict.ok) return null;
    // 纠正上限 1 轮：第一次拦下纠正；再次违规把 run 标 blocked，交回用户。
    const corrections = run.corrections || 0;
    await updateRun(state.uid, state.cid, runId, (record) => {
      record.corrections = corrections + 1;
      if (corrections >= 1) {
        record.status = 'blocked';
        record.summary = {
          contributed: record.summary?.contributed || [],
          missing: record.actors.map((actor) => ({
            agent_id: actor.agent_id,
            reason: 'sequential_not_established',
          })),
        };
      }
      return record;
    });
    const message = corrections >= 1
      ? `${sequentialViolationMessage(verdict)}（已纠正过一次，本条按阻塞结束，请调整后重新提交。）`
      : sequentialViolationMessage(verdict);
    log.warn('sequential plan rejected', {
      cid: maskId(state.cid),
      run_id: maskId(runId),
      reason: (verdict as { reason?: string }).reason,
      corrections: corrections + 1,
    });
    return {
      content: JSON.stringify({
        ok: false,
        error_code: 'sequential_not_established',
        error: message,
      }),
    };
  } catch (err) {
    // 校验本身失败不能拦住正常派发（审计能力缺失 ≠ 任务失败）。
    log.warn(`sequential guard failed cid=${maskId(state.cid)}: ${(err as Error).message}`);
    return null;
  }
}


export async function gateNestedAgentWake(
  state: CidState,
  actor: Actor,
  source: "dispatch_to" | "hand_off_to" | "run_worker",
  objective: string,
  resumeInstruction?: string,
  workflowStepId?: string,
  workflowResumeToken?: string,
  kstarDecision?: KStarDecisionRecord,
  dispatchedAssetIds?: string[],
  runId?: string,
  takeoverSourceId?: string,
  emitEvent?: (state: CidState, ev: GroupEvent) => void,
): Promise<WakeRequestSummary | null> {
  if (actor.kind !== "agent" || allowLegacyGroupChatFormalAgentExecutorForTest())
    return null;

  // Membership rule: an agent that has ALREADY
  // joined this conversation is woken directly — a repeat @ of a known member is
  // unambiguous. The FIRST time an agent enters the conversation, approval is
  // required as before. Membership is therefore the criterion, not the run: the
  // run's member list is empty at gate time (it is created from mentions), while
  // the member table is written when the user approves the first wake. Failing to
  // read members falls through to the gate, i.e. fails closed.
  try {
    // Check the run's member_agent_ids before reading conversation membership.
    if (runId) {
      const { readRun } = await import("./run_store");
      const run = await readRun(state.uid, state.cid, runId);
      if ((run?.member_agent_ids || []).includes(actor.id)) {
        log.info("wake approval skipped: agent is a member of this run", {
          cid: state.cid,
          agentId: actor.id,
          source,
          runId,
        });
        return null;
      }
    }
    // Membership must use the conversation's project hint to resolve its layout.
    const chatsFeature = await import("../chats");
    const conversation = await chatsFeature.getConversation(state.uid, state.cid).catch(() => null);
    const members = await readMembers(state.uid, state.cid, conversation?.project_id ?? null);
    if (members.actors.some((member) => member.kind === "agent" && member.id === actor.id)) {
      log.info("wake approval skipped: agent is already a member of this conversation", {
        cid: state.cid,
        agentId: actor.id,
        source,
      });
      return null;
    }
  } catch (err) {
    log.warn(`wake gate member lookup failed cid=${state.cid}: ${(err as Error).message}`);
  }

  const decision = await evaluateWake(state.uid, {
    conversationId: state.cid,
    agentId: actor.id,
    ...(actor.name ? { agentName: actor.name } : {}),
    source,
    sourceActorId: COMMANDER_ID,
    ...(takeoverSourceId ? { sourceMessageId: takeoverSourceId } : {}),
    objective,
    dispatchPayload: {
      text: objective,
      ...(dispatchedAssetIds?.length ? { asset_ids: dispatchedAssetIds } : {}),
      ...(runId ? { run_id: runId } : {}),
    },
    ...(resumeInstruction?.trim()
      ? { resumeInstruction: resumeInstruction.trim() }
      : {}),
    ...(workflowStepId ? { workflow_step_id: workflowStepId } : {}),
    ...(workflowResumeToken
      ? { workflow_resume_token: workflowResumeToken }
      : {}),
    ...(kstarDecision?.required ? { kstar_decision: kstarDecision } : {}),
  });
  const request =
    "approval" in decision ? decision.duplicate_request : decision.request;
  if (!request) return null;
  const summary: WakeRequestSummary = {
    id: request.id,
    agent_id: request.agent_id,
    ...(request.agent_name ? { agent_name: request.agent_name } : {}),
    source: request.source,
    objective: request.objective,
    status: request.status,
    ...(request.workflow_step_id
      ? { workflow_step_id: request.workflow_step_id }
      : {}),
    ...(request.workflow_resume_token
      ? { workflow_resume_token: request.workflow_resume_token }
      : {}),
  };
  if (!("approval" in decision))
    emitEvent?.(state, { type: "wake_request", cid: state.cid, request: summary });
  return summary;
}


export function pendingWakeToolResult(
  request: WakeRequestSummary,
  options: { endTurn?: boolean } = {},
) {
  const duplicate = request.status === "approved" || request.status === "executed";
  const endTurn = options.endTurn === true;
  return {
    ...(endTurn ? { endTurn: true as const } : {}),
    content: JSON.stringify({
      ok: duplicate,
      status: duplicate
        ? "wake_dispatch_already_in_progress"
        : "pending_wake_approval",
      request_id: request.id,
      agent_id: request.agent_id,
      ...(request.workflow_step_id
        ? { workflow_step_id: request.workflow_step_id }
        : {}),
      ...(request.workflow_resume_token
        ? { resume_token: request.workflow_resume_token }
        : {}),
      instruction: endTurn
        ? duplicate
          ? "This exact approved Wake hand-off is already queued or running. Your turn has ended; the Agent will reply to the user directly. Do not hand it off again or do the task yourself."
          : "Agent wake approval is pending. Your turn has ended; once the user approves, the Agent will reply to the user directly. Do not retry this hand-off or do the task yourself."
        : duplicate
          ? "This exact approved Wake dispatch is already queued or running. Do not dispatch it again; wait for its Agent result."
          : "Agent wake approval is pending. Do not retry this dispatch in the current turn; wait for the user decision.",
    }),
  };
}
