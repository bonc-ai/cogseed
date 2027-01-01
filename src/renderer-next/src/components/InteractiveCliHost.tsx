import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  closeInteractiveCliSession, interactiveCliEventSchema, listInteractiveCliSessions, openInteractiveCliLink,
  sendInteractiveCliInput, type InteractiveCliSessionView,
} from '../api/interactiveCli';
import type { useI18n } from '../i18n';
import { Button } from './SharedFormControls';
import { Icon } from './Icon';
import {
  applyInteractiveCliEvent, mergeInteractiveCliSession, removeInteractiveCliSession, summarizeTitle,
  visibleInteractiveCliSessions, type InteractiveCliEntry, type InteractiveCliState,
} from './interactiveCliState';
import './interactive-cli-host.css';

type T = ReturnType<typeof useI18n>['t'];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function InteractiveCliCard({ entry, t, onDismiss, onSession, onSensitiveChange }: {
  entry: InteractiveCliEntry;
  t: T;
  onDismiss: () => void;
  onSession: (view: InteractiveCliSessionView) => void;
  onSensitiveChange: (value: boolean) => void;
}) {
  const { view } = entry;
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = view.status === 'running';

  useEffect(() => {
    if (running && view.prompt_kind) inputRef.current?.focus();
  }, [running, view.prompt_kind]);

  useEffect(() => {
    if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [view.output]);

  async function send() {
    if (busy || !running) return;
    setBusy(true); setFailed(false);
    try {
      const updated = await sendInteractiveCliInput(view.session_id, draft, entry.sensitive);
      onSession(updated);
      setDraft('');
    } catch {
      setFailed(true);
    } finally { setBusy(false); }
  }

  async function stop() {
    if (busy || !running) return;
    setBusy(true); setFailed(false);
    try { onSession(await closeInteractiveCliSession(view.session_id)); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }

  return <section className="interactive-cli-card" data-interactive-cli-session={view.session_id} aria-label={summarizeTitle(view, t)}>
    <div className="interactive-cli-head">
      <span className="interactive-cli-icon"><Icon name="terminal" /></span>
      <div className="interactive-cli-head-main">
        <div className="interactive-cli-title">{summarizeTitle(view, t)}</div>
        <div className="interactive-cli-meta">
          <span className="interactive-cli-status" data-interactive-cli-status={view.status}>{t(`interactive_cli.status.${view.status}`, view.status)}</span>
          {view.prompt_kind && <span className="interactive-cli-prompt">{t(`interactive_cli.prompt.${view.prompt_kind}`, view.prompt_kind)}</span>}
        </div>
      </div>
      <div className="interactive-cli-actions">
        <Button label={t('interactive_cli.stop', 'Stop')} icon="squareFilled" iconOnly role="ghost" size="sm"
          disabled={!running || busy} onClick={() => void stop()} attrs={{ 'data-interactive-cli-stop': view.session_id }} />
        <Button label={t('common.close', 'Close')} icon="x" iconOnly role="ghost" size="sm"
          disabled={busy} onClick={onDismiss} attrs={{ 'data-interactive-cli-close': view.session_id }} />
      </div>
    </div>
    <pre className="interactive-cli-output" ref={outputRef}>{view.output || t('interactive_cli.output_empty', 'Waiting for output...')}</pre>
    {view.urls.length > 0 && <div className="interactive-cli-links">
      {view.urls.map((url, index) => <button key={`${url}:${index}`} type="button" className="interactive-cli-link" title={url}
        onClick={() => void openInteractiveCliLink(url).catch(() => setFailed(true))}>
        <Icon name="external" /><span>{t('interactive_cli.open_link', 'Open link')}</span>
      </button>)}
    </div>}
    {running && <form className="interactive-cli-form" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label htmlFor={inputId} className="sr-only">{t('interactive_cli.input_placeholder', 'Input for the CLI')}</label>
      <input id={inputId} ref={inputRef} className="interactive-cli-input" value={draft}
        onChange={event => setDraft(event.target.value)} type={entry.sensitive ? 'password' : 'text'}
        placeholder={t('interactive_cli.input_placeholder', 'Input for the CLI')} autoComplete="off" spellCheck={false} />
      <label className="interactive-cli-sensitive">
        <input type="checkbox" checked={entry.sensitive} onChange={event => onSensitiveChange(event.target.checked)}
          aria-label={t('interactive_cli.sensitive', 'Sensitive')} />
        <span>{t('interactive_cli.sensitive', 'Sensitive')}</span>
      </label>
      <Button label={t('interactive_cli.send', 'Send')} role="primary" size="sm" submitForm={undefined}
        disabled={busy} onClick={() => void send()} />
    </form>}
    {failed && <p className="interactive-cli-error" role="alert">{t('interactive_cli.send_failed', 'Failed to send input')}</p>}
  </section>;
}

export function InteractiveCliHost({ t, accountGeneration }: {
  t: T;
  accountGeneration: { current: number };
}) {
  const [sessions, setSessions] = useState<InteractiveCliState>({});
  const timers = useRef(new Map<string, number>());
  const account = accountGeneration.current;

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) { window.clearTimeout(timer); timers.current.delete(id); }
    setSessions(previous => removeInteractiveCliSession(previous, id));
  }, []);

  const merge = useCallback((view: InteractiveCliSessionView) => {
    setSessions(previous => mergeInteractiveCliSession(previous, view, previous[view.session_id]?.visible === true));
  }, []);

  const setSensitive = useCallback((id: string, sensitive: boolean) => {
    setSessions(previous => previous[id] ? { ...previous, [id]: { ...previous[id], sensitive } } : previous);
  }, []);

  useEffect(() => {
    let alive = true;
    timers.current.forEach(timer => window.clearTimeout(timer));
    timers.current.clear();
    setSessions({});
    void listInteractiveCliSessions().then(rows => {
      if (!alive || accountGeneration.current !== account) return;
      setSessions(previous => rows.reduce((state, row) => mergeInteractiveCliSession(state, row,
        row.status === 'running' || Boolean(row.prompt_kind)), previous));
    }).catch(() => undefined);
    const unsubscribe = window.cogseed?.onPushEvent?.('interactive-cli:event', raw => {
      if (!alive || accountGeneration.current !== account) return;
      const parsed = interactiveCliEventSchema.safeParse(raw);
      setSessions(previous => applyInteractiveCliEvent(previous, raw));
      if (parsed.success && parsed.data.type === 'waiting_input') {
        window.setTimeout(() => document.querySelector<HTMLInputElement>('.interactive-cli-card input.interactive-cli-input')?.focus(), 0);
      }
    });
    return () => {
      alive = false; unsubscribe?.();
      timers.current.forEach(timer => window.clearTimeout(timer)); timers.current.clear();
    };
  }, [account, accountGeneration]);

  useEffect(() => {
    const ids = new Set(Object.keys(sessions));
    for (const [id, timer] of timers.current) {
      if (!ids.has(id)) { window.clearTimeout(timer); timers.current.delete(id); }
    }
    for (const [id, entry] of Object.entries(sessions)) {
      if (!entry.visible || entry.view.status === 'running' || timers.current.has(id)) continue;
      const delay = entry.view.status === 'error' ? 7000 : 3500;
      timers.current.set(id, window.setTimeout(() => dismiss(id), delay));
    }
  }, [sessions, dismiss]);

  const visible = visibleInteractiveCliSessions(sessions);
  if (!visible.length) return null;
  return createPortal(<div className="interactive-cli-host" aria-live="polite">
    {visible.map(entry => <InteractiveCliCard key={entry.view.session_id} entry={entry} t={t}
      onDismiss={() => dismiss(entry.view.session_id)} onSession={merge}
      onSensitiveChange={sensitive => setSensitive(entry.view.session_id, sensitive)} />)}
  </div>, document.body);
}
