/** Operational diagnostics are review evidence, never reusable learning text. */
export function isOperationalReviewReason(value: string | undefined): boolean {
  return /model work held:|background_learning_disabled|background_model_allowance_missing|task_review_[a-z_]+|(?:model|review inference) (?:failed|unavailable|cancelled)|no reusable lesson is inferred from an incomplete execution/i.test(value || '');
}
export function reusableReviewLesson(review: { lesson?: string; reason?: string; confidence: number }): string | undefined {
  const lesson = review.lesson?.trim();
  return lesson && review.confidence >= 0.7 && !isOperationalReviewReason(review.reason) && !isOperationalReviewReason(lesson)
    ? lesson : undefined;
}
