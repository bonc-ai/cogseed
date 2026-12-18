import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseUpdateStatus, updateSettings } from '../../src/renderer-next/src/api/desktopSettings';

afterEach(() => vi.unstubAllGlobals());

describe('renderer update settings contract', () => {
  it('keeps the auto-install and boot-guard fields needed for retry', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('updates.getState');
      return {
        current_version: '1.2.0', has_update: false, install_ready: false,
        state: { latest_info: { latest_version: '1.4.0' }, install: { version: '1.3.0', attempts: 1 } },
        auto_install: { version: '1.3.0' },
        boot_guard: { unstable: false, installMissed: true },
        download: { phase: 'idle', received: 0, total: 0, percent: 0 },
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const state = await updateSettings.get();
    expect(state.auto_install?.version).toBe('1.3.0');
    expect(state.boot_guard?.installMissed).toBe(true);
    expect(state.state.install?.version).toBe('1.3.0');
  });

  it('retries through updates.autoRetry and parses the pushed status shape', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('updates.autoRetry');
      return { status: { state: 'downloading', percent: 12 } };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(updateSettings.autoRetry()).resolves.toEqual({ state: 'downloading', percent: 12 });
  });

  it('reads auto status and auto install through their own channels', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'updates.autoStatus') return { status: { state: 'downloaded', version: '1.4.0' } };
      if (channel === 'updates.autoInstall') return { status: { state: 'downloaded', version: '1.4.0' } };
      throw new Error('unexpected IPC ' + channel);
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(updateSettings.autoStatus()).resolves.toMatchObject({ state: 'downloaded', version: '1.4.0' });
    await expect(updateSettings.autoInstall()).resolves.toMatchObject({ state: 'downloaded' });
  });

  it('rejects malformed pushed update status instead of rendering it', () => {
    expect(parseUpdateStatus({ state: 'checking' })).toEqual({ state: 'checking' });
    expect(parseUpdateStatus({ message: 'missing state' })).toBeNull();
    expect(parseUpdateStatus(null)).toBeNull();
  });
});
