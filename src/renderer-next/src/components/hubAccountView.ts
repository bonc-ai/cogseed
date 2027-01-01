import type { HubDevice } from '../api/desktopSettings';

export type HubAccountTranslate = (key: string, fallback?: string, vars?: Record<string, string | number>) => string;

/** The current device has no revoke control: revoking yourself is sign-out,
 * not device management. An unidentified row is never offered for revocation. */
export function canRevokeHubDevice(device: Pick<HubDevice, 'is_current' | 'device_id'> | null | undefined): boolean {
  return Boolean(device && device.is_current !== true && typeof device.device_id === 'string' && device.device_id);
}

export function hubDeviceName(device: Pick<HubDevice, 'device_name'>, t: HubAccountTranslate): string {
  const name = String(device.device_name || '').trim();
  return name || t('hub.account.device_unknown', 'Unknown device');
}

export function hubConsentAction(granted: boolean): 'revoke' | 'grant' {
  return granted ? 'revoke' : 'grant';
}
