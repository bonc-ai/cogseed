import { z } from 'zod';

export const MAX_COMPOSER_REFERENCES = 20;
export const composerReferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('asset'), source: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('artifact'), source: z.string().min(1), name: z.string().min(1) }).strict(),
]);
export type ComposerReference = z.infer<typeof composerReferenceSchema>;
export const composerReferencesSchema = z.array(composerReferenceSchema).min(1).max(MAX_COMPOSER_REFERENCES);

const identifier = z.string().min(1);
export const threadOutputSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/), name: identifier, kind: z.enum(['file', 'web']), previewable: z.boolean(),
  copyableText: z.boolean().optional(),
});
export type ThreadOutput = z.infer<typeof threadOutputSchema>;
export function isBrowserOutput(output: Pick<ThreadOutput, 'kind' | 'name'>): boolean {
  return output.kind === 'web' || /\.html?$/i.test(output.name);
}
const threadFilter = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current-space'), spaceId: identifier.nullable() }).strict(),
  z.object({ kind: z.literal('all-readable-spaces') }).strict(),
]);

const sourceIdentity = z.object({
  conversationId: identifier,
  assistantId: identifier,
  spaceId: identifier.nullable(),
  spaceScope: z.enum(['explicit', 'legacy-unscoped']),
  projectId: identifier.optional(),
  sourceId: identifier,
  messageId: identifier.optional(),
  byteOffset: z.number().int().nonnegative().optional(),
});

const item = z.object({
  key: identifier,
  timestamp: z.string().nullable(),
  origin: sourceIdentity,
});
const cursor = z.string().min(1).max(2 * 1024 * 1024);

export const personalBotThreadPageContract = {
  channel: 'personal_bot.thread_page',
  request: z.object({
    assistantId: identifier,
    filter: threadFilter,
    conversationId: identifier.optional(),
    cursor: cursor.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  result: z.object({
    items: z.array(z.discriminatedUnion('kind', [
      item.extend({ kind: z.literal('message'), message: z.record(z.unknown()), outputs: z.array(threadOutputSchema).optional() }),
      item.extend({ kind: z.literal('unavailable') }),
    ])),
    nextCursor: cursor.nullable(),
  }),
} as const;

export type PersonalBotThreadPageInput = z.input<typeof personalBotThreadPageContract.request>;
export type PersonalBotThreadPageResult = z.output<typeof personalBotThreadPageContract.result>;

const workScope = z.object({
  assistantId: z.string(),
  spaceId: z.string().nullable(),
});
const statusTarget = z.discriminatedUnion('kind', [
  workScope.extend({ kind: z.literal('new-work') }).passthrough(),
  workScope.extend({ kind: z.literal('resume-session'), cid: z.string().min(1) }).passthrough(),
  workScope.extend({ kind: z.literal('checkpoint-branch'), cid: z.string() }).passthrough(),
]);

const statusClaim = z.object({
  state: z.enum(['preparing', 'message_persisted', 'accepted']),
  runId: z.string(),
  messageId: z.string(),
  recipientIds: z.array(z.string()),
  dispatchTurnIds: z.record(z.string()),
}).passthrough();

const statusReceipt = z.object({
  requestId: z.string(),
  cid: z.string(),
  fingerprint: z.string(),
  target: statusTarget,
  created: z.boolean(),
  attachments: z.array(z.string()),
  attachmentState: z.enum(['pending', 'ready']).optional(),
  claim: statusClaim.nullable(),
  runStatus: z.enum(['running', 'waiting', 'completed', 'failed', 'stopped', 'interrupted']).optional(),
}).passthrough();

/**
 * `personal_bot.thread_status` is the renderer's retry/read receipt for a
 * pinned submission. Keep this request permissive on purpose: the feature
 * owner, not the wire schema, decides whether a request id is valid, and the
 * handler must preserve its existing business errors and the legacy
 * `{ok:true,...receipt}` / `{ok:true}` (missing pin) shapes. Unknown fields
 * are passed through so an older consumer is never cut by a schema update.
 */
export const personalBotThreadStatusContract = {
  channel: 'personal_bot.thread_status',
  request: z.object({ requestId: z.string() }).passthrough(),
  result: statusReceipt.nullable(),
} as const;

export type PersonalBotThreadStatusInput = z.input<typeof personalBotThreadStatusContract.request>;
export type PersonalBotThreadStatusResult = z.output<typeof personalBotThreadStatusContract.result>;

const searchResult = z.object({
  kind: z.enum(['context', 'chat', 'agent', 'skill']),
  score: z.number(),
  snippet: z.string(),
}).passthrough();

const taskStep = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  actorId: z.string().optional(),
}).passthrough();

