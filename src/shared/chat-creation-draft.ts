import { z } from 'zod';

/** Keep the review form's lengths and the model-facing proposal in sync. */
export const chatCreationDraftLimits = { name: 40, description: 200, instructions: 4000 } as const;

/** The proposal is inert. IDs, permissions, tools and paths come exclusively
 * from the normal creation form and the owning main-process feature.
 * Name and description feed single-line inputs: accept only one line so the
 * browser cannot silently strip characters from the reviewed proposal. */
export const chatCreationDraft = z.object({
  kind: z.enum(['assistant', 'workspace']),
  name: z.string().trim().min(1).max(chatCreationDraftLimits.name).regex(/^[^\r\n]+$/),
  description: z.string().trim().min(1).max(chatCreationDraftLimits.description).regex(/^[^\r\n]+$/),
  instructions: z.string().trim().min(1).max(chatCreationDraftLimits.instructions),
}).strict();
export type ChatCreationDraft = z.infer<typeof chatCreationDraft>;
