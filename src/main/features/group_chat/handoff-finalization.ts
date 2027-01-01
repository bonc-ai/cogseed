import type { AgentTool } from "#core-agent";
import { _toolError } from "./commander-tools";
import { logErrorRef, maskId } from "../../util/log-redact";
import { genId12, nowIso } from "../../storage";
import { COMMANDER_ID, commitHandoffState, rollbackHandoffState } from "./state";
import type { HandoffStateRollbackToken, OrchestrationLedgerInput, StateFile } from "./state";
import { settleHandoffFinalizationFailure, type PreparedNestedDispatchStep } from "./collaboration";
import * as agentsFeat from "../agents";
import type { CidState, NestedDispatchOutcome, CommanderDispatchContext } from './bus';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.handoff-finalization');

/** Reverse of `composeLlmTurnPayload`: extract the user-visible text from
 *  a `<msg from=… to=…>\nTEXT\n</msg>` envelope. Returns `null` for any
 *  payload that doesn't match the exact shape (defensive — keeps callers
 *  from treating an unwrapped or differently-encoded payload as raw text). */
export function _unwrapLlmTurnPayload(payload: string): string | null {
  const m = /^<msg from="[^"]*" to="[^"]*">\n([\s\S]*)\n<\/msg>$/.exec(payload);
  return m ? m[1] : null;
}

export function _clipForOrchestration(s: string, max = 6000): string {
  return String(s || "")
    .replace(/\0/g, "")
    .trim()
    .slice(0, max);
}

type HandoffStateHooksForTest = {
  commitHandoffState?: typeof commitHandoffState;
  rollbackHandoffState?: typeof rollbackHandoffState;
};

let _handoffStateHooksForTest: HandoffStateHooksForTest | null = null;
let _beforeHandoffStateCommitForTest: (() => void | Promise<void>) | null = null;
let _afterHandoffStateCommitForTest: (() => void | Promise<void>) | null = null;
let _beforeHandoffResumeEnqueueForTest: (() => void | Promise<void>) | null = null;

export function _setHandoffStateHooksForTest(
  hooks: HandoffStateHooksForTest | null,
): void {
  _handoffStateHooksForTest = hooks;
}

export function _setBeforeHandoffStateCommitForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _beforeHandoffStateCommitForTest = hook;
}

export function _setAfterHandoffStateCommitForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _afterHandoffStateCommitForTest = hook;
}

export function _setBeforeHandoffResumeEnqueueForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _beforeHandoffResumeEnqueueForTest = hook;
}

const HANDOFF_FINAL_ACTOR_ERROR =
  "Handoff final delivery requires a named Agent.";
const HANDOFF_STATE_ERROR = "Handoff state could not be finalized safely.";
const HANDOFF_CANCELLED_ERROR = "Handoff finalization was cancelled.";
export const HANDOFF_SETTLEMENT_INVARIANT =
  "handoff finalization settlement invariant";

function _handoffFinalizationCancelled(
  state: CidState,
  signal?: AbortSignal,
): boolean {
  return !!(signal?.aborted || state.terminating);
}

async function _commitHandoffState(
  ...args: Parameters<typeof commitHandoffState>
): ReturnType<typeof commitHandoffState> {
  return (
    _handoffStateHooksForTest?.commitHandoffState || commitHandoffState
  )(...args);
}

async function _rollbackHandoffState(
  ...args: Parameters<typeof rollbackHandoffState>
): ReturnType<typeof rollbackHandoffState> {
  return (
    _handoffStateHooksForTest?.rollbackHandoffState || rollbackHandoffState
  )(...args);
}

function _rollbackTokenFromError(
  error: unknown,
): HandoffStateRollbackToken | undefined {
  const token = (error as { rollbackToken?: unknown })?.rollbackToken;
  if (!token || typeof token !== "object") return undefined;
  return token as HandoffStateRollbackToken;
}

async function _settleHandoffFinalizationFailure(input: {
  state: CidState;
  prepared: PreparedNestedDispatchStep;
  actorId: string;
  rollbackToken?: HandoffStateRollbackToken;
}): Promise<void> {
  if (input.rollbackToken) {
    try {
      await _rollbackHandoffState(
        input.state.uid,
        input.state.cid,
        input.rollbackToken,
      );
    } catch {
      log.warn("handoff finalization rollback failed", {
        cid: maskId(input.state.cid),
        actor_id: maskId(input.actorId),
        step_id: maskId(input.prepared.step.id),
        error: logErrorRef(new Error("Handoff state rollback failed.")),
      });
    }
  }
  try {
    await settleHandoffFinalizationFailure(
      input.state.uid,
      input.state.cid,
      input.prepared.step.id,
    );
  } catch {
    log.warn("handoff finalization workflow settlement failed", {
      cid: maskId(input.state.cid),
      actor_id: maskId(input.actorId),
      step_id: maskId(input.prepared.step.id),
      error: logErrorRef(
        new Error("Handoff workflow settlement failed."),
      ),
    });
    throw new Error(HANDOFF_SETTLEMENT_INVARIANT);
  }
}

