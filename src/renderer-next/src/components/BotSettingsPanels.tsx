import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  accountSettings, dataSettings, generalSettings, localExecMode, modelSettings, parseUpdateStatus,
  thinkingLevel, updateSettings, type RecycleBatch, type UpdateStatus,
} from '../api/desktopSettings';
import { brandAvatar } from './Avatar';
import { BotLegalLinks } from './BotLogin';
import {
  SettingsActionError, SettingsConfirm, SettingsLoadState, SettingsRow, SettingsSection,
  useSettingsAction, useSettingsLoad, type SettingsTranslate,
} from './DesktopSettingsControls';
import {
  autoUpdateAuthoritative, autoUpdateView, updateErrorText, updateNoticeFor,
} from '../updateView';

interface PanelProps {
  t: SettingsTranslate;
  onNavigate?: (module: string) => void;
}

export function BotSettingsGeneral({ t, language }: PanelProps & { language: ReactNode }) {
  const { value, setValue, failed, reload } = useSettingsLoad(generalSettings.load);
  const communication = useSettingsLoad(generalSettings.getCommunication);
  const action = useSettingsAction();
  type Prefs = NonNullable<typeof value>;

  function save<K extends keyof Prefs>(key: K, next: Prefs[K], update: (next: Prefs[K]) => Promise<Prefs[K]>) {
    void action.run(async () => {
      const actual = await update(next);
      setValue(current => current ? { ...current, [key]: actual } : current);
      if (actual !== next) throw new Error('Preference did not change');
    });
  }

  function saveCommunication(key: 'discoverable' | 'assistantQuestions', next: boolean) {
    void action.run(async () => {
      const actual = await generalSettings.communication(key, next);
      communication.setValue(current => current ? { ...current, [key]: actual } : current);
      if (actual !== next) throw new Error('Communication preference did not change');
    });
  }
  const thinking = t('settings.thinking.title', 'Default reasoning effort');
  const access = t('settings.localexec.title', 'Tool execution access');
  const toggle = (key: string, checked: boolean, update: (value: boolean) => void,
    accessibleName = key) =>
    <label className="desktop-settings-toggle">
      <input type="checkbox" role="switch" aria-label={t(accessibleName)} checked={checked}
        disabled={action.busy} onChange={event => update(event.target.checked)} />
      {t(key)}
    </label>;
  return <>
    <SettingsSection>
      {language}
      {value ? <>
        <SettingsRow title={thinking} description={t('settings.thinking.sub')}>
          <select aria-label={thinking} value={value.level} disabled={action.busy} onChange={event => {
            const next = thinkingLevel.safeParse(event.target.value);
            if (next.success) save('level', next.data, generalSettings.level);
          }}>
            {thinkingLevel.options.map(level => <option key={level} value={level}>{t(`model_effort.${level}`)}</option>)}
          </select>
        </SettingsRow>
        <SettingsRow title={t('settings.task_notifications.title')} description={t('settings.task_notifications.sub')}>
          {toggle('settings.task_notifications.toggle', value.notifications,
            next => save('notifications', next, generalSettings.notifications), 'settings.task_notifications.title')}
        </SettingsRow>
        <SettingsRow title={t('settings.close_to_tray.title')} description={t('settings.close_to_tray.sub')}>
          {toggle('settings.close_to_tray.toggle', value.closeToTray, next => save('closeToTray', next, generalSettings.closeToTray), 'settings.close_to_tray.title')}
        </SettingsRow>
      </> : <SettingsLoadState t={t} failed={failed} reload={reload} />}
    </SettingsSection>
    <SettingsSection title={t('settings.a2a.title')} description={t('settings.a2a.sub')}>
      {communication.value ? <div className="desktop-settings-inline-list">
        {toggle('settings.a2a.discoverable', communication.value.discoverable, next => saveCommunication('discoverable', next))}
        {toggle('settings.a2a.questions', communication.value.assistantQuestions, next => saveCommunication('assistantQuestions', next))}
      </div> : <SettingsLoadState t={t} failed={communication.failed} reload={communication.reload} />}
    </SettingsSection>
    {value && <SettingsSection title={access} description={t('settings.localexec.sub')}>
        <div className="desktop-settings-inline-list" role="radiogroup" aria-label={access}>
          {localExecMode.options.map(mode => <label className="desktop-settings-choice" key={mode}>
            <input type="radio" name="desktop-settings-access" value={mode} checked={value.mode === mode}
              disabled={action.busy} onChange={() => save('mode', mode, generalSettings.mode)} />
            <span>
              <strong>{t(`settings.localexec.mode.${mode}`)}</strong>
              <small>{t(`settings.localexec.mode.${mode}_desc`)}</small>
            </span>
          </label>)}
        </div>
      </SettingsSection>}
    {action.failed && <SettingsActionError t={t} />}
  </>;
}

