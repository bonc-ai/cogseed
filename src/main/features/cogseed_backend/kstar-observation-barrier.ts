/**
 * Host-side observation settling barrier keyed by `requestId`.
 *
 * When the Worker's `execution-loop` invokes `kstar_check_terminal` over JSONL RPC,
 * it passes its local `executedToolCalls` count. Because stream events (`tool_result`)
 * traverse the child-process pipe asynchronously relative to host-tool RPC calls,
 * this tiny barrier waits briefly until the host `consumeRuntime` loop has recorded
 * at least `expectedCount` tool results into `kstarObserver`, avoiding false-negative
 * `kstar_side_effects_unresolved` during in-loop replanning checks.
 */

interface BarrierState {
  observedToolResults: number;
  waiters: Array<{ target: number; resolve: () => void; timer: NodeJS.Timeout }>;
}

const barriers = new Map<string, BarrierState>();

export function resetObservedToolResults(requestId: string): void {
  const existing = barriers.get(requestId);
  if (existing) {
    for (const waiter of existing.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    barriers.delete(requestId);
  }
}

export function noteObservedToolResult(requestId: string): void {
  let state = barriers.get(requestId);
  if (!state) {
    state = { observedToolResults: 0, waiters: [] };
    barriers.set(requestId, state);
  }
  state.observedToolResults += 1;
  const remaining: BarrierState['waiters'] = [];
  for (const waiter of state.waiters) {
    if (state.observedToolResults >= waiter.target) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    } else {
      remaining.push(waiter);
    }
  }
  state.waiters = remaining;
}

export async function waitForObservedToolResults(
  requestId: string,
  expectedCount: number,
  timeoutMs = 3000,
): Promise<void> {
  if (expectedCount <= 0) return;
  let state = barriers.get(requestId);
  if (!state) {
    state = { observedToolResults: 0, waiters: [] };
    barriers.set(requestId, state);
  }
  if (state.observedToolResults >= expectedCount) return;
  await new Promise<void>((resolve) => {
    const entry = {
      target: expectedCount,
      resolve: () => resolve(),
      timer: setTimeout(() => {
        const current = barriers.get(requestId);
        if (current) {
          current.waiters = current.waiters.filter((w) => w !== entry);
        }
        resolve();
      }, timeoutMs),
    };
    state!.waiters.push(entry);
  });
}