const taskCollaborator = z.object({
  agentId: z.string(),
  status: z.string(),
  artifacts: z.number(),
}).passthrough();

const taskDelegation = z.object({
  peerId: z.string(),
  protocolTaskId: z.string(),
  state: z.string(),
  errorCode: z.string().optional(),
}).passthrough();

export const taskBrowserSchema = z.object({
  phase: z.enum(['running', 'waiting', 'manual', 'expired']),
  site: z.string(),
  version: z.string().min(1),
}).strict();

const taskItem = z.object({
  browser: taskBrowserSchema.optional(),
  reviewStatus: z.enum(['waiting_confirmation', 'acknowledged']).optional(),
  id: z.string(),
  title: z.string(),
  displayTitle: z.string().optional(),
  status: z.string(),
  presentedState: z.string(),
  executionKind: z.string().optional(),
  blockedBy: z.enum(['gate', 'step', 'conflict']).optional(),
  cid: z.string(),
  runId: z.string().optional(),
  sourceMessageId: z.string().optional(),
  parentTaskId: z.string().optional(),
  routineRun: z.object({ routineId: z.string(), runKey: z.string() }).passthrough().optional(),
  spaceId: z.string().nullable(),
  projectId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
  /** Host timing lets the live execution surface resume its elapsed clock
   * after a renderer refresh without changing the message timeline. */
  executionStartedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  waitingFor: z.object({}).passthrough().optional(),
  resultDeliveryState: z.string(),
  collaborators: z.array(taskCollaborator).optional(),
  steps: z.array(taskStep).optional(),
  artifacts: z.array(z.string()).optional(),
  conversationRun: z.literal(true).optional(),
  delegation: taskDelegation.optional(),
}).passthrough();

const taskFilter = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current-space'), spaceId: identifier.nullable() }).passthrough(),
  z.object({ kind: z.literal('all-readable-spaces') }).passthrough(),
]);

/**
 * Search and task projections keep the feature owner as the authority for
 * scope/id/filter errors. The handler forwards the original payload when the
 * envelope fails this schema so existing business errors are not replaced by a
 * generic IPC error. The result schemas pass unknown fields through: both
 * projections have historically carried renderer-only extras and optional
 * fields from older stored tasks.
 */
export const personalBotThreadSearchContract = {
  channel: 'personal_bot.thread_search',
  request: z.object({
    assistantId: z.string(),
    query: z.string(),
    // Absent means "all readable spaces"; explicit null means the no-space
    // legacy scope. Do not coerce one into the other.
    spaceId: z.string().nullable().optional(),
  }).passthrough(),
  result: z.object({
    results: z.array(searchResult),
    total: z.number(),
  }).passthrough(),
} as const;

export const personalBotThreadTasksContract = {
  channel: 'personal_bot.thread_tasks',
  request: z.object({
    assistantId: z.string(),
    filter: taskFilter,
    includeConversationRuns: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).nullable().optional(),
  }).passthrough(),
  result: z.object({ items: z.array(taskItem) }).passthrough(),
} as const;

export type PersonalBotThreadSearchInput = z.input<typeof personalBotThreadSearchContract.request>;
export type PersonalBotThreadSearchResult = z.output<typeof personalBotThreadSearchContract.result>;
export type PersonalBotThreadTasksInput = z.input<typeof personalBotThreadTasksContract.request>;
export type PersonalBotThreadTasksResult = z.output<typeof personalBotThreadTasksContract.result>;

const continuationInput = z.object({
  requestId: z.string(),
  taskId: z.string(),
  runId: z.string().optional(),
  cid: z.string().optional(),
  assistantId: z.string().optional(),
  spaceId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  content: z.string().optional(),
  confirmation: z.object({
    messageId: z.string(),
    formId: z.string(),
    values: z.record(z.unknown()),
  }).passthrough().optional(),
}).passthrough();

const continuationReason = z.enum([
  'invalid_request', 'source_unavailable', 'scope_conflict', 'task_not_resumable',
  'confirmation_required', 'confirmation_unavailable', 'request_conflict', 'receipt_unavailable',
]);

const continuationUnavailable = z.object({
  requestId: z.string().optional(),
  taskId: z.string().optional(),
  action: z.literal('unavailable'),
  reason: continuationReason,
}).passthrough();