type RecyclePrompt = { batch: RecycleBatch; action: 'restore' | 'remove' };

export function BotSettingsData({ t, lang, onNavigate }: PanelProps & { lang: string }) {
  const root = useSettingsLoad(dataSettings.root);
  const recycle = useSettingsLoad(dataSettings.list);
  const action = useSettingsAction();
  const [prompt, setPrompt] = useState<RecyclePrompt>();
  const [message, setMessage] = useState<{ text: string; alert: boolean }>();
  function runRecycle({ batch, action: kind }: RecyclePrompt) {
    setPrompt(undefined);
    setMessage(undefined);
    void action.run(async () => {
      if (kind === 'remove') {
        const { deleted } = await dataSettings.remove(batch.id);
        recycle.reload();
        if (!deleted) setMessage({ text: t('settings.recycle.delete_not_found'), alert: true });
        return;
      }
      const result = await dataSettings.restore(batch.id);
      if (result.failed_paths.length) {
        setMessage({ text: t('settings.recycle.restore_partial', undefined, { count: result.failed_paths.length }), alert: true });
      } else {
        const key = result.restored ? 'settings.recycle.restored' : 'settings.recycle.restore_no_changes';
        setMessage({ text: t(key, undefined, { count: result.restored }), alert: false });
      }
      recycle.reload();
    });
  }

  return <>
    {onNavigate && <SettingsSection title={t('memory.section', 'Cognitive assets')}>
      <SettingsRow title={t('memory.entry_title')} description={t('memory.entry_desc')}>
        <button type="button" className="text-button" onClick={() => onNavigate('recall')}>{t('memory.entry_title')}</button>
      </SettingsRow>
    </SettingsSection>}
    <SettingsSection title={t('settings.section.local', 'Local data')}>
      {onNavigate && <SettingsRow title={t('settings.contexts.title')} description={t('settings.contexts.sub')}>
        <button type="button" className="text-button" onClick={() => onNavigate('kb')}>{t('settings.contexts.open')}</button>
      </SettingsRow>}
      <SettingsRow title={t('settings.data_root.title')} description={t('settings.data_root.sub')}>
        {root.value ? <button type="button" className="text-button desktop-settings-path" disabled={action.busy}
          title={root.value.path} onClick={() => void action.run(async () => { await dataSettings.openRoot(); })}>
          {root.value.path}
        </button> : <SettingsLoadState t={t} failed={root.failed} reload={root.reload} />}
      </SettingsRow>
    </SettingsSection>
    <SettingsSection title={t('settings.recycle.title')} description={t('settings.recycle.sub')}>
      {!recycle.value ? <SettingsLoadState t={t} failed={recycle.failed} reload={recycle.reload} />
        : recycle.value.length === 0 ? <p className="desktop-settings-status">{t('settings.recycle.empty')}</p>
        : recycle.value.map(batch => <SettingsRow key={batch.id}
          title={batch.display_title || batch.label || batch.paths_preview?.[0] || batch.items?.[0]?.path || t('settings.recycle.display_unknown')}
          description={new Date(batch.created_at_ms).toLocaleString(lang)}>
          <button type="button" className="text-button" disabled={action.busy}
            onClick={() => setPrompt({ batch, action: 'restore' })}>{t('settings.recycle.restore')}</button>
          <button type="button" className="text-button desktop-settings-danger" disabled={action.busy}
            onClick={() => setPrompt({ batch, action: 'remove' })}>{t('settings.recycle.delete')}</button>
        </SettingsRow>)}
    </SettingsSection>
    {message && <p className="desktop-settings-status" role={message.alert ? 'alert' : 'status'}>{message.text}</p>}
    {action.failed && <SettingsActionError t={t} />}
    {prompt && <SettingsConfirm t={t}
      title={t(prompt.action === 'remove' ? 'settings.recycle.delete_title' : 'settings.recycle.restore')}
      description={t(prompt.action === 'remove' ? 'settings.recycle.delete_confirm' : 'settings.recycle.restore_confirm')}
      action={t(prompt.action === 'remove' ? 'settings.recycle.delete' : 'settings.recycle.restore')}
      danger={prompt.action === 'remove'} onConfirm={() => runRecycle(prompt)} onClose={() => setPrompt(undefined)} />}
  </>;
}

