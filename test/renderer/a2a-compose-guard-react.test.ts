import { describe, expect, it } from 'vitest';
import { blockA2AComposition, contactUserIdFromMention, isA2AContactId } from '../../src/renderer-next/src/components/a2aComposeGuard';
import { replaceMention } from '../../src/renderer-next/src/components/composerMentions';

describe('React A2A compose guards', () => {
  it('allows a plain contact mention and blocks attachments before mixed recipients', () => {
    expect(blockA2AComposition({ contactMentions: 0, localAgentMentions: 9, attachments: 9 })).toBeNull();
    expect(blockA2AComposition({ contactMentions: 1, localAgentMentions: 0, attachments: 1 })).toBe('attachments');
    expect(blockA2AComposition({ contactMentions: 1, localAgentMentions: 1, attachments: 1 })).toBe('attachments');
    expect(blockA2AComposition({ contactMentions: 1, localAgentMentions: 1, attachments: 0 })).toBe('mixed_recipients');
    expect(blockA2AComposition({ contactMentions: 1, localAgentMentions: 0, attachments: 0 })).toBeNull();
    expect(blockA2AComposition({ contactMentions: 2, localAgentMentions: 0, attachments: 0 })).toBe('many_contacts');
  });

  it('keeps contact mention ids namespaced and out of local members', () => {
    const id = 'contact:peer-1';
    expect(isA2AContactId(id)).toBe(true);
    expect(contactUserIdFromMention(id)).toBe('peer-1');
    expect(contactUserIdFromMention('agent-1')).toBeNull();
    const next = replaceMention('@', { members: [], marks: [] }, { start: 0, end: 1 }, id, 'Ann', 'owner');
    expect(next.addressing.members).toEqual([]);
    expect(next.addressing.marks[0].id).toBe(id);
    expect(next.text).toContain('@Ann');
  });
});
