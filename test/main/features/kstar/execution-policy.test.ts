import { describe, expect, it } from 'vitest';
import {
  DECISION_MAY_CREATE_NEW_SESSION,
  DECISION_MODEL_MAY_COMMIT,
  DECISION_RESETS_BUDGET,
  recommendTerminalDecision,
  TERMINAL_DECISION_PRECEDENCE,
  type ExecutionPolicySnapshot,
  type TerminalDecisionKind,
} from '../../../../src/main/features/kstar/execution-policy';

function snapshot(overrides: Partial<ExecutionPolicySnapshot> = {}): ExecutionPolicySnapshot {
  return {
    hasActiveInstance: true,
    instanceId: 'inst-2',
    activeInstanceId: 'inst-2',
    taskRevision: 'rev-2',
    activeTaskRevision: 'rev-2',
    route: 'joint-v1',
    activeRoute: 'joint-v1',
    cancelAccepted: false,
    sideEffectState: 'none',
    permissionValid: true,
    acceptanceMet: false,
    needsInput: false,
    budgetExhausted: false,
    breakerExhausted: false,
    waitingTokenPresent: false,
    ...overrides,
  };
}

function decide(overrides: Partial<ExecutionPolicySnapshot> = {}) {
  return recommendTerminalDecision(snapshot(overrides));
}

describe('one decision per state', () => {
  it('continues when nothing blocks the round', () => {
    const decision = decide();
    expect(decision.decision).toBe('continue');
    expect(decision.reasonCodes).toEqual(['no_blocking_condition']);
    expect(decision.preserveWaitingToken).toBe(false);
  });

  it('completes on host-verified acceptance', () => {
    const decision = decide({ acceptanceMet: true });
    expect(decision.decision).toBe('complete');
    expect(decision.reasonCodes).toEqual(['acceptance_met']);
  });

  it('waits for input and keeps the durable waiting token', () => {
    const waiting = decide({ needsInput: true, waitingTokenPresent: true });
    expect(waiting.decision).toBe('wait');
    expect(waiting.preserveWaitingToken).toBe(true);
    expect(waiting.reasonCodes).toEqual(['needs_input', 'waiting_token_present']);

    const tokenMissing = decide({ needsInput: true });
    expect(tokenMissing.decision).toBe('wait');
    expect(tokenMissing.preserveWaitingToken).toBe(true);
    expect(tokenMissing.reasonCodes).toEqual(['needs_input', 'waiting_token_missing']);
  });

  it('wraps up on an exhausted budget or breaker', () => {
    expect(decide({ budgetExhausted: true })).toMatchObject({
      decision: 'wrapup',
      reasonCodes: ['budget_exhausted'],
    });
    expect(decide({ breakerExhausted: true })).toMatchObject({
      decision: 'wrapup',
      reasonCodes: ['breaker_exhausted'],
    });
    expect(decide({ budgetExhausted: true, breakerExhausted: true }).reasonCodes)
      .toEqual(['budget_exhausted', 'breaker_exhausted']);
  });

  it('denies when permission is invalid', () => {
    expect(decide({ permissionValid: false })).toMatchObject({
      decision: 'deny',
      reasonCodes: ['permission_invalid'],
    });
    // An unstated permission is a denial, never an implicit grant.
    expect(decide({ permissionValid: undefined as unknown as boolean }).decision).toBe('deny');
  });

  it('stops at unresolved side effects instead of retrying', () => {
    expect(decide({ sideEffectState: 'unresolved' })).toMatchObject({
      decision: 'unresolved_side_effects',
      reasonCodes: ['side_effects_unresolved'],
    });
    // An unstated side-effect state is exactly the external_unknown case.
    expect(decide({ sideEffectState: undefined as unknown as 'none' }).decision)
      .toBe('unresolved_side_effects');
    expect(decide({ sideEffectState: 'succeeded' }).decision).toBe('continue');
  });

  it('cancels on an accepted cancel and marks the tool-timeout cleanup', () => {
    const accepted = decide({ cancelAccepted: true });
    expect(accepted).toMatchObject({ decision: 'cancel', reasonCodes: ['cancel_accepted'] });
    expect(accepted.preserveWaitingToken).toBe(false);

    const timeoutCleanup = decide({ cancelAccepted: true, cancelKind: 'tool_timeout' });
    expect(timeoutCleanup.decision).toBe('cancel');
    expect(timeoutCleanup.reasonCodes).toEqual(['cancel_accepted', 'cancel_tool_timeout']);
  });

  it('records facts for a superseded instance as historical only', () => {
    expect(decide({ instanceId: 'inst-1' })).toMatchObject({
      decision: 'historical_only',
      reasonCodes: ['instance_mismatch'],
    });
    expect(decide({ hasActiveInstance: false })).toMatchObject({
      decision: 'historical_only',
      reasonCodes: ['no_active_instance'],
    });
    expect(decide({ route: 'legacy' })).toMatchObject({
      decision: 'historical_only',
      reasonCodes: ['route_mismatch'],
    });
    expect(decide({ taskRevision: 'rev-1' })).toMatchObject({
      decision: 'historical_only',
      reasonCodes: ['task_revision_mismatch'],
    });
    expect(decide({ lateEvidence: true })).toMatchObject({
      decision: 'historical_only',
      reasonCodes: ['late_evidence'],
    });
    expect(decide({ instanceId: 'inst-1', route: 'legacy' }).reasonCodes)
      .toEqual(['instance_mismatch', 'route_mismatch']);
  });
});