export function BotSettingsAccount({ t }: PanelProps) {
  const status = useSettingsLoad(accountSettings.status);
  const { reload } = status;
  const [me, setMe] = useState<Awaited<ReturnType<typeof accountSettings.me>>>();
  const [detailsFailed, setDetailsFailed] = useState(false);
  const [prompt, setPrompt] = useState(false);
  const action = useSettingsAction();
  const signedIn = status.value?.signed_in === true;
  const enabled = status.value?.release_enabled === true;

  useEffect(() => {
    const events = window.cogseed;
    const offState = events?.onPushEvent?.('hub-account:state-changed', reload);
    const offLogin = events?.onPushEvent?.('hub-account:login-result', reload);
    return () => { offState?.(); offLogin?.(); };
  }, [reload]);

  useEffect(() => {
    let current = true;
    setMe(undefined);
    setDetailsFailed(false);
    if (signedIn && enabled) {
      void accountSettings.me().then(result => {
        if (current) setMe(result);
      }, () => {
        if (current) setDetailsFailed(true);
      });
    }
    return () => { current = false; };
  }, [signedIn, enabled]);

  return <SettingsSection title={t('hub.account.title')}>
    {!status.value ? <SettingsLoadState t={t} failed={status.failed} reload={reload} />
      : <SettingsRow title={signedIn ? t('hub.account.signed_in_title') : t('hub.account.local_mode')}
        description={signedIn ? t('hub.account.signed_in_desc') : t(!enabled ? 'hub.account.release_gate_closed'
          : status.value.hub_reachable ? 'hub.account.signed_out_desc' : 'hub.account.hub_unreachable')}>
        {signedIn ? <button type="button" className="text-button" disabled={action.busy}
          onClick={() => setPrompt(true)}>{t('hub.account.sign_out')}</button>
          : enabled && status.value.hub_reachable && <button type="button" className="primary-button"
            disabled={action.busy} onClick={() => void action.run(async () => { await accountSettings.login(); })}>
            {t(action.busy ? 'hub.account.signing_in' : 'hub.account.sign_in')}
          </button>}
      </SettingsRow>}
    {me?.community_profile?.display_name && <SettingsRow title={t('hub.account.nickname_label')}>{me.community_profile.display_name}</SettingsRow>}
    {me?.login_id && <SettingsRow title={t('hub.account.login_id')}>{me.login_id}</SettingsRow>}
    {me?.phone && <SettingsRow title={t('hub.account.phone_masked')}>{me.phone.masked}</SettingsRow>}
    <BotLegalLinks t={t} />
    {detailsFailed && <SettingsLoadState t={t} failed={true} reload={reload} />}
    {action.failed && <p className="desktop-settings-status desktop-settings-error" role="alert">
      {t(signedIn ? 'hub.account.error_sign_out' : 'hub.account.error_start')}
    </p>}
    {prompt && <SettingsConfirm t={t} title={t('hub.account.sign_out')} action={t('hub.account.sign_out')}
      description={t('hub.account.sign_out_confirm')} onClose={() => setPrompt(false)} onConfirm={() => {
        setPrompt(false);
        void action.run(async () => { await accountSettings.logout(); reload(); });
      }} />}
  </SettingsSection>;
}

