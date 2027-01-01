import { useCallback, useEffect, useRef, useState } from 'react';
import { hubAccountSecurity, type HubConsent, type HubDevice } from '../api/desktopSettings';
import { Button } from './SharedFormControls';
import { SettingsConfirm, SettingsLoadState, SettingsRow, SettingsSection, type SettingsTranslate } from './DesktopSettingsControls';
import { canRevokeHubDevice, hubConsentAction, hubDeviceName } from './hubAccountView';

type Prompt = { kind: 'device'; device: HubDevice } | { kind: 'consent'; consent: HubConsent } | { kind: 'grant'; consent: HubConsent };

/** Account security list from the signed-in Hub: devices and consents.
 * The host stays the authority; the view re-reads both after every change. */
export function HubAccountManage({ t, signedIn }: { t: SettingsTranslate; signedIn: boolean }) {
  const [devices, setDevices] = useState<HubDevice[]>();
  const [consents, setConsents] = useState<HubConsent[]>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const serial = ++request.current;
    setFailed(false);
    try {
      const [nextDevices, nextConsents] = await Promise.all([hubAccountSecurity.devices(), hubAccountSecurity.consents()]);
      if (serial !== request.current) return;
      setDevices(nextDevices);
      setConsents(nextConsents);
    } catch {
      if (serial === request.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!signedIn) {
      setDevices(undefined);
      setConsents(undefined);
      return;
    }
    void load();
    return () => { request.current += 1; };
  }, [load, signedIn]);

  async function act(kind: 'device' | 'consent' | 'grant', value: HubDevice | HubConsent) {
    if (busy) return;
    const key = kind === 'device' ? (value as HubDevice).device_id : (value as HubConsent).scope;
    setBusy(key);
    setError('');
    try {
      if (kind === 'device') await hubAccountSecurity.revokeDevice((value as HubDevice).device_id);
      else if (kind === 'consent') await hubAccountSecurity.revokeConsent((value as HubConsent).scope);
      else await hubAccountSecurity.setConsent((value as HubConsent).scope);
      await load();
    } catch {
      setError(t(kind === 'device' ? 'hub.account.error_revoke' : 'hub.account.error_consent',
        kind === 'device' ? 'Failed to revoke device' : 'Failed to update consent'));
    } finally {
      setBusy('');
    }
  }

  if (!signedIn) return null;
  return <>
    <SettingsSection title={t('hub.account.devices')}>
      {!devices && !failed && <p className="desktop-settings-status" role="status">…</p>}
      {failed && <SettingsLoadState t={t} failed={true} reload={() => void load()} />}
      {devices && devices.length === 0 && <p className="desktop-settings-status">{t('hub.account.devices_empty')}</p>}
      {devices?.map(device => {
        const current = device.is_current === true;
        const meta = [device.device_os, device.last_seen_at
          ? `${t('hub.account.device_last_active')} ${new Date(device.last_seen_at).toLocaleString()}` : ''].filter(Boolean).join(' · ');
        return <SettingsRow key={device.device_id} title={`${hubDeviceName(device, t)}${current ? ' · ' + t('hub.account.device_current') : ''}`}
          description={meta || t('hub.account.device_unknown')}>
          {canRevokeHubDevice(device) && <Button size="sm" role="danger" icon="trash-2" label={t('hub.account.revoke')}
            loading={busy === device.device_id} disabled={Boolean(busy)}
            attrs={{ 'data-hub-revoke-device': device.device_id }}
            onClick={() => setPrompt({ kind: 'device', device })} />}
        </SettingsRow>;
      })}
    </SettingsSection>
    <SettingsSection title={t('hub.account.consents')}>
      {!consents && !failed && <p className="desktop-settings-status" role="status">…</p>}
      {consents && consents.length === 0 && <p className="desktop-settings-status">{t('hub.account.consents_empty')}</p>}
      {consents?.map(consent => {
        const action = hubConsentAction(consent.granted);
        return <SettingsRow key={consent.consent_id || consent.scope} title={consent.scope}
          description={consent.granted ? t('hub.account.consent_granted') : t('hub.account.consent_revoked')}>
          <Button size="sm" role={action === 'revoke' ? 'danger' : 'secondary'}
            icon={action === 'revoke' ? 'x-circle' : 'check-circle'}
            label={t(action === 'revoke' ? 'hub.account.consent_revoke' : 'hub.account.consent_grant')}
            loading={busy === consent.scope} disabled={Boolean(busy)}
            attrs={{ 'data-hub-consent': consent.scope, 'data-hub-consent-action': action }}
            onClick={() => action === 'revoke' ? setPrompt({ kind: 'consent', consent }) : setPrompt({ kind: 'grant', consent })} />
        </SettingsRow>;
      })}
    </SettingsSection>
    {error && <p className="desktop-settings-status desktop-settings-error" role="alert">{error}</p>}
    {prompt && <SettingsConfirm t={t}
      title={t(prompt.kind === 'device' ? 'hub.account.revoke' : prompt.kind === 'consent' ? 'hub.account.consent_revoke' : 'hub.account.consent_grant')}
      description={t(prompt.kind === 'device' ? 'hub.account.revoke_confirm'
        : prompt.kind === 'consent' ? 'hub.account.consent_revoke' : 'hub.account.consent_grant')}
      action={t(prompt.kind === 'device' ? 'hub.account.revoke' : prompt.kind === 'consent' ? 'hub.account.consent_revoke' : 'hub.account.consent_grant')}
      danger={prompt.kind !== 'grant'} onClose={() => setPrompt(null)}
      onConfirm={() => {
        const current = prompt;
        setPrompt(null);
        if (current.kind === 'device') void act('device', current.device);
        else if (current.kind === 'consent') void act('consent', current.consent);
        else void act('grant', current.consent);
      }} />}
  </>;
}
