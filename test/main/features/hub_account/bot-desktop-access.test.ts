import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({ root: '', releaseEnabled: true, localGeneration: 0 }));
vi.mock('../../../../src/main/paths', () => ({ userLocalConfigDir: (uid: string) => join(fixture.root, uid) }));
vi.mock('../../../../src/main/features/hub_account/gate', () => ({ isHubAccountReleaseEnabled: () => fixture.releaseEnabled }));
vi.mock('../../../../src/main/features/users', () => ({
  getActiveUserId: () => 'bot-login-owner',
  getActiveUserGeneration: () => fixture.localGeneration,
}));

import { refreshSession } from '../../../../src/main/features/hub_account/auth-flow';
import * as desktop from '../../../../src/main/features/hub_account/bot-desktop-access';
const { captureBotDesktopScope, botDesktopAccess, botDesktopLegalUrl } = desktop;
import { HubApiError, type HubClient } from '../../../../src/main/features/hub_account/client';
import { writeHubAccountState } from '../../../../src/main/features/hub_account/state';
import { clearHubSession, saveHubSession } from '../../../../src/main/features/hub_account/tokens';

beforeEach(async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'cogseed-bot-login-'));
  fixture.releaseEnabled = true;
  fixture.localGeneration = 0;
});
afterEach(() => rm(fixture.root, { recursive: true, force: true }));

function signIn(uid: string, account: string, active = true) {
  writeHubAccountState(uid, { account_id: account, account_status: active ? 'active' : 'suspended' });
  const expiry = new Date(Date.now() + 60_000).toISOString();
  saveHubSession(uid, {
    session_id: `session-${account}`, access_token: 'test-access', refresh_token: 'test-refresh',
    access_expires_at: expiry, refresh_expires_at: expiry,
  });
}

it('tracks optional sign-in without requiring it for a desktop scope', async () => {
  const uid = 'bot-login-owner';
  expect(await botDesktopAccess(uid)).toEqual({ state: 'signed_out' });
  const localScope = captureBotDesktopScope(uid);
  expect(localScope).not.toThrow();
  signIn(uid, 'acct-a');
  expect(localScope).toThrow(expect.objectContaining({ code: 'E_BOT_IDENTITY_CHANGED' }));
  const assertCurrent = captureBotDesktopScope(uid);
  expect(() => assertCurrent()).not.toThrow();
  expect(await botDesktopAccess(uid)).toEqual({ state: 'ready' });
  clearHubSession(uid);
  expect(assertCurrent).toThrow(expect.objectContaining({ code: 'E_BOT_IDENTITY_CHANGED' }));
  expect(captureBotDesktopScope(uid)).not.toThrow();
  expect(await botDesktopAccess(uid)).toEqual({ state: 'signed_out' });

  fixture.releaseEnabled = false;
  expect(await botDesktopAccess(uid)).toEqual({ state: 'unavailable' });
  fixture.releaseEnabled = true;
  signIn(uid, 'acct-a', false);
  expect(await botDesktopAccess(uid)).toEqual({ state: 'signed_out' });
});

it('drops late responses on local identity changes and restores local scope after revocation', async () => {
  const uid = 'bot-login-owner';
  signIn(uid, 'acct-a');
  const assertCurrent = captureBotDesktopScope(uid);
  fixture.localGeneration += 1;
  expect(assertCurrent).toThrow(expect.objectContaining({ code: 'E_BOT_IDENTITY_CHANGED' }));
  const signedInScope = captureBotDesktopScope(uid);
  await expect(refreshSession(uid, {
    refresh: async () => { throw new HubApiError('AUTH_REFRESH_TOKEN_REVOKED', 'Revoked by test Hub', 401); },
  } as HubClient)).rejects.toMatchObject({ code: 'AUTH_REFRESH_TOKEN_REVOKED' });
  expect(await botDesktopAccess(uid)).toEqual({ state: 'signed_out' });
  expect(signedInScope).toThrow(expect.objectContaining({ code: 'E_BOT_IDENTITY_CHANGED' }));
  expect(captureBotDesktopScope(uid)).not.toThrow();
});

it('counts one admitted desktop visit per account in a process and stores no credentials', async () => {
  const uid = 'bot-login-usage';
  signIn(uid, 'acct-a');
  await Promise.all([botDesktopAccess(uid), botDesktopAccess(uid)]);
  signIn(uid, 'acct-b');
  await botDesktopAccess(uid);
  signIn(uid, 'acct-a');
  await botDesktopAccess(uid);
  const raw = await readFile(join(fixture.root, uid, 'bot-desktop-usage.json'), 'utf8');
  expect(JSON.parse(raw)).toEqual({ schemaVersion: 1, accounts: [
    { accountId: 'acct-a', firstOpenedAt: expect.any(String), lastOpenedAt: expect.any(String), opens: 1 },
    { accountId: 'acct-b', firstOpenedAt: expect.any(String), lastOpenedAt: expect.any(String), opens: 1 },
  ] });
  expect(raw).not.toContain('test-access');
  expect(raw).not.toContain('test-refresh');
});

it('serves previews using the local identity and discards results across Hub transitions', async () => {
  const uid = 'bot-login-owner';
  const read = vi.fn(async () => new Response('private document'));
  const request = new Request('https://preview.test/document');
  const serve = desktop.withBotDesktopProtocol(read);
  expect(await (await serve(request)).text()).toBe('private document');
  expect(read).toHaveBeenCalledWith(request, uid);

  signIn(uid, 'acct-a');
  expect(await (await serve(request)).text()).toBe('private document');
  let finish: (response: Response) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = serve(request);
  clearHubSession(uid);
  finish!(new Response('late private document'));
  expect((await pending).status).toBe(409);
  expect(await (await serve(request)).text()).toBe('private document');
});

it('only resolves the two fixed CogSeed legal documents', () => {
  expect(botDesktopLegalUrl('terms')).toBe('https://cogseed-open.bonc.com.cn/terms/');
  expect(botDesktopLegalUrl('privacy')).toBe('https://cogseed-open.bonc.com.cn/privacy/');
  expect(() => botDesktopLegalUrl('https://unrelated.example')).toThrow();
});
