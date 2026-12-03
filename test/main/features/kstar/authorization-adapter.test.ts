import { describe, expect, it } from 'vitest';
import {
  assertAuthorizationCurrent,
  describeBackgroundBudget,
  readCurrentAuthorization,
  type AuthorizationAdapterDeps,
} from '../../../../src/main/features/kstar/authorization-adapter';

const SETTINGS = {
  enabled: true,
  autoApproval: true,
  executionPolicy: 'nightly' as const,
  autoApprovalEpoch: '11111111-1111-4111-8111-111111111111',
  autoApprovalEnabledAt: '2026-11-01T00:00:00.000Z',
  autoApprovalPolicyVersion: 2,
  updatedAt: '2026-11-01T00:00:00.000Z',
};

function deps(overrides: AuthorizationAdapterDeps = {}): AuthorizationAdapterDeps {
  return {
    readSettings: async () => SETTINGS,
    readStoredSettings: async () => ({ id: 'settings' }),
    kstarSourceAdmitted: () => false,
    now: () => '2026-11-10T08:00:00.000Z',
    ...overrides,
  };
}

describe('current authorization read', () => {
  it('reports the existing nightly grant as current without editing anything', async () => {
    const view = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    expect(view.readOnlyProjection).toBe(true);
    expect(view.automaticBackground.allowed).toBe(true);
    expect(view.permanentWrite.allowed).toBe(true);
    expect(view.capture).toMatchObject({ enabled: true, autoApproval: true, stored: true });
  });

  it('does not let a non-KSTAR grant become a new KSTAR permanent write', async () => {
    const view = await readCurrentAuthorization('user-a', { source: 'kstar_formation', ...deps() });
    expect(view.automaticBackground.allowed).toBe(false);
    expect(view.automaticBackground.reasons).toContain('source_not_admitted');
    expect(view.permanentWrite.allowed).toBe(false);
    expect(view.permanentWrite.reasons).toContain('legacy_grant_not_inheritable');
  });

  it('admits the KSTAR source only when the isolation boundary is actually open', async () => {
    const view = await readCurrentAuthorization('user-a', {
      source: 'kstar_formation', ...deps({ kstarSourceAdmitted: () => true }),
    });
    expect(view.automaticBackground.allowed).toBe(true);
    expect(view.permanentWrite.allowed).toBe(true);
  });

  it('treats an unreadable record as a hold, never as a grant', async () => {
    const view = await readCurrentAuthorization('user-a', {
      source: 'existing_nightly',
      ...deps({
        readSettings: async () => { throw new Error('disk unavailable'); },
      }),
    });
    expect(view.capture).toBeNull();
    expect(view.automaticBackground.allowed).toBe(false);
    expect(view.automaticBackground.reasons).toEqual(['settings_unreadable']);
    expect(view.permanentWrite.allowed).toBe(false);
  });

  it('separates "no record stored" from an explicit enable', async () => {
    const view = await readCurrentAuthorization('user-a', {
      source: 'existing_nightly',
      ...deps({ readStoredSettings: async () => null }),
    });
    expect(view.capture?.stored).toBe(false);
    expect(view.automaticBackground.reasons).toContain('settings_not_recorded');
  });

  it('reports legacy auto-approval without epoch as disabled', async () => {
    const view = await readCurrentAuthorization('user-a', {
      source: 'existing_nightly',
      ...deps({
        readSettings: async () => ({
          enabled: true, autoApproval: false, executionPolicy: 'manual',
        }),
      }),
    });
    expect(view.automaticBackground.allowed).toBe(false);
    expect(view.automaticBackground.reasons).toContain('automatic_processing_disabled');
    expect(view.permanentWrite.reasons).toContain('automatic_confirmation_disabled');
  });
});

describe('queued authorization revalidation', () => {
  it('accepts an unchanged grant and rejects revocation or a re-minted epoch', async () => {
    const snapshot = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    await expect(assertAuthorizationCurrent('user-a', snapshot, deps())).resolves.toEqual({ ok: true });

    const revoked = await assertAuthorizationCurrent('user-a', snapshot, deps({
      readSettings: async () => ({ ...SETTINGS, autoApproval: false }),
    }));
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe('authorization_changed');

    const reMinted = await assertAuthorizationCurrent('user-a', snapshot, deps({
      readSettings: async () => ({ ...SETTINGS, autoApprovalEpoch: '22222222-2222-4222-8222-222222222222' }),
    }));
    expect(reMinted.ok).toBe(false);
    if (!reMinted.ok) expect(reMinted.detail).toContain('grantEpoch');
  });

  it('rejects a snapshot whose settings became unreadable', async () => {
    const snapshot = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    const changed = await assertAuthorizationCurrent('user-a', snapshot, deps({
      readSettings: async () => { throw new Error('gone'); },
    }));
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.code).toBe('authorization_changed');
  });
});

