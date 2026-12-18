import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';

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
  const pending = useRef(false);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, failed, run };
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
    <button type="button" className="text-button" onClick={reload}>{t('common.retry')}</button>
  </div>;
}

export function SettingsActionError({ t, language = false }: { t: SettingsTranslate; language?: boolean }) {
  return <p className="desktop-settings-status desktop-settings-error" role="alert" data-bot-language-error={language || undefined}>
    {t('settings.save_failed', 'Unable to save settings.')}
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
      <button type="button" className="text-button" data-settings-confirm-cancel onClick={onClose}>{t('common.cancel')}</button>
      <button type="button" className="primary-button" onClick={onConfirm}>{action}</button>
    </>}>
    {null}
  </ContactsDialog>;
}
