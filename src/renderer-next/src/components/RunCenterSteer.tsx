import { useEffect, useId, useRef, useState } from 'react';
import {
  readRuntimeSteerStatus, submitRuntimeSteer,
  type RuntimeSteerReceipt, type RuntimeSteerStatus,
} from '../api/runtimeSteering';
import { reportRunCenterIssue } from '../api/runCenterLog';
import type { RunCenterTask } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Glyph } from './Icon';
import './run-center-steer.css';

type T = ReturnType<typeof useI18n>['t'];
type Entry = { requestId: string; content: string; status: RuntimeSteerStatus };

function errorCode(cause: unknown): string {
  return String((cause as { code?: unknown } | undefined)?.code || '');
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function statusLabel(t: T, status: RuntimeSteerStatus): string {
  if (status === 'consumed') return t('rendererNext.runCenter.steerConsumed');
  if (status === 'unconsumed') return t('rendererNext.runCenter.steerUnconsumed');
  return t('rendererNext.runCenter.steerAccepted');
}

function steerError(t: T, cause: unknown): string {
  const code = errorCode(cause);
  if (code === 'steer_task_not_running') return t('rendererNext.runCenter.steerTaskEnded');
  if (code === 'steer_account_changed') return t('rendererNext.runCenter.steerAccountChanged');
  if (code === 'steer_space_changed') return t('rendererNext.runCenter.steerSpaceChanged');
  if (code === 'steer_conversation_unavailable') return t('rendererNext.runCenter.steerConversationUnavailable');
  if (code === 'steer_request_conflict') return t('rendererNext.runCenter.steerRequestConflict');
  if (code === 'steer_not_delivered') return t('rendererNext.runCenter.steerNotDelivered');
  if (code === 'steer_content_invalid') return t('rendererNext.runCenter.steerContentInvalid');
  return errorText(cause) || t('rendererNext.runCenter.steerFailed');
}

export function RunCenterSteer({ t, task, active, accountGeneration }: {
  t: T;
  task: RunCenterTask;
  active: boolean;
  accountGeneration: { current: number };
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const mounted = useRef(false);
  const pollToken = useRef(0);
  const pendingRequest = useRef<{ content: string; requestId: string } | null>(null);
  const sending = useRef(false);
  const inputId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; pollToken.current += 1; };
  }, []);

  useEffect(() => {
    if (task.runtimeKind !== 'cogseed-native') return;
    let alive = true;
    const account = accountGeneration.current;
    readRuntimeSteerStatus(task.taskId).then(report => {
      if (!alive || account !== accountGeneration.current || !mounted.current) return;
      setEntries(previous => {
        const byRequest = new Map(previous.map(entry => [entry.requestId, entry]));
        const merged = report.steers.map(row => {
          const local = byRequest.get(row.requestId);
          byRequest.delete(row.requestId);
          return {
            requestId: row.requestId,
            content: local?.content ?? '',
            status: local?.status === 'consumed' ? 'consumed' as const
              : (local?.status === 'unconsumed' && row.status === 'accepted' ? 'unconsumed' as const : row.status),
          };
        });
        return [...merged, ...byRequest.values()];
      });
      setLoaded(true);
    }).catch(cause => {
      reportRunCenterIssue('steer', cause);
      if (alive && account === accountGeneration.current && mounted.current) setLoaded(true);
    });
    return () => { alive = false; };
  }, [accountGeneration, task.runtimeKind, task.taskId]);

  const pending = entries.filter(entry => entry.status === 'accepted').map(entry => entry.requestId);
  const pendingKey = pending.join(',');

  useEffect(() => {
    if (!pendingKey) return;
    const account = accountGeneration.current;
    const token = ++pollToken.current;
    let reported = false;
    const poll = async () => {
      if (!mounted.current || account !== accountGeneration.current || pollToken.current !== token) return;
      try {
        const report = await readRuntimeSteerStatus(task.taskId, pendingKey.split(','));
        if (!mounted.current || account !== accountGeneration.current || pollToken.current !== token) return;
        reported = false;
        setEntries(previous => previous.map(entry => {
          const update = report.steers.find(row => row.requestId === entry.requestId);
          return update ? { ...entry, status: update.status } : entry;
        }));
      } catch (cause) {
        // Report once per outage, then retry without guessing consumed state.
        if (!reported) reportRunCenterIssue('steer-poll', cause);
        reported = true;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1_200);
    return () => clearInterval(timer);
  }, [accountGeneration, pendingKey, task.taskId]);

  if (task.runtimeKind !== 'cogseed-native') return null;
  if (!active && !loaded) return null;
  if (!active && loaded && !entries.length) return null;

  const submit = async () => {
    if (sending.current) return;
    const content = value.trim();
    if (!content || content.length > 4_000) {
      setError(t('rendererNext.runCenter.steerContentInvalid'));
      return;
    }
    const account = accountGeneration.current;
    const requestId = pendingRequest.current?.content === content
      ? pendingRequest.current.requestId
      : `req-steer-${crypto.randomUUID()}`;
    pendingRequest.current = { content, requestId };
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const receipt: RuntimeSteerReceipt = await submitRuntimeSteer(task.taskId, content, requestId);
      if (!mounted.current || account !== accountGeneration.current) return;
      setEntries(previous => [...previous, { requestId, content, status: receipt.status }]);
      setValue('');
      pendingRequest.current = null;
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(steerError(t, cause));
    } finally {
      sending.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  return (
    <section
      className="run-center-steer"
      data-run-center-steer
      aria-label={t('rendererNext.runCenter.steerTitle')}
    >
      {entries.length > 0 && (
        <ul className="run-center-steer-list" data-run-center-steer-history>
          {entries.map(entry => (
            <li key={entry.requestId} data-run-center-steer-request={entry.requestId} data-run-center-steer-status={entry.status}>
              <span className="run-center-steer-status" data-status={entry.status}>{statusLabel(t, entry.status)}</span>
              <span className="run-center-steer-copy">
                {entry.content || t('rendererNext.runCenter.steerSubmittedContent')}
              </span>
            </li>
          ))}
        </ul>
      )}

      {active ? (
        <fieldset className="run-center-steer-fieldset" disabled={busy}>
          <div className="run-center-steer-bar">
            <label htmlFor={inputId} className="sr-only">{t('rendererNext.runCenter.steerLabel')}</label>
            <textarea
              id={inputId}
              className="run-center-steer-input"
              rows={1}
              maxLength={4_000}
              value={value}
              placeholder={t('rendererNext.runCenter.steerPlaceholder')}
              data-run-center-steer-input
              onChange={event => { setValue(event.target.value); if (error) setError(''); }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <button
              type="button"
              className="run-center-steer-send"
              disabled={busy || !value.trim()}
              data-run-center-steer-submit
              onClick={() => void submit()}
            >
              <Glyph name="send" className="ui-icon" />
              <span>{busy ? t('rendererNext.runCenter.steerSending') : t('rendererNext.runCenter.steerSubmit')}</span>
            </button>
          </div>
          {pending.length > 0 && (
            <span className="run-center-steer-count">
              {t('rendererNext.runCenter.steerPendingCount', undefined, { count: pending.length })}
            </span>
          )}
        </fieldset>
      ) : (
        <p className="run-center-steer-inactive" data-run-center-steer-inactive>
          {t('rendererNext.runCenter.steerInactive')}
        </p>
      )}

      {error && <p className="run-center-steer-error" role="alert" data-run-center-steer-error>{error}</p>}
    </section>
  );
}
