import { z } from 'zod';

const identifier = z.string().min(1).max(160);
const sequence = z.number().int().nonnegative().safe();
const cursor = z.object({ bufferId: z.string().uuid(), sequence }).strict();

export const personalBotShellOutputContract = {
  channel: 'personal_bot.shell_output.read',
  request: z.object({
    requestId: identifier, cid: identifier, assistantId: identifier, spaceId: identifier.nullable(),
    cursor: cursor.optional(),
  }).strict(),
  result: z.object({
    state: z.enum(['pending', 'running', 'finished']),
    cursor: cursor.nullable(),
    frames: z.array(z.object({
      sequence, stream: z.enum(['stdout', 'stderr']), text: z.string().max(8192),
    })).max(96),
    gap: z.boolean(),
    truncated: z.boolean(),
  }),
} as const;

export type PersonalBotShellOutputInput = z.input<typeof personalBotShellOutputContract.request>;
export type PersonalBotShellOutputResult = z.output<typeof personalBotShellOutputContract.result>;
