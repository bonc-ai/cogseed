import { afterEach, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';

type InvokeFn = (event: unknown, request: { channel: string; payload?: unknown }) => Promise<Record<string, unknown>>;
let invokeHandler: InvokeFn | null = null;

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: InvokeFn) => { if (channel === 'cogseed.invoke') invokeHandler = handler; },
    on: vi.fn(),
  },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  app: { getPath: vi.fn(() => os.tmpdir()), isPackaged: false },
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logFromRenderer: vi.fn(),
}));
vi.mock('../../../src/main/ipc/local_agents', () => ({ invokeHandlers: {} }));

afterEach(() => vi.resetModules());

it('syncs nightly settings without advertising the retired independent-drafts capability', async () => {
  // test/setup-env.ts provides a disposable workspace; no app boot or model call.
  const users = await import('../../../src/main/features/users');
  users.activateUser('uKstarDraftSettingsSync');
  (await import('../../../src/main/ipc/index')).register();
  if (!invokeHandler) throw new Error('settings IPC was not registered');
  const call = (channel: string, payload: unknown = {}) => invokeHandler!(
    { sender: trustedIpcSender() }, { channel, payload },
  );
  const initial = await call('kstar.nightly.status');
  expect(initial).toMatchObject({
    ok: true,
    capabilities: { autoApproval: false },
    settings: { autoApproval: false, kstarDraftsEnabled: false, kstarDraftDailyLimit: 20 },
  });
  expect((initial.capabilities as Record<string, unknown>).kstarDrafts).toBeUndefined();
  expect(await call('kstar.nightly.settings.update', { kstarDraftsEnabled: true })).toMatchObject({
    ok: true, settings: { autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: 20 },
  });
  expect(await call('kstar.nightly.status')).toMatchObject({
    ok: true,
    capabilities: { autoApproval: false },
    settings: { autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: 20 },
  });
  for (const limit of [0, 17, 1000]) {
    expect(await call('kstar.nightly.settings.update', { kstarDraftDailyLimit: limit })).toMatchObject({
      ok: true, settings: { autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: limit },
    });
    expect(await call('kstar.nightly.status')).toMatchObject({
      settings: { kstarDraftsEnabled: true, kstarDraftDailyLimit: limit },
    });
  }
  for (const limit of [-1, 0.5, 1001, '20']) {
    expect(await call('kstar.nightly.settings.update', { kstarDraftDailyLimit: limit })).toMatchObject({ ok: false });
    expect(await call('kstar.nightly.status')).toMatchObject({ settings: { kstarDraftDailyLimit: 1000 } });
  }
  expect(await call('kstar.nightly.settings.update', { kstarDraftDailyLimit: 23, nightlyStart: '03:00' })).toMatchObject({
    ok: true, settings: { autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: 23, nightlyStart: '03:00' },
  });
  expect(await call('kstar.nightly.status')).toMatchObject({
    settings: { autoApproval: false, kstarDraftsEnabled: true, kstarDraftDailyLimit: 23, nightlyStart: '03:00' },
  });
});
