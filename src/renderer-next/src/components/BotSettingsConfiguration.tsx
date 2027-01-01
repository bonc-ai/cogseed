import { useEffect, useRef, useState, type FormEvent } from 'react';
import { modelSettings, testModelConnection, type DesktopModelAuthorization, type DesktopModelEntry } from '../api/desktopSettings';
import { Button, SharedField } from './SharedFormControls';
import {
  SettingsActionError, SettingsConfirm, SettingsLoadState, SettingsRow, SettingsSection,
  useSettingsAction, useSettingsLoad, type SettingsTranslate,
} from './DesktopSettingsControls';

function ModelConnectionTest({ entry, t, disabled }: { entry: DesktopModelEntry; t: SettingsTranslate; disabled: boolean }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof testModelConnection>>>();
  const [testing, setTesting] = useState(false);
  const status = result?.status;
  const message = result?.status === 'ok' ? t('settings.entries.conn_ok', undefined,
    { ms: result.durationMs == null ? '' : `${result.durationMs} ms` })
    : status === 'auth' ? t('settings.model_authorization.error_auth_failed')
      : status ? t(`rendererNext.modelTest.${status}`) : '';
  return <>
    <Button role="secondary" size="sm" label={t(testing ? 'settings.entries.testing' : 'settings.entries.test')}
      loading={testing} disabled={disabled} attrs={{ 'data-model-test': '' }} onClick={async () => {
        setTesting(true);
        setResult(undefined);
        try { setResult(await testModelConnection(entry)); }
        catch { setResult({ status: 'failed' }); }
        finally { setTesting(false); }
      }} />
    {message && <span role="status" data-model-test-result={status}
      className={status === 'ok' ? 'desktop-settings-badge' : 'desktop-settings-error'}>{message}</span>}
  </>;
}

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
  const defaultEntry = entries.value?.find(item => item.modelAvailable !== false);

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
      {providers.value ? <form id="model-authorization-form" className="desktop-settings-form" onSubmit={grant}>
        <label htmlFor="model-provider">
          {t('settings.provider')}
          <SharedField kind="select" id="model-provider" ariaLabel={t('settings.provider')} value={providerId}
            disabled={action.busy} required
            options={[
              { value: '', label: t('settings.provider'), disabled: true },
              ...providers.value.map(choice => ({ value: choice.id, label: choice.label })),
            ]}
            onChange={changeProvider} />
        </label>
        <label htmlFor={manualModel ? 'model-id' : 'model-choice'}>
          {t('settings.model')}
          {manualModel ? <SharedField id="model-id" ariaLabel={t('settings.model')} value={model} disabled={action.busy}
            required attrs={{ maxlength: 200 }} onChange={value => {
            requestId.current = undefined;
            setModel(value);
          }} /> : <SharedField kind="select" id="model-choice" ariaLabel={t('settings.model')} value={model}
            required disabled={!modelState.value?.length || action.busy}
            options={[
              { value: '', label: t('settings.model'), disabled: true },
              ...(modelState.value || []).map(choice => ({ value: choice.id, label: choice.name })),
            ]}
            onChange={value => {
            requestId.current = undefined;
            setModel(value);
          }} />}
        </label>
        <label htmlFor="model-api-key">
          {t('settings.search.api_key', 'API Key')}
          <SharedField id="model-api-key" type="password" ariaLabel={t('settings.search.api_key', 'API Key')}
            value={apiKey} required attrs={{ autocomplete: 'off', maxlength: 20000 }}
            disabled={!provider || action.busy} onChange={value => {
              requestId.current = undefined;
              setApiKey(value);
            }} />
        </label>
        <Button role="primary" size="sm" submitForm="model-authorization-form" label={t('settings.add_account')}
          disabled={!provider || !model.trim() || !apiKey.trim() || action.busy} />
        {provider && !manualModel && !modelState.value && <SettingsLoadState t={t} failed={modelState.failed === true}
          reload={() => setRetryModels(value => value + 1)} />}
        {modelState.value?.length === 0 && <p className="desktop-settings-status">{t('settings.model_authorization.model_list_empty')}</p>}
        {!providers.value.length && <p className="desktop-settings-status">{t('settings.model_authorization.providers_empty')}</p>}
      </form> : <SettingsLoadState t={t} failed={providers.failed} reload={providers.reload} />}
    </SettingsSection>
    <SettingsSection title={t('settings.configured_title')}>
      {!entries.value ? <SettingsLoadState t={t} failed={entries.failed} reload={entries.reload} />
        : entries.value.length === 0 ? <p className="desktop-settings-status">{t('settings.entries.empty')}</p>
          : entries.value.map(entry => {
            const details = entry.modelAvailable === false ? t('settings.entries.model_unavailable')
              : entry.oauthExpired ? t('settings.entries.oauth_expired') : entry.profileMasked;
            const authorization = authorizations.value?.find(item =>
              item.models.length === 1 && item.models[0].entryId === entry.entryId);
            return <SettingsRow key={entry.entryId}
              title={`${entry.providerLabel} · ${entry.modelName || entry.model}`}
              description={[entry.profileLabel, details].filter(Boolean).join(' · ')}>
              {entry === defaultEntry && <span className="desktop-settings-badge">{t('settings.entries.default_tag')}</span>}
              {entry !== defaultEntry && entry.modelAvailable !== false && !entry.oauthExpired && <Button size="sm"
                role="secondary" label={t('settings.model_authorization.make_default')} disabled={action.busy}
                onClick={() => makeDefault(entry.entryId)} />}
              {entry.modelAvailable !== false && <ModelConnectionTest entry={entry} t={t} disabled={action.busy} />}
              <Button size="sm" role="danger" className="desktop-settings-danger" label={t('common.remove')}
                disabled={action.busy} onClick={() => setRemove(authorization || entry)} />
            </SettingsRow>;
          })}
    </SettingsSection>
    {authorizations.value?.some(item => item.unbound) && <SettingsSection title={t('settings.model_authorization.unbound_title')}>
      {authorizations.value.filter(item => item.unbound).map(item =>
        <SettingsRow key={item.authorizationId} title={item.label} description={item.masked}>
          <Button size="sm" role="danger" className="desktop-settings-danger"
            label={t('settings.model_authorization.remove_authorization')} disabled={action.busy}
            onClick={() => setRemove(item)} />
        </SettingsRow>)}
    </SettingsSection>}
    {onNavigate && <Button size="sm" role="ghost" className="desktop-settings-link"
      label={t('settings.usage.open_connections')} iconEnd="chevron-right" onClick={() => onNavigate('connections')} />}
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
