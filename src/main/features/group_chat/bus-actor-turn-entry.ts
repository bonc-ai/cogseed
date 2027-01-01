import { createLogger } from "../../logger";
import { logErrorRef, maskId } from "../../util/log-redact";
import { t } from "../../i18n";
import type { P3394ParentInvocationBinding } from "../p3394_bridge/outbound-outbox";
import type { Actor } from "./state";
import { markInFlight } from "./state";
import { startPreparedNestedDispatchStep } from "./collaboration";
import { admitPreparedActorExecution } from "./actor-execution-admission";
import type { ProcessCollector } from "../chat_events/process-persist";
import type { TurnLeaseMonitor } from "./coordinator_runtime";
import { decodeSubmission } from "./router";
import * as planExecutor from "./plan_executor";
import { mergeProcessTrail, type ProcessItem } from "./turn-process";
import { createProcessCollector } from "../chat_events/process-persist";
import type { CidState, WorkerState, QueueItem, GroupEvent } from "./bus-runtime-types";
import type { ActorTurnResult } from "./bus-turn-types";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.actor_turn');

export interface ActorTurnRuntime extends Pick<typeof import('./bus'),
  | 'actorTurnResultSources' | 'admitActorExecution' | 'emit' | '_syncStateStatus' | 'abort'
  | 'observedTaskBridge' | 'completeNativeFormTurn' | 'recordMemberRunTurnResult'
  | 'checkActorAdmission' | 'createCoordinatorSettlement'
  | 'prepareActorContext' | 'prepareActorExecution' | 'executeActorModel' | 'finishActorDelivery'
> {
  getActorTurnPreBodyHookForTest: () => ((state: CidState, actor: Actor, item: QueueItem) => Promise<void>) | null;
}

export async function runActorTurn(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  runtime: ActorTurnRuntime,
): Promise<ActorTurnResult> {
  await runtime.admitActorExecution(state, w, item, () => undefined);
  let sources = runtime.actorTurnResultSources.get(state);
  if (!sources) runtime.actorTurnResultSources.set(state, sources = new Map());
  const previous = sources.get(item.turnId);
  sources.set(item.turnId, { actorId: item.actor.id, messageId: item.msgId, runId: item.runId });
  try {
    if ((await import('../a2a/service-execution-context')).isServiceGuestConversationId(state.cid))
      return await runServiceActorTurn(state, w, item, runtime);
    return await runActorTurnWithResultSource(state, w, item, turnStartedAt, runtime);
  } finally {
    if (previous) sources.set(item.turnId, previous);
    else sources.delete(item.turnId);
    if (!sources.size) runtime.actorTurnResultSources.delete(state);
  }
}

export async function runServiceActorTurn(state: CidState, w: WorkerState, item: QueueItem, runtime: ActorTurnRuntime): Promise<ActorTurnResult> {
  if (!item.serviceExecutionFence) throw new Error('service_execution_host_admission_required');
  item.serviceExecutionFence();
  const feature = await import('../a2a/service-execution-context');
  const scope = await feature.resolveServiceExecutionContext(state.uid, state.cid);
  if (!scope || item.nested || item.runId || item.actor.kind !== 'agent' || item.actor.id !== scope.record.targetBotId
    || item.turnId !== scope.record.dispatchTurnId || item.msgId !== scope.record.sourceMessageId
    || item.fromActorId !== scope.record.sourceActorId) throw new Error('service_execution_turn_mismatch');
  const rows = await (await import('../chats')).getMessages(state.uid, state.cid, 100_000);
  const source = rows.find(row => row.id === scope.record.sourceMessageId);
  scope.assertCurrent();
  if (!source || source.from !== scope.record.sourceActorId || source.to.length !== 1 || source.to[0] !== item.actor.id)
    throw new Error('service_execution_source_mismatch');
  const controller = (await import('../cogseed_backend/runtime-controller')).cogseedRuntimeController;
  const task = await controller.startCogSeedTask(state.uid, { requestId: scope.record.requestId, task: source.text,
    conversationId: state.cid, agentId: item.actor.id, executionKind: 'cogseed-native',
    workingDir: scope.grant.execution.workspaceRoot, allowedSkillIds: [], executionRoute: 'legacy',
    groupChatSourceMessageId: item.msgId, groupChatTurnId: item.turnId, groupChatActorKind: 'agent',
    isCurrent: () => { item.serviceExecutionFence!(); scope.assertCurrent(); return !w.abortController?.signal.aborted; },
  });
  const abort = () => { void controller.cancelCogSeedTask(state.uid, task.taskId).catch(() => {}); };
  w.abortController?.signal.addEventListener('abort', abort, { once: true });
  try {
    if (w.abortController?.signal.aborted) abort();
    await controller.waitForTaskTurn(state.uid, task.taskId);
    const latest = await (await import('../cogseed_backend/task-store')).readCogSeedTask(state.uid, task.taskId);
    const messages = await (await import('../chats')).getMessages(state.uid, state.cid, 100_000);
    const output = messages.find(row => row.from === item.actor.id && row.turn_id === item.turnId && row.turn_end === true);
    const status = latest?.status === 'completed' ? 'completed' : latest?.status === 'waiting_user' ? 'waiting_input'
      : latest?.status === 'cancelled' ? 'cancelled' : 'failed';
    if (!output) runtime.emit(state, { type: 'turn_silent', cid: state.cid, actor: item.actor.id, turn_id: item.turnId, source_msg_id: item.msgId });
    return { kind: 'completed', text: output?.text || '', produced: [],
      outcome: output ? { kind: 'persist', text: output.text } : { kind: 'silent' }, persistedMsg: output ?? null,
      aborted: status === 'cancelled', terminalStatus: status };
  } finally {
    w.abortController?.signal.removeEventListener('abort', abort);
    await markInFlight(state.uid, state.cid, item.actor.id, false);
    await runtime._syncStateStatus(state);
  }
}

