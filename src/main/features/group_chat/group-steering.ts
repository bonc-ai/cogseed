/**
 * Supplement gate for one running group-chat turn.
 *
 * `submit` accepts only plain text bound to this turn's runId/turnId and
 * returns a receipt promise settled after the SDK applies the drained batch,
 * the 15 s expiry, or `close()`. A pending request resolves once; identical
 * replays share its promise, and settled replays return the same result for
 * the rest of the turn. A conflicting body with the same requestId is refused
 * and never replaces the original draft.
 *
 * The host passes a synchronous `current` callback that rechecks the account
 * guard and live worker/group/run/turn authority. It is called at admission
 * and again by `drain()` before consumption; throwing means "not current".
 * This module never enqueues, creates runs, polls, writes conversation data,
 * logs content, or changes task timeout semantics. A durable receipt store
 * distinguishes an interrupted drain from confirmed consumption.
 */
import type { steeringReceiptStore } from './steering-receipts';

export const GROUP_STEERING_EXPIRY_MS = 15_000;
export const GROUP_STEERING_MAX_CONTENT = 4_000;

export type GroupSteeringResult = { consumed: boolean; uncertain?: boolean };

export type GroupSteeringSubmitInput = {
  runId: string;
  turnId: string;
  requestId: string;
  content: string;
};

interface Pending {
  input: GroupSteeringSubmitInput;
  taken?: boolean;
  requestId: string;
  content: string;
  current: () => boolean;
  promise: Promise<GroupSteeringResult>;
  resolve: (result: GroupSteeringResult) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Receipt extends GroupSteeringResult {
  content: string;
}

function isSubmitInput(input: unknown): input is GroupSteeringSubmitInput {
  if (!input || typeof input !== 'object') return false;
  const value = input as Partial<GroupSteeringSubmitInput>;
  return typeof value.runId === 'string' && value.runId.length > 0
    && typeof value.turnId === 'string' && value.turnId.length > 0
    && typeof value.requestId === 'string' && value.requestId.trim().length > 0
    && typeof value.content === 'string' && value.content.trim().length > 0
    && value.content.length <= GROUP_STEERING_MAX_CONTENT;
}

function isCurrent(current: unknown): boolean {
  if (typeof current !== 'function') return false;
  try {
    return current() === true;
  } catch {
    return false;
  }
}

export class GroupSteering {
  readonly runId: string;
  readonly turnId: string;
  private pending: Pending | null = null;
  private receipts = new Map<string, Receipt>();
  private closed = false;

  constructor(turn: { runId: string; turnId: string }, private readonly store?: ReturnType<typeof steeringReceiptStore>) {
    if (!turn || typeof turn.runId !== 'string' || !turn.runId
      || typeof turn.turnId !== 'string' || !turn.turnId) {
      throw new Error('invalid group steering turn');
    }
    this.runId = turn.runId;
    this.turnId = turn.turnId;
  }

  submit(input: GroupSteeringSubmitInput, current: () => boolean): Promise<GroupSteeringResult> {
    if (this.closed || !isSubmitInput(input)) return Promise.resolve({ consumed: false });
    if (input.runId !== this.runId || input.turnId !== this.turnId) return Promise.resolve({ consumed: false });

    const receipt = this.receipts.get(input.requestId);
    if (receipt) {
      const { content, ...result } = receipt;
      return Promise.resolve(content === input.content ? result : { consumed: false });
    }

    const pending = this.pending;
    if (pending) {
      if (pending.requestId === input.requestId && pending.content === input.content) return pending.promise;
      return Promise.resolve({ consumed: false });
    }

    if (!isCurrent(current)) return Promise.resolve({ consumed: false });
    if (this.store) {
      const stored = this.store.read(input);
      if (stored?.state === 'pending' || stored?.state === 'taken') {
        return Promise.resolve({ consumed: false, uncertain: true });
      }
      if (stored) return Promise.resolve({ consumed: stored.state === 'consumed' });
      this.store.transition(input, 'pending');
    }

    let resolve!: (result: GroupSteeringResult) => void;
    const promise = new Promise<GroupSteeringResult>(done => { resolve = done; });
    const entry: Pending = {
      input,
      requestId: input.requestId,
      content: input.content,
      current,
      promise,
      resolve,
    };
    entry.timer = setTimeout(() => this.settle(entry, false), GROUP_STEERING_EXPIRY_MS);
    this.pending = entry;
    return promise;
  }

  drain(): string[] {
    const entry = this.pending;
    if (!entry || entry.taken || this.closed) return [];
    if (!isCurrent(entry.current)) {
      this.settle(entry, false);
      return [];
    }
    if (this.store) {
      this.store.transition(entry.input, 'taken');
      entry.taken = true;
    } else this.settle(entry, true);
    return [entry.content];
  }

  confirmApplied(): void {
    if (this.pending?.taken) this.settle(this.pending, true);
  }

  isPending(requestId: string): boolean {
    return this.pending?.requestId === requestId;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const entry = this.pending;
    if (entry) this.settle(entry, false);
    this.receipts.clear();
  }

  private settle(entry: Pending, consumed: boolean): void {
    if (this.pending !== entry) return;
    this.pending = null;
    clearTimeout(entry.timer);
    try {
      if (consumed) this.store?.transition(entry.input, 'consumed');
      else if (!entry.taken) this.store?.transition(entry.input, 'missed');
    } catch {
      // Never acknowledge a supplement whose durable outcome is unknown.
      consumed = false;
    }
    const result = entry.taken && !consumed ? { consumed, uncertain: true } : { consumed };
    this.receipts.set(entry.requestId, { content: entry.content, ...result });
    entry.resolve(result);
  }
}
