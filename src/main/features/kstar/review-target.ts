import type { KstarReviewRecord } from './types';

export type KstarReviewEvolutionTarget = 'ontology' | 'skill' | 'skip';

/** Which evolution path a persisted review would take. */
export function reviewEvolutionTarget(
  review: Pick<KstarReviewRecord, 'skillTarget' | 'attribution' | 'lesson'>,
): KstarReviewEvolutionTarget {
  if (review.skillTarget?.mode === 'new') return 'skill';
  if (review.attribution === 'rule_gap' || review.attribution === 'knowledge_gap') return 'ontology';
  if (review.attribution === 'template_gap' || review.attribution === 'skill_gap') return 'skill';
  return review.lesson ? 'ontology' : 'skip';
}
