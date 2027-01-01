import type { AssistantDeleteImpact } from "../assistant_lifecycle/types";
import { CoordinatorAccessAdmission } from "./coordinator_admission";
import type { CidState, ActiveTurn } from "./bus-runtime-types";

const _BUS_CIDS_KEY = Symbol.for("cogseed.group_chat.bus._cids");
export const _cids: Map<string, CidState> = ((globalThis as any)[_BUS_CIDS_KEY] ??=
  new Map<string, CidState>());
export function cidKey(uid: string, cid: string): string {
  return `${uid}:${cid}`;
}
export function getOrInitCid(uid: string, cid: string): CidState {
  const k = cidKey(uid, cid);
  let s = _cids.get(k);
  if (!s) {
    s = {
      uid,
      cid,
      memberRunIds: new Set(),
      workers: new Map(),
      listeners: new Set(),
      pendingEnqueues: 0,
      pendingSessionStops: 0,
      terminating: false,
      pendingEnqueueWaiters: new Set(),
      backgroundWrites: new Set(),
      nextTurnOrder: 0,
      nestedTurns: new Map(),
      nestedWorkers: new Map(),
      backendTurns: new Map(),
      accessAdmission: new CoordinatorAccessAdmission(),
      producedPaths: new Set(),
      finalizingMemberRuns: new Set(),
    };
    _cids.set(k, s);
  }
  return s;
}

export function activeTurnsForState(state: CidState): ActiveTurn[] {
  const turns: Array<ActiveTurn & { order: number }> = [];
  // A visible nested dispatch runs the agent's turn in-process WHILE the
  // commander is suspended awaiting the tool result — its pre-dispatch reasoning
  // was already flushed as a finalized `seg` bubble, so it is not streaming.
  // Drop the commander from active_turns for that window: otherwise the renderer
  // would seed a fresh empty commander placeholder (ABOVE the agent's reply, in
  // the wrong loop order) instead of just the agent's live "thinking" bubble.
  // Only the commander dispatches, so the suspended actor is always it.
  const suspendCommander = state.nestedTurns.size > 0;
  for (const [, w] of state.workers) {
    if (suspendCommander && w.actor.kind === "commander") continue;
    if (w.running && w.currentTurnId) {
      turns.push({
        actor: w.actor.id,
        turn_id: w.currentTurnId,
        ...(w.currentMsgId ? { msg_id: w.currentMsgId } : {}),
        started_at_ms: w.currentTurnStartedAtMs || Date.now(),
        order: w.currentTurnOrder || 0,
      });
    }
  }
  for (const [, nt] of state.nestedTurns) {
    turns.push({
      actor: nt.actor,
      turn_id: nt.turn_id,
      started_at_ms: nt.started_at_ms,
      order: nt.order,
    });
  }
  for (const [, turn] of state.backendTurns) {
    turns.push({ ...turn });
  }
  turns.sort((a, b) => a.order - b.order);
  return turns.map(({ actor, turn_id, msg_id, started_at_ms }) => ({
    actor,
    turn_id,
    ...(msg_id ? { msg_id } : {}),
    started_at_ms,
  }));
}

export function isQuiescent(uid: string, cid: string): boolean {
  const s = _cids.get(cidKey(uid, cid));
  if (!s) return true;
  if (s.pendingEnqueues > 0 || s.pendingSessionStops > 0) return false;
  if (s.backendTurns.size > 0) return false;
  for (const [, w] of s.workers) {
    if (w.running) return false;
    if (w.queue.length > 0) return false;
  }
  return true;
}

/** Snapshot only: no initialization, disk reads, reconciliation or recovery.
 * An enqueue's target is not authoritative until routing finishes, so its gap
 * is explicitly unknown for any assistant in this user, rather than zero. */
export function readAssistantBusActivity(uid: string, agentId: string): AssistantDeleteImpact['activity'] {
  const active = new Set<string>(), unknown = new Set<string>();
  for (const state of _cids.values()) {
    if (state.uid !== uid) continue;
    if (state.pendingEnqueues > 0) unknown.add(`bus:${state.cid}:enqueue`);
    for (const w of state.workers.values()) {
      if (w.running && w.actor.id === agentId) active.add(`bus:${state.cid}:turn:${w.currentTurnId || 'running'}`);
      for (const item of w.queue) if (item.actor.id === agentId) active.add(`bus:${state.cid}:turn:${item.turnId}`);
    }
    for (const [turnId, nested] of state.nestedWorkers) {
      if (nested.agentId === agentId) active.add(`bus:${state.cid}:turn:${turnId}`);
    }
    for (const [turnId, turn] of state.backendTurns) {
      if (turn.actor === agentId) active.add(`bus:${state.cid}:turn:${turnId}`);
    }
  }
  return { activeTaskIds: [...active].sort(), waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [...unknown].sort() };
}

/** Main-process background admission signal. This is an in-memory O(active
 * conversation runtimes) check and performs no disk reads. */
export function hasActiveWork(uid?: string): boolean {
  for (const state of _cids.values()) {
    if (uid && state.uid !== uid) continue;
    if (!isQuiescent(state.uid, state.cid)) return true;
  }
  return false;
}

export function runtimeSnapshot(
  uid: string,
  cid: string,
): {
  processing: boolean; inFlight: string[]; activeTurns: ActiveTurn[];
  /** Top-level turn that can still accept a mid-turn supplement. Nested
   * member turns run inside this worker, so it remains visible even while
   * activeTurns temporarily hides the suspended commander. */
  topTurn?: { run_id: string; turn_id: string; actor: string };
} {
  const s = _cids.get(cidKey(uid, cid));
  if (!s) return { processing: false, inFlight: [], activeTurns: [] };
  const inFlight: string[] = [];
  for (const [, w] of s.workers) {
    if (w.running) inFlight.push(w.actor.id);
  }
  const top = [...s.workers.values()].find(w => w.running && w.currentRunId && w.currentTurnId);
  const topTurn = top ? { run_id: top.currentRunId!, turn_id: top.currentTurnId!, actor: top.actor.id } : undefined;
  return {
    processing: !isQuiescent(uid, cid),
    inFlight,
    activeTurns: activeTurnsForState(s),
    ...(topTurn ? { topTurn } : {}),
  };
}
