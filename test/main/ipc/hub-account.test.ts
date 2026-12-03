import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  enabled: false,
  getHubStatus: vi.fn(async () => ({
    signed_in: false,
    account_id: null,
    auth_provider: null,
    bound: false,
    device_id: null,
    account_status: null,
    hub_reachable: false,
    access_expires_at: null,
    release_enabled: false,
    disabled_reason: 'release_gate',
  })),
  startLogin: vi.fn(),
  openAuthorizeUrl: vi.fn(),
  logout: vi.fn(),
  getAccountMe: vi.fn(),
  updateProfile: vi.fn(),
  listDevices: vi.fn(),
  revokeDevice: vi.fn(),
  listConsents: vi.fn(),
  setConsent: vi.fn(),
  revokeConsent: vi.fn(),
  deleteHubAccount: vi.fn(),
  getDeletionImpact: vi.fn(),
  sendDeletionCode: vi.fn(),
}));

vi.mock('../../../src/main/features/hub_account', () => ({
  HubApiError: class HubApiError extends Error {
    constructor(readonly code: string, message: string, readonly status: number) { super(message); }
  },
  // Mirrors the feature-layer classifier: only refresh-token codes are terminal.
  isTerminalHubAuthCode: (code: unknown) => ['AUTH_REFRESH_TOKEN_REVOKED', 'AUTH_REFRESH_TOKEN_EXPIRED', 'AUTH_INVALID_TOKEN'].includes(String(code)),
  getHubStatus: mocks.getHubStatus,
  startLogin: mocks.startLogin,
  openAuthorizeUrl: mocks.openAuthorizeUrl,
  logout: mocks.logout,
  getAccountMe: mocks.getAccountMe,
  updateProfile: mocks.updateProfile,
  listDevices: mocks.listDevices,
  revokeDevice: mocks.revokeDevice,
  listConsents: mocks.listConsents,
  setConsent: mocks.setConsent,
  revokeConsent: mocks.revokeConsent,
  deleteHubAccount: mocks.deleteHubAccount,
  getDeletionImpact: mocks.getDeletionImpact,
  sendDeletionCode: mocks.sendDeletionCode,
}));

vi.mock('../../../src/main/features/hub_account/gate', () => ({
  assertHubAccountReleaseEnabled: () => {
    if (!mocks.enabled) {
      const error = new Error('Hub 账号能力尚未通过发布 Gate') as Error & { code: string; status: number };
      error.code = 'HUB_RELEASE_GATE_CLOSED';
      error.status = 503;
      throw error;
    }
  },
  // status 端点在关闭 Gate 时仍须可读（渲染端据此展示关闭提示而非登录卡）。
  isHubAccountReleaseEnabled: () => mocks.enabled,
}));

import { invokeHandlers } from '../../../src/main/ipc/hub-account';

