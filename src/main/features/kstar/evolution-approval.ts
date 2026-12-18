/**
 * Approval split (Decision 3): background auto-evolution is retired.
 * All KSTAR triggers route to manual user confirmation; hard evidence and
 * cross-task recurrence remain advisory metadata only.
 */
import type { KstarEvolutionTrigger } from './evolution-card';

export type KstarEvolutionApprovalMode = 'auto' | 'manual';

export function evolutionApprovalMode(_trigger: KstarEvolutionTrigger | string | undefined): KstarEvolutionApprovalMode {
  return 'manual';
}

export function isAutoEvolutionTrigger(_trigger: KstarEvolutionTrigger | undefined): boolean {
  return false;
}
