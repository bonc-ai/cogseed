import { describe, expect, it } from 'vitest';
import {
  autoUpdateAuthoritative, autoUpdateView, updateErrorText, updateNoticeFor,
} from '../../src/renderer-next/src/updateView';

describe('bot update surface decisions', () => {
  it('prioritises an install that never took effect and offers retry', () => {
    expect(updateNoticeFor({
      autoInstall: { version: '1.3.0' },
      bootGuard: { unstable: true, installMissed: true },
      install: { version: '1.2.5' },
    })).toEqual({
      key: 'updates.auto_install_pending',
      vars: { version: '1.3.0' },
      blocking: false,
      hidesInstallAction: false,
      action: 'auto_retry',
    });
  });

  it('keeps an absent boot guard as unknown rather than healthy notice', () => {
    expect(updateNoticeFor({ bootGuard: null })).toBeNull();
    expect(updateNoticeFor({ bootGuard: { unstable: false, installMissed: false } })).toBeNull();
  });

  it('reports a blocking unstable upgrade and the missed-install variants', () => {
    expect(updateNoticeFor({ bootGuard: { unstable: true } })).toMatchObject({
      key: 'updates.boot_guard.unstable', blocking: true, hidesInstallAction: true,
    });
    expect(updateNoticeFor({ bootGuard: { installMissed: true }, install: { version: '2.0.0' } }))
      .toMatchObject({ key: 'updates.boot_guard.install_missed', vars: { version: '2.0.0' } });
    expect(updateNoticeFor({ bootGuard: { installMissed: true } }))
      .toMatchObject({ key: 'updates.boot_guard.install_missed_unknown' });
    expect(updateNoticeFor({ installing: true })).toMatchObject({ key: 'updates.install.in_progress' });
  });

  it('does not invent auto-update progress or show a disabled status row', () => {
    expect(autoUpdateView(null)).toEqual({ kind: 'idle' });
    expect(autoUpdateView({ state: 'disabled', reason: 'dev_mode' })).toEqual({ kind: 'disabled' });
    expect(autoUpdateView({ state: 'downloading', percent: 0 })).toEqual({
      kind: 'status', key: 'settings.updates.auto.downloading_indeterminate', vars: {}, tone: 'normal',
    });
    expect(autoUpdateView({ state: 'downloading', percent: 42 })).toMatchObject({
      key: 'settings.updates.auto.downloading', vars: { percent: '42' },
    });
    expect(autoUpdateView({ state: 'downloaded', version: '1.4.0' })).toMatchObject({
      key: 'settings.updates.auto.downloaded', downloadedVersion: '1.4.0',
    });
    expect(autoUpdateView({ state: 'error', message: 'offline' })).toMatchObject({
      key: 'settings.updates.auto.error', vars: { message: 'offline' }, tone: 'error',
    });
  });

  it('lets only checking/downloading/downloaded auto states own the update controls', () => {
    expect(autoUpdateAuthoritative({ state: 'checking' })).toBe(true);
    expect(autoUpdateAuthoritative({ state: 'downloaded' })).toBe(true);
    expect(autoUpdateAuthoritative({ state: 'idle' })).toBe(false);
    expect(autoUpdateAuthoritative({ state: 'disabled' })).toBe(false);
    expect(autoUpdateAuthoritative(null)).toBe(false);
  });

  it('maps known download failures to actionable copy', () => {
    const t = (key: string, fallback?: string) => fallback ?? key;
    expect(updateErrorText(t, 'insecure_url')).toBe('Update URL is insecure; HTTPS is required');
    expect(updateErrorText(t, 'verify_failed')).toBe('Download verification failed; try again');
    expect(updateErrorText(t, 'socket hang up')).toBe('socket hang up');
  });
});
