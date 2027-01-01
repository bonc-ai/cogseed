import type { A2AConsultation } from '../api/a2a';

/** A consultation stays above the composer while pending, or after a decision
 * that has not yet produced a sent receipt. A declined row is settled at once. */
export function isPendingConsultation(row: A2AConsultation): boolean {
  if (row.state === 'pending') return true;
  return (row.state === 'approved' || row.state === 'revised') && row.delivery?.state !== 'sent';
}

export type ConsultationDeliveryKey = 'failed' | 'uncertain' | 'sending';

export function consultationDeliveryKey(row: Pick<A2AConsultation, 'delivery'>): ConsultationDeliveryKey {
  return row.delivery?.state === 'failed' ? 'failed'
    : row.delivery?.state === 'uncertain' ? 'uncertain' : 'sending';
}

export function consultationDeliveryLabelKey(row: Pick<A2AConsultation, 'delivery'>): string {
  const key = consultationDeliveryKey(row);
  return key === 'failed' ? 'a2a.consultation.delivery_failed'
    : key === 'uncertain' ? 'a2a.consultation.delivery_uncertain' : 'a2a.consultation.delivery_sending';
}
