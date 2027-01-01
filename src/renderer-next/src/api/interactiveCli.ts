import { z } from 'zod';
import { invokeContract } from './bridge';

export const interactiveCliStatus = z.enum(['running', 'exited', 'error', 'closed']);
export const interactiveCliPromptKind = z.enum(['auth_code', 'secret', 'confirm', 'generic']);
export type InteractiveCliStatus = z.output<typeof interactiveCliStatus>;
export type InteractiveCliPromptKind = z.output<typeof interactiveCliPromptKind>;

export const interactiveCliSessionSchema = z.object({
  session_id: z.string().min(1),
  purpose: z.string().optional(),
  command: z.string(),
  cwd: z.string(),
  status: interactiveCliStatus,
  created_at: z.string(),
  updated_at: z.string(),
  exit_code: z.number().nullable().optional(),
  signal: z.string().nullable().optional(),
  error: z.string().optional(),
  output: z.string(),
  urls: z.array(z.string()),
  prompt_kind: interactiveCliPromptKind.optional(),
  sensitive_hint: z.boolean().optional(),
});
export type InteractiveCliSessionView = z.output<typeof interactiveCliSessionSchema>;

/** The push channel is intentionally forgiving: an event can carry only the
 *  fields that changed, while session views from list/read are full snapshots. */
export const interactiveCliEventSchema = z.object({
  type: z.string().min(1),
  session_id: z.string().min(1),
  purpose: z.string().optional(),
  status: interactiveCliStatus.optional(),
  prompt_kind: interactiveCliPromptKind.optional(),
  sensitive_hint: z.boolean().optional(),
  urls: z.array(z.string()).optional(),
  text: z.string().optional(),
}).passthrough();
export type InteractiveCliEvent = z.output<typeof interactiveCliEventSchema>;

const sessionResult = z.object({ session: interactiveCliSessionSchema });
const listResult = z.object({ sessions: z.array(interactiveCliSessionSchema) });

export async function listInteractiveCliSessions(): Promise<InteractiveCliSessionView[]> {
  return (await invokeContract({ channel: 'interactiveCli.list', result: listResult }, {})).sessions;
}

export async function sendInteractiveCliInput(sessionId: string, input: string, sensitive: boolean) {
  return (await invokeContract({ channel: 'interactiveCli.send', result: sessionResult }, {
    session_id: sessionId, input, add_newline: true, sensitive,
  })).session;
}

export async function closeInteractiveCliSession(sessionId: string) {
  return (await invokeContract({ channel: 'interactiveCli.close', result: sessionResult }, {
    session_id: sessionId,
  })).session;
}

export async function openInteractiveCliLink(url: string): Promise<void> {
  await window.cogseed?.invoke('auth.openExternal', { url });
}