export function BotSettingsUsage({ t, onNavigate, onConfigure }: PanelProps & { onConfigure: () => void }) {
  const availability = useSettingsLoad(modelSettings.hasConfigured);
  return <>
    <SettingsSection title={t('settings.usage.section')}>
      <SettingsRow title={t('settings.usage.quota_title')} description={t('settings.usage.quota_hosted_only')}>{null}</SettingsRow>
    </SettingsSection>
    <SettingsSection title={t('settings.section.models', 'Models')}>
      <SettingsRow title={availability.value === true ? t('rendererNext.settingsModelConfigured', 'A local model is configured')
        : availability.value === false ? t('rendererNext.settingsModelUnconfigured', 'No local model is configured')
        : t('settings.model')}>
        {availability.value === undefined && <SettingsLoadState t={t} failed={availability.failed} reload={availability.reload} />}
        <button type="button" className="text-button" onClick={onConfigure}>{t('settings.tab.configuration')}</button>
        {onNavigate && <button type="button" className="text-button"
          onClick={() => onNavigate('connections')}>{t('settings.usage.open_connections')}</button>}
      </SettingsRow>
    </SettingsSection>
  </>;
}

const UPDATE_FALLBACKS: Record<string, string> = {
  'settings.updates.auto.title': 'Auto-update',
  'settings.updates.notice_title': 'Update notice',
  'settings.updates.auto.disabled': 'Auto-update is unavailable in dev mode',
  'settings.updates.auto.checking': 'Checking for updates…',
  'settings.updates.auto.downloading': 'Downloading update {percent}%',
  'settings.updates.auto.downloading_indeterminate': 'Downloading update…',
  'settings.updates.auto.downloaded': 'Version {version} is ready — restart to install',
  'settings.updates.auto.error': 'Auto-update check failed: {message}',
  'settings.updates.auto.up_to_date': "Auto-update: you're up to date",
  'settings.updates.auto.install': 'Restart & Install',
  'updates.auto_install_pending': 'The last install did not take effect: {version} finished downloading, but the swap was cancelled (the app was reopened during the install). Checking again downloads the full package once more.',
  'updates.boot_guard.unstable': 'The last upgrade did not start up reliably, so automatic updating is paused. Check the release notes or contact support before trying again.',
  'updates.boot_guard.install_missed': 'The install started for version {version} did not take effect. You can retry.',
  'updates.boot_guard.install_missed_unknown': 'A previously started install did not take effect. You can retry; if it keeps failing, run the downloaded installer manually.',
  'updates.install.in_progress': 'Restarting and installing…',
  'settings.updates.check': 'Check for updates',
  'settings.updates.error': 'Update failed: {message}',
};

