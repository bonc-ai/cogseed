/**
 * Approval split: the learning loop commits automatically. Task-time,
 * scheduled nightly, catch-up and console runs all auto-apply; rollback and
 * observation windows replace per-change human confirmation. An unrecognized
 * persisted trigger still fails safe into manual.
 */
import type { KstarEvolutionTrigger } from './evolution-card';

export type KstarEvolutionApprovalMode = 'auto' | 'manual';

const AUTO_TRIGGERS = new Set<KstarEvolutionTrigger>([
  'requirement_closed', 'review_confirmed', 'requirement_abandoned', 'nightly_catchup',
]);

export function evolutionApprovalMode(trigger: KstarEvolutionTrigger | string | undefined): KstarEvolutionApprovalMode {
  return trigger && AUTO_TRIGGERS.has(trigger as KstarEvolutionTrigger) ? 'auto' : 'manual';
}

export function isAutoEvolutionTrigger(trigger: KstarEvolutionTrigger | undefined): boolean {
  return evolutionApprovalMode(trigger) === 'auto';
}
