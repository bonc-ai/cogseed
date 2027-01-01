/** Purely presentational A2A marks. A cross-side statement must be backed by
 * the message's own routing fact; a local or legacy row never gets a badge
 * and a recipient is never inferred from the conversation role. */
export type A2AMessageMarks = { visibleToPeer: boolean; recipientName?: string };

export function a2aMessageMarks(fact: unknown): A2AMessageMarks {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return { visibleToPeer: false };
  const value = fact as { visibility?: unknown; recipient_name?: unknown };
  if (value.visibility !== 'cross') return { visibleToPeer: false };
  const name = typeof value.recipient_name === 'string' ? value.recipient_name.trim() : '';
  return { visibleToPeer: true, ...(name ? { recipientName: name } : {}) };
}

export function confirmingHintKey(nudged: boolean | undefined): string {
  return nudged === true ? 'chat.a2a.confirming_nudged' : 'chat.a2a.confirming';
}
