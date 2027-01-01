import { createLogger } from "../../logger";
import { maskId } from "../../util/log-redact";
import { dispatchSlots } from "../../util/locks";
import { genId12 } from "../../storage";
import { captureSessionAccountGuard } from "../../model/core-agent/session-store";
import type { Actor } from "./state";
import type { WorkerState, QueueItem, CidState } from "./bus-runtime-types";
import type { KStarDecisionRecord } from "../kstar/dispatch-decision";
import type { P3394ParentInvocationBinding } from "../p3394_bridge/outbound-outbox";
import type { ActorTurnResult, NestedDispatchOutcome } from "./bus-turn-types";
import {
  abortSourceFromSignal, buildNestedAbortOutcome, buildWorkerErrorPayload,
  buildWorkerResultPayload, completeNestedDispatchOutcome, rejectNestedResult,
  uncertainNestedDispatchOutcome,
} from "./bus-nested-outcomes";

const log = createLogger('group_chat.bus.nested-dispatch');

interface CheckNestedAdmissionInput {
  runId: string;
  actor: Actor;
  state: CidState;
  dispatchTurnId: string;
  outputDelivery: "final" | "process";
  workflowStepId: string;
}

interface PrepareNestedWorkerInput {
  executionFence: () => void;
  state: CidState;
  actor: Actor;
  ac: AbortController;
  runId: string;
  parentSignal: AbortSignal;
  parentInvocation: P3394ParentInvocationBinding;
  task: string;
  dispatchTurnId: string;
  parentToolProgress: QueueItem['parentToolProgress'];
  receptionSourceActorId: string;
  outputDelivery: "final" | "process";
  kstarDecision: KStarDecisionRecord;
  workflowStepId: string;
  attachments: string[];
  dispatchedAssetIds: string[];
}

export interface NestedDispatchDeps {
  admitActorExecution: <T>(state: CidState, w: WorkerState, item: QueueItem, commit: () => T) => Promise<T>;
  checkNestedAdmission: (input: CheckNestedAdmissionInput) => Promise<{ executionRetryOperationId?: string } | NestedDispatchOutcome>;
  emitStateChanged: (state: CidState) => Promise<void>;
  hasUncertainSubmission: (uid: string, cid: string, runId?: string) => Promise<boolean>;
  prepareNestedWorker: (input: PrepareNestedWorkerInput) => { w: WorkerState; item: QueueItem; abortFromParent: () => void };
  resolveNestedAgent: (actor: Actor, state: CidState, workflowStepId: string) => Promise<NestedDispatchOutcome | undefined>;
  runActorTurn: (state: CidState, w: WorkerState, item: QueueItem, turnStartedAt: number) => Promise<ActorTurnResult>;
}

