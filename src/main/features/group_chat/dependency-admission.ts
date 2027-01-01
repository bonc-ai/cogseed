/**
 * B2 route → dependency admission.
 *
 * Group topics and personal collaboration both call this seam after §4.1 has
 * resolved stable recipients. The shared pure planner still receives only the
 * already authorised roster slice. One path computes the frozen plan; replay
 * reuses the same plan instead of re-deriving a different order.
 */
import {
  detectSequentialIntent, planDirectSteps, validateDependencySteps,
  type DependencyRosterEntry, type PlannedDependencyStep,
} from './dependency-plan';

/** The same narrow signal the submit planner already used, kept in one place
 * so group and personal do not drift into two slightly different triggers. */
export function requestsDependencyPlan(text: string): boolean {
  return detectSequentialIntent(text) || /先不|先别|不用再让|无需再让/u.test(String(text || ''));
}

export interface DependencyAdmissionRequest {
  /** Stable root-submission id; only used to derive reproducible step ids. */
  taskId: string;
  text: string;
  selectedAgentIds: readonly string[];
  roster: readonly DependencyRosterEntry[];
  priorSteps?: readonly PlannedDependencyStep[];
}

export type DependencyAdmissionResult =
  | {
      ok: true;
      steps: PlannedDependencyStep[];
      /** Frozen execution order after the confirmed dependency graph. */
      selectedAgentIds: string[];
      requiresSequential: boolean;
    }
  | { ok: false; reason: 'invalid_plan' };

/**
 * Admit a direct (non-workflow) dependency plan for one submission.
 *
 * The prior decision, when present, is authoritative: validate it against the
 * current roster, then keep its stable step ids and order. Otherwise the pure
 * planner runs against the already validated roster slice. Any ambiguity
 * (missing selection, unclear order, cycle, cross-task reference) fails closed
 * so the caller can leave the input untouched and ask the user.
 */
export function admitSubmissionDependencies(
  input: DependencyAdmissionRequest,
): DependencyAdmissionResult {
  const selected = Array.from(new Set((input.selectedAgentIds || []).filter(
    (id): id is string => typeof id === 'string' && !!id,
  )));
  const rosterIds = new Set((input.roster || []).map(entry => entry.agent_id));

  if (input.priorSteps) {
    if (!input.priorSteps.length) return { ok: false, reason: 'invalid_plan' };
    const validation = validateDependencySteps(input.priorSteps);
    if (!validation.ok) return { ok: false, reason: 'invalid_plan' };
    if (input.priorSteps.some(step => !step.agent_id
      || !selected.includes(step.agent_id) || !rosterIds.has(step.agent_id))) {
      return { ok: false, reason: 'invalid_plan' };
    }
    return {
      ok: true,
      steps: input.priorSteps.slice(),
      selectedAgentIds: input.priorSteps.map(step => step.agent_id!),
      requiresSequential: input.priorSteps.some(step => step.depends_on.length > 0),
    };
  }

  const steps = planDirectSteps({
    taskId: input.taskId,
    text: input.text,
    selectedAgentIds: selected,
    roster: input.roster,
  });
  if (!steps?.length) return { ok: false, reason: 'invalid_plan' };
  return {
    ok: true,
    steps,
    selectedAgentIds: steps.map(step => step.agent_id!),
    requiresSequential: steps.some(step => step.depends_on.length > 0),
  };
}
