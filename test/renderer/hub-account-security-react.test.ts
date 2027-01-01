import { describe, expect, it } from 'vitest';
import { canRevokeHubDevice, hubConsentAction, hubDeviceName } from '../../src/renderer-next/src/components/hubAccountView';

const t = (key: string) => `[${key}]`;

describe('Hub account device and consent controls', () => {
  it('never offers revocation for the current device or a row without an identity', () => {
    expect(canRevokeHubDevice({ is_current: true, device_id: 'device-1' })).toBe(false);
    expect(canRevokeHubDevice({ is_current: false, device_id: 'device-2' })).toBe(true);
    expect(canRevokeHubDevice({ is_current: false, device_id: '' })).toBe(false);
    expect(canRevokeHubDevice(null)).toBe(false);
  });

  it('uses the generic device name instead of leaking an internal identifier', () => {
    expect(hubDeviceName({ device_name: '  MacBook Pro ' }, t)).toBe('MacBook Pro');
    expect(hubDeviceName({ device_name: '' }, t)).toBe('[hub.account.device_unknown]');
  });

  it('maps consent state to the opposite action without auto-granting after revocation', () => {
    expect(hubConsentAction(true)).toBe('revoke');
    expect(hubConsentAction(false)).toBe('grant');
  });
});
