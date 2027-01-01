import { safeId } from "../../storage";
import type { CidState, GroupEvent } from "./bus-runtime-types";
import type { TaskTerminalStatus } from "./execution-event-projection";
import { projectProcessEventEnvelope } from "./execution-event-projection";
import {
  isShellOutputAccountCurrent, recordShellOutput, type ShellOutputProducer,
} from "../cogseed_backend/shell-output-replay";
import { getOrInitCid } from "./bus-runtime-state";

export interface ProjectedEventRuntime {
  emit: (state: CidState, event: GroupEvent) => void;
  syncStateStatus: (state: CidState, forceRunning?: boolean) => Promise<void>;
  recordTaskRunOutcome: (state: CidState, status: TaskTerminalStatus) => void;
}

export interface ProjectedGroupProcessInput {
  uid: string;
  cid: string;
  agentId: string;
  turnId: string;
  runId?: string;
  kind: 'task.created' | 'task.queued' | 'task.started' | 'model.delta' | 'progress'
    | 'tool.started' | 'tool.finished' | 'artifact' | 'task.completed' | 'task.failed'
    | 'task.cancelled' | 'task.recoverable' | 'task.background' | 'task.waiting_user'
    // 过程叙述（载荷 {text}）：与 cogseed_backend 事件类型对齐（见其 types 注）。
    | 'progress';
  data: Record<string, unknown>;
}

/** Projection-only live event. It deliberately emits without enqueueing or
 * starting a Group Chat worker; CogSeed Backend remains the executor. */
export async function appendProjectedProcessEventWithRuntime(input: ProjectedGroupProcessInput, runtime: ProjectedEventRuntime): Promise<void> {
  if (!safeId(input.cid) || !safeId(input.agentId) || !safeId(input.turnId)) {
    throw new Error('invalid CogSeed Group Chat process projection');
  }
  const state = getOrInitCid(input.uid, input.cid);
  const kind = input.kind;
  if (kind === 'task.started' && !state.backendTurns.has(input.turnId)) {
    state.nextTurnOrder += 1;
    state.backendTurns.set(input.turnId, {
      actor: input.agentId,
      turn_id: input.turnId,
      started_at_ms: Date.now(),
      order: state.nextTurnOrder,
    });
    await runtime.syncStateStatus(state, true);
  }
  const event = projectProcessEventEnvelope({
    cid: input.cid,
    agentId: input.agentId,
    turnId: input.turnId,
    kind,
    data: input.data,
  }) as Extract<GroupEvent, { type: 'process' }>;
  runtime.emit(state, input.runId && safeId(input.runId) ? { ...event, run_id: input.runId } : event);
  if (kind === 'task.cancelled' || kind === 'task.recoverable' || kind === 'task.background') {
    if (kind === 'task.cancelled' && input.runId && safeId(input.runId)
      && state.backendTurns.get(input.turnId)?.actor === input.agentId) {
      // This is a receipt for a stopped executor, never another abort request.
      const { recordRunActorTerminal } = await import('./run_store');
      const recorded = await recordRunActorTerminal(input.uid, input.cid, input.runId, input.agentId, {
        terminal: 'stopped', reason: 'user_stopped', projectedCancellation: true,
      });
      if (recorded?.actors.some(a => a.agent_id === input.agentId && a.terminal === 'stopped')) {
        state.memberRunIds.add(input.runId);
      }
    }
    state.backendTurns.delete(input.turnId);
    if (kind !== 'task.background') runtime.recordTaskRunOutcome(state, kind === 'task.cancelled' ? 'cancelled' : 'waiting_input');
    await runtime.syncStateStatus(state);
  }
}

/** Match the backend turn. Shell output with an exact source is available
 * through the scoped reader so adjacent submits cannot share its payload. */
export function emitBackendToolOutputWithRuntime(
  uid: string, event: Extract<GroupEvent, { type: 'tool.output' }>, producer: ShellOutputProducer | undefined, runtime: ProjectedEventRuntime,
): void {
  const state = getOrInitCid(uid, event.cid);
  if (state.backendTurns.get(event.turn_id)?.actor !== event.actor) return;
  if (producer) {
    if (!isShellOutputAccountCurrent(uid, producer.account)) return;
    recordShellOutput(uid, event.cid, producer, { stream: event.stream, text: event.text });
    return;
  }
  if (event.text) runtime.emit(state, event);
}
