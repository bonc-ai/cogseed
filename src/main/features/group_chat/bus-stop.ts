import type { AbortRunOptions } from './run-stop';
import type { CidState, QueueItem, TurnAbortSource, WorkerState } from './bus-runtime-types';
import type { GroupEvent } from './bus-runtime-types';
import { _cids, cidKey, getOrInitCid, isQuiescent } from './bus-runtime-state';
import { abortConversationRoutingState } from './state';
import { blockMemberRemovedDependents, cancelConversationSessions, cancelRunTasks, persistScopedStop, stopConversationRuns } from './run-stop';
import { logErrorRef, maskId } from '../../util/log-redact';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.bus-stop');

type BackendConversationCanceller = (userId: string, conversationId: string) => Promise<unknown>;

export interface BusStopRuntime {
  abortWorkerTurn(worker: WorkerState, source: TurnAbortSource): boolean;
  backendConversationCanceller: BackendConversationCanceller | null;
  emit(state: CidState, event: GroupEvent): void;
  emitStateChanged(state: CidState): Promise<void>;
  syncStateStatus(state: CidState): Promise<void>;
  recordTaskRunOutcome(state: CidState, status: 'cancelled'): void;
  invalidateOriginalKstarSource(taskRun: NonNullable<CidState['taskRun']>, reason: 'ambiguous_source'): void;
}

