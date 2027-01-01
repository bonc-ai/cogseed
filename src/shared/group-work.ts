import { z } from 'zod';

export const groupBoard = z.object({ revision: z.number().int().nonnegative(), text: z.string().max(24000) });
export const groupBoardContract = {
  channel: 'groupChat.board',
  request: z.object({ cid: z.string(), update: groupBoard.strict().optional() }).strict(),
  result: z.object({ board: groupBoard, conflict: z.boolean() }),
} as const;
// A personal composer must prove its selected owner and workspace in addition
// to the running turn. These values constrain access, never grant membership.
const personalScope = z.object({ assistantId: z.string().min(1), spaceId: z.string().min(1).nullable() }).strict();
export type PersonalSteerScope = z.output<typeof personalScope>;

export const groupSteerContract = {
  channel: 'groupChat.steer',
  request: z.object({
    cid: z.string(), runId: z.string(), turnId: z.string(), requestId: z.string().uuid(),
    content: z.string().trim().min(1).max(4000), personal: personalScope.optional(),
  }).strict(),
  result: z.object({ consumed: z.boolean(), uncertain: z.boolean().optional() }),
} as const;
const steerDraft = z.object({
  requestId: z.string().uuid(), content: z.string().min(1).max(4000), uncertain: z.boolean(),
});
export const groupSteerDraftContract = {
  channel: groupSteerContract.channel,
  request: z.object({ cid: z.string(), action: z.literal('draft'), personal: personalScope.optional(), dismissId: z.string().uuid().optional() }).strict(),
  // `draft` stays the newest visible draft for existing readers. `drafts`
  // lists the independent per-window drafts retained by the conversation
  // ledger (newest first); a dismissal removes exactly one request.
  result: z.object({ draft: steerDraft.optional(), drafts: z.array(steerDraft).optional() }),
} as const;
