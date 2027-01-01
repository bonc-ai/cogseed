import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true },
  Notification: { isSupported: () => true },
  shell: { openExternal: vi.fn() },
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import {
  createMacNotificationDelivery,
  permissionFromMacNativeState,
  permissionFromWindowsSetting,
  systemNotificationSettingsUrl,
  windowsNotificationPermissionProbe,
} from '../../../src/main/features/notification_permissions';

describe('system notification permission helpers', () => {
  it('normalizes the macOS native authorization state', () => {
    expect(permissionFromMacNativeState('granted')).toBe('granted');
    expect(permissionFromMacNativeState('denied')).toBe('denied');
    expect(permissionFromMacNativeState('not_determined')).toBe('not_determined');
    expect(permissionFromMacNativeState('unexpected')).toBe('unknown');
    expect(permissionFromMacNativeState(null)).toBe('unknown');
  });

  it('maps Windows ToastNotifier settings to granted or denied', () => {
    expect(permissionFromWindowsSetting('0')).toBe('granted');
    for (const value of [1, 2, 3, 4, '1', '2', '3', '4']) {
      expect(permissionFromWindowsSetting(value)).toBe('denied');
    }
    for (const value of ['5', '', '  ', '1.5', 'NaN', 1.5, Number.NaN, null, undefined, {}]) {
      expect(permissionFromWindowsSetting(value)).toBe('unknown');
    }
  });

  it('builds a hidden, bounded Windows Runtime permission probe and escapes the app id', () => {
    const probe = windowsNotificationPermissionProbe("com.orka's.desktop");
    expect(probe.file).toBe('powershell.exe');
    expect(probe.args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    expect(probe.args[4]).toContain("CreateToastNotifier('com.orka''s.desktop')");
    expect(probe.args[4]).toContain('[int]$notifier.Setting');
    expect(probe.options).toEqual({ encoding: 'utf8', windowsHide: true, timeout: 5_000 });
  });

  it('builds platform notification-settings deep links', () => {
    expect(systemNotificationSettingsUrl('darwin', 'com.cogseed.desktop'))
      .toBe('x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.cogseed.desktop');
    expect(systemNotificationSettingsUrl('win32', 'com.cogseed.desktop')).toBe('ms-settings:notifications');
    expect(systemNotificationSettingsUrl('linux', 'com.cogseed.desktop')).toBeNull();
  });
});


describe('macOS system notification delivery', () => {
  it('routes out-of-order clicks exactly once without putting routing data in native payloads', () => {
    let respond: (event: 'click' | 'dismiss' | 'failed' | 'denied', id: string) => void;
    const post = vi.fn<(id: string, title: string, body: string) => void>();
    const delivery = createMacNotificationDelivery({
      startNotifications: (handler) => { respond = handler; }, postNotification: post,
    });
    const open = vi.fn();
    for (const route of ['task', 'contact', 'cancelled', 'error', 'denied']) {
      const note = delivery.createNotification({ title: 'Update', body: 'Details' });
      note.onClick(() => open(route));
      note.show();
    }
    const ids = post.mock.calls.map(([id]) => id);
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(post).toHaveBeenCalledWith(id, 'Update', 'Details');
    respond('dismiss', ids[2]);
    respond('failed', ids[3]);
    respond('denied', ids[4]);
    respond('click', ids[1]);
    for (const id of ids) respond('click', id);
    expect(open.mock.calls).toEqual([['contact'], ['task']]);
  });

  it('drops failed and evicted callbacks rather than routing stale responses', () => {
    let click: (id: string) => void;
    const ids: string[] = [];
    const delivery = createMacNotificationDelivery({
      startNotifications: (handler) => { click = id => handler('click', id); },
      postNotification: (id) => {
        ids.push(id);
        if (ids.length === 1) throw new Error('unavailable');
      },
    });
    const open = vi.fn();
    const show = () => {
      const note = delivery.createNotification({ title: 'Update', body: 'Details' });
      note.onClick(open);
      note.show();
    };
    expect(show).toThrow('unavailable');
    click(ids[0]);
    for (let i = 0; i < 257; i++) show();
    click(ids[1]);
    expect(open).not.toHaveBeenCalled();
    click(ids.at(-1)!);
    expect(open).toHaveBeenCalledOnce();
  });
});