describe('Hub account IPC release gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled = false;
  });

  it('keeps renderer-safe status readable while the release Gate is closed', async () => {
    const result = await invokeHandlers['hub-account.status']({}, { userId: 'u1' });
    expect(result.status.release_enabled).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/access_token|refresh_token|Bearer/);
  });

  it('never leaks tokens through status even when signed in', async () => {
    mocks.enabled = true;
    mocks.getHubStatus.mockResolvedValueOnce({
      signed_in: true,
      account_id: 'cogseed_acc_1',
      auth_provider: 'web',
      bound: true,
      device_id: 'dev_1',
      account_status: 'active',
      hub_reachable: true,
      access_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      release_enabled: true,
      disabled_reason: null,
    });
    const result = await invokeHandlers['hub-account.status']({}, { userId: 'u1' });
    expect(result.status.signed_in).toBe(true);
    const serialized = JSON.stringify(result);
    // Only the expiry timestamp is exposed — never the credentials themselves.
    expect(serialized).not.toMatch(/access_token|refresh_token|"at1"|"rt1"|Bearer\s+[A-Za-z0-9]/);
  });

  it.each([
    ['hub-account.start_login', {}],
    ['hub-account.me', {}],
    ['hub-account.update_profile', {display_name:'New'}],
    ['hub-account.devices', {}],
    ['hub-account.revoke_device', { device_id: 'd1' }],
    ['hub-account.consents', {}],
    ['hub-account.set_consent', { scope: 'cloud.sync' }],
    ['hub-account.revoke_consent', { scope: 'cloud.sync' }],
    ['hub-account.deletion_impact', {}],
    ['hub-account.deletion_send_code', {}],
    ['hub-account.delete_account', { confirmation: 'DELETE_MY_ACCOUNT', reauth_method: 'sms_code', code: '123456' }],
  ] as const)('blocks %s before calling feature code', async (channel, payload) => {
    await expect(invokeHandlers[channel](payload, { userId: 'u1' })).rejects.toMatchObject({ code: 'HUB_RELEASE_GATE_CLOSED' });
    expect(mocks.startLogin).not.toHaveBeenCalled();
    expect(mocks.getAccountMe).not.toHaveBeenCalled();
  });

  it('validates the delete_account payload before touching the feature layer', async () => {
    mocks.enabled = true;
    // 缺少重新认证方式 → 参数校验失败，不调用业务层。
    await expect(invokeHandlers['hub-account.delete_account']({ confirmation: 'DELETE_MY_ACCOUNT' }, { userId: 'u1' })).rejects.toThrow('invalid reauth_method');
    expect(mocks.deleteHubAccount).not.toHaveBeenCalled();

    // 确认短语不符 → 拒绝。
    await expect(
      invokeHandlers['hub-account.delete_account']({ confirmation: 'nope', reauth_method: 'password', password: 'p' }, { userId: 'u1' }),
    ).rejects.toThrow('invalid confirmation');
    expect(mocks.deleteHubAccount).not.toHaveBeenCalled();

    // 短信验证码方式缺 code → 拒绝。
    await expect(
      invokeHandlers['hub-account.delete_account']({ confirmation: 'DELETE_MY_ACCOUNT', reauth_method: 'sms_code' }, { userId: 'u1' }),
    ).rejects.toThrow('invalid code');
    expect(mocks.deleteHubAccount).not.toHaveBeenCalled();
  });

  it('forwards the reauth payload to the feature layer and broadcasts the state change', async () => {
    mocks.enabled = true;
    mocks.deleteHubAccount.mockResolvedValueOnce({
      account_id: 'cogseed_acc_1',
      status: 'pending_deletion',
      requested_at: 't',
      reversal_deadline_at: 'deadline',
      revoked_sessions: 1,
      revoked_devices: 1,
      revoked_consents: 0,
      message: 'ok',
    });
    const result = await invokeHandlers['hub-account.delete_account'](
      { confirmation: 'DELETE_MY_ACCOUNT', reauth_method: 'password', password: 'secret' },
      { userId: 'u1' },
    );
    expect(mocks.deleteHubAccount).toHaveBeenCalledWith('u1', {
      confirmation: 'DELETE_MY_ACCOUNT',
      reauth_method: 'password',
      password: 'secret',
    });
    expect(result.deletion.status).toBe('pending_deletion');
  });

  it('lets logout through even while the release Gate is closed (user right to sign out)', async () => {
    // hub-account.logout 故意不设 release gate：gate 关闭时拦截 logout 会把
    // 已登录用户困住（无法退出、也无法再登录）——本地清理是用户正当权利。
    mocks.logout.mockResolvedValueOnce(undefined);
    const result = await invokeHandlers['hub-account.logout']({}, { userId: 'u1' });
    expect(result).toEqual({ signed_out: true });
    expect(mocks.logout).toHaveBeenCalledWith('u1');
  });
});

