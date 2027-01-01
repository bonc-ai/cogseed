/**
 * Boot-time closure of group-chat run actors that no live worker owns.
 *
 * Why: a worker's card state lives in the run record (`actors[].terminal`,
 * written by `recordRunActorTerminal`). If the main process dies mid-turn — or a
 * turn simply never reaches its terminal path — the actor stays `'pending'`
 * forever, so the UI keeps showing a worker as running with no way to see that
 * nothing is executing it. The 2026-10-12 evidence shows exactly this shape:
 * `gworker` sessions are ephemeral, the run produced no terminal, and boot
 * recovery only reconciled *tasks* (`recoveredCount` / `workflowStepsReconciled`
 * / `retainedResults*`) — it had no notion of a run actor at all.
 *
 * Retain an independently proved durable external obligation or an
 * undispatched invitation still owned by its preparing submit claim.
 * Ordinary stale actors still close individually;
 * waiting forms keep their existing separate continuation semantics.
 *
 * Turn/lifecycle semantics only: no timers, no wall-clock thresholds.
 */
import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';
import { findJsonlRecord } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import type { GroupMessage } from './visibility';
import type { RunRecord } from './run_store';
import { listConversations } from '../chats';
import { closePendingRunActorAtBoot, listRunIds, readRun } from './run_store';

const log = createLogger('group-chat:run-recovery');

/** Reason recorded on every actor closed by boot recovery. Kept identical to the
 *  task-level `errorCode` so both surfaces describe the same event. */
export const RUN_ACTOR_RESTART_REASON = 'worker_restart';

/** Bound the work a single boot performs. Recovery is best-effort: leftovers are
 *  closed on the next boot rather than making startup proportional to history. */
const MAX_CLOSURES_PER_BOOT = 200;

export interface StaleRunActorClosureReport {
  scannedConversations: number;
  scannedRuns: number;
  closedActors: number;
}

/** Actor ids still awaiting a terminal in this run record, in file order. */
export function pendingRunActorIds(run: {
  actors?: Array<{ agent_id?: string; terminal?: string }>;
} | null | undefined): string[] {
  const actors = Array.isArray(run?.actors) ? run!.actors! : [];
  return actors
    .filter((actor) => actor?.terminal === 'pending')
    .map((actor) => String(actor?.agent_id || ''))
    .filter(Boolean);
}

/** Do not launch a model at boot. A submit replay owns an interrupted first
 * append. A dispatched turn without a durable terminal still closes normally. */
async function recoverDirectActor(uid: string, run: RunRecord, agentId: string): Promise<boolean> {
  if (!run.input_snapshot.direct_delivery || run.status !== 'running') return false;
  const actor = run.actors.find(row => row.agent_id === agentId);
  if (!actor || actor.reason === 'p3394_execution_uncertain') return false;
  const turn = actor.dispatched.at(-1);
  // A completed form may already have closed its observed task, so the
  // waiting-form guard no longer applies. Verify the attempt before closure.
  if (!run.input_snapshot.collaboration_invite && !(actor.retry_operation_id && turn?.startsWith('turn-submit-'))) return false;
  if (!turn) {
    if (actor.retry_operation_id || actor.attempts) return false;
    const evidence = await (await import('./submit-claims')).readInviteDeliveryEvidence(uid, run);
    return evidence?.claim.state === 'preparing';
  }
  const terminal = await findJsonlRecord<GroupMessage>(conversationMessageReadFile(uid, run.cid),
    row => row.run_id === run.run_id && row.from === agentId && row.turn_id === turn && row.turn_end === true);
  return !!terminal && (await import('./dispatch-recovery')).reconcileDirectTerminal(uid, run, terminal);
}

/**
 * Close every actor left pending by a previous process. Never throws: a single
 * unreadable conversation or run must not abort startup.
 */
export async function closeStaleRunActorsAtBoot(
  uid: string,
  isActorActive?: (cid: string, runId: string, actorId: string) => Promise<boolean>,
): Promise<StaleRunActorClosureReport> {
  const report: StaleRunActorClosureReport = {
    scannedConversations: 0,
    scannedRuns: 0,
    closedActors: 0,
  };

  let conversationIds: string[] = [];
  try {
    const conversations = await listConversations(uid);
    conversationIds = conversations
      .map((conversation) => conversation.conversation_id)
      .filter(Boolean);
  } catch (err) {
    log.warn('run actor recovery: conversation listing failed', { uid, error: logErrorRef(err as Error) });
    return report;
  }

  for (const cid of conversationIds) {
    if (report.closedActors >= MAX_CLOSURES_PER_BOOT) break;
    report.scannedConversations += 1;

    let runIds: string[] = [];
    try {
      runIds = await listRunIds(uid, cid);
    } catch {
      continue; // no runs directory for this conversation
    }

    for (const runId of runIds) {
      if (report.closedActors >= MAX_CLOSURES_PER_BOOT) break;
      report.scannedRuns += 1;

      let run: Awaited<ReturnType<typeof readRun>> = null;
      try {
        run = await readRun(uid, cid, runId);
      } catch (err) {
        log.warn('run actor recovery: run read failed', { uid, cid, runId, error: logErrorRef(err as Error) });
        continue;
      }

      if (!run || ['completed', 'failed', 'stopped'].includes(run.status)) continue;
      const pending = pendingRunActorIds(run);
      if (!pending.length) continue;
      try {
        if (await (await import('./form-continuation')).hasPendingFormContinuation(uid, cid, runId)) continue;
      } catch (err) {
        // Preserve this run if ownership is unknown. Other runs are independent.
        log.warn('run actor recovery: form lookup failed', { uid, cid, runId, error: logErrorRef(err as Error) });
        continue;
      }
      for (const agentId of pending) {
        if (report.closedActors >= MAX_CLOSURES_PER_BOOT) break;
        try {
          if (await isActorActive?.(cid, runId, agentId)) continue;
          if (await recoverDirectActor(uid, run, agentId)) continue;
          if (!await closePendingRunActorAtBoot(uid, run, agentId, RUN_ACTOR_RESTART_REASON)) continue;
          report.closedActors += 1;
          log.warn('closed run actor left pending by a previous process', {
            uid,
            cid,
            runId,
            agentId,
            reason: RUN_ACTOR_RESTART_REASON,
          });
        } catch (err) {
          log.warn('run actor recovery: closure failed', {
            uid, cid, runId, agentId, error: logErrorRef(err as Error),
          });
        }
      }
    }
  }

  if (report.closedActors > 0) {
    log.warn('run actor recovery completed', { uid, ...report });
  }
  return report;
}
