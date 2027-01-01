import { describe, expect, it } from 'vitest';
import { a2aMessageMarks, confirmingHintKey } from '../../src/renderer-next/src/components/a2aMessageMarks';

describe('React A2A message marks', () => {
  it('never marks a local or legacy message as peer-visible and never invents a recipient', () => {
    expect(a2aMessageMarks(undefined)).toEqual({ visibleToPeer: false });
    expect(a2aMessageMarks({ visibility: 'local', recipient_name: 'Mallory' })).toEqual({ visibleToPeer: false });
    expect(a2aMessageMarks({ visibility: 'unknown' })).toEqual({ visibleToPeer: false });
    expect(a2aMessageMarks({ visibility: 'cross' })).toEqual({ visibleToPeer: true });
    expect(a2aMessageMarks({ visibility: 'cross', recipient_name: '   ' })).toEqual({ visibleToPeer: true });
  });

  it('keeps the send-time recipient snapshot and ignores whitespace-only names', () => {
    expect(a2aMessageMarks({ visibility: 'cross', recipient_name: ' Ann ' })).toEqual({
      visibleToPeer: true, recipientName: 'Ann',
    });
    expect(a2aMessageMarks(null)).toEqual({ visibleToPeer: false });
    expect(a2aMessageMarks(['cross'])).toEqual({ visibleToPeer: false });
  });

  it('maps confirming nudges to distinct i18n keys', () => {
    expect(confirmingHintKey(undefined)).toBe('chat.a2a.confirming');
    expect(confirmingHintKey(false)).toBe('chat.a2a.confirming');
    expect(confirmingHintKey(true)).toBe('chat.a2a.confirming_nudged');
  });
});