const continuationAccepted = z.object({
  requestId: z.string(),
  taskId: z.string(),
  action: z.enum(['native-resume', 'direct-native-form', 'group-form']),
  accepted: z.literal(true),
  replayed: z.boolean(),
  cid: z.string(),
  assistantId: z.string(),
  spaceId: z.string().nullable(),
  projectId: z.string().nullable(),
  runId: z.string().optional(),
}).passthrough();

/**
 * Continuation is a write receipt, not a second run. The request stays
 * permissive and an envelope miss is forwarded to the feature owner so its
 * original `action:unavailable`/reason receipt (including `invalid_request`
 * with absent ids) is preserved instead of becoming a generic IPC error.
 */
export const personalBotThreadContinuationContract = {
  channel: 'personal_bot.thread_continue',
  request: continuationInput,
  result: z.union([continuationAccepted, continuationUnavailable]),
} as const;

export const personalBotThreadContinuationStatusContract = {
  channel: 'personal_bot.thread_continuation_status',
  request: continuationInput,
  result: z.union([continuationAccepted, continuationUnavailable]),
} as const;

export type PersonalBotThreadContinuationInput = z.input<typeof personalBotThreadContinuationContract.request>;
export type PersonalBotThreadContinuationResult = z.output<typeof personalBotThreadContinuationContract.result>;

/**
 * `thread_pin` binds a new-work intent before the original transport sends it.
 * The host strips its own `isCurrent` fence; the remaining payload stays
 * permissive so the feature owner keeps its target/content/space errors. The
 * successful receipt is the same shape as `thread_status`.
 */
export const personalBotThreadPinContract = {
  channel: 'personal_bot.thread_pin',
  request: z.object({
    requestId: z.string(),
    target: statusTarget,
    content: z.string(),
    expectedCid: z.string().min(1).optional(),
    composerReferences: composerReferencesSchema.optional(),
  }).passthrough(),
  result: statusReceipt.nullable(),
} as const;

export type PersonalBotThreadPinInput = z.input<typeof personalBotThreadPinContract.request>;
export type PersonalBotThreadPinResult = z.output<typeof personalBotThreadPinContract.result>;

const attachmentInfo = z.object({
  name: z.string(),
  bytes: z.number(),
  kind: z.string(),
  mtime: z.number(),
  displayName: z.string().optional(),
  fileCount: z.number().optional(),
  attachmentId: z.string().optional(),
  revision: z.string().optional(),
}).passthrough();

const draftHandle = {
  draftCid: z.string(),
  bindingToken: z.string(),
  assistantId: z.string(),
  spaceId: z.string().nullable(),
} as const;

const draftItems = z.object({
  items: z.array(attachmentInfo),
  errors: z.array(z.object({ name: z.string(), error: z.string() }).passthrough()),
}).passthrough();

/** Personal draft scope/handle contracts. Invalid envelopes are still handed
 * to the original owner so its `invalid personal draft *` errors survive. */
export const personalBotDraftCreateContract = {
  channel: 'personal_bot.thread_draft_create',
  request: z.object({ assistantId: z.string(), spaceId: z.string().nullable() }).passthrough(),
  result: z.object({ draftCid: z.string(), bindingToken: z.string() }).passthrough(),
} as const;

export const personalBotDraftUploadContract = {
  channel: 'personal_bot.thread_draft_upload',
  request: z.object({
    ...draftHandle,
    name: z.string(),
    data: z.unknown(),
  }).passthrough(),
  result: z.union([
    z.object({ ok: z.literal(true), info: attachmentInfo, reused: z.boolean().optional() }).passthrough(),
    z.object({ ok: z.literal(false), error: z.string() }).passthrough(),
  ]),
} as const;

export const personalBotDraftPickContract = {
  channel: 'personal_bot.thread_draft_pick',
  request: z.object({ ...draftHandle, kind: z.enum(['file', 'directory']) }).passthrough(),
  result: draftItems,
} as const;

export const personalBotDraftImportContract = {
  channel: 'personal_bot.thread_draft_import',
  request: z.object({
    ...draftHandle,
    entries: z.array(z.object({ sourcePath: z.string(), name: z.string().optional() }).passthrough()).max(50),
  }).passthrough(),
  result: draftItems,
} as const;

export type PersonalBotDraftCreateInput = z.input<typeof personalBotDraftCreateContract.request>;
export type PersonalBotDraftUploadResult = z.output<typeof personalBotDraftUploadContract.result>;