describe('background budget', () => {
  it('keeps foreground and background ledgers separate and independent', async () => {
    const authorized = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    expect(describeBackgroundBudget({ authorization: authorized, limit: 10, used: 3 }).state).toBe('available');
    expect(describeBackgroundBudget({ authorization: authorized, limit: 10, used: 10 }).state).toBe('exhausted');
    // A missing value is unknown, not zero.
    expect(describeBackgroundBudget({ authorization: authorized, used: 3 }).state).toBe('unknown');
    expect(describeBackgroundBudget({ authorization: authorized, limit: 10 }).state).toBe('unknown');
  });

  it('never continues a cancelled or exhausted foreground task in the background', async () => {
    const authorized = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    const cancelled = describeBackgroundBudget({
      authorization: authorized, limit: 10, used: 0, foregroundCancelled: true,
    });
    expect(cancelled.state).toBe('unauthorized');
    expect(cancelled.reasons).toContain('foreground_cancelled');

    const exhausted = describeBackgroundBudget({
      authorization: authorized, limit: 10, used: 0, foregroundExhausted: true,
    });
    expect(exhausted.reasons).toContain('foreground_exhausted');
  });

  it('reports unauthorized when the current grant does not cover background work', async () => {
    const view = await readCurrentAuthorization('user-a', { source: 'kstar_formation', ...deps() });
    const state = describeBackgroundBudget({ authorization: view, limit: 5, used: 0 });
    expect(state.state).toBe('unauthorized');
    expect(state.reasons).toContain('source_not_admitted');
  });
});


describe('operation-specific authorization root contract', () => {
  it.each(['automatic_background', 'permanent_write'] as const)('rejects unchanged denied snapshots for %s', async operation => {
    const readers = deps({ kstarSourceAdmitted: () => false });
    const snapshot = await readCurrentAuthorization('user-a', { source: 'kstar_formation', ...readers });
    expect(await assertAuthorizationCurrent('user-a', snapshot, { ...readers, operation })).toMatchObject({ ok: false });
  });

  it('never promotes a previously denied snapshot when the source is later admitted', async () => {
    const snapshot = await readCurrentAuthorization('user-a', { source: 'kstar_formation', ...deps() });
    expect(await assertAuthorizationCurrent('user-a', snapshot, { ...deps({ kstarSourceAdmitted: () => true }) })).toMatchObject({ ok: false });
  });

  it('does not let a synthesized permanent grant authorize writes without a stored record', async () => {
    const readers = deps({ readStoredSettings: async () => null });
    const snapshot = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...readers });
    expect(snapshot.permanentWrite.allowed).toBe(false);
    expect(await assertAuthorizationCurrent('user-a', snapshot, { ...readers, operation: 'permanent_write' })).toMatchObject({ ok: false });
  });

  it('checks the requested operation rather than requiring automatic confirmation for background drafts', async () => {
    const readers = deps({ readSettings: async () => ({ ...SETTINGS, autoApproval: false }) });
    const snapshot = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...readers });
    expect(await assertAuthorizationCurrent('user-a', snapshot, readers)).toEqual({ ok: true });
    expect(await assertAuthorizationCurrent('user-a', snapshot, { ...readers, operation: 'permanent_write' })).toMatchObject({ ok: false });
  });

  it('rejects manual policy changes but accepts timestamps alone', async () => {
    const snapshot = await readCurrentAuthorization('user-a', { source: 'existing_nightly', ...deps() });
    expect(await assertAuthorizationCurrent('user-a', snapshot, deps({ readSettings: async () => ({ ...SETTINGS, executionPolicy: 'manual' }) }))).toMatchObject({ ok: false });
    expect(await assertAuthorizationCurrent('user-a', snapshot, deps({ readSettings: async () => ({ ...SETTINGS, updatedAt: '2026-11-11T00:00:00Z' }) }))).toEqual({ ok: true });
  });
});
