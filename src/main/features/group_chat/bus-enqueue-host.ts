import { createLogger } from "../../logger";
import { genId12, safeId } from "../../storage";
import { captureSessionAccountGuard } from "../../model/core-agent/session-store";
import { getOrInitCid } from "./bus-runtime-state";
import { assertEnqueueCurrent, releasePendingEnqueue } from "./bus-enqueue-admission";
import { USER_ID } from "./state";
import { _enqueueBody, type EnqueueBodyRuntime } from "./bus-enqueue-body";
import type { CidState } from "./bus-runtime-types";
import type { GroupMessage } from "./visibility";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.enqueue_host');

export interface EnqueueHostRuntime {
  enqueueBodyRuntime: EnqueueBodyRuntime;
  syncStateStatus: (state: CidState, forceRunning?: boolean) => Promise<void>;
  trackBackgroundWrite: (state: CidState, work: Promise<void>, label: string) => void;
  getEnqueueAdmissionGateForTest: () => (() => Promise<void>) | null;
}

export async function enqueueHostMessage(
  params: EnqueueParams,
  runtime: EnqueueHostRuntime,
  sourceScope?: GroupMessage['source_scope'],
  nativeExecutionId?: string,
): Promise<GroupMessage> {
  assertEnqueueCurrent(params);
  const { uid, cid, fromActorId } = params;
  // A historical actor reply may still settle after account switch. Capture
  // here only for new user work; routed actor work captures at queue admission.
  const accountFence = fromActorId === USER_ID ? captureSessionAccountGuard(uid) : undefined;
  const serviceFeature = await import('../a2a/service-execution-context');
  const serviceGuest = serviceFeature.isServiceGuestConversationId(cid);
  if (serviceGuest || params.serviceExecutionAdmission) {
    const service = await serviceFeature.admitServiceExecutionEnqueue(uid, params);
    if (!serviceGuest || params.internalControl || params.runId || params.dispatchTurnIds || params.attachments?.length
      || params.references?.length || params.use_selections?.length || params.member_snapshot)
      throw new Error('service_execution_enqueue_scope_denied');
    const previous = params.isCurrent;
    params.isCurrent = () => { service.assertCurrent(); return !previous || previous(); };
  }
  if (params.dispatchTurnId && !safeId(params.dispatchTurnId)) {
    throw new Error('invalid dispatch turn id');
  }
  if (params.dispatchTurnIds !== undefined) {
    if (!params.dispatchTurnIds
      || typeof params.dispatchTurnIds !== 'object'
      || Array.isArray(params.dispatchTurnIds)
      || Object.keys(params.dispatchTurnIds).length === 0
      || Object.entries(params.dispatchTurnIds).some(([recipientId, turnId]) => (
        !safeId(recipientId) || !safeId(turnId)
      ))) {
      throw new Error('invalid dispatch turn ids');
    }
  }
  if (params.dispatchTurnId && params.dispatchTurnIds) {
    throw new Error('ambiguous dispatch turn ids');
  }
  const state = getOrInitCid(uid, cid);
  if (state.terminating) {
    throw Object.assign(new Error("conversation runtime is terminating"), {
      code: "E_CONVERSATION_TERMINATING",
    });
  }
  if (!serviceGuest && !params.internalControl && !state.taskRun && (fromActorId === USER_ID || params.externalInbound === true || params.kstarTerminalProvenance)) {
    const provenance = params.kstarTerminalProvenance;
    state.taskRun = {
      runId: params.runId && (params.member_snapshot?.personal_bot_owner_id || params.member_snapshot?.direct_delivery) ? params.runId : genId12(),
      ...(params.runId && (params.member_snapshot?.personal_bot_owner_id || params.member_snapshot?.direct_delivery) ? { personalBotRun: true as const } : {}),
      ...(fromActorId === USER_ID && params.runId && params.member_snapshot?.personal_bot_root ? { freshPersonalRootSource: true as const } : {}),
      startedAtMs: Date.now(),
      status: null,
      // reuseTurnIds: [] here is AUTHORITATIVE-EMPTY, not "no receipts were
      // tracked": downstream consumers treat `reuseTurnIds !== undefined` as a
      // new-format terminal event and suppress the legacy taskRunId fallback.
      // This is sound only because the run just opened and records its reuse
      // turns in-process from here on. Persisted-dispatch recoveries never use
      // this literal: they re-derive the authoritative list from the durable
      // receipt via recoverPersistedDispatchReuseTurnIds (mismatch/not-found
      // both yield []), so [] must not be seeded for runs whose receipt
      // tracking happens outside this process.
      reuseTurnIds: [],
      ...(provenance?.taskId || provenance?.logicalRunId
        ? { taskId: provenance.taskId || provenance.logicalRunId }
        : {}),
      ...(provenance?.requirementId ? { requirementId: provenance.requirementId } : {}),
      ...(provenance?.logicalRunId ? { logicalRunId: provenance.logicalRunId } : {}),
      ...(provenance?.executionId ? { executionId: provenance.executionId } : {}),
      ...(provenance?.projectionId ? { projectionId: provenance.projectionId } : {}),
      ...(provenance?.forecastId ? { forecastId: provenance.forecastId } : {}),
      ...(provenance?.wakeRequestId ? { wakeRequestId: provenance.wakeRequestId } : {}),
    };
    if (fromActorId === USER_ID && params.externalInbound !== true) {
      const opened = state.taskRun;
      void import('../product_analytics/tracker')
        .then(({ ensureRunStarted }) => ensureRunStarted({
          userId: uid,
          rootRunId: opened.runId,
          entryKind: params.entryKind ?? 'conversation',
          occurredAtMs: opened.startedAtMs,
        }))
        .catch(() => undefined);
    }
  }
  // Mark in-flight enqueue. `isQuiescent` returns false while >0 so
  // callers waiting for "everything done" don't hit the gap between
  // a sender's running=false and the recipient.queue.push that lives
  // late in this body. Reset in `finally` to cover throws.
  state.pendingEnqueues += 1;
  try {
    const gate = runtime.getEnqueueAdmissionGateForTest();
    if (gate) await gate();
    assertEnqueueCurrent(params);
    return await _enqueueBody(params, state, runtime.enqueueBodyRuntime, accountFence, sourceScope, nativeExecutionId);
  } finally {
    releasePendingEnqueue(state);
    if (state.taskRun && (!params.isCurrent || params.isCurrent())) {
      runtime.trackBackgroundWrite(
        state,
        runtime.syncStateStatus(state),
        "post-enqueue syncStateStatus",
      );
    }
  }
}
