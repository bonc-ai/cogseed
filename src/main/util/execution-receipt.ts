/**
 * Structured execution receipts (execution-layer plan D01).
 *
 * A receipt describes what the host can prove about an execution's lifecycle.
 * It never replaces the tool's business result (`isError`): `effect` says how far
 * the action got, not whether the business outcome was good.
 *
 * No business payload, prompt text or raw arguments may be stored here.
 */

export type CleanupState = 'not_needed' | 'confirmed' | 'pending' | 'failed';
export type EffectState = 'not_started' | 'local_finished' | 'external_unknown';

export interface ExecutionReceipt {
  version: 1;
  callId: string;
  execution: 'executed' | 'reused' | 'skipped';
  effect: EffectState;
  cleanup: CleanupState;
  code?: string;
  /** Present only when the result was reused from `sourceCallId`. */
  sourceCallId?: string;
}

export function executionReceipt(input: Omit<ExecutionReceipt, 'version'>): ExecutionReceipt {
  if (!input.callId) throw new Error('execution receipt requires a call id');
  return {
    version: 1,
    callId: input.callId,
    execution: input.execution,
    effect: input.effect,
    cleanup: input.cleanup,
    ...(input.code ? { code: input.code } : {}),
    ...(input.sourceCallId ? { sourceCallId: input.sourceCallId } : {}),
  };
}

/** A cleanup that is not provably finished must never read as confirmed. */
export function cleanupIsSettled(state: CleanupState): boolean {
  return state === 'not_needed' || state === 'confirmed';
}
