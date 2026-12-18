import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const uid = 'lookup-quota-user';
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-quota-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function signIn() {
  const { saveHubSession } = await import('../../../../src/main/features/hub_account/tokens');
  const { writeHubAccountState } = await import('../../../../src/main/features/hub_account/state');
  saveHubSession(uid, {
    session_id: 'lookup-quota-session',
    access_token: 'synthetic',
    refresh_token: 'synthetic-refresh',
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 7_200_000).toISOString(),
  });
  writeHubAccountState(uid, { account_id: 'self' });
}

it('surfaces the Hub quota rejection instead of falling back to a local miss', async () => {
  await signIn();
  const fetchMock = vi.fn(async () => ({
    ok: false,
    status: 429,
    json: async () => ({ ok: false, error: { code: 'LOOKUP_QUOTA_EXCEEDED', message: '今日查找次数已用完' } }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  const { hubLookupPhone } = await import('../../../../src/main/features/contacts/hub-client');
  const { lookupPhone } = await import('../../../../src/main/features/contacts/store');

  await expect(hubLookupPhone(uid, '13900000011')).rejects.toMatchObject({ code: 'LOOKUP_QUOTA_EXCEEDED' });
  await expect(lookupPhone(uid, '13900000011')).rejects.toMatchObject({ code: 'LOOKUP_QUOTA_EXCEEDED' });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('keeps a network failure distinct from a confirmed unregistered number', async () => {
  await signIn();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
  const { lookupPhone } = await import('../../../../src/main/features/contacts/store');
  await expect(lookupPhone(uid, '13900000011')).rejects.toMatchObject({ code: 'HUB_UNREACHABLE' });
});

it('accepts explicit negative Hub answers and rejects missing or malformed lookup data', async () => {
  await signIn();
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  const { lookupPhone } = await import('../../../../src/main/features/contacts/store');
  for (const data of [null, {}, { registered: 'false', is_contact: false, discoverable: false }]) {
    mock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true, data }) });
    await expect(lookupPhone(uid, '13900000011')).rejects.toMatchObject({ code: 'HUB_BAD_RESPONSE' });
  }
  const data = { registered: false, is_contact: false, discoverable: false };
  mock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true, data }) });
  await expect(lookupPhone(uid, '13900000011')).resolves.toEqual(data);
});