export async function runNestedDispatch(
  state: CidState,
  deps: NestedDispatchDeps,
  parentSignal: AbortSignal | undefined,
  actor: Actor,
  task: string,
  attachments?: string[],
  outputDelivery: "final" | "process" = "process",
  kstarDecision?: KStarDecisionRecord,
  workflowStepId?: string,
  dispatchedAssetIds?: string[],
  runId?: string,
  receptionSourceActorId?: string,
  parentInvocation?: P3394ParentInvocationBinding,
  parentToolProgress?: NonNullable<import('#core-agent').ToolContext['emitProgress']>,
  sourceFence?: () => void,
): Promise<NestedDispatchOutcome> {
  const executionFence = sourceFence || captureSessionAccountGuard(state.uid);
  executionFence();
  if (await deps.hasUncertainSubmission(state.uid, state.cid, runId)) {
    return uncertainNestedDispatchOutcome(actor, workflowStepId);
  }
  if (actor.kind === 'agent' && runId) {
    await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(
      state.uid, state.cid, runId, actor.id, outputDelivery === 'final',
    );
  }
  const dispatchTurnId = genId12();
  const admission = await deps.checkNestedAdmission({ runId, actor, state, dispatchTurnId, outputDelivery, workflowStepId });
  if ('ok' in admission) return admission;
  const { executionRetryOperationId } = admission;
  // A named agent must be a roster member so its handed-back bubble renders with
  // proper attribution. The old async dispatch path seeded this via enqueue's
  // `to` resolution; the in-process path seeds it here. Anonymous workers
  // (kind:'worker') are intentionally never roster members.
  const rosterFailure = await deps.resolveNestedAgent(actor, state, workflowStepId);
  if (rosterFailure) return rosterFailure;
  const ac = new AbortController();
  // Synthetic, throwaway WorkerState — runActorTurn only reads uid/cid/actor +
  // abortController off it on the worker path; it is never added to
  // state.workers, so quiescence / abort enumeration / the scheduler ignore it.
  const { w, item, abortFromParent } = deps.prepareNestedWorker({
    executionFence, state, actor, ac, runId, parentSignal, parentInvocation, task, dispatchTurnId,
    parentToolProgress, receptionSourceActorId, outputDelivery, kstarDecision, workflowStepId,
    attachments, dispatchedAssetIds
  });
  // Bound concurrent nested dispatches: when the commander fans out several
  // run_worker/dispatch_to calls concurrently in one turn,
  // dispatchSlots caps how many actually run at once — the bound that replaces
  // the global slot these nested runs skip. Acquired only here
  // (the commander dispatches; workers/agents have no dispatch tools), so it is
  // never re-entrant → no deadlock.
  const surfaced = actor.kind === "agent";
  const nestedAbortSource = () => abortSourceFromSignal(ac.signal) || w.abortSource;
  // Record the real slot wait in the existing worker map for strict impact.
  state.nestedWorkers.set(item.turnId, { worker: w, ...(runId ? { runId } : {}), agentId: actor.id });
  let releaseDispatch: (() => void) | undefined;
  try {
    const [, release] = await dispatchSlots.acquire();
    releaseDispatch = release;
    const nestedTurnStartedAtMs = Date.now();
    if (surfaced) {
      state.nestedTurns.set(item.turnId, { actor: actor.id, turn_id: item.turnId,
        msg_id: item.msgId, started_at_ms: nestedTurnStartedAtMs, order: ++state.nextTurnOrder });
      await deps.emitStateChanged(state);
    }
    let r: ActorTurnResult;
    try {
      if (actor.kind === 'agent' && runId && outputDelivery === 'final') {
        const policy = await import('../personal_bot_collaboration');
        const context = await policy.buildPersonalBotFinalDeliveryContext(
          state.uid, state.cid, runId, actor.id, dispatchTurnId,
        );
        // Recheck after async membership/slot preparation before the model sees
        // any host facts; a late stop or changed binding must still fail closed.
        await policy.assertPersonalBotCollaborationDispatch(state.uid, state.cid, runId, actor.id, true);
        if (context) item.llmPayload = `${item.llmPayload}\n\n${context}`;
      }
      // Nested dispatch bypasses runTurn. Re-admit only after the slot and
      // final host-context preparation; never hold this mutex while waiting
      // for a slot, model, tools, or the nested outcome.
      await deps.admitActorExecution(state, w, item, () => undefined);
      r = await deps.runActorTurn(state, w, item, nestedTurnStartedAtMs);
    } catch {
      const message = "Nested dispatch failed unexpectedly.";
      log.warn("nested dispatch failed unexpectedly", {
        cid: maskId(state.cid),
        actor_id: maskId(actor.id),
        actor_kind: actor.kind,
      });
      const abortSource = nestedAbortSource();
      if (abortSource) {
        return completeNestedDispatchOutcome(
          buildNestedAbortOutcome({
            actor,
            ...(workflowStepId ? { workflowStepId } : {}),
            source: abortSource,
          }),
        );
      }
      const payload = buildWorkerErrorPayload(actor.name || actor.id, message, {
        ...(workflowStepId ? { workflowStepId } : {}),
        aborted: false,
        failureCode: "nested_dispatch_error",
        retryable: false,
      });
      return completeNestedDispatchOutcome({
        ok: false,
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        text: "",
        produced: [],
        failureCode: "nested_dispatch_error",
        retryable: false,
        infrastructureFailure: true,
        payload,
      });
    }
    // Abort may have made the visible result silent. Its actual post-wire
    // diagnosis still precedes generic user/group/parent abort conversion.
    if (r.kind === 'completed' && (r.gatewayDeliveryPhase === 'uncertain'
      || r.persistedMsg?.failure_code === 'p3394_execution_uncertain'
      || (r.outcome.kind === 'persist' && r.outcome.failureCode === 'p3394_execution_uncertain'))) {
      return uncertainNestedDispatchOutcome(actor, workflowStepId, { turnId: dispatchTurnId,
        ...(executionRetryOperationId ? { retryOperationId: executionRetryOperationId } : {}) });
    }
    if (r.kind === "completed" && r.aborted) {
      const abortSource = nestedAbortSource();
      if (abortSource) {
        return completeNestedDispatchOutcome(
          buildNestedAbortOutcome({
            actor,
            ...(workflowStepId ? { workflowStepId } : {}),
            source: abortSource,
            text: r.text,
            produced: r.produced,
          }),
        );
      }
      const text = r.text || "";
      const message = text
        ? `Worker turn was aborted.\n\nPartial result:\n${text}`
        : "Worker turn was aborted.";
      const payload = buildWorkerErrorPayload(
        actor.name || actor.id,
        message,
        {
          ...(workflowStepId ? { workflowStepId } : {}),
          aborted: true,
          failureCode: "nested_abort",
          retryable: false,
        },
      );
      return completeNestedDispatchOutcome({
        ok: false,
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        text,
        produced: r.produced,
        failureCode: "nested_abort",
        retryable: false,
        payload,
      });
    }
    if (r.kind !== "completed") return rejectNestedResult(r, nestedAbortSource, actor, workflowStepId);
    const completedAbortSource = nestedAbortSource();
    const externalExecutionUncertain = r.persistedMsg?.failure_code === 'p3394_execution_uncertain'
      || (r.outcome.kind === 'persist' && r.outcome.failureCode === 'p3394_execution_uncertain');
    if (completedAbortSource?.kind === "coordinator" && !externalExecutionUncertain) {
      return completeNestedDispatchOutcome(
        buildNestedAbortOutcome({
          actor,
          ...(workflowStepId ? { workflowStepId } : {}),
          source: completedAbortSource,
          text: r.text,
          produced: r.produced,
        }),
      );
    }
    if (r.errText) {
      const failureCode = externalExecutionUncertain ? "p3394_execution_uncertain"
        : r.persistedMsg?.failure_code || "nested_worker_error";
      const partial =
        r.text && r.text.trim()
          ? `${r.errText}\n\nPartial result:\n${r.text}`
          : r.errText;
      const payload = buildWorkerErrorPayload(
        actor.name || actor.id,
        partial,
        {
          ...(workflowStepId ? { workflowStepId } : {}),
          aborted: false,
          failureCode,
          retryable: false,
        },
      );
      return completeNestedDispatchOutcome({
        ok: false,
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        text: r.text || "",
        produced: r.produced,
        failureCode,
        retryable: false,
        ...(r.infrastructureFailure ? { infrastructureFailure: true } : {}),
        payload,
      });
    }
    const text = r.text || "";
    const produced = r.produced;
    const form = r.outcome.kind === "persist" ? r.outcome.form : undefined;
    const payload = buildWorkerResultPayload(
      actor.name || actor.id,
      text,
      produced,
      form,
      workflowStepId,
    );
    return completeNestedDispatchOutcome({
      ok: true,
      actor,
      ...(workflowStepId ? { workflowStepId } : {}),
      text,
      produced,
      ...(form ? { form } : {}),
      ...(r.backgroundAccepted ? { backgroundAccepted: true as const } : {}),
      ...(r.originalAcceptancePending?{originalAcceptancePending:true as const}:{}),
      payload,
    });
  } finally {
    state.nestedWorkers.delete(item.turnId);
    if (parentSignal)
      parentSignal.removeEventListener("abort", abortFromParent);
    try { if (surfaced) {
      // Turn ended (its bubble was already emitted + consumed the placeholder
      // inside runActorTurn). Drop the mirror and re-emit so the commander
      // re-enters active_turns for its post-dispatch synthesis (dispatch_to), or
      // the renderer's sweep clears any stray empty bubble (hand_off ends here).
      state.nestedTurns.delete(item.turnId);
      await deps.emitStateChanged(state);
    }
    } finally { releaseDispatch?.(); }
  }
}
