/**
 * KSTAR terminal arbitration policy (P2).
 *
 * 终态只能由宿主提交；本模块只给一条建议，不改任何状态。
 *
 * The runtime kernel already owns cancellation, budget, the waiting token and
 * the terminal record. This module is the one place that turns the observed
 * facts into a single recommended next step, in a fixed precedence order, so
 * two call sites can never disagree about what "done" means.
 *
 * Precedence (design §7, implementation.md P2 关键调度顺序):
 *   historical_only → cancel → unresolved_side_effects → deny → complete →
 *   wrapup → wait → continue
 * `complete` is checked before `wrapup`: host-verified acceptance means the
 * task is done, and an exhausted budget only bounds further work — it must not
 * turn a satisfied task into a bounded wrapup. `wrapup` therefore only fires
 * when acceptance is not (yet) verified.
 *
 * Three guarantees are encoded in the return type instead of being left to a
 * caller's memory (FK-13/FK-16):
 * - a recommendation never opens a replacement session
 *   (`mayCreateNewSession: false`),
 * - a replan/terminal step never resets the root budget (`resetsBudget: false`),
 * - only the host commits the terminal state; the model may not
 *   (`modelMayCommit: false`).
 *
 * Absence is asymmetric on purpose. Three facts are safety gates, so a missing
 * or unstated value fails closed (`hasActiveInstance`, `permissionValid`,
 * `sideEffectState`). Three are progress gates, so a missing value means "not
 * yet" (`cancelAccepted`, `acceptanceMet`, `needsInput`).
 *
 * Pure: no IO, no model calls, no timers, no mutation.
 */

import type { ExecutionRoute } from './execution-contract';

export interface ExecutionPolicySnapshot {
  /** False when the run holds no active execution instance at all. */
  hasActiveInstance: boolean;
  /** The instance the evidence/facts in this snapshot belong to. */
  instanceId: string;
  /** The instance the host currently has bound as active. */
  activeInstanceId: string;
  taskRevision: string;
  activeTaskRevision: string;
  /** The route this evidence came from. */
  route: ExecutionRoute;
  /** The route the run is pinned to. One run advances exactly one route. */
  activeRoute: ExecutionRoute;
  /** True once a cancel was accepted: a user abort, a group abort, or the tool
   * timeout cleanup path. A late success never overrides it. */
  cancelAccepted: boolean;
  /** Only explains *why* the cancel path was taken; never changes the order. */
  cancelKind?: 'user' | 'group_abort' | 'tool_timeout';
  /**
   * `none` = no side effect was attempted; `succeeded` = the receipt is done;
   * `unresolved` = the write may have happened but its receipt was not
   * persisted (external_unknown) — never retried blindly.
   */
  sideEffectState: 'none' | 'succeeded' | 'unresolved';
  permissionValid: boolean;
  /** Host-verified acceptance (`evaluateTaskAcceptance`), never a model claim. */
  acceptanceMet: boolean;
  needsInput: boolean;
  budgetExhausted: boolean;
  breakerExhausted: boolean;
  /** The durable waiting token/snapshot already exists for this instance. */
  waitingTokenPresent: boolean;
  /** The host flagged this evidence as arriving after its instance/route was
   * superseded. It belongs to the old ledger, never to the active target. */
  lateEvidence?: boolean;
}

export type TerminalDecisionKind =
  | 'historical_only'
  | 'cancel'
  | 'unresolved_side_effects'
  | 'deny'
  | 'wrapup'
  | 'complete'
  | 'wait'
  | 'continue';

/** The order `recommendTerminalDecision` actually checks, highest first. */
export const TERMINAL_DECISION_PRECEDENCE: readonly TerminalDecisionKind[] = Object.freeze([
  'historical_only',
  'cancel',
  'unresolved_side_effects',
  'deny',
  'complete',
  'wrapup',
  'wait',
  'continue',
]);

export type ExecutionReasonCode =
  | 'no_active_instance'
  | 'instance_mismatch'
  | 'route_mismatch'
  | 'task_revision_mismatch'
  | 'late_evidence'
  | 'cancel_accepted'
  | 'cancel_tool_timeout'
  | 'side_effects_unresolved'
  | 'permission_invalid'
  | 'budget_exhausted'
  | 'breaker_exhausted'
  | 'acceptance_met'
  | 'needs_input'
  | 'waiting_token_present'
  | 'waiting_token_missing'
  | 'no_blocking_condition';

/** Never true. A terminal recommendation never starts a replacement session. */
export const DECISION_MAY_CREATE_NEW_SESSION = false;
/** Never true. A replan or terminal step never zeroes the root budget. */
export const DECISION_RESETS_BUDGET = false;
/** Never true. The model may propose; only the host commits a terminal state. */
export const DECISION_MODEL_MAY_COMMIT = false;

