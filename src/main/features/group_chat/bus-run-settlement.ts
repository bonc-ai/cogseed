import type { Actor } from './state';
import type { CidState, QueueItem } from './bus-runtime-types';
import type { ActorTurnResult } from './bus-turn-types';
import { projectActorRunTerminal } from './turn-terminal';
import { originalKstarFinalResolution } from './kstar-entry';

export interface RunSettlementRuntime {
  enqueueActorReportIfOwed(uid: string, cid: string, runId: string | undefined, actorId: string, actorName: string): Promise<void>;
}

export async function recordMemberRunTurnResult(
  state: CidState,
  item: QueueItem,
  actor: Actor,
  result: ActorTurnResult,
  runtime: RunSettlementRuntime,
): Promise<void> {
  if (!item.runId || item.deferRunTerminal || item.nativeFormTurn || actor.kind !== 'agent') return;
  const { recordRunActorTerminal } = await import('./run_store');
  if (result.kind === 'early') {
    await recordRunActorTerminal(state.uid, state.cid, item.runId, actor.id, {
      terminal: result.failureCode?.startsWith('group_dependency_') ? 'blocked' : 'failed',
      reason: result.failureCode || 'preflight_failed',
      messages: 0,
      artifacts: result.produced || [],
    });
    return;
  }
  const artifacts = Array.from(new Set([
    ...(result.produced || []),
    ...((result.persistedMsg?.artifacts || []).map((artifact) => artifact.id)),
  ]));
  await recordRunActorTerminal(state.uid, state.cid, item.runId, actor.id, {
    ...projectActorRunTerminal({ terminalStatus: result.terminalStatus, failureCode: result.persistedMsg?.failure_code }),
    messages: result.persistedMsg ? 1 : 0,
    artifacts,
  });
  const currentRun = await (await import('./run_store')).readRun(state.uid, state.cid, item.runId);
  if (currentRun?.input_snapshot.personal_bot_root && !currentRun.input_snapshot.direct_delivery && currentRun.input_snapshot.personal_bot_owner_id === actor.id
    && !item.nested && result.terminalStatus === 'completed' && result.persistedMsg?.turn_end) {
    await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(state.uid, state.cid, item.runId, actor.id, true);
    await (await import('./run_store')).recordPersonalBotFinalDelivery(state.uid, state.cid, item.runId, actor.id, result.persistedMsg.id,
      originalKstarFinalResolution(state, actor, item, result.persistedMsg.id));
  }
    // The coordinator waits for the actors it
    // dispatched and then reports. Shared with the worker-failure path so a failed
    // worker produces a degradation report instead of dying silently.
    await runtime.enqueueActorReportIfOwed(state.uid, state.cid, item.runId, actor.id, actor.name || "");
}
