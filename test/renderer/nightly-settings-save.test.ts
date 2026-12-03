import { describe, expect, it, vi } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const baseSettings = () => ({
  enabled: false, nightlyStart: '02:00', nightlyEnd: '06:00', modelCandidates: [],
  autoApproval: false, kstarDraftsEnabled: false, kstarDraftDailyLimit: 20,
});

const nightlySnapshot = (settings: Record<string, unknown>) => ({
  now: '2026-11-17T01:00:00.000Z',
  settings: { ...settings },
  capabilities: { autoApproval: false },
  window: { withinWindow: false, nextRunAt: '2026-11-17T02:00:00.000Z' },
  runtime: { running: false, total: 0, done: 0, stopRequested: false },
  lastRun: null,
  recentRuns: [],
  modelSelection: { configured: [] },
  model: { configured: false },
});

describe('nightly settings save', () => {
  it('saves model and window settings after the draft settings card was removed', async () => {
    let saved = baseSettings();
    const invoke = vi.fn(async (channel: string, patch: Record<string, unknown> = {}) => {
      if (channel === 'kstar.nightly.settings.update') {
        saved = { ...saved, ...patch } as ReturnType<typeof baseSettings>;
        return { ok: true, settings: { ...saved } };
      }
      if (channel === 'kstar.nightly.status') return { ok: true, ...nightlySnapshot(saved) };
      throw new Error(`unexpected IPC channel: ${channel}`);
    });
    const loaded = loadCognitionAssets(
      { nightly: nightlySnapshot(saved), nightlyError: '' },
      { name: 'settings' },
      { cogseed: { invoke }, uiToast: vi.fn(), t: (key: string) => key },
    );
    loaded.ns.notify = vi.fn();

    await expect(loaded.ns.actions.updateNightlySettings(
      { nightlyStart: '03:00', nightlyEnd: '05:00' },
      { silent: true },
    )).resolves.toBeUndefined();
    expect(loaded.store.nightly.settings).toMatchObject({ nightlyStart: '03:00', nightlyEnd: '05:00' });

    await expect(loaded.ns.actions.updateNightlySettings({ enabled: true }, { silent: true }))
      .resolves.toBeUndefined();
    expect(loaded.store.nightly.settings.enabled).toBe(true);
  });
});
