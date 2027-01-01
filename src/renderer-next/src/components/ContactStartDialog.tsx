import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { listContactConversations, type ContactConversation } from '../api/a2a';
import type { ContactRecord } from '../api/contacts';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ContactStartDialog({ contact, t, accountGeneration, onCancel, onOpen }: {
  contact: ContactRecord;
  t: T;
  accountGeneration: { current: number };
  onCancel: () => void;
  onOpen: (conversationId: string | null) => void;
}) {
  const [rows, setRows] = useState<ContactConversation[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'new' | 'continue'>('new');
  const [selected, setSelected] = useState('');
  const [confirming, setConfirming] = useState(false);
  const confirmLock = useRef(false);
  const request = useRef(0);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    const current = ++request.current;
    const account = accountGeneration.current;
    setState('loading');
    setError('');
    try {
      const next = await listContactConversations(contact.userId);
      if (!mounted.current || current !== request.current || account !== accountGeneration.current) return;
      setRows(next);
      setSelected(next[0]?.conversationId || '');
      setMode(next.length ? 'continue' : 'new');
      setState('ready');
    } catch (cause) {
      if (!mounted.current || current !== request.current || account !== accountGeneration.current) return;
      setRows([]);
      setSelected('');
      setError(errorText(cause));
      setState('error');
    }
  }, [accountGeneration, contact.userId]);

  useLayoutEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current += 1; };
  }, [load]);

  const confirm = useCallback(async () => {
    if (state !== 'ready' || confirmLock.current) return;
    if (mode === 'new') { onOpen(null); return; }
    if (!selected) return;
    confirmLock.current = true;
    setConfirming(true);
    const current = ++request.current;
    const account = accountGeneration.current;
    try {
      const latest = await listContactConversations(contact.userId);
      if (!mounted.current || current !== request.current || account !== accountGeneration.current) return;
      const row = latest.find(item => item.conversationId === selected);
      if (!row || row.state === 'ended') {
        setRows(latest);
        setSelected(latest[0]?.conversationId || '');
        setMode(latest.length ? 'continue' : 'new');
        setError(t('contacts.conversation_unavailable', '这条会话已不可用，请重新选择。'));
        return;
      }
      onOpen(selected);
    } catch (cause) {
      if (mounted.current && current === request.current && account === accountGeneration.current) setError(errorText(cause));
    } finally {
      confirmLock.current = false;
      if (mounted.current && current === request.current && account === accountGeneration.current) setConfirming(false);
    }
  }, [accountGeneration, contact.userId, mode, onOpen, selected, state, t]);

  return (
    <ContactsDialog
      title={t('contacts.conversation_choice_title', '发起对话')}
      description={t('rendererNext.contacts.chooseConversation', '选择继续已有 A2A 会话，或创建新的联系人草稿。')}
      onClose={onCancel}
      initialFocus="[data-contact-conversation-cancel]"
      footer={<>
        <Button label={t('common.cancel', '取消')} attrs={{ 'data-contact-conversation-cancel': '' }} onClick={onCancel} />
        <Button role="primary" attrs={{ 'data-contact-conversation-confirm': '' }}
          disabled={confirming || state === 'loading' || (state === 'ready' && mode === 'continue' && !selected)}
          onClick={() => { if (state === 'error') void load(); else void confirm(); }}
          label={confirming ? t('contacts.conversation_loading', '正在读取会话…')
            : state === 'error' ? t('rendererNext.retry', '重试') : t('contacts.conversation_confirm', '确认')} />
      </>}>
      {state === 'loading' && <div className="state-row" role="status" data-contact-conversation-status="loading">{t('contacts.conversation_loading', '正在读取会话…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-contact-conversation-status="error">
          <strong>{t('contacts.conversation_load_failed', '读取已有会话失败，请重试。')}</strong>
          <p>{error}</p>
          <button type="button" className="text-button" data-contact-conversation-retry onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {state === 'ready' && (
        <>
          <div className="contacts-conversation-modes" role="group" aria-label={t('contacts.conversation_choice_mode', '选择方式')}>
            <button type="button" className={mode === 'continue' ? 'is-active' : ''} aria-pressed={mode === 'continue'}
              data-contact-conversation-mode="continue" disabled={!rows.length || confirming}
              onClick={() => { if (!confirmLock.current) { setMode('continue'); setError(''); } }}>
              {t('contacts.conversation_continue', '继续已有会话')}
            </button>
            <button type="button" className={mode === 'new' ? 'is-active' : ''} aria-pressed={mode === 'new'}
              data-contact-conversation-mode="new" disabled={confirming}
              onClick={() => { if (!confirmLock.current) { setMode('new'); setError(''); } }}>
              {t('contacts.conversation_new', '创建新会话')}
            </button>
          </div>
          {mode === 'continue' && rows.length > 0 && (
            <label className="contacts-conversation-select">
              <span>{t('contacts.conversation_existing', '已有会话')}</span>
              <select data-contact-conversation-select value={selected} disabled={confirming}
                onChange={(event) => { if (!confirmLock.current) setSelected(event.target.value); }}>
                {rows.filter(row => row.state !== 'ended').map(row => (
                  <option key={row.conversationId} value={row.conversationId}>
                    {[row.title || t('contacts.conversation_untitled', '未命名会话'), row.preview].filter(Boolean).join(' · ')}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === 'continue' && !rows.length && <p className="section-empty">{t('contacts.conversation_empty', '还没有可继续的会话')}</p>}
          {error && <p className="plugin-install-error" role="alert" data-contact-conversation-error>{error}</p>}
        </>
      )}
    </ContactsDialog>
  );
}
