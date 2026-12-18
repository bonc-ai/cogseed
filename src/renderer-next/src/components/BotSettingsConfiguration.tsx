import { useEffect, useRef, useState, type FormEvent } from 'react';
import { modelSettings, type DesktopModelAuthorization, type DesktopModelEntry } from '../api/desktopSettings';
import { Icon } from './Icon';
import {
  SettingsActionError, SettingsConfirm, SettingsLoadState, SettingsRow, SettingsSection,
  useSettingsAction, useSettingsLoad, type SettingsTranslate,
} from './DesktopSettingsControls';

export function BotSettingsConfiguration({ t, onNavigate }: {
  t: SettingsTranslate;
  onNavigate?: (module: string) => void;
}) {
  const entries = useSettingsLoad(modelSettings.entries);
  const providers = useSettingsLoad(modelSettings.providers);
  const authorizations = useSettingsLoad(modelSettings.authorizations);
  const action = useSettingsAction();
  const [providerId, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [modelState, setModelState] = useState<{ value?: Awaited<ReturnType<typeof modelSettings.models>>; failed?: true }>({});
  const [retryModels, setRetryModels] = useState(0);
  const [remove, setRemove] = useState<DesktopModelEntry | DesktopModelAuthorization>();
  const requestId = useRef<string>(undefined);
  const provider = providers.value?.find(option => option.id === providerId);
  const manualModel = provider?.manualModel === true;

  useEffect(() => {
    let current = true;
    setModelState({});
    if (provider && !manualModel) {
      void modelSettings.models(provider.id).then(value => {
        if (current) setModelState({ value });
      }, () => {
        if (current) setModelState({ failed: true });
      });
    }
    return () => { current = false; };
  }, [provider, manualModel, retryModels]);

  function changeProvider(value: string) {
    setProvider(value);
    setModel('');
    setApiKey('');
    requestId.current = undefined;
  }

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const selectedModel = model.trim();
    if (!provider || !selectedModel || !apiKey.trim()) return;
    void action.run(async () => {
      requestId.current ??= crypto.randomUUID();
      await modelSettings.complete(provider.id, selectedModel, apiKey.trim(), requestId.current);
      requestId.current = undefined;
      setApiKey('');
      entries.reload();
      authorizations.reload();
    });
  }

  function makeDefault(entryId: string) {
    const current = entries.value;
    if (!current) return;
    void action.run(async () => {
      const orderedIds = [entryId, ...current.map(entry => entry.entryId).filter(id => id !== entryId)];
      await modelSettings.reorder(orderedIds);
      entries.reload();
    });
  }

  return <>
    <SettingsSection title={t('settings.add_auth_title')} description={t('settings.add_auth_sub')}>
      {providers.value ? <form className="desktop-settings-form" onSubmit={grant}>
        <label>
          {t('settings.provider')}
          <select value={providerId} disabled={action.busy} required onChange={event => changeProvider(event.target.value)}>
            <option value="" disabled>{t('settings.provider')}</option>
            {providers.value.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
        </label>
        <label>
          {t('settings.model')}
          {manualModel ? <input value={model} disabled={action.busy} required maxLength={200} onChange={event => {
            requestId.current = undefined;
            setModel(event.target.value);
          }} /> : <select value={model} required disabled={!modelState.value?.length || action.busy} onChange={event => {
            requestId.current = undefined;
            setModel(event.target.value);
          }}>
            <option value="" disabled>{t('settings.model')}</option>
            {modelState.value?.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
          </select>}
        </label>
        <label>
          {t('settings.search.api_key', 'API Key')}
          <input value={apiKey} type="password" autoComplete="off" spellCheck={false} required maxLength={20000}
            disabled={!provider || action.busy} onChange={event => {
              requestId.current = undefined;
              setApiKey(event.target.value);
            }} />
        </label>
        <button type="submit" className="primary-button"
          disabled={!provider || !model.trim() || !apiKey.trim() || action.busy}>{t('settings.add_account')}</button>
        {provider && !manualModel && !modelState.value && <SettingsLoadState t={t} failed={modelState.failed === true}
          reload={() => setRetryModels(value => value + 1)} />}
        {modelState.value?.length === 0 && <p className="desktop-settings-status">{t('settings.model_authorization.model_list_empty')}</p>}
        {!providers.value.length && <p className="desktop-settings-status">{t('settings.model_authorization.providers_empty')}</p>}
      </form> : <SettingsLoadState t={t} failed={providers.failed} reload={providers.reload} />}
    </SettingsSection>
    <SettingsSection title={t('settings.configured_title')}>
      {!entries.value ? <SettingsLoadState t={t} failed={entries.failed} reload={entries.reload} />
        : entries.value.length === 0 ? <p className="desktop-settings-status">{t('settings.entries.empty')}</p>
          : entries.value.map((entry, index) => {
            const details = entry.modelAvailable === false ? t('settings.entries.model_unavailable')
              : entry.oauthExpired ? t('settings.entries.oauth_expired') : entry.profileMasked;
            const authorization = authorizations.value?.find(item =>
              item.models.length === 1 && item.models[0].entryId === entry.entryId);
            return <SettingsRow key={entry.entryId}
              title={`${entry.providerLabel} · ${entry.modelName || entry.model}`}
              description={[entry.profileLabel, details].filter(Boolean).join(' · ')}>
              {index === 0 && <span className="desktop-settings-badge">{t('settings.entries.default_tag')}</span>}
              {index > 0 && entry.modelAvailable !== false && !entry.oauthExpired && <button type="button"
                className="text-button" disabled={action.busy} onClick={() => makeDefault(entry.entryId)}>
                {t('settings.model_authorization.make_default')}
              </button>}
              <button type="button" className="text-button desktop-settings-danger" disabled={action.busy}
                onClick={() => setRemove(authorization || entry)}>{t('common.remove')}</button>
            </SettingsRow>;
          })}
    </SettingsSection>
    {authorizations.value?.some(item => item.unbound) && <SettingsSection title={t('settings.model_authorization.unbound_title')}>
      {authorizations.value.filter(item => item.unbound).map(item =>
        <SettingsRow key={item.authorizationId} title={item.label} description={item.masked}>
          <button type="button" className="text-button desktop-settings-danger" disabled={action.busy}
            onClick={() => setRemove(item)}>{t('settings.model_authorization.remove_authorization')}</button>
        </SettingsRow>)}
    </SettingsSection>}
    {onNavigate && <button type="button" className="text-button desktop-settings-link" onClick={() => onNavigate('connections')}>
      {t('settings.usage.open_connections')} <Icon name="chevron-right" />
    </button>}
    {action.failed && <SettingsActionError t={t} />}
    {remove && <SettingsConfirm t={t} title={t('authorizationId' in remove
      ? 'settings.model_authorization.remove_authorization' : 'settings.model_authorization.remove_model')}
      action={t('common.remove')} description={t('authorizationId' in remove
        ? 'settings.model_authorization.confirm_remove_authorization' : 'settings.model_authorization.confirm_remove_model')}
      onClose={() => setRemove(undefined)} danger
      onConfirm={() => {
        setRemove(undefined);
        void action.run(async () => {
          const result = 'authorizationId' in remove
            ? await modelSettings.removeAuthorization(remove.authorizationId)
            : await modelSettings.remove(remove.entryId);
          if (!result.removed) throw new Error('Model authorization missing');
          entries.reload();
          authorizations.reload();
        });
      }} />}
  </>;
}