export function BotSettingsAbout({ t }: PanelProps) {
  const current = useSettingsLoad(updateSettings.get);
  const action = useSettingsAction();
  const [checkedVersion, setCheckedVersion] = useState<string>();
  const [autoStatus, setAutoStatus] = useState<UpdateStatus>();
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoInstalling, setAutoInstalling] = useState(false);
  const [autoError, setAutoError] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    let off: (() => void) | void;
    try {
      off = window.cogseed?.onPushEvent?.('updates:auto', event => {
        const status = parseUpdateStatus(event);
        if (status && alive.current) setAutoStatus(status);
      });
    } catch { /* preload without the push bridge */ }
    updateSettings.autoStatus()
      .then(status => { if (alive.current) setAutoStatus(status); })
      .catch(() => { /* status row is optional; the manual flow still works */ });
    return () => {
      alive.current = false;
      if (typeof off === 'function') off();
    };
  }, []);
  const updateText = (key: string, vars?: Record<string, string | number>) =>
    t(key, UPDATE_FALLBACKS[key], vars);
  const autoView = autoUpdateView(autoStatus);
  const autoOwns = autoUpdateAuthoritative(autoStatus);
  const notice = current.value ? updateNoticeFor({
    installing: autoInstalling,
    autoInstall: current.value.auto_install,
    bootGuard: current.value.boot_guard,
    install: current.value.state.install,
  }) : null;
  const noticeText = notice ? updateText(notice.key, notice.vars) : '';
  const autoPending = Boolean(current.value?.auto_install?.version);
  const offer = current.value?.has_update ? current.value.state.latest_info?.latest_version : undefined;

  function reportAutoError(cause: unknown) {
    if (!alive.current) return;
    setAutoError(updateErrorText((key, fallback) => t(key, fallback), cause instanceof Error ? cause.message : String(cause)));
  }

  async function retryAutoInstall() {
    if (autoBusy) return;
    setAutoBusy(true);
    setAutoError('');
    try {
      const status = await updateSettings.autoRetry();
      if (!alive.current) return;
      setAutoStatus(status);
      current.reload();
    } catch (cause) {
      reportAutoError(cause);
    } finally {
      if (alive.current) setAutoBusy(false);
    }
  }

  async function installAutoUpdate() {
    if (autoBusy || autoInstalling) return;
    setAutoBusy(true);
    setAutoInstalling(true);
    setAutoError('');
    try {
      const status = await updateSettings.autoInstall();
      if (!alive.current) return;
      setAutoStatus(status);
    } catch (cause) {
      reportAutoError(cause);
    } finally {
      if (alive.current) {
        setAutoBusy(false);
        setAutoInstalling(false);
      }
    }
  }

  return <>
    <div className="desktop-settings-brand"><img src={brandAvatar} alt="" /><strong>CogSeed</strong></div>
    <SettingsSection title={t('settings.updates.title')} description={t('settings.updates.sub')}>
      {!current.value ? <SettingsLoadState t={t} failed={current.failed} reload={current.reload} />
        : <>
            <SettingsRow title={t('settings.updates.current_version', undefined, { version: current.value.current_version })}
              description={offer ? t('settings.updates.available', undefined, { version: offer })
                : checkedVersion ? t('settings.updates.up_to_date', undefined, { version: checkedVersion }) : undefined}>
              {!autoOwns && (current.value.install_ready
                ? <button type="button" className="text-button" disabled={action.busy}
                  onClick={() => void action.run(async () => { await updateSettings.open(); })}>{t('settings.updates.open_installer')}</button>
                : offer && <button type="button" className="text-button" disabled={action.busy}
                  onClick={() => void action.run(async () => { await updateSettings.download(); current.reload(); })}>{t('settings.updates.download')}</button>)}
              <button type="button" className="text-button" disabled={action.busy || autoBusy} onClick={() => {
                setCheckedVersion(undefined);
                void action.run(async () => {
                  const result = await updateSettings.check();
                  if (!result.checked) throw new Error('Update check failed');
                  if (!result.has_update) setCheckedVersion(result.current_version);
                  current.reload();
                });
              }}>{t('settings.updates.check')}</button>
            </SettingsRow>
            {notice && <SettingsRow
              title={t('settings.updates.notice_title', UPDATE_FALLBACKS['settings.updates.notice_title'])}
              description={noticeText}
              tone={notice.blocking ? 'error' : undefined}
              attrs={{ 'data-update-notice': notice.action || notice.key }}>
              {notice.action === 'auto_retry' && <button type="button" className="primary-button" data-update-retry
                disabled={autoBusy} onClick={() => void retryAutoInstall()}>
                {updateText('settings.updates.check')}
              </button>}
            </SettingsRow>}
            {autoView.kind === 'status' && !autoPending && <SettingsRow
              title={updateText('settings.updates.auto.title')}
              description={updateText(autoView.key, autoView.vars)}
              tone={autoView.tone === 'error' ? 'error' : undefined}
              attrs={{ 'data-update-auto': autoView.key }}>
              {autoView.downloadedVersion && !notice?.hidesInstallAction && <button type="button"
                className="primary-button" data-update-auto-install disabled={autoBusy}
                onClick={() => void installAutoUpdate()}>
                {updateText('settings.updates.auto.install')}
              </button>}
            </SettingsRow>}
            {autoError && <p className="desktop-settings-status desktop-settings-error" role="alert" data-update-error>
              {updateText('settings.updates.error', { message: autoError })}
            </p>}
          </>}
      {(action.busy || autoBusy) && <p className="desktop-settings-status" role="status">{t('common.loading')}</p>}
      {action.failed && <SettingsActionError t={t} />}
    </SettingsSection>
  </>;
}
