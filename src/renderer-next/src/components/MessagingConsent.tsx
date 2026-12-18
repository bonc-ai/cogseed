import { useLayoutEffect, useRef, useState } from 'react';
import { consent, im, type Consent } from '../api/messaging';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button } from './SharedFormControls';

export function MessagingConsent({ t, accountGeneration }: {
  t: ReturnType<typeof useI18n>['t']; accountGeneration: { current: number };
}) {
  const [queue, setQueue] = useState<Consent[]>([]);
  const pending = useRef(new Map<string, Consent>());
  const [generation] = useState(accountGeneration.current);
  const head = queue[0];

  function remove(id: string) {
    pending.current.delete(id);
    setQueue([...pending.current.values()]);
  }
  function answer(item: Consent, approved: boolean) {
    if (!pending.current.has(item.request_id)) return;
    remove(item.request_id);
    if (generation !== accountGeneration.current) return;
    // An IPC failure can never stand in for consent. Main expires unanswered requests.
    void im.answer(item.request_id, approved && Date.now() < item.expires_at).catch(() => undefined);
  }

  useLayoutEffect(() => {
    const subscribe = window.cogseed?.onPushEvent;
    const stop = subscribe?.('messaging:send-confirm', raw => {
      const parsed = consent.safeParse(raw);
      if (!parsed.success || generation !== accountGeneration.current) return;
      const item = parsed.data;
      if (pending.current.has(item.request_id) || item.expires_at <= Date.now()) return;
      pending.current.set(item.request_id, item);
      setQueue([...pending.current.values()]);
    });
    const close = subscribe?.('messaging:send-confirm-closed', raw => {
      if (typeof raw.request_id === 'string') remove(raw.request_id);
    });
    return () => {
      stop?.();
      close?.();
      for (const id of pending.current.keys()) void im.answer(id, false).catch(() => undefined);
      pending.current.clear();
    };
  }, [generation, accountGeneration]);

  useLayoutEffect(() => {
    if (!head) return;
    const timer = window.setTimeout(() => answer(head, false), Math.max(0, head.expires_at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [head]);

  if (!head) return null;
  return <ContactsDialog key={head.request_id} title={t('messaging.consent.title')} alert
    initialFocus="[data-im-decline]" onClose={() => answer(head, false)} footer={<>
      <Button attrs={{ 'data-im-decline': true }} label={t('messaging.send_confirm.decline')} onClick={() => answer(head, false)} />
      <Button attrs={{ 'data-im-approve': true }} role="primary" label={t('messaging.send_confirm.approve')} onClick={() => answer(head, true)} />
    </>}>
    <div data-im-consent className="im-content">
      <strong>{head.instance_name} · {head.instance_id}</strong>
      <div>{t('messaging.owner_title')} · {head.owner_label}</div>
      <pre dir="auto">{head.text}</pre>
    </div>
  </ContactsDialog>;
}
