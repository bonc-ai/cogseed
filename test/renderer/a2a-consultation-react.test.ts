import { describe, expect, it } from 'vitest';
import type { A2AConsultation } from '../../src/renderer-next/src/api/a2a';
import {
  consultationDeliveryKey, consultationDeliveryLabelKey, isPendingConsultation,
} from '../../src/renderer-next/src/components/consultationState';

function row(state: A2AConsultation['state'], delivery?: A2AConsultation['delivery']): A2AConsultation {
  return {
    id: 'consult-1', conversationId: 'a2a-1', peerUserId: 'peer-1', question: 'q', proposedReply: 'r',
    state, createdAt: '2026-12-23T00:00:00.000Z', ...(delivery ? { delivery } : {}),
  };
}

describe('A2A consultation strip state', () => {
  it('keeps only undecided consultations and unsent decisions above the composer', () => {
    expect(isPendingConsultation(row('pending'))).toBe(true);
    expect(isPendingConsultation(row('approved', { state: 'prepared' }))).toBe(true);
    expect(isPendingConsultation(row('revised', { state: 'failed' }))).toBe(true);
    expect(isPendingConsultation(row('approved', { state: 'sent' }))).toBe(false);
    expect(isPendingConsultation(row('declined'))).toBe(false);
    expect(isPendingConsultation(row('expired'))).toBe(false);
  });

  it('maps delivery states to distinct localized notices without auto-retrying uncertain rows', () => {
    expect(consultationDeliveryKey(row('approved', { state: 'failed' }))).toBe('failed');
    expect(consultationDeliveryKey(row('approved', { state: 'uncertain' }))).toBe('uncertain');
    expect(consultationDeliveryKey(row('approved', { state: 'sending' }))).toBe('sending');
    expect(consultationDeliveryLabelKey(row('revised', { state: 'failed' }))).toBe('a2a.consultation.delivery_failed');
    expect(consultationDeliveryLabelKey(row('revised', { state: 'uncertain' }))).toBe('a2a.consultation.delivery_uncertain');
    expect(consultationDeliveryLabelKey(row('revised', { state: 'prepared' }))).toBe('a2a.consultation.delivery_sending');
  });
});