export async function finalizeHandoff(
  context: CommanderDispatchContext, prepared: PreparedNestedDispatchStep,
  outcome: Extract<NestedDispatchOutcome, { ok: true }>, requestedAgentId: string, message: string, resume: string, enqueueResume: ResumeHandoff, signal?: AbortSignal,
): ReturnType<AgentTool["execute"]> {
  const { state, currentRunId, currentTurnPayload, onTerminalHandoff } = context;
  const { uid, cid } = state;
  const finalActor = outcome.actor;
  const finalAgent =
    finalActor.kind === "agent"
      ? await agentsFeat.getAgentForChatDispatch(uid, finalActor.id).catch(() => null)
      : null;
  const finalActorId =
    finalActor.kind === "agent" ? finalActor.id : "anonymous";
  const guard = { signal, isTerminating: () => state.terminating };
  const isCurrent = () => !_handoffFinalizationCancelled(state, signal);
  let rollbackToken: HandoffStateRollbackToken | undefined;
  const fail = async (reason: string) => {
    await _settleHandoffFinalizationFailure({
      state, prepared, actorId: finalActorId, ...(rollbackToken ? { rollbackToken } : {}),
    });
    return _toolError(reason);
  };
  if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
  await _beforeHandoffStateCommitForTest?.();
  if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);

  try {
    if (!finalAgent) {
      const committed = await _commitHandoffState(uid, cid, { expectedUserMessageId: context.userMessageId, recipient_id: COMMANDER_ID, guard });
      rollbackToken = committed.rollbackToken;
      await _afterHandoffStateCommitForTest?.();
      if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
      // Keep the restored Commander floor when there is no named final actor.
      await _settleHandoffFinalizationFailure({ state, prepared, actorId: finalActorId });
      return _toolError(HANDOFF_FINAL_ACTOR_ERROR);
    }

    const finalAgentId = finalActor.id;
    const finalAgentName =
      finalAgent.name || finalActor.name || finalAgentId;
    // A recovered fallback can deliver, but cannot inherit another actor's takeover.
    const takeover = !!context.userMessageId && context.requestedResponderId === requestedAgentId && requestedAgentId === finalAgentId;
    const userGoal = _clipForOrchestration(
      _unwrapLlmTurnPayload(currentTurnPayload) || currentTurnPayload,
    );
    const handoffMessage = _clipForOrchestration(message);
    const resumeInstruction = _clipForOrchestration(resume);
    let ledger: OrchestrationLedgerInput | undefined;
    if (outcome.form && resumeInstruction) {
      ledger = {
        status: "waiting_for_form",
        blocked_on: "agent_form",
        source_tool: "hand_off_to",
        owner_agent_id: finalAgentId,
        owner_agent_name: finalAgentName,
        form_id: outcome.form.form_id,
        user_goal: userGoal,
        handoff_message: handoffMessage,
        resume_instruction: resumeInstruction,
      };
    } else if (takeover && resumeInstruction) {
      ledger = {
        status: "waiting_for_agent",
        blocked_on: "agent_handoff",
        source_tool: "hand_off_to",
        owner_agent_id: finalAgentId,
        owner_agent_name: finalAgentName,
        user_goal: userGoal,
        handoff_message: handoffMessage,
        resume_instruction: resumeInstruction,
      };
    }
    const committed = await _commitHandoffState(uid, cid, {
      expectedUserMessageId: context.userMessageId,
      requireSelectedRecipient: takeover,
      recipient_id: outcome.form || takeover ? finalAgentId : COMMANDER_ID,
      ...(ledger ? { ledger } : {}),
      guard,
    });
    rollbackToken = committed.rollbackToken;
    await _afterHandoffStateCommitForTest?.();
    if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
    if (outcome.form) return { content: outcome.payload };

    if (rollbackToken && !takeover && resumeInstruction) {
      await _beforeHandoffResumeEnqueueForTest?.();
      if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
      await enqueueResume({
        state, isCurrent,
        fromActorId: finalAgentId,
        fromActorName: finalAgentName,
        ledger: {
          version: 1,
          id: genId12(),
          kind: "suspended_orchestration",
          status: "waiting_for_agent",
          blocked_on: "agent_handoff",
          source_tool: "hand_off_to",
          owner_agent_id: finalAgentId,
          owner_agent_name: finalAgentName,
          user_goal: userGoal,
          handoff_message: handoffMessage,
          resume_instruction: resumeInstruction,
          created_at: nowIso(),
          updated_at: nowIso(),
        },
        agentResult: outcome.payload,
      });
    }
    if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
    if (currentRunId) {
      await (await import('./run_store')).recordPersonalBotFinalDelivery(
        uid, cid, currentRunId, finalActorId, outcome.workflowStepId || prepared.step.id,
      );
    }
  } catch (error) {
    rollbackToken ||= _rollbackTokenFromError(error);
    if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
    log.warn("handoff finalization state commit failed", {
      cid: maskId(cid), actor_id: maskId(finalActorId), step_id: maskId(prepared.step.id),
      error: logErrorRef(new Error("Handoff durable finalization failed.")),
    });
    return fail(HANDOFF_STATE_ERROR);
  }
  if (!isCurrent()) return fail(HANDOFF_CANCELLED_ERROR);
  onTerminalHandoff?.();
  return { content: outcome.payload, endTurn: true };
}

type ResumeHandoff = (params: {
  state: CidState;
  fromActorId: string;
  fromActorName?: string;
  ledger: NonNullable<StateFile["orchestration_ledger"]>;
  agentResult: string;
  runId?: string;
  isCurrent?: () => boolean;
}) => Promise<void>;
