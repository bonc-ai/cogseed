import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let settings: typeof import('../../../../src/main/features/cognition/capture-settings');
let root: string;
const uid = 'kstar-settings';
beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-draft-settings-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  settings = await import('../../../../src/main/features/cognition/capture-settings');
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

it('does not turn existing nightly or automatic confirmation grants into a draft-source grant', async () => {
  expect(await settings.readRecallCaptureSettings(uid)).toMatchObject({ kstarDraftsEnabled: false, kstarDraftDailyLimit: 20 });
  await expect(settings.updateRecallCaptureSettings(uid, { autoApproval: true })).rejects.toThrow(/retired/);
  expect(await settings.readRecallCaptureSettings(uid)).toMatchObject({ autoApproval: false, kstarDraftsEnabled: false });
});

it('issues a separate draft epoch only on explicit enable and rotates it after disable', async () => {
  const first = await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: true });
  expect(first).toMatchObject({ autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: 20 });
  expect(first.kstarDraftGrantEpoch).toMatch(/^[a-f0-9-]{36}$/);
  expect(Number.isFinite(Date.parse(first.kstarDraftGrantedAt!))).toBe(true);
  const same = await settings.updateRecallCaptureSettings(uid, { kstarDraftDailyLimit: 5 });
  expect(same.kstarDraftGrantEpoch).toBe(first.kstarDraftGrantEpoch);
  await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: false });
  const again = await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: true });
  expect(again.kstarDraftGrantEpoch).not.toBe(first.kstarDraftGrantEpoch);
});

it.each([-1, 0.5, 1001, NaN, '20'])('rejects malformed draft quota %s', async value => {
  await expect(settings.updateRecallCaptureSettings(uid, { kstarDraftDailyLimit: value } as never)).rejects.toThrow();
});

it('allows zero as a pause without revoking the separate grant', async () => {
  const first = await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: true, kstarDraftDailyLimit: 0 });
  expect(first.kstarDraftDailyLimit).toBe(0);
  expect(first.kstarDraftsEnabled).toBe(true);
});

it('does not admit an on flag without a recorded draft epoch and timestamp', async () => {
  await settings.updateRecallCaptureSettings(uid, { enabled: true });
  const store = await import('../../../../src/main/features/cognition/store');
  const row = await store.readRecallJsonRecord(uid, 'capture-settings', 'settings');
  await store.writeRecallJsonRecord(uid, 'capture-settings', 'settings', { ...row!, kstarDraftsEnabled: true });
  expect((await settings.readRecallCaptureSettings(uid)).kstarDraftsEnabled).toBe(false);
});