describe('hub account snapshot', () => {
  const status = {
    signed_in: true,
    account_id: 'cogseed_acc_1',
    auth_provider: 'web',
    account_status: 'active',
    hub_reachable: true,
    access_expires_at: null,
    release_enabled: true,
  };
  const hubError = (code: string, message: string) => Object.assign(new Error(message), { code });
  const me = { account: { account_id: 'cogseed_acc_1', login_id: 'cogseed-1', phone: { masked: '138****8000' } } };
  const device = { device_id: 'dev_2', device_name: 'MacBook-Pro-2.local', last_seen_at: '2026-11-20T10:00:00Z' };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled = true;
    mocks.getHubStatus.mockResolvedValue({ ...status });
  });

  it('answers gate and signed-out states without touching feature calls', async () => {
    mocks.enabled = false;
    const closed = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(closed.session).toBe('gate');
    expect(closed.devices).toBeNull();
    expect(mocks.getAccountMe).not.toHaveBeenCalled();

    mocks.enabled = true;
    mocks.getHubStatus.mockResolvedValueOnce({ ...status, signed_in: false });
    const signedOut = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(signedOut.session).toBe('signed_out');
    expect(mocks.getAccountMe).not.toHaveBeenCalled();
    expect(mocks.listDevices).not.toHaveBeenCalled();
  });

  it('returns one active snapshot with identity, devices and consents', async () => {
    mocks.getAccountMe.mockResolvedValueOnce(me);
    mocks.listDevices.mockResolvedValueOnce([device]);
    mocks.listConsents.mockResolvedValueOnce([{ scope: 'cloud.sync', granted: true }]);
    const result = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(result.session).toBe('active');
    expect(result.me).toEqual(me);
    expect(result.devices).toEqual([device]);
    expect(result.consents).toEqual([{ scope: 'cloud.sync', granted: true }]);
    expect(result.errors).toEqual({});
  });

  // 会话被服务端吊销时，本地 status 仍然说 signed_in —— 页面必须能看出
  // 「这一段没读到」而不是「这一段是空的」，否则设备/授权永远是两个空盒子。
  it('reports a terminal refresh failure as an invalid session with per-section codes', async () => {
    mocks.getAccountMe.mockRejectedValueOnce(hubError('AUTH_REFRESH_TOKEN_REVOKED', 'refresh_token 已撤销，请重新登录'));
    mocks.listDevices.mockRejectedValueOnce(hubError('AUTH_REFRESH_TOKEN_REVOKED', 'refresh_token 已撤销，请重新登录'));
    mocks.listConsents.mockRejectedValueOnce(hubError('AUTH_REFRESH_TOKEN_REVOKED', 'refresh_token 已撤销，请重新登录'));
    const result = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(result.session).toBe('invalid');
    expect(result.status.signed_in).toBe(true);
    expect(result.devices).toBeNull();
    expect(result.consents).toBeNull();
    expect(result.errors.devices.code).toBe('AUTH_REFRESH_TOKEN_REVOKED');
    expect(Object.keys(result.errors).sort()).toEqual(['consents', 'devices', 'me']);
  });

  it('treats a missing local session as signed out and keeps transient failures section-scoped', async () => {
    mocks.getAccountMe.mockRejectedValueOnce(hubError('AUTH_REQUIRED', '未登录'));
    mocks.listDevices.mockResolvedValueOnce([]);
    mocks.listConsents.mockResolvedValueOnce([]);
    const missing = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(missing.session).toBe('signed_out');

    vi.clearAllMocks();
    mocks.getHubStatus.mockResolvedValue({ ...status });
    mocks.getAccountMe.mockResolvedValueOnce(me);
    mocks.listDevices.mockRejectedValueOnce(hubError('HUB_NETWORK_ERROR', 'socket hang up'));
    mocks.listConsents.mockResolvedValueOnce([]);
    const transient = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(transient.session).toBe('active');
    expect(transient.devices).toBeNull();
    expect(transient.errors).toEqual({ devices: { code: 'HUB_NETWORK_ERROR', message: 'socket hang up' } });
    expect(transient.consents).toEqual([]);
  });

  it('never forwards tokens through the snapshot payload', async () => {
    mocks.getAccountMe.mockResolvedValueOnce(me);
    mocks.listDevices.mockResolvedValueOnce([device]);
    mocks.listConsents.mockResolvedValueOnce([]);
    const result = await invokeHandlers['hub-account.snapshot']({}, { userId: 'u1' });
    expect(JSON.stringify(result)).not.toMatch(/access_token|refresh_token|Bearer\s+[A-Za-z0-9]/);
  });
});

describe('nickname IPC boundary', () => {
  beforeEach(() => {vi.clearAllMocks(); mocks.enabled = true;});
  it.each([null, {}, {display_name:'a',account_id:'spoof'}, {display_name:3}, {display_name:'\nName'}, {display_name:'x'.repeat(33)}])('rejects %j without feature writes', async body => {
    await expect(invokeHandlers['hub-account.update_profile'](body, {userId:'u1'})).rejects.toThrow();
    expect(mocks.updateProfile).not.toHaveBeenCalled();
  });
  it('returns a me-like DTO, passes only normalized profile and contextual user', async () => {
    const me = {account:{account_id:'self',community_profile:{display_name:'<>&'}}};
    mocks.updateProfile.mockResolvedValue(me);
    expect(await invokeHandlers['hub-account.update_profile']({display_name:' <>& '}, {userId:'u1'})).toEqual({me});
    expect(mocks.updateProfile).toHaveBeenCalledWith('u1', {display_name:'<>&'});
  });
});
