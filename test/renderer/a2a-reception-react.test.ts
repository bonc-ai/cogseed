import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { receptionErrorText, receptionNoticeVisible, receptionRelayNeedsRefresh } from '../../src/renderer-next/src/components/receptionState';

const t = (key: string) => `[${key}]`;

describe('A2A reception error mapping', () => {
  it('keeps pre-server refusal codes actionable', () => {
    expect(receptionErrorText({ code: 'reception_stale_pending' }, t)).toBe('[a2a.reception.stale_pending]');
    expect(receptionErrorText({ code: 'reception_expired' }, t)).toBe('[a2a.reception.expired]');
    expect(receptionErrorText(new Error('workspace_preview_changed: detail'), t)).toBe('[a2a.reception.workspace_changed]');
    expect(receptionErrorText('space not found', t)).toBe('[a2a.reception.space_missing]');
    expect(receptionErrorText(new Error('assistant_unavailable'), t)).toBe('[a2a.reception.assistant_unavailable]');
    expect(receptionErrorText('pending reception not found', t)).toBe('[a2a.reception.pending_gone]');
  });

  it('never echoes unexpected backend detail in the dialog', () => {
    expect(receptionErrorText(new Error('/Users/private/repo denied'), t)).toBe('[a2a.reception.confirm_failed]');
    expect(receptionErrorText(undefined, t)).toBe('[a2a.reception.confirm_failed]');
  });
});

describe('A2A reception global notice', () => {
  it('shows a notice only when there are pending rows and the Contacts page is not active', () => {
    expect(receptionNoticeVisible(0, 'task')).toBe(false);
    expect(receptionNoticeVisible(2, 'contacts')).toBe(false);
    expect(receptionNoticeVisible(2, 'task')).toBe(true);
    expect(receptionNoticeVisible(-1, 'task')).toBe(false);
  });

  it('refreshes stale rows on all relay lifecycle notifications, not only a new question', () => {
    for (const type of ['question', 'reception-result', 'message', 'ignored']) expect(receptionRelayNeedsRefresh(type)).toBe(true);
    expect(receptionRelayNeedsRefresh('typing')).toBe(false);
    expect(receptionRelayNeedsRefresh(undefined)).toBe(false);
  });
});


describe('A2A global reception direct actions', () => {
  it('wires direct confirm/decline instead of only navigating to Contacts', () => {
    const source = readFileSync(resolve(__dirname, '../../src/renderer-next/src/components/ReceptionNotice.tsx'), 'utf8');
    expect(source).toContain('declineReception(');
    expect(source).toContain('<ReceptionConfirmDialog');
    expect(source).toContain('data-relay-confirm');
    expect(source).toContain('data-relay-skip');
    expect(source).toContain('receptionErrorText(');
    const inbox = readFileSync(resolve(__dirname, '../../src/renderer-next/src/components/ReceptionInbox.tsx'), 'utf8');
    expect(inbox).toContain('export function ReceptionConfirmDialog');
  });
});
