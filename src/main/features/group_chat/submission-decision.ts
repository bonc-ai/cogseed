/**
 * B1 pure frozen-route decisions.
 *
 * These helpers have no lock, storage-read or model dependencies. Locked
 * admission in submission-route.ts and the submit orchestrator call them to
 * compare a replay and to refine a pre-plan semantic reservation exactly once.
 */
import { genId12, nowIso } from '../../storage';
import type { PlannedDependencyStep } from './dependency-plan';
import type { SubmitRouteDecision } from './submit-claims';

export function freezeSubmissionRoute(
  payloadHash: string, recipients: string[], sequential: boolean, owner?: string,
  scopeVersion?: string, started?: SubmitRouteDecision,
): SubmitRouteDecision {
  const ts = nowIso();
  return {
    state: 'decided', generation: started?.generation ?? `route_${genId12()}`,
    started_at: started?.started_at ?? ts, decided_at: ts,
    recipients: recipients.slice(), input_version: payloadHash, requires_sequential: sequential,
    ...(owner ? { owner_agent_id: owner } : {}),
    ...(scopeVersion ? { scope_version: scopeVersion } : {}),
  };
}

/** What a replay of this exact submit must still agree on. The generation is
 * deliberately not part of the comparison: a holder that lost its result must
 * not retry semantic selection, but a decided route can be refined with the
 * host-computed dependency plan from the same frozen recipient set. */
export interface SubmissionRouteExpectation {
  payloadHash: string;
  recipients: readonly string[];
  requiresSequential: boolean;
  owner?: string;
  scopeVersion?: string;
}

export function submissionRouteDecisionMatches(
  decision: SubmitRouteDecision | undefined,
  expected: SubmissionRouteExpectation,
): boolean {
  if (!decision || decision.state !== 'decided') return false;
  if (decision.input_version !== expected.payloadHash) return false;
  if (decision.owner_agent_id !== expected.owner) return false;
  if (decision.scope_version !== expected.scopeVersion) return false;
  if (decision.requires_sequential !== expected.requiresSequential) return false;
  const recipients = decision.recipients || [];
  return recipients.length === expected.recipients.length
    && recipients.every((id, index) => id === expected.recipients[index]);
}

/** Semantic selection reserves `recipients` before the shared dependency
 * planner has run. This refines only that pre-plan decision; its generation
 * and start time stay stable, while recipients/order, the plan and the actual
 * sequential flag come from the same validated submission. */
export function refineSubmissionRouteDecision(
  decision: SubmitRouteDecision,
  expected: SubmissionRouteExpectation,
  steps?: readonly PlannedDependencyStep[],
): SubmitRouteDecision {
  const frozen = freezeSubmissionRoute(
    expected.payloadHash, [...expected.recipients], expected.requiresSequential,
    expected.owner, expected.scopeVersion, decision,
  );
  return {
    ...frozen,
    ...(steps?.length ? {
      steps: steps.map((step) => ({
        ...step,
        depends_on: step.depends_on.slice(),
        required_inputs: step.required_inputs.slice(),
      })),
    } : {}),
  };
}