export async function abort(uid: string, cid: string, options: AbortRunOptions | undefined, runtime: BusStopRuntime): Promise<void> {
  const state = _cids.get(cidKey(uid, cid));
  if (options) return abortScopedRun(uid, options, cid, state, runtime);
  let cleared = 0;
  let aborted = 0;
  let backendCancelError: unknown;
  if (state) state.pendingSessionStops += 1;
  try {
    if (state) {
      if (state.taskRun) {
        state.taskRun.terminalRevoked = true;
        runtime.invalidateOriginalKstarSource(state.taskRun, 'ambiguous_source');
      }
      runtime.recordTaskRunOutcome(state, "cancelled");
      state.backendTurns.clear();
      for (const nested of state.nestedWorkers.values()) {
        runtime.abortWorkerTurn(nested.worker, { kind: "group_abort" });
        aborted += 1;
      }
      for (const [, w] of state.workers) {
        cleared += w.queue.length;
        if (w.abortController) aborted += 1;
        w.queue.length = 0;
        w.turnsThisActivation = 0;
        try {
          runtime.abortWorkerTurn(w, { kind: "group_abort" });
        } catch {
          /* ignore */
        }
      }
    }
    try {
      const cancelBackend = runtime.backendConversationCanceller ?? (async (userId: string, conversationId: string) => {
        const { cogseedRuntimeController } = await import('../cogseed_backend/runtime-controller');
        return cogseedRuntimeController.cancelConversationTasks(userId, conversationId);
      });
      await cancelBackend(uid, cid);
    } catch (err) {
      backendCancelError = err;
      log.warn('abort CogSeed Backend tasks failed', { error: logErrorRef(err) });
    }
    await stopConversationRuns(uid, cid);

  } finally {
    if (state) state.pendingSessionStops -= 1;
  }
  await(await import('../p3394_bridge/background-recovery')).stopOriginalFlatBackgroundsWithoutRun(uid,cid);
  const abortedModelSessions = await cancelConversationSessions(cid);

  await abortConversationRoutingState(uid, cid);
  if (state) {
    runtime.emit(state, { type: "aborted", cid });
    await runtime.emitStateChanged(state);
    // Wait for every aborted worker's runTurn to finish unwinding (stream
    // error → finally → abortOutcome → enqueue). Without this the bus's
    // "(stopped)" + processItems message is still being persisted when
    // abort() resolves; an external observer (renderer Cmd+R, an automation
    // script, a test) that re-reads `<cid>.jsonl` immediately after
    // groupChat.abort returns sees a truncated history and never picks up
    // the abort bubble (no live subscription remains either — IPC stream
    // was cancelled by the same user action that triggered this abort).
    //
    // The pi-provider takes ~1-2s to unwind a mid-stream abort because the
    // current tool turn (e.g. an in-flight web_search HTTP call) has to
    // complete its final read before the stream's reject propagates. We
    // poll `isQuiescent` until that whole chain plus the trailing enqueue
    // settles; the timeout is a safety net only — under healthy conditions
    // the loop exits in well under a second.
    const deadline = Date.now() + 10000;
    while (!isQuiescent(uid, cid) && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    await runtime.syncStateStatus(state).catch((err) => {
      log.warn(
        `post-abort syncStateStatus failed cid=${cid}: ${(err as Error).message}`,
      );
    });
  }
  log.info(
    `abort user=${uid} cid=${cid} clearedQueue=${cleared} abortedWorkers=${aborted} abortedModelSessions=${abortedModelSessions}`,
  );
  if (backendCancelError) throw new Error('CogSeed Backend task cancellation failed');
}

async function abortScopedRun(uid: string, options: AbortRunOptions, cid: string, state: CidState | undefined, runtime: BusStopRuntime) {
  const stop = await persistScopedStop(uid, cid, options, state?.finalizingMemberRuns.has(options.runId) ?? false);
  if (!stop) return;
  const { runId, agentIds, fullRun, targets, deliverOriginalStop } = stop;
  const targetsActor = (actorId: string) => fullRun || targets.has(actorId);
  if (state?.taskRun?.runId === runId) {
    const pending = state.taskRun;
    pending.terminalRevoked = true;
    runtime.invalidateOriginalKstarSource(pending, 'ambiguous_source');
    if (fullRun || pending.kstarSource && targets.has(pending.kstarSource.actorId)) {
      runtime.recordTaskRunOutcome(state, 'cancelled');
    }
  }
  await deliverOriginalStop();

  let cleared = 0;
  let aborted = 0;
  if (state) {
    for (const [, worker] of state.workers) {
      const retained: QueueItem[] = [];
      for (const item of worker.queue) {
        if (item.runId === runId && targetsActor(item.actor.id)) {
          cleared += 1;
          runtime.emit(state, {
            type: 'turn_silent',
            cid,
            actor: item.actor.id,
            turn_id: item.turnId,
            source_msg_id: item.msgId,
          });
        } else {
          retained.push(item);
        }
      }
      worker.queue.splice(0, worker.queue.length, ...retained);
      if (worker.running && worker.currentRunId === runId && targetsActor(worker.actor.id)) {
        runtime.abortWorkerTurn(worker, { kind: 'group_abort' });
        aborted += 1;
      }
    }
    for (const nested of state.nestedWorkers.values()) {
      if (nested.runId !== runId || !targetsActor(nested.agentId)) continue;
      runtime.abortWorkerTurn(nested.worker, { kind: 'group_abort' });
      aborted += 1;
    }
  }

  if (options.reason === 'member_removed' && agentIds.length) {
    try {
      await blockMemberRemovedDependents(uid, cid, runId, agentIds);
    } catch (err) {
      log.warn('member removal dependency settlement failed', { error: logErrorRef(err) });
    }
  }

  const cancelled = await cancelRunTasks(uid, cid, runId, targets);

  const reconcileState = state || getOrInitCid(uid, cid);
  reconcileState.memberRunId ??= runId;
  reconcileState.memberRunIds.add(runId);
  if (state) await runtime.emitStateChanged(state);
  await runtime.syncStateStatus(reconcileState).catch((err) => {
      log.warn(`run-scoped syncStateStatus failed cid=${cid}: ${(err as Error).message}`);
    });
  if (!cancelled) throw new Error('run-scoped backend cancellation incomplete');
  log.info('run-scoped abort', {
    cid: maskId(cid),
    run_id: maskId(runId),
    actors: agentIds.length,
    cleared,
    aborted,
  });
}
