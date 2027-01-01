import { createLogger } from "../../logger";
import { t } from "../../i18n";
import type { CidState, WorkerState, QueueItem, GroupEvent } from "./bus-runtime-types";
import type { TaskTerminalStatus } from "./execution-event-projection";
import type { GroupMessage } from "./visibility";
import { COMMANDER_ID } from "./state";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.worker');
const MAX_WORKER_TURNS = 100;

export interface WorkerLoopDeps {
  runTurn: (state: CidState, w: WorkerState, item: QueueItem) => Promise<void>;
  recordTaskRunOutcome: (state: CidState, status: TaskTerminalStatus) => void;
  syncStateStatus: (state: CidState, forceRunning?: boolean) => Promise<void>;
  emit: (state: CidState, event: GroupEvent) => void;
  enqueue: (input: EnqueueParams) => Promise<GroupMessage>;
  admitActorExecution: <T>(state: CidState, w: WorkerState, item: QueueItem, commit: () => T) => Promise<T>;
  enqueueActorReportIfOwed: (uid: string, cid: string, runId: string | undefined, actorId: string, actorName: string) => Promise<void>;
  trackBackgroundWrite: (state: CidState, work: Promise<void>, label: string) => void;
}

export async function runWorkerLoop(state: CidState, w: WorkerState, deps: WorkerLoopDeps): Promise<void> {
  while (!w.terminated) {
    if (w.queue.length === 0) {
      // Idle until a wake or a kill. `dropConv` flips terminated=true and
      // resolves the wake so we exit cleanly instead of leaking the
      // generator + holding `state` references after conv delete.
      await new Promise<void>((resolve) => {
        w.wake = resolve;
      });
      // Reset the per-activation turn counter on each wake so a long-lived
      // conv that hits idle between sends doesn't slowly accumulate toward
      // MAX_WORKER_TURNS — the cap is meant to catch a runaway one-shot
      // burst, not the steady drip of normal usage.
      w.turnsThisActivation = 0;
      if (w.terminated) break;
      continue;
    }
    if (w.turnsThisActivation >= MAX_WORKER_TURNS) {
      log.error(
        `worker ${w.actor.id} hit MAX_WORKER_TURNS (${MAX_WORKER_TURNS}) cid=${w.cid} — dropping queue + halting`,
      );
      const dropped = w.queue.slice();
      w.queue.length = 0;
      w.turnsThisActivation = 0;
      deps.recordTaskRunOutcome(state, "failed");
      // Surface the halt instead of silently dropping queued work: clear every
      // dropped item's streaming placeholder, persist one visible notice, then
      // reconcile status. Without this the renderer keeps a permanent
      // "thinking" chip and the queued user messages vanish until a refresh.
      for (const it of dropped) {
        deps.emit(state, {
          type: "turn_silent",
          cid: w.cid,
          actor: it.actor.id,
          turn_id: it.turnId,
          source_msg_id: it.msgId,
        });
      }
      try {
        await deps.enqueue({
          uid: w.uid,
          cid: w.cid,
          fromActorId: COMMANDER_ID,
          text: t("chat.turn_limit_reached"),
        });
      } catch (err) {
        log.warn(
          `turn-limit notice enqueue failed cid=${w.cid}: ${(err as Error).message}`,
        );
      }
      // The normal post-turn `_syncStateStatus` at the bottom of the loop is
      // skipped by `continue`, so status would stick at 'running' forever.
      await deps.syncStateStatus(state).catch((err) => {
        log.warn(
          `turn-limit syncStateStatus failed cid=${w.cid}: ${(err as Error).message}`,
        );
      });
      continue;
    }
    const item = w.queue[0]!;
    try {
      await deps.admitActorExecution(state, w, item, () => {
        if (w.terminated || w.queue[0] !== item) throw new Error('queued actor start cancelled');
        w.queue.shift();
        w.actor = item.actor;
        w.executionFence = item.executionFence;
        w.running = true;
        w.abortController = null;
        w.abortSource = null;
        w.currentTurnId = item.turnId;
        w.currentRunId = item.runId || null;
        w.currentMsgId = item.msgId;
        w.currentTurnOrder = ++state.nextTurnOrder;
        w.currentTurnStartedAtMs = Date.now();
        w.projectionReceipt = undefined;
      });
      await deps.runTurn(state, w, item);
    } catch (err) {
      if (w.queue[0] === item) w.queue.shift();
      deps.recordTaskRunOutcome(state, "failed");
      log.error(
        `worker turn failed cid=${w.cid} actor=${item.actor.id}: ${(err as Error).message}`,
      );
      // Deterministic termination: an unexpected throw means runTurn skipped its
      // normal terminal emit (the persist `turn_end` message / `turn_silent`).
      // Without a terminal signal the renderer's in-progress placeholder for this
      // actor never clears and shows a stuck "thinking" bubble until reload. Emit
      // turn_silent here so the placeholder always resolves; it's safe if a
      // terminal was already emitted (the renderer clears idempotently), and the
      // post-finally `_syncStateStatus` below reconciles conversation status.
      // 渠道任务接续：意外失败带上截断的错误摘要，渠道 runtime 依此
      // 给用户投递失败回执；用户主动中止（abort 信号已触发）不算失败，
      // 不带 error，渠道侧保持静默。
      const userAborted = w.abortController?.signal.aborted === true;
      const failSummary = userAborted
        ? undefined
        : String((err as Error).message || 'unexpected error').slice(0, 200);
      try {
        deps.emit(state, {
          type: "turn_silent",
          cid: w.cid,
          actor: item.actor.id,
          turn_id: item.turnId,
          source_msg_id: item.msgId,
          ...(item.runId ? { run_id: item.runId } : {}),
          ...(failSummary ? { error: failSummary } : {}),
        });
      } catch (emitErr) {
        log.warn(
          `turn_silent after worker-turn failure failed cid=${w.cid}: ${(emitErr as Error).message}`,
        );
      }
      if (item.runId && item.actor.kind === 'agent') {
        try {
          const { recordRunActorTerminal } = await import('./run_store');
          await recordRunActorTerminal(w.uid, w.cid, item.runId, item.actor.id, {
            terminal: userAborted ? 'stopped' : 'failed',
            reason: userAborted ? 'user_stopped' : 'runtime_failed',
            messages: 0,
            artifacts: [],
          });
        } catch (ledgerErr) {
          log.warn(`run terminal persistence failed cid=${w.cid}: ${(ledgerErr as Error).message}`);
        }
      }
        log.info("worker turn failed; considering degradation report", {
          cid: w.cid,
          runId: item.runId || null,
          actorId: item.actor.id,
          reason: userAborted ? "user_stopped" : "runtime_failed",
        });
        await deps.enqueueActorReportIfOwed(w.uid, w.cid, item.runId, item.actor.id, item.actor.name || "");
    } finally {
      w.steering?.close();
      delete w.steering;
      w.currentTurnId = null;
      w.currentRunId = null;
      w.currentMsgId = null;
      w.currentTurnOrder = null;
      w.currentTurnStartedAtMs = null;
      w.running = false;
      w.executionFence = undefined;
      if(item.runId)(await import('./execution-receipts')).signalOriginalReceipt(state.uid,state.cid,item.runId);
    }
    w.turnsThisActivation += 1;
    // After running flipped back to false, kick a fire-and-forget status
    // reconciliation. The runTurn-internal `_syncStateStatus` saw
    // `w.running=true` and so could only ever decide 'running'; without
    // this post-finally sync, state.json sticks at 'running' even after
    // every worker idles, leaving the IPC drainLoop unable to break and
    // the renderer's scroll-pin bottom padding stuck applied (huge empty
    // gap until refresh).
    //
    // `void` (not `await`): a recipient enqueue triggered by THIS turn
    // may have already fired `w.wake?.()` against `w.wake=null` (since we
    // haven't reached the next `await new Promise(wake)` yet). Awaiting
    // here would extend that race window — the wake fires, `_syncStateStatus`
    // is still pending, and by the time we set `w.wake=resolve` the wake
    // is gone. Fire-and-forget keeps the loop moving so the next iteration
    // either picks up real work or arms the wake correctly.
    deps.trackBackgroundWrite(
      state,
      deps.syncStateStatus(state),
      `post-turn syncStateStatus actor=${w.actor.id}`,
    );
  }
}
