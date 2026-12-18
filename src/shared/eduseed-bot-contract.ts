import { z } from 'zod';

export const EDUSEED_PACKAGE = 'eduseed-course-client';

const recordId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,160}$/);
const text = (length: number) => z.string().trim().min(1).max(length);
const githubRepository = z.string().trim().max(500)
  .regex(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/i);

export const eduSeedRead = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list-challenges') }).strict(),
  z.object({ action: z.literal('get-challenge'), challengeId: recordId }).strict(),
  z.object({ action: z.literal('list-my-submissions') }).strict(),
  z.object({ action: z.literal('get-evaluation'), submissionId: recordId }).strict(),
  z.object({ action: z.literal('get-dashboard') }).strict(),
  z.object({ action: z.literal('get-task'), taskId: recordId }).strict(),
]);

export const eduSeedWrite = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('submit-project'), challengeId: recordId, githubRepoUrl: githubRepository,
    projectTitle: text(200), aarText: text(12_000), selfEvaluationText: text(4_000),
    isPublic: z.boolean().default(false),
  }).strict(),
  z.object({
    action: z.literal('publish-challenge'), title: text(200), deadline: z.string().trim().max(32).refine(value =>
      /^\d{4}-\d{2}-\d{2}/.test(value) && Number.isFinite(Date.parse(value))),
    deliverables: text(8_000), rubric: text(8_000),
  }).strict(),
  z.object({
    action: z.literal('submit-review'), submissionId: recordId, submissionRecordId: recordId,
    decision: z.enum(['accept', 'return']), score: z.number().finite().min(0).max(100), feedback: text(4_000),
  }).strict(),
]);

export const eduSeedRole = z.enum(['student', 'teacher', 'admin']);
export const eduSeedBotTarget = z.object({ botId: recordId }).strict();
export const eduSeedCreateBot = z.object({
  name: text(80), connectionId: z.string().regex(/^[a-f0-9]{64}$/), replace: z.boolean().default(false),
  description: z.string().trim().max(200).optional(),
  instructions: z.string().trim().max(8000).optional(),
}).strict();
export const eduSeedBotLink = z.object({
  id: recordId, name: z.string(),
  state: z.enum(['ready', 'unbound', 'identity_changed', 'creating', 'disconnecting', 'deleting', 'recycled']),
});
export const eduSeedStatus = z.object({
  installed: z.boolean(), enabled: z.boolean(), hubSignedIn: z.boolean(),
  state: z.string(), role: eduSeedRole.nullable(), identity: z.string().optional(), courseId: z.string().optional(), platformUrl: z.string(),
  connectionId: z.string().optional(), bot: eduSeedBotLink.optional(), serverRevoked: z.boolean().optional(),
  assistantIds: z.array(recordId).optional(),
});

const challenge = z.object({
  challenge_id: recordId, title: z.string().max(400), status: z.string().max(120).optional(),
  deadline: z.string().max(150).optional(), brief: z.string().max(20_000).optional(),
  objective: z.string().max(20_000).optional(), deliverables: z.string().max(20_000).optional(),
  rubric: z.string().max(20_000).optional(),
});
const submission = z.object({
  submission_id: recordId, project_title: z.string().max(400).optional(),
  status: z.string().max(120).optional(), task_state: z.string().max(120).optional(),
});
const stats = z.object({
  studentCount: z.number().int().nonnegative(), challengeCount: z.number().int().nonnegative(),
  submissionCount: z.number().int().nonnegative(), completedCount: z.number().int().nonnegative(),
  pendingReviewCount: z.number().int().nonnegative(),
});
const evaluation = z.object({
  score: z.number().finite().optional(), score_total: z.number().finite().optional(),
  feedback: z.string().max(20_000).optional(),
  summary: z.string().max(20_000).optional(),
  suggestions: z.string().max(20_000).optional(),
  evaluator_type: z.string().max(120).optional(),
});

export const eduSeedReadResult = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list-challenges'), challenges: z.array(challenge).max(250) }),
  z.object({ action: z.literal('get-challenge'), challenge }),
  z.object({ action: z.literal('list-my-submissions'), submissions: z.array(submission).max(250) }),
  z.object({ action: z.literal('get-evaluation'), evaluation: evaluation.nullable() }),
  z.object({ action: z.literal('get-dashboard'), stats }),
  z.object({ action: z.literal('get-task'), status: z.string().max(160) }),
]);
export const eduSeedWriteResult = z.object({
  action: z.enum(['submit-project', 'publish-challenge', 'submit-review']),
  submissionId: z.string().max(160).optional(), challengeId: z.string().max(160).optional(),
  taskId: z.string().max(160).optional(), message: z.string().max(500).optional(),
});
export const eduSeedPreparedWrite = z.object({
  token: z.string().uuid(), action: eduSeedWriteResult.shape.action, input: z.record(z.string(), z.union([
    z.string(), z.boolean(), z.number(),
  ])),
});

export type EduSeedRead = z.infer<typeof eduSeedRead>;
export type EduSeedWrite = z.infer<typeof eduSeedWrite>;
export type EduSeedStatus = z.infer<typeof eduSeedStatus>;
export type EduSeedReadResult = z.infer<typeof eduSeedReadResult>;
export type EduSeedWriteResult = z.infer<typeof eduSeedWriteResult>;
export type EduSeedPreview = z.infer<typeof eduSeedPreparedWrite>;
