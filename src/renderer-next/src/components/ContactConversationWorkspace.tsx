import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { listContactConversations, prepareContactConversation, readContactConversation, readContactConversationMarker, sendContactQuestion, type ConversationMarker, type ConversationMessage } from '../api/a2a';
import type { ContactRecord } from '../api/contacts';
import { a2aMessageMarks, confirmingHintKey } from './a2aMessageMarks';
import type { useI18n } from '../i18n';
import { ConsultationStrip } from './ConsultationStrip';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error' | 'ended';
type SendState = 'idle' | 'preparing' | 'sending' | 'sent' | 'unknown' | 'error';
type OutboundQuestion = Parameters<typeof sendContactQuestion>[0];

const pendingQuestions = new Map<string, OutboundQuestion>();

export function clearPendingContactQuestions(): void {
  pendingQuestions.clear();
}

const unsentReasons = new Set(['invalid_question', 'not_contact', 'no_account', 'invalid_conversation', 'invalid_exchange']);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : value;
}

export function ContactConversationWorkspace({ contact, initialConversationId, t, accountGeneration, onBack }: {
  contact: ContactRecord;
  initialConversationId: string | null;
  t: T;
  accountGeneration: { current: number };
  onBack: () => void;
}) {
  const [conversationId, setConversationId] = useState<string | null>(initialConversationId);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [marker, setMarker] = useState<ConversationMarker>(null);
  const [loadState, setLoadState] = useState<LoadState>(initialConversationId ? 'loading' : 'ready');
  const [loadError, setLoadError] = useState('');
  const questionKey = JSON.stringify([contact.userId, conversationId]);
  const [pending, setPending] = useState(() => pendingQuestions.get(questionKey));
  const [text, setText] = useState(() => pending?.text ?? '');
  const [sendState, setSendState] = useState<SendState>(pending ? 'unknown' : 'idle');
  const [sendError, setSendError] = useState('');
  const [receipt, setReceipt] = useState<{ requestId: string; conversationId?: string } | null>(null);
  const pendingRef = useRef(pending);
  const sendLock = useRef(false);
  const mounted = useRef(true);
  const currentConversation = useRef<string | null>(initialConversationId);
  const conversationRequest = useRef(0);
  const translate = useRef(t);
  const heading = useRef<HTMLHeadingElement>(null);
  currentConversation.current = conversationId;

  useLayoutEffect(() => { translate.current = t; }, [t]);
  useLayoutEffect(() => {
    mounted.current = true;
    heading.current?.focus();
    return () => { mounted.current = false; conversationRequest.current += 1; };
  }, []);

  const loadConversation = useCallback(async (cid: string) => {
    const request = ++conversationRequest.current;
    const account = accountGeneration.current;
    setLoadState('loading');
    setLoadError('');
    try {
      const marker = await readContactConversationMarker(cid);
      if (!mounted.current || request !== conversationRequest.current || account !== accountGeneration.current
        || currentConversation.current !== cid) return;
      if (!marker || marker.peer_user_id !== contact.userId) {
        throw new Error(translate.current('rendererNext.contacts.conversationMismatch', '原会话不属于当前联系人。'));
      }
      const history = await readContactConversation(cid);
      if (!mounted.current || request !== conversationRequest.current || account !== accountGeneration.current
        || currentConversation.current !== cid) return;
      if (history.conversation.conversation_id !== cid || history.conversation.a2a?.peer_user_id !== contact.userId) {
        throw new Error(translate.current('rendererNext.contacts.conversationMismatch', '原会话归属已变化。'));
      }
      setMessages(history.history);
      setMarker(marker);
      setLoadState(marker.state === 'ended' || history.conversation.a2a.state === 'ended' ? 'ended' : 'ready');
    } catch (cause) {
      if (!mounted.current || request !== conversationRequest.current || account !== accountGeneration.current) return;
      setMessages([]);
      setLoadError(errorText(cause));
      setLoadState('error');
    }
  }, [accountGeneration, contact.userId]);

  useEffect(() => {
    if (conversationId) void loadConversation(conversationId);
    else { setMessages([]); setMarker(null); setLoadState('ready'); }
  }, [conversationId, loadConversation]);

  const refreshConversation = useCallback(() => {
    if (conversationId) void loadConversation(conversationId);
  }, [conversationId, loadConversation]);

  const send = useCallback(async (replay = false) => {
    const content = text.trim();
    let question = pendingRef.current;
    if (sendLock.current || replay !== Boolean(question) || (!question && !content)) return;
    if (!replay && (loadState === 'ended' || loadState === 'error' || (conversationId && loadState !== 'ready'))) return;
    const account = accountGeneration.current;
    sendLock.current = true;
    setSendError('');
    setSendState('preparing');
    try {
      // Recheck the exact existing conversation before any new outbound write.
      if (!question && conversationId) {
        const latest = await listContactConversations(contact.userId);
        if (!mounted.current || account !== accountGeneration.current || currentConversation.current !== conversationId) return;
        if (!latest.some(row => row.conversationId === conversationId && row.state !== 'ended')) {
          setSendState('error');
          setSendError(t('rendererNext.contacts.conversationUnavailable', '原会话已结束或已不属于当前联系人，未发送。'));
          return;
        }
        const marker = await readContactConversationMarker(conversationId);
        if (!mounted.current || account !== accountGeneration.current || currentConversation.current !== conversationId) return;
        if (!marker || marker.peer_user_id !== contact.userId || marker.state === 'ended') {
          setSendState('error');
          setSendError(t('rendererNext.contacts.conversationUnavailable', '原会话已结束或已不属于当前联系人，未发送。'));
          return;
        }
      }
      if (!question) {
        const prepared = await prepareContactConversation(contact.userId);
        if (!mounted.current || account !== accountGeneration.current) return;
        if (!prepared.prepared) {
          setSendState('error');
          setSendError(t(`rendererNext.contacts.sendReason.${prepared.error}`, prepared.error));
          return;
        }
        question = {
          contactUserId: contact.userId, text: content, requestId: prepared.requestId,
          mode: conversationId ? 'continue' : 'new', ...(conversationId ? { conversationId } : {}),
        };
        pendingQuestions.set(questionKey, question);
        pendingRef.current = question;
        setPending(question);
      }
      setSendState('sending');
      const result = await sendContactQuestion(question);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (result.sent && result.conversationId && (!question.conversationId || question.conversationId === result.conversationId)
        && !result.error) {
        pendingQuestions.delete(questionKey);
        pendingRef.current = undefined;
        setPending(undefined);
        currentConversation.current = result.conversationId;
        setConversationId(result.conversationId);
        setReceipt({ requestId: question.requestId, conversationId: result.conversationId });
        setSendState('sent');
        setText('');
        setSendError('');
        if (result.conversationId === conversationId) void loadConversation(result.conversationId);
        return;
      }
      const rejected = !replay && !result.sent && result.error && unsentReasons.has(result.error);
      if (rejected) {
        pendingQuestions.delete(questionKey);
        pendingRef.current = undefined;
        setPending(undefined);
      }
      setSendState(rejected ? 'error' : 'unknown');
      setSendError(t(`rendererNext.contacts.sendReason.${result.error || 'delivery_failed'}`, result.error || 'delivery_failed'));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setSendState(question ? 'unknown' : 'error');
        setSendError(errorText(cause));
      }
    } finally {
      sendLock.current = false;
    }
  }, [accountGeneration, contact.userId, conversationId, loadConversation, loadState, questionKey, t, text]);

  const sending = sendState === 'sending' || sendState === 'preparing';
  const disabled = loadState === 'ended' || loadState === 'error' || (Boolean(conversationId) && loadState !== 'ready')
    || sending || Boolean(pending) || !text.trim();
  return (
    <section className="contact-conversation" data-contact-conversation data-contact-conversation-peer={contact.userId}>
      <header className="contact-conversation-head">
        <div>
          <button type="button" className="text-button contact-conversation-back" data-contact-conversation-back onClick={onBack}>
            <Icon name="chevron-left" />{t('contacts.back', '返回')}
          </button>
          <h2 ref={heading} tabIndex={-1}>{t('rendererNext.contacts.conversationWith', '与 {name} 的对话', { name: contact.name })}</h2>
        </div>
        <button type="button" className="secondary-button" data-contact-conversation-refresh onClick={refreshConversation} disabled={!conversationId || loadState === 'loading'}>
          <Icon name="refresh" />{t('rendererNext.refresh', '刷新')}
        </button>
      </header>
      {loadState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.contacts.conversationLoading', '正在读取原会话…')}</div>}
      {loadState === 'error' && (
        <div className="state-card plugin-error" role="alert" data-contact-conversation-status="error">
          <Icon name="x-circle" /><div><strong>{t('rendererNext.contacts.conversationLoadFailed', '读取原会话失败')}</strong><p>{loadError}</p></div>
          <button type="button" className="text-button" onClick={refreshConversation}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {loadState === 'ended' && <div className="state-card plugin-error" role="alert" data-contact-conversation-status="ended"><Icon name="x-circle" /><div><strong>{t('rendererNext.contacts.conversationEnded', '该会话已结束，不能继续发送。')}</strong></div></div>}
      {loadState === 'ready' && marker?.state === 'confirming' && <p role="status" data-a2a-confirming>
        {t(confirmingHintKey(marker.nudged), marker.nudged ? 'Waiting for their answer' : 'Assistant is checking')}
      </p>}
      {conversationId && <ConsultationStrip key={conversationId} conversationId={conversationId} t={t}
        accountGeneration={accountGeneration} />}
      {conversationId && loadState === 'ready' && (
        <div className="contact-conversation-history" data-contact-conversation-history>
          {messages.length ? messages.filter(message => !message.deleted_at).map(message => (
            <article key={message.id} className={`contact-conversation-message is-${message.from === 'user' ? 'user' : 'peer'}`} data-contact-conversation-message-id={message.id}>
              <div className="message-meta"><span>{message.from === 'user' ? t('rendererNext.contacts.you', '你') : contact.name}</span><time>{timeLabel(message.created_at || message.ts)}</time>
                {(() => {
                  const marks = a2aMessageMarks(message.a2a);
                  return <>{marks.visibleToPeer && <span data-a2a-visible-to-peer>{t('a2a.visible_to_peer', 'Peer can see this')}</span>}
                    {marks.recipientName && <span data-a2a-recipient>{t('a2a.sent_to_assistant', undefined, { name: marks.recipientName })}</span>}</>;
                })()}
              </div>
              <p>{message.text || ''}</p>
            </article>
          )) : <p className="section-empty">{t('contacts.history_empty', '还没有往来记录')}</p>}
        </div>
      )}
      {loadState !== 'ended' && (
        <div className="contact-conversation-compose">
          <label htmlFor="contact-conversation-input">{t('rendererNext.contacts.message', '消息')}</label>
          <textarea id="contact-conversation-input" data-contact-conversation-input value={text}
            onChange={(event) => {
              if (pendingRef.current || sendLock.current) return;
              setText(event.target.value);
              setSendState('idle');
            }} rows={4} disabled={sending || Boolean(pending)} />
          <div className="contact-conversation-actions">
            <button type="button" className="primary-button" data-contact-conversation-send disabled={disabled} onClick={() => void send()}>
              {sendState === 'preparing' ? t('rendererNext.contacts.preparing', '正在准备…') : sendState === 'sending' ? t('rendererNext.contacts.sending', '正在发送…') : t('rendererNext.contacts.send', '发送')}
            </button>
          </div>
        </div>
      )}
      {sendState === 'sent' && <p className="task-continuation-ok" role="status" data-contact-conversation-receipt data-contact-conversation-request-id={receipt?.requestId}>
        {t('rendererNext.contacts.sentReceipt', '已发送；原回执：{requestId}', { requestId: receipt?.requestId || '' })}
      </p>}
      {sendState === 'unknown' && <p className="task-continuation-error" role="alert" data-contact-conversation-status="unknown">
        {sendError || t('composer.continue_unconfirmed', '尚未收到接受回执。')}{' '}
        <button type="button" className="text-button" data-contact-conversation-retry onClick={() => void send(true)}>{t('rendererNext.contacts.retryOriginal', '按原请求重试')}</button></p>}
      {sendState === 'error' && <p className="task-continuation-error" role="alert" data-contact-conversation-status="error">{sendError}</p>}
    </section>
  );
}
