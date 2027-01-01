import { useCallback, useEffect, useRef, useState } from 'react';
import { declineReception, listPendingReceptions, type PendingReception } from '../api/a2aReception';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Button } from './SharedFormControls';
import { ReceptionConfirmDialog } from './ReceptionInbox';
import { receptionErrorText, receptionNoticeVisible, receptionRelayNeedsRefresh } from './receptionState';
import './a2a-reception-notice.css';

type T = ReturnType<typeof useI18n>['t'];

/** App-level direct inbox for pending A2A receptions. It reuses the same
 * confirm dialog as the Contacts page; decline is one click and refreshes the
 * pending projection. The notice remains hidden while the full inbox is open. */
export function ReceptionNotice({ t, accountGeneration, activeView, onOpen }: {
  t: T;
  accountGeneration: { current: number };
  activeView: string;
  onOpen: () => void;
}) {
  const [rows, setRows] = useState<PendingReception[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [confirming, setConfirming] = useState<PendingReception | null>(null);
  const request = useRef(0);
  const mounted = useRef(false);

  const load = useCallback(async () => {
    const serial = ++request.current;
    const account = accountGeneration.current;
    try {
      const pending = await listPendingReceptions();
      if (!mounted.current || serial !== request.current || account !== accountGeneration.current) return;
      setRows(pending.filter(row => row.conversationId && row.messageId));
      setError('');
    } catch {
      if (mounted.current && serial === request.current && account === accountGeneration.current) {
        setError(t('a2a.reception.confirm_failed', '没能开始接待，请重试。'));
      }
    }
  }, [accountGeneration, t]);

  useEffect(() => {
    mounted.current = true;
    void load();
    const off = window.cogseed?.onPushEvent?.('a2a:relay', event => {
      if (receptionRelayNeedsRefresh(event?.type)) void load();
    });
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => {
      mounted.current = false; request.current += 1; window.clearInterval(timer); off?.();
    };
  }, [load]);

  async function decline(row: PendingReception) {
    if (busy) return;
    const account = accountGeneration.current;
    setBusy(row.messageId);
    setError('');
    try {
      const result = await declineReception(row.conversationId, row.messageId);
      if (!mounted.current || account !== accountGeneration.current) return;
      await load();
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!result.declined) setError(receptionErrorText(result.error, t));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(receptionErrorText(cause, t));
    } finally {
      if (mounted.current && account === accountGeneration.current) setBusy('');
    }
  }

  if (!receptionNoticeVisible(rows.length, activeView)) return null;
  return <section className="a2a-reception-notice" data-a2a-reception-notice aria-label={t('a2a.reception.title', '待确认来访')}>
    <header className="a2a-reception-notice-head">
      <Icon name="users" />
      <strong>{t('a2a.reception.title', '待确认来访')}</strong>
      <span className="a2a-reception-notice-count">{t('a2a.reception.pending_count', '共 {n} 条', { n: rows.length })}</span>
      <button type="button" className="a2a-reception-notice-open" onClick={onOpen}>
        {t('contacts.title', '通讯录')} →
      </button>
    </header>
    {error && <p className="plugin-install-error" role="alert" data-a2a-reception-notice-error>{error}</p>}
    <div className="a2a-reception-notice-rows">
      {rows.map(row => <article key={row.messageId} className="a2a-reception-notice-row" data-a2a-reception-notice-row={row.messageId}>
        <div className="a2a-reception-notice-from">
          <strong>{row.fromName || row.peerName || row.fromAccount}</strong>
          <span>{t('a2a.reception.awaiting', '等你确认是否接待')}</span>
        </div>
        <p>{row.text}</p>
        {row.workspacePreview && <p className="a2a-reception-notice-workspace"><code>{row.workspacePreview}</code></p>}
        <div className="a2a-reception-notice-actions">
          <Button size="sm" role="primary" label={t('a2a.reception.confirm', '确认接待')} disabled={Boolean(busy)}
            attrs={{ 'data-relay-confirm': row.messageId, 'data-a2a-reception-action': 'confirm' }}
            onClick={() => setConfirming(row)} />
          <Button size="sm" role="danger" label={t('a2a.reception.decline', '暂不接待')}
            loading={busy === row.messageId} disabled={Boolean(busy)}
            attrs={{ 'data-relay-skip': row.messageId, 'data-a2a-reception-action': 'decline' }}
            onClick={() => void decline(row)} />
        </div>
      </article>)}
    </div>
    {confirming && <ReceptionConfirmDialog key={confirming.messageId} row={confirming} t={t}
      accountGeneration={accountGeneration} onClose={() => setConfirming(null)}
      onConfirmed={() => { setConfirming(null); void load(); }} />}
  </section>;
}