export async function runActorTurnWithResultSource(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  runtime: ActorTurnRuntime,
): Promise<ActorTurnResult> {
  const denied = await runtime.checkActorAdmission(item, w, state);
  if (denied) return denied;
  const stepId = item.workflow_step_id;
  const processItems: ProcessItem[] = [];
  // conv-core 存储补差：同一事件流并行产出 chat_events 结构化条目（含权威
  // timing 与终态总耗时），随老格式一并持久化到消息 process 字段——历史
  // 重建由此显示真实计时（老消息无新条目时回退原「无计时不编造」路径）。
  const chatCollector = createProcessCollector({
    cid: state.cid,
    actorId: w.actor.id,
    turnId: item.turnId,
    startedAtMs: turnStartedAt,
  });
  const personalRun = item.runId ? await (await import('./run_store')).readRun(state.uid, state.cid, item.runId) : null;
  let observedRootId = item.continuationClaim?.parent.rootTaskId || state.taskRun?.cogseedTaskId;
  if (personalRun && !item.continuationClaim) {
    const root = await runtime.observedTaskBridge().startRun({ userId: state.uid, conversationId: state.cid,
      runId: personalRun.run_id, sourceMessageId: item.msgId, resumeWaiting: true, continuationId: item.msgId,
      ...(item.groupFormTaskOwner ? { exactTaskId: item.groupFormTaskOwner.rootTaskId,
        isCurrent: () => { item.executionFence?.(); return true; } } : {}) });
    observedRootId = root?.taskId;
  }
  if(!item.nested && item.runId && decodeSubmission(item.llmPayload)) {
    item.nativeFormTurn=await (await import('./form-continuation')).readNativeFormTurn(state.uid,state.cid,item.runId,item.turnId);
  }
  const observedTurn = observedRootId
    ? await runtime.observedTaskBridge().startTurn({
        userId: state.uid,
        conversationId: state.cid,
        runId: item.continuationClaim ? item.runId! : personalRun ? personalRun.run_id : state.taskRun!.runId,
        turnId: item.turnId,
        sourceMessageId: item.msgId,
        parentTaskId: observedRootId,
        actorId: w.actor.id,
        ...(w.actor.name ? { actorName: w.actor.name } : {}),
        actorKind: w.actor.kind === 'worker'
          ? 'worker'
          : w.actor.kind === 'agent'
            ? 'agent'
            : 'commander',
        ...(stepId ? { workflowStepId: stepId } : {}),
        ...(item.groupFormTaskOwner ? { formTaskOwner: item.groupFormTaskOwner,
          isCurrent: () => { item.executionFence?.(); return true; } } : {}),
        ...(item.runId && !item.nested && decodeSubmission(item.llmPayload)
          && (personalRun?.input_snapshot.personal_bot_owner_id || personalRun?.input_snapshot.direct_delivery)
          ? { resumeWaiting: true } : {}),
      })
    : null;
  if (item.groupFormTaskOwner && observedTurn?.taskId !== item.groupFormTaskOwner.taskId) {
    throw new Error('original group form task could not be resumed');
  }
  if(item.nativeFormTurn && observedTurn?.taskId!==item.nativeFormTurn.owner.observedTaskId) {
    throw new Error('native form original task could not be resumed');
  }
  const { coordinatorContext, coordinatorLease, settle, isSettled, markSettled } = runtime.createCoordinatorSettlement({ processItems, w, state, item, stepId, turnStartedAt });
  try {
    if (stepId) {
      const started = await startPreparedNestedDispatchStep(state.uid, state.cid, stepId);
      // Read the ACTUAL persisted latest attempt after the existing start seam.
      // Workflow run and group-chat run are different identity domains.
      const latest = started.attempts?.[started.attempts.length - 1];
      if (latest) {
        const currentAttempt = started.id === stepId && started.status === 'running' && latest.status === 'running'
          && Number.isSafeInteger(latest.attempt) && latest.attempt > 0
          && latest.actor_id === (w.actor.kind === 'worker' ? null : w.actor.id)
          && (!started.group_chat_run_id || !item.runId || started.group_chat_run_id === item.runId);
        if (!currentAttempt && item.parentInvocation?.sessionId) throw new Error('p3394_workflow_attempt_conflict');
        if (currentAttempt) {
          item.workflowRunId = started.run_id;
          item.workflowAttempt = latest.attempt;
        }
        // Legacy direct turns may carry earlier terminal attempts after retry
        // preparation; do not relabel them or change their execution policy.
      }
    }
    // Only complete actual parent/task/attempt evidence opts into A2. Legacy
    // form/ordinary turns keep their established settlement route.
    if (item.nested && item.runId && item.parentInvocation?.rootTaskId && item.parentInvocation.observedTaskId
      && observedRootId && observedTurn && item.workflowRunId && item.workflowAttempt && w.actor.kind === 'agent') {
      const { admitRunExecution } = await import('./execution-receipts');
      const currentRun = await (await import('./run_store')).readRun(state.uid,state.cid,item.runId);
      const retryOperationId = currentRun?.actors.find(a => a.agent_id === w.actor.id)?.retry_operation_id;
      const owner = { uid:state.uid,cid:state.cid,actorId:w.actor.id,turnId:item.turnId,executionId:`turn-${item.turnId}`,
        runId:item.runId,rootTaskId:observedRootId,observedTaskId:observedTurn.taskId,sourceMessageId:item.msgId,
        workflowStepId:stepId!,workflowRunId:item.workflowRunId,workflowAttempt:item.workflowAttempt,
        parentInvocation:item.parentInvocation as Required<P3394ParentInvocationBinding>,fromActorId:item.fromActorId,nested:true,
        outputDelivery:item.outputDelivery || 'process' as const, ...(retryOperationId ? { retryOperationId } : {}),
      };
      const spec = await (await import('../agents')).getAgentRuntimeSpecForUser(state.uid,w.actor.id);
      if (!spec) throw new Error('execution receipt actor unavailable');
      const external=(await import('../agents')).isP3394GatewayAgent(spec);
      const failureText=external?t('cli_agent.run_failed_detail',{name:w.actor.name||w.actor.id,cli:spec.runtime.kind==='p3394-gateway'?spec.runtime.cli:''}):undefined;
      const failureOutcome=failureText?await planExecutor.onTurnFinished(state.uid,state.cid,{actor:{id:w.actor.id,kind:'agent'},finalText:'',errText:failureText,aborted:false,failureKind:'runtime',failureCode:'p3394_gateway_error',produced:[],activityEvents:0}):undefined;
      const producer={workerName:w.actor.name || w.actor.id,workflowStepId:stepId!,outputDelivery:owner.outputDelivery,fromActorId:item.fromActorId,
        ...(failureText && failureOutcome?.kind==='persist'?{failureText,failureMessageText:failureOutcome.text}:{}),};
      await admitRunExecution(state.uid,owner,external ? 'external':'native',producer);
      item.executionReceiptOwner = owner;
      if(currentRun?.execution_ledger?.policyBatches?.some(b=>b.plan.scope.sessionId===owner.parentInvocation.sessionId
        && b.plan.cluster.turnId===owner.parentInvocation.turnId && b.plan.cluster.calls.some(c=>c.toolUseId===owner.parentInvocation.toolUseId&&c.toolName===owner.parentInvocation.toolName))) {
        item.executionReceiptProducer=producer;
      }
    }
    const preBodyHook = runtime.getActorTurnPreBodyHookForTest();
    if (preBodyHook)
      await preBodyHook(state, w.actor, item);
    const result = await runActorTurnBody(
      state,
      w,
      item,
      turnStartedAt,
      coordinatorContext,
      chatCollector,
      { ...(observedRootId ? { rootTaskId: observedRootId } : {}),
        ...(observedTurn?.taskId ? { observedTaskId: observedTurn.taskId } : {}) },
      runtime,
    );
    // A further question retains the existing multi-form waiting route. It
    // cannot manufacture a final receipt for the earlier confirmed input.
    if(item.nativeFormTurn && result.kind==='completed' && result.terminalStatus==='waiting_input' && result.persistedMsg?.form) {
      item.nativeFormTurn=undefined;
    }
    if(result.kind==='completed'&&result.originalAcceptancePending) {
      markSettled(); // genuine H1-backed acceptance remains a pending original attempt
    } else if (result.kind==='completed' && result.terminalStatus==='waiting_input' && result.persistedMsg?.form && item.executionReceiptOwner
      && personalRun?.input_snapshot.personal_bot_owner_id && !personalRun.input_snapshot.external_agent_ids.includes(w.actor.id)) {
      await (await import('./form-continuation')).retainNativeFormWait(state.uid,item.executionReceiptOwner,result.persistedMsg.id);
      markSettled();
    } else if (result.kind === "completed") {
      await settle({
        result: result.text,
        ...(result.errText ? { error: result.errText } : {}),
        ...(result.aborted ? { aborted: true } : {}),
      });
    } else {
      await settle({ error: "Actor turn ended before producing a result." });
    }
    chatCollector.finish(
      result.kind === "completed" ? result.terminalStatus : "failed",
      result.kind === "completed" ? result.errText : undefined,
    );
    if(item.nativeFormTurn && result.kind==='completed' && !result.aborted && result.persistedMsg && !result.persistedMsg.form
      && ['completed','failed'].includes(result.terminalStatus)) {
      if(observedTurn?.taskId!==item.nativeFormTurn.owner.observedTaskId)throw new Error('native form resumed task mismatch');
      await runtime.completeNativeFormTurn(state,item.nativeFormTurn,result.persistedMsg);
    }
    if (observedTurn && !item.nativeFormTurn && !(result.kind==='completed'&&result.originalAcceptancePending)) {
      // Publish the actor wait before exposing the corresponding task card.
      // A quick confirmation may already reopen this actor before we return.
      if (result.kind === 'completed' && result.terminalStatus === 'waiting_input'
        && result.persistedMsg?.form && !item.deferRunTerminal
        && (personalRun?.input_snapshot.direct_delivery || personalRun?.input_snapshot.personal_bot_root
          && personalRun.input_snapshot.personal_bot_owner_id === w.actor.id)) {
        await runtime.recordMemberRunTurnResult(state, item, w.actor, result);
        result.formWaitRecorded = true;
      }
      await runtime.observedTaskBridge().finishTask({
        userId: state.uid,
        taskId: observedTurn.taskId,
        status: result.kind === 'completed' ? result.terminalStatus : 'failed',
        ...(result.kind === 'completed' && result.persistedMsg?.id ? { messageId: result.persistedMsg.id } : {}),
        ...(result.kind === 'completed' && result.outcome.kind === 'persist' && result.outcome.failureCode
          ? { errorCode: result.outcome.failureCode }
          : result.kind === 'early' && result.failureCode
            ? { errorCode: result.failureCode }
            : {}),
        process: mergeProcessTrail(processItems, chatCollector.entries),
      });
    }
    if ((w.actor.kind==='commander' || personalRun?.input_snapshot.personal_bot_root && personalRun.input_snapshot.personal_bot_owner_id===w.actor.id && !item.nested) && item.runId && observedTurn && result.kind==='completed' && result.terminalStatus==='completed') {
      const receipts=await import('./execution-receipts');
      const run=await (await import('./run_store')).readRun(state.uid,state.cid,item.runId);
      for(const claim of run?.execution_ledger?.continuations.filter(c=>c.policy && c.state==='owed' && c.parent.observedTaskId===observedTurn.taskId)||[]) {
        await receipts.settleRunContinuation(state.uid,state.cid,item.runId,claim.id,observedTurn.taskId,result.persistedMsg?.id);
      }
    }
    if (item.continuationClaim && observedTurn && result.kind === 'completed' && result.terminalStatus === 'completed') {
      await (await import('./execution-receipts')).settleRunContinuation(state.uid,state.cid,item.runId!,item.continuationClaim.id,observedTurn.taskId,result.persistedMsg?.id);
    }
    return result;
  } catch (err) {
    const coordinatorAbort =
      w.abortSource?.kind === "coordinator" ? w.abortSource : null;
    const message = coordinatorAbort
      ? t(`coordinator.${coordinatorAbort.reason}`)
      : "Actor turn failed unexpectedly.";
    const aborted =
      !!w.abortController?.signal.aborted && coordinatorAbort === null;
    chatCollector.finish(aborted ? 'cancelled' : 'failed', message);
    try {
      await settle({ error: message, ...(aborted ? { aborted: true } : {}) });
    } catch (settleErr) {
      log.warn("nested workflow step settlement failed", {
        cid: maskId(state.cid),
        step_id: maskId(stepId || "none"),
        error: logErrorRef(
          new Error("Nested workflow step settlement failed."),
        ),
      });
    }
    if (observedTurn) {
      await runtime.observedTaskBridge().finishTask({
        userId: state.uid,
        taskId: observedTurn.taskId,
        status: aborted ? 'cancelled' : 'failed',
        errorCode: aborted ? 'group_chat_turn_cancelled' : 'group_chat_turn_failed',
        process: mergeProcessTrail(processItems, chatCollector.entries),
      });
    }
    if (stepId && !isSettled()) {
      throw new Error(`Workflow settlement failed for ${stepId}: ${message}`);
    }
    throw err;
  } finally {
    coordinatorLease?.stop();
    const interrupted = w.abortController?.signal.aborted;
    w.abortController = null;
    if (stepId && !isSettled()) {
      try {
        const coordinatorAbort =
          w.abortSource?.kind === "coordinator" ? w.abortSource : null;
        await settle({
          error: coordinatorAbort
            ? t(`coordinator.${coordinatorAbort.reason}`)
            : "Actor turn ended without a terminal result.",
          ...(interrupted && !coordinatorAbort
            ? { aborted: true }
            : {}),
        });
      } catch (settleErr) {
        log.warn("nested workflow step final settlement failed", {
          cid: maskId(state.cid),
          step_id: maskId(stepId),
          error: logErrorRef(
            new Error("Nested workflow step final settlement failed."),
          ),
        });
      }
    }
  }
}

