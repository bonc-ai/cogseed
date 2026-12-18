// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

/** Only host classifications may cross the task boundary. No filenames,
 * model replies, raw validation errors or evidence excerpts belong here. */
export const taskReviewReasons = [
  'incomplete_output', 'unverified_output', 'missing_evidence', 'unverified_write',
  'missing_forecast_check', 'unmet_forecast', 'legacy',
] as const;

export type TaskReviewReason = typeof taskReviewReasons[number];
export function isTaskReviewReason(value: unknown): value is TaskReviewReason {
  return taskReviewReasons.some(reason => reason === value);
}
