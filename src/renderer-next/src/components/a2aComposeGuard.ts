/** A2A contact mentions use a namespaced mark id so they never enter the
 * local agent member/mention arrays. The old guards remain the source of the
 * three user-visible blockers. */
export const A2A_CONTACT_PREFIX = 'contact:';
export type A2AComposeBlock = 'attachments' | 'mixed_recipients' | 'many_contacts' | null;

export function isA2AContactId(id: string): boolean {
  return id.startsWith(A2A_CONTACT_PREFIX);
}

export function contactUserIdFromMention(id: string): string | null {
  return isA2AContactId(id) ? id.slice(A2A_CONTACT_PREFIX.length) || null : null;
}

export function blockA2AComposition(input: {
  contactMentions: number; localAgentMentions: number; attachments: number;
}): A2AComposeBlock {
  if (input.contactMentions <= 0) return null;
  if (input.contactMentions > 1) return 'many_contacts';
  if (input.attachments > 0) return 'attachments';
  if (input.localAgentMentions > 0) return 'mixed_recipients';
  return null;
}