export type CoordinatorTurnContext = {
  processItems: ProcessItem[];
  lease: TurnLeaseMonitor | null;
  setCliProcessPid(pid: number): void;
  setInProcessSessionIsActive(check: () => boolean): void;
};

export async function runActorTurnBody(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  coordinator: CoordinatorTurnContext,
  chatCollector: ProcessCollector,
  observedBinding: { rootTaskId?: string; observedTaskId?: string },
  runtime: ActorTurnRuntime,
): Promise<ActorTurnResult> {
  const context = await runtime.prepareActorContext(state, w, item, turnStartedAt, coordinator);
  if (!context.ready) return context.result;
  const turn = await runtime.prepareActorExecution(state, w, item, chatCollector, observedBinding, context);
  if (!turn.ready) return turn.result;
  const admissionDenied = await admitPreparedActorExecution({
    uid: state.uid,
    cid: state.cid,
    actorId: w.actor.id,
    actorKind: w.actor.kind,
    turnId: item.turnId,
    runId: item.runId,
    nested: !!item.nested,
    workingDir: context.workingDir,
    turnProjectId: context.turnProjectId,
    turnSpaceId: context.turnSpaceId,
    turnConversationKind: context.turnConversationKind,
  });
  if (admissionDenied) return admissionDenied;
  const stopped = await runtime.executeActorModel(state, w, item, coordinator, chatCollector, observedBinding, context, turn);
  if (stopped) return stopped;

  return await runtime.finishActorDelivery(state, w, item, turnStartedAt, chatCollector, context, turn);
}
