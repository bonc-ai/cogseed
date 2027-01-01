import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button } from './SharedFormControls';

export type SettingsTranslate = ReturnType<typeof useI18n>['t'];

export function useSettingsLoad<T>(load: () => Promise<T>) {
  const [revision, setRevision] = useState(0);
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  const reload = useCallback(() => setRevision(current => current + 1), []);

  useEffect(() => {
    let current = true;
    setValue(undefined);
    setFailed(false);
    void load().then(result => {
      if (current) setValue(result);
    }, () => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [load, revision]);
  return { value, setValue, failed, reload };
}

export function useSettingsAction() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string>();
  const [errorCode, setErrorCode] = useState<string>();
  const pending = useRef(false);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    setError(undefined);
    setErrorCode(undefined);
    try {
      await action();
    } catch (cause) {
      setFailed(true);
      setError(cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined);
      setErrorCode((cause as { code?: unknown } | null)?.code && typeof (cause as { code?: unknown }).code === 'string'
        ? String((cause as { code?: unknown }).code) : undefined);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, failed, error, errorCode, run };
}

export function SettingsSection({ title, description, children }: {
  title?: string;
  description?: string;
  children: ReactNode;
}) {
  return <section className="desktop-settings-section">
    {title && <h3>{title}</h3>}
    {description && <p className="desktop-settings-description">{description}</p>}
    <div className="desktop-settings-group">{children}</div>
  </section>;
}

export function SettingsRow({ title, description, tone, attrs, children }: {
  title: string;
  description?: string;
  tone?: 'error';
  attrs?: Record<string, string>;
  children: ReactNode;
}) {
  return <div className="desktop-settings-row" {...attrs}>
    <div className="desktop-settings-row-copy">
      <strong>{title}</strong>
      {description && <p className={tone === 'error' ? 'desktop-settings-error' : undefined}>{description}</p>}
    </div>
    <div className="desktop-settings-actions">{children}</div>
  </div>;
}

export function SettingsLoadState({ t, failed, reload }: {
  t: SettingsTranslate;
  failed: boolean;
  reload: () => void;
}) {
  if (!failed) return <p className="desktop-settings-status" role="status">{t('common.loading')}</p>;
  return <div className="desktop-settings-status" role="alert">
    <p>{t('rendererNext.settingsLoadFailed', 'Unable to load settings.')}</p>
    <Button role="secondary" size="sm" label={t('common.retry')} onClick={reload} />
  </div>;
}

export function SettingsActionError({ t, language = false, error, errorCode }: {
  t: SettingsTranslate; language?: boolean; error?: string; errorCode?: string;
}) {
  // A bare "保存失败" cannot tell login expiry, network/proxy failure and
  // server rejection apart. Prefer a specific explanation when the IPC
  // layer preserved a known cause; fall back to the generic message only
  // for genuinely unknown failures.
  const code = String(errorCode || '');
  const key = code === 'A2A_NOT_SIGNED_IN' || code === 'HUB_NOT_CONFIGURED'
    || error === 'a2a_login_required'
    ? 'settings.a2a.error_not_signed_in'
    : code === 'HUB_UNREACHABLE' || code === 'HUB_TIMEOUT'
      ? 'settings.a2a.error_unreachable'
      : code === 'HUB_401' || code === 'HUB_403' || /SESSION|UNAUTHORIZED|EXPIRED/i.test(code)
        ? 'settings.a2a.error_session'
        : code === 'CLIENT_UPGRADE_REQUIRED'
          ? 'settings.a2a.error_upgrade'
          : '';
  const text = key ? t(key) : t('settings.save_failed', 'Unable to save settings.');
  return <p className="desktop-settings-status desktop-settings-error" role="alert" data-bot-language-error={language || undefined}>
    {text}
  </p>;
}

export function SettingsConfirm({ t, title, description, action, onConfirm, onClose, danger = false }: {
  t: SettingsTranslate;
  title: string;
  description: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
  danger?: boolean;
}) {
  return <ContactsDialog title={title} description={description} onClose={onClose}
    initialFocus="[data-settings-confirm-cancel]" alert={danger} footer={<>
      <Button role="secondary" label={t('common.cancel')} attrs={{ 'data-settings-confirm-cancel': '' }} onClick={onClose} />
      <Button role={danger ? 'danger' : 'primary'} label={action} attrs={{ 'data-settings-confirm-submit': '' }} onClick={onConfirm} />
    </>}>
    {null}
  </ContactsDialog>;
}