describe('precedence', () => {
  it('records a route or instance mismatch ahead of cancel and completion', () => {
    expect(decide({ route: 'legacy', cancelAccepted: true }).decision).toBe('historical_only');
    expect(decide({ instanceId: 'inst-1', acceptanceMet: true }).decision).toBe('historical_only');
    expect(decide({ hasActiveInstance: false, cancelAccepted: true }).decision).toBe('historical_only');
  });

  it('lets an accepted cancel beat a met acceptance and unresolved side effects', () => {
    const decision = decide({ cancelAccepted: true, acceptanceMet: true, sideEffectState: 'unresolved' });
    expect(decision.decision).toBe('cancel');
    expect(decision.reasonCodes).not.toContain('acceptance_met');
  });

  it('keeps unresolved side effects ahead of continuing or completing', () => {
    expect(decide({ sideEffectState: 'unresolved' }).decision).toBe('unresolved_side_effects');
    expect(decide({ sideEffectState: 'unresolved', acceptanceMet: true }).decision)
      .toBe('unresolved_side_effects');
  });

  it('denies before continuing or completing', () => {
    expect(decide({ permissionValid: false }).decision).toBe('deny');
    expect(decide({ permissionValid: false, acceptanceMet: true }).decision).toBe('deny');
    expect(decide({ permissionValid: false, budgetExhausted: true }).decision).toBe('deny');
  });

  it('completes a satisfied task even when the budget or breaker ran out', () => {
    // The budget bounds further work; it does not turn a verified success into
    // a bounded wrapup.
    expect(decide({ budgetExhausted: true, acceptanceMet: true }).decision).toBe('complete');
    expect(decide({ breakerExhausted: true, acceptanceMet: true }).decision).toBe('complete');
    // Without verified acceptance the exhausted budget still wraps up.
    expect(decide({ budgetExhausted: true }).decision).toBe('wrapup');
    expect(decide({ breakerExhausted: true }).decision).toBe('wrapup');
  });

  it('completes ahead of waiting when acceptance is already host-verified', () => {
    expect(decide({ acceptanceMet: true, needsInput: true, waitingTokenPresent: true }).decision)
      .toBe('complete');
  });

  it('keeps the documented precedence table', () => {
    expect(TERMINAL_DECISION_PRECEDENCE).toEqual([
      'historical_only',
      'cancel',
      'unresolved_side_effects',
      'deny',
      'complete',
      'wrapup',
      'wait',
      'continue',
    ]);
  });
});

describe('host-only guarantees', () => {
  it('never opens a new session, resets the budget or lets the model commit', () => {
    const cases: Array<Partial<ExecutionPolicySnapshot>> = [
      {}, // continue
      { acceptanceMet: true }, // complete
      { needsInput: true }, // wait
      { budgetExhausted: true }, // wrapup
      { permissionValid: false }, // deny
      { sideEffectState: 'unresolved' }, // unresolved_side_effects
      { cancelAccepted: true }, // cancel
      { instanceId: 'inst-1' }, // historical_only
    ];
    const seen = new Set<TerminalDecisionKind>();
    for (const overrides of cases) {
      const decision = decide(overrides);
      seen.add(decision.decision);
      expect(decision.mayCreateNewSession).toBe(false);
      expect(decision.resetsBudget).toBe(false);
      expect(decision.modelMayCommit).toBe(false);
      expect(Object.isFrozen(decision)).toBe(true);
      expect(Object.isFrozen(decision.reasonCodes)).toBe(true);
    }
    expect([...seen].sort()).toEqual([...TERMINAL_DECISION_PRECEDENCE].sort());

    expect(DECISION_MAY_CREATE_NEW_SESSION).toBe(false);
    expect(DECISION_RESETS_BUDGET).toBe(false);
    expect(DECISION_MODEL_MAY_COMMIT).toBe(false);
  });

  it('keeps cancel and wrapup inside the same session and budget', () => {
    const cancelled = decide({ cancelAccepted: true, acceptanceMet: true });
    expect(cancelled.decision).toBe('cancel');
    expect(cancelled.mayCreateNewSession).toBe(false);
    expect(cancelled.resetsBudget).toBe(false);

    const wrappedUp = decide({ budgetExhausted: true });
    expect(wrappedUp.decision).toBe('wrapup');
    expect(wrappedUp.mayCreateNewSession).toBe(false);
    expect(wrappedUp.resetsBudget).toBe(false);
  });
});
