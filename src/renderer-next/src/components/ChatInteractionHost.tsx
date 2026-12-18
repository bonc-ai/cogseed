import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type MutableRefObject, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import '../api/bridge';
import type { useI18n } from '../i18n';

type T = ReturnType<typeof useI18n>['t'];

interface ChatInteractionRequest {
  interactionId: string;
  turnId: string;
  cid: string;
  kind: 'approval' | 'question';
  prompt: string;
  detail?: string;
  allowAlways: boolean;
  expiresAt: number;
}

interface ChatInteractionHostProps {
  t: T;
  accountGeneration: MutableRefObject<number>;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function parseRequestedEvent(raw: Record<string, unknown>): ChatInteractionRequest | null {
  const interactionId = typeof raw.interactionId === 'string' ? raw.interactionId : '';
  const kind = raw.kind === 'approval' || raw.kind === 'question' ? raw.kind : null;
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  if (!interactionId || !kind || !prompt) return null;
  const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
    ? raw.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  return {
    interactionId,
    turnId: typeof raw.turnId === 'string' ? raw.turnId : '',
    cid: typeof raw.cid === 'string' ? raw.cid : '',
    kind,
    prompt,
    detail: typeof raw.detail === 'string' && raw.detail.trim() ? raw.detail : undefined,
    allowAlways: raw.allowAlways !== false,
    expiresAt: Date.now() + timeoutMs,
  };
}

export function ChatInteractionHost({ t, accountGeneration }: ChatInteractionHostProps) {
  const [current, setCurrent] = useState<ChatInteractionRequest | null>(null);
  const [answer, setAnswer] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const queueRef = useRef<ChatInteractionRequest[]>([]);
  const currentRef = useRef<ChatInteractionRequest | null>(null);
  const inFlightRef = useRef<string | null>(null);
  const originFocusRef = useRef<HTMLElement | null>(null);

  const activateNext = useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    if (next && !currentRef.current && document.activeElement instanceof HTMLElement) {
      originFocusRef.current = document.activeElement;
    }
    currentRef.current = next;
    inFlightRef.current = null;
    setSubmitting(false);
    setExpired(next ? next.expiresAt <= Date.now() : false);
    setAnswer('');
    setError(null);
    setCurrent(next);
  }, []);

  useEffect(() => {
    const gen = accountGeneration.current;
    const onPush = window.cogseed?.onPushEvent;
    if (!onPush) return undefined;

    const offRequested = onPush('chat-interaction:requested', (raw) => {
      if (accountGeneration.current !== gen) return;
      const req = parseRequestedEvent(raw);
      if (!req) return;
      if (currentRef.current?.interactionId === req.interactionId) return;
      if (queueRef.current.some((item) => item.interactionId === req.interactionId)) return;
      if (!currentRef.current) {
        if (document.activeElement instanceof HTMLElement) {
          originFocusRef.current = document.activeElement;
        }
        currentRef.current = req;
        inFlightRef.current = null;
        setSubmitting(false);
        setExpired(req.expiresAt <= Date.now());
        setAnswer('');
        setError(null);
        setCurrent(req);
        return;
      }
      queueRef.current.push(req);
    });

    const offClosed = onPush('chat-interaction:closed', (raw) => {
      if (accountGeneration.current !== gen) return;
      const id = typeof raw.interactionId === 'string' ? raw.interactionId : '';
      if (!id) return;
      if (currentRef.current?.interactionId === id) {
        activateNext();
        return;
      }
      queueRef.current = queueRef.current.filter((item) => item.interactionId !== id);
    });

    return () => {
      offRequested();
      offClosed();
      queueRef.current = [];
      currentRef.current = null;
      inFlightRef.current = null;
      setSubmitting(false);
      setExpired(false);
      setAnswer('');
      setError(null);
      setCurrent(null);
    };
  }, [accountGeneration, activateNext]);

  useEffect(() => {
    if (!current || submitting || expired) return undefined;
    const remaining = current.expiresAt - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      if (currentRef.current?.interactionId === current.interactionId && !inFlightRef.current) {
        setExpired(true);
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [current, expired, submitting]);

  useLayoutEffect(() => {
    if (!current) return undefined;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, [current]);

  useLayoutEffect(() => {
    if (current) return;
    const prev = originFocusRef.current;
    originFocusRef.current = null;
    if (prev && prev.isConnected) prev.focus({ preventScroll: true });
  }, [current]);

  const sendReply = useCallback(async (payload: { decision?: 'allow' | 'allowAlways' | 'deny'; answer?: string }) => {
    const active = currentRef.current;
    if (!active || inFlightRef.current || expired) return;
    const bridge = window.cogseed;
    if (!bridge) {
      setError(t('rendererNext.chatInteractionBridgeUnavailable', '桌面交互通道不可用，请重试。'));
      return;
    }
    const gen = accountGeneration.current;
    inFlightRef.current = active.interactionId;
    setSubmitting(true);
    setError(null);
    try {
      await bridge.invoke('chat.interaction.reply', {
        interaction_id: active.interactionId,
        ...payload,
      });
      if (accountGeneration.current !== gen) return;
      if (currentRef.current?.interactionId === active.interactionId) {
        activateNext();
      }
    } catch (err) {
      if (accountGeneration.current !== gen) return;
      inFlightRef.current = null;
      setSubmitting(false);
      setError(err instanceof Error ? err.message : t('rendererNext.chatInteractionReplyFailed', '提交回复失败，请重试。'));
    }
  }, [accountGeneration, activateNext, expired, t]);

  const submitApproval = useCallback((decision: 'allow' | 'allowAlways' | 'deny') => {
    void sendReply({ decision });
  }, [sendReply]);

  const submitQuestion = useCallback((text: string) => {
    void sendReply({ answer: text });
  }, [sendReply]);

  const handleQuestionFormSubmit = useCallback((e: FormEvent) => {
    e.preventDefault();
    submitQuestion(answer);
  }, [answer, submitQuestion]);

  const handleCancel = useCallback((e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    if (!currentRef.current || inFlightRef.current) return;
    if (expired) {
      activateNext();
      return;
    }
    if (currentRef.current.kind === 'approval') {
      submitApproval('deny');
    } else {
      submitQuestion('');
    }
  }, [activateNext, expired, submitApproval, submitQuestion]);

  if (!current) return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="approval-dialog"
      aria-labelledby={titleId}
      data-chat-interaction-dialog=""
      data-chat-interaction-id={current.interactionId}
      data-chat-interaction-kind={current.kind}
      onCancel={handleCancel}
    >
      <div className="approval-header">
        <h2 id={titleId}>
          {current.kind === 'approval'
            ? t('rendererNext.chatInteractionApprovalTitle', '需要确认操作')
            : t('rendererNext.chatInteractionQuestionTitle', '需要补充信息')}
        </h2>
      </div>
      <p className="chat-interaction-prompt">{current.prompt}</p>
      {current.detail && (
        <pre className="chat-interaction-detail" data-chat-interaction-detail="">
          {current.detail}
        </pre>
      )}
      {expired && (
        <p className="chat-interaction-error" role="alert">
          {t('rendererNext.chatInteractionExpired', '该确认请求已超时关闭。')}
        </p>
      )}
      {error && !expired && (
        <p className="chat-interaction-error" role="alert">
          {error}
        </p>
      )}
      {current.kind === 'approval' ? (
        <div className="approval-actions">
          {expired ? (
            <button type="button" className="secondary-button" data-chat-interaction-dismiss="" onClick={activateNext}>
              {t('rendererNext.chatInteractionDismiss', '关闭')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="danger-button"
                data-chat-interaction-decision="deny"
                disabled={submitting}
                onClick={() => submitApproval('deny')}
              >
                {t('rendererNext.chatInteractionDeny', '拒绝')}
              </button>
              {current.allowAlways && (
                <button
                  type="button"
                  className="secondary-button"
                  data-chat-interaction-decision="allowAlways"
                  disabled={submitting}
                  onClick={() => submitApproval('allowAlways')}
                >
                  {t('rendererNext.chatInteractionAllowAlways', '总是允许')}
                </button>
              )}
              <button
                type="button"
                className="primary-button"
                data-chat-interaction-decision="allow"
                disabled={submitting}
                onClick={() => submitApproval('allow')}
              >
                {t('rendererNext.chatInteractionAllow', '允许')}
              </button>
            </>
          )}
        </div>
      ) : (
        <form onSubmit={handleQuestionFormSubmit}>
          <textarea
            className="chat-interaction-input"
            data-chat-interaction-input=""
            rows={3}
            value={answer}
            disabled={submitting || expired}
            placeholder={t('rendererNext.chatInteractionAnswerPlaceholder', '输入你的回复…')}
            onChange={(e) => setAnswer(e.target.value)}
          />
          <div className="approval-actions">
            {expired ? (
              <button type="button" className="secondary-button" data-chat-interaction-dismiss="" onClick={activateNext}>
                {t('rendererNext.chatInteractionDismiss', '关闭')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="secondary-button"
                  data-chat-interaction-skip=""
                  disabled={submitting}
                  onClick={() => submitQuestion('')}
                >
                  {t('rendererNext.chatInteractionSkip', '跳过')}
                </button>
                <button
                  type="submit"
                  className="primary-button"
                  data-chat-interaction-submit=""
                  disabled={submitting}
                >
                  {t('rendererNext.chatInteractionSubmit', '发送回复')}
                </button>
              </>
            )}
          </div>
        </form>
      )}
    </dialog>,
    document.body,
  );
}