export interface TerminalDecision {
  decision: TerminalDecisionKind;
  /** Stable, ordered codes; the first one names the deciding condition. */
  reasonCodes: readonly ExecutionReasonCode[];
  /** Never true: encode the guarantee so a caller cannot forget it. */
  mayCreateNewSession: false;
  /** Never true: the root budget survives every recommendation. */
  resetsBudget: false;
  /** Never true: only the host may commit the terminal state. */
  modelMayCommit: false;
  /** True only for `wait`: keep the durable waiting token/snapshot so the
   * user's reply resumes the original task instead of opening a new one. */
  preserveWaitingToken: boolean;
}

function buildDecision(
  decision: TerminalDecisionKind,
  reasonCodes: ExecutionReasonCode[],
  preserveWaitingToken = false,
): TerminalDecision {
  const result: TerminalDecision = {
    decision,
    reasonCodes: Object.freeze([...reasonCodes]),
    mayCreateNewSession: DECISION_MAY_CREATE_NEW_SESSION,
    resetsBudget: DECISION_RESETS_BUDGET,
    modelMayCommit: DECISION_MODEL_MAY_COMMIT,
    preserveWaitingToken,
  };
  return Object.freeze(result);
}

/**
 * Reasons that make this evidence historical. A missing active instance is the
 * strongest form: there is no ledger to advance, so every fact is record-only.
 */
function historicalReasons(snapshot: ExecutionPolicySnapshot): ExecutionReasonCode[] {
  if (snapshot.hasActiveInstance !== true) return ['no_active_instance'];
  const reasons: ExecutionReasonCode[] = [];
  if (!snapshot.activeInstanceId || snapshot.instanceId !== snapshot.activeInstanceId) {
    reasons.push('instance_mismatch');
  }
  if (!snapshot.activeRoute || snapshot.route !== snapshot.activeRoute) reasons.push('route_mismatch');
  if (!snapshot.activeTaskRevision || snapshot.taskRevision !== snapshot.activeTaskRevision) {
    reasons.push('task_revision_mismatch');
  }
  if (snapshot.lateEvidence === true) reasons.push('late_evidence');
  return reasons;
}

/**
 * Recommend exactly one next step. The host still commits the terminal state,
 * enforces cancellation, charges the budget and persists the waiting token; this
 * function only orders those facts so the recommendation is reproducible.
 */
export function recommendTerminalDecision(snapshot: ExecutionPolicySnapshot): TerminalDecision {
  // 1. Facts for a superseded instance/route are recorded, never used to finish
  //    the active target. A delayed success must not close a newer instance.
  const historical = historicalReasons(snapshot);
  if (historical.length) return buildDecision('historical_only', historical);

  // 2. An accepted cancel wins over everything that follows, including a late
  //    success or a side effect that just resolved. Cleanup still runs.
  if (snapshot.cancelAccepted === true) {
    const codes: ExecutionReasonCode[] = ['cancel_accepted'];
    if (snapshot.cancelKind === 'tool_timeout') codes.push('cancel_tool_timeout');
    return buildDecision('cancel', codes);
  }

  // 3. A write whose receipt is not persisted may already have happened. The
  //    only safe next step is the original unresolved handling, not a retry.
  if (snapshot.sideEffectState !== 'none' && snapshot.sideEffectState !== 'succeeded') {
    return buildDecision('unresolved_side_effects', ['side_effects_unresolved']);
  }

  // 4. No permission, no new action. Failure to report a permission is also a
  //    denial, never an implicit grant.
  if (snapshot.permissionValid !== true) return buildDecision('deny', ['permission_invalid']);

  // 5. Host-verified acceptance: the host commits once (idempotent terminal),
  //    still without a new session or a budget reset. This wins over an
  //    exhausted budget: the work is already done.
  if (snapshot.acceptanceMet === true) return buildDecision('complete', ['acceptance_met']);

  // 6. Exhausted budget/breaker without verified acceptance: bounded wrapup
  //    along the existing ledger, in the same session. A read success elsewhere
  //    does not clear it.
  const exhausted: ExecutionReasonCode[] = [];
  if (snapshot.budgetExhausted === true) exhausted.push('budget_exhausted');
  if (snapshot.breakerExhausted === true) exhausted.push('breaker_exhausted');
  if (exhausted.length) return buildDecision('wrapup', exhausted);

  // 7. Waiting for the user keeps the original token/snapshot so the reply
  //    resumes this task instead of becoming a fresh one.
  if (snapshot.needsInput === true) {
    return buildDecision(
      'wait',
      snapshot.waitingTokenPresent === true
        ? ['needs_input', 'waiting_token_present']
        : ['needs_input', 'waiting_token_missing'],
      true,
    );
  }

  // 8. Nothing blocks this round: the existing scheduler validates the binding
  //    (or reuses it) and continues.
  return buildDecision('continue', ['no_blocking_condition']);
}
