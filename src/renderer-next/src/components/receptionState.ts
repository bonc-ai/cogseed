export type ReceptionTranslate = (key: string, fallback?: string, vars?: Record<string, string | number>) => string;

function errorCode(cause: unknown): string {
  if (cause && typeof cause === 'object') {
    const record = cause as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string' && record.code) return record.code;
    if (typeof record.message === 'string') return record.message;
  }
  return String(cause ?? '');
}

/** Pre-server validation errors stay actionable; unexpected detail is not shown. */
export function receptionErrorText(cause: unknown, t: ReceptionTranslate): string {
  const code = errorCode(cause).split(':')[0].trim();
  if (code === 'assistant_unavailable') return t('a2a.reception.assistant_unavailable');
  if (code === 'workspace_preview_changed') return t('a2a.reception.workspace_changed');
  if (code === 'space not found') return t('a2a.reception.space_missing');
  if (code === 'workspace grant is unavailable' || code === 'workspace state unavailable') return t('a2a.reception.workspace_unavailable');
  if (code === 'workspace is not a directory') return t('a2a.reception.workspace_invalid');
  if (code === 'reception is not waiting') return t('a2a.reception.not_waiting');
  if (code === 'reception_expired') return t('a2a.reception.expired');
  if (code === 'reception_stale_pending') return t('a2a.reception.stale_pending');
  if (code === 'pending reception not found') return t('a2a.reception.pending_gone');
  if (code === 'not an a2a conversation' || code === 'not a reception conversation') return t('a2a.reception.gone');
  return t('a2a.reception.confirm_failed');
}


export function receptionNoticeVisible(count: number, view: string): boolean {
  return count > 0 && view !== 'contacts';
}

/** Old relay strip refreshed on all terminal/update notification types, not
 * only on a new question. Keep that so a stale row disappears after another
 * tab answers or the question expires. */
export function receptionRelayNeedsRefresh(type: unknown): boolean {
  return type === 'question' || type === 'reception-result' || type === 'message' || type === 'ignored';
}
