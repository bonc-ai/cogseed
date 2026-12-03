/**
 * IPC handlers for the Hub account feature. Renderer reaches these via
 * `window.cogseed.invoke('hub-account.*', payload)`.
 *
 *   hub-account.status         → { status }              (renderer-safe snapshot, no tokens)
 *   hub-account.snapshot       → { status, session, me, devices, consents, errors }
 *                                (one account-page read; per-section failures stay
 *                                 distinguishable from a genuinely empty list)
 *   hub-account.start_login    → { started, authorize_url }
 *   hub-account.logout         → { signed_out }
 *   hub-account.me             → { me }
 *   hub-account.update_profile → { me } (strict self-profile, no credentials)
 *   hub-account.devices        → { devices }
 *   hub-account.revoke_device  → { revoked_sessions }
 *   hub-account.consents       → { consents }
 *   hub-account.set_consent    → { consent }
 *   hub-account.revoke_consent → { consent }
 *   hub-account.deletion_impact      → { impact }
 *   hub-account.deletion_send_code   → { sent }
 *   hub-account.delete_account       → { deletion }
 *
 * Errors surface as `HubApiError` with the Hub service error `code`
 * (e.g. `AUTH_REQUIRED`, `BINDING_ALREADY_EXISTS`); the IPC envelope
 * forwards `code` + message to the renderer.
 */
import * as hubAccount from '../features/hub_account';
import { HubApiError, isTerminalHubAuthCode } from '../features/hub_account';
import { assertHubAccountReleaseEnabled, isHubAccountReleaseEnabled } from '../features/hub_account/gate';
import { broadcastHubStateChanged } from '../features/hub_account/account-events';
import { createLogger } from '../logger';

const log = createLogger('ipc.hub-account');

function assertString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`invalid ${name}`);
  return value.trim();
}

function requireReleaseGate(): void {
  assertHubAccountReleaseEnabled();
}

/** Renderer-safe call failure: the Hub error code plus its message, never tokens. */
interface HubCallError {
  code: string;
  message: string;
}

function toHubCallError(error: unknown): HubCallError {
  const record = error && typeof error === 'object' ? (error as { code?: unknown }) : null;
  const code = typeof record?.code === 'string' && record.code ? record.code : 'HUB_UNKNOWN_ERROR';
  return { code, message: error instanceof Error ? error.message : String(error || '') };
}

function settledValue<T>(result: PromiseSettledResult<T>): T | null {
  return result.status === 'fulfilled' ? result.value : null;
}

function firstSettledError(result: PromiseSettledResult<unknown>): HubCallError | null {
  return result.status === 'rejected' ? toHubCallError(result.reason) : null;
}

export const invokeHandlers = {
  'hub-account.status': async (_payload: unknown, ctx: { userId: string }) => ({
    // release_enabled 由本地发布 Gate 判定（渲染端据此决定展示登录卡还是关闭提示）；
    // 不随服务端状态走，保证 Gate 关闭时 UI 立即正确。
    status: {
      ...(await hubAccount.getHubStatus(ctx.userId)),
      release_enabled: isHubAccountReleaseEnabled(),
    },
  }),

  // 账号页的一次性快照：状态 + 身份 + 设备 + 授权 + 每段的失败原因。
  //
  // 拆成四次调用时渲染端拿不到「这一段是空还是读失败」，只能把失败画成空列表；
  // 刷新令牌被服务端吊销后，页面仍显示「已登录」，设备/授权却永远是空的，
  // 用户既看不出原因也没有恢复入口。这里把四段合成一次读取，并显式区分
  // active / invalid（本地有会话、服务端不认）/ signed_out / gate。
  'hub-account.snapshot': async (_payload: unknown, ctx: { userId: string }) => {
    const status = {
      ...(await hubAccount.getHubStatus(ctx.userId)),
      release_enabled: isHubAccountReleaseEnabled(),
    };
    if (!status.release_enabled) {
      return { status, session: 'gate', me: null, devices: null, consents: null, errors: {} };
    }
    if (!status.signed_in) {
      return { status, session: 'signed_out', me: null, devices: null, consents: null, errors: {} };
    }

    const [meResult, devicesResult, consentsResult] = await Promise.allSettled([
      hubAccount.getAccountMe(ctx.userId),
      hubAccount.listDevices(ctx.userId),
      hubAccount.listConsents(ctx.userId),
    ]);

    const errors: Record<string, HubCallError> = {};
    const meError = firstSettledError(meResult);
    if (meError) errors.me = meError;
    const devicesError = firstSettledError(devicesResult);
    if (devicesError) errors.devices = devicesError;
    const consentsError = firstSettledError(consentsResult);
    if (consentsError) errors.consents = consentsError;

    const codes = Object.values(errors).map((entry) => entry.code);
    // 终端刷新令牌错误：本地还留着会话，服务端已经不认了 → 只能重新登录。
    // AUTH_REQUIRED：本地会话也没了 → 按未登录处理，让页面回到登录卡。
    const session = codes.some((code) => isTerminalHubAuthCode(code))
      ? 'invalid'
      : codes.includes('AUTH_REQUIRED')
        ? 'signed_out'
        : 'active';

    return {
      status,
      session,
      me: settledValue(meResult),
      devices: settledValue(devicesResult),
      consents: settledValue(consentsResult),
      errors,
    };
  },

  'hub-account.start_login': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    const { authorize_url } = await hubAccount.startLogin(ctx.userId);
    await hubAccount.openAuthorizeUrl(authorize_url);
    return { started: true };
  },

  'hub-account.logout': async (_payload: unknown, ctx: { userId: string }) => {
    // 不设 release gate：退出登录 = 清理本地会话，是用户的正当权利。
    // gate 关闭时若拦截 logout，已登录用户会被困住（无法退出、也无法再登录）。
    // 服务端通知仍是尽力而为（auth-flow.logout 网络失败也照常清本地）。
    try {
      const { endAllSessions } = await import('../features/contribution/session');
      await endAllSessions(ctx.userId);
    } catch {
      // Logout remains authoritative; orphaned contribution staging is removed
      // before the next contribution starts.
    }
    await hubAccount.logout(ctx.userId);
    // T2.3：会话已清，撤销由旧身份派生的内存状态（账号缓存、在线心跳、
    // 排队中的接待提示），避免退出后还有路径用旧身份继续动作。
    try {
      const { onSignedOut } = await import('../features/hub_account/session-lifecycle');
      await onSignedOut(ctx.userId);
    } catch (error) {
      log.warn('hub identity teardown failed after sign-out', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // 状态已落盘；广播让所有 renderer 表面（左下角账号区 / 设置-账号页）
    // 立即刷新，避免两处显示不一致。
    broadcastHubStateChanged({ reason: 'signed_out' });
    return { signed_out: true };
  },

  'hub-account.me': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    return { me: await hubAccount.getAccountMe(ctx.userId) };
  },

  'hub-account.update_profile': async (payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).length !== 1 || !Object.prototype.hasOwnProperty.call(payload, 'display_name')) {
      throw new Error('invalid profile');
    }
    const raw = (payload as { display_name?: unknown }).display_name;
    if (typeof raw !== 'string' || /\p{Cc}/u.test(raw)) throw new Error('invalid display_name');
    const display_name = raw.trim();
    if (!display_name || display_name.length > 32) throw new Error('invalid display_name');
    const me = await hubAccount.updateProfile(ctx.userId, { display_name });
    broadcastHubStateChanged({ reason: 'profile_updated' });
    return { me };
  },

  'hub-account.devices': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    return { devices: await hubAccount.listDevices(ctx.userId) };
  },

  'hub-account.revoke_device': async (payload: { device_id?: unknown }, ctx: { userId: string }) => {
    requireReleaseGate();
    const deviceId = assertString(payload?.device_id, 'device_id');
    const result = await hubAccount.revokeDevice(ctx.userId, deviceId);
    return { revoked_sessions: result.revoked_sessions };
  },

  'hub-account.consents': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    return { consents: await hubAccount.listConsents(ctx.userId) };
  },

  'hub-account.set_consent': async (payload: { scope?: unknown }, ctx: { userId: string }) => {
    requireReleaseGate();
    const scope = assertString(payload?.scope, 'scope');
    return { consent: await hubAccount.setConsent(ctx.userId, scope) };
  },

  'hub-account.revoke_consent': async (payload: { scope?: unknown }, ctx: { userId: string }) => {
    requireReleaseGate();
    const scope = assertString(payload?.scope, 'scope');
    return { consent: await hubAccount.revokeConsent(ctx.userId, scope) };
  },

  'hub-account.deletion_impact': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    return { impact: await hubAccount.getDeletionImpact(ctx.userId) };
  },

  'hub-account.deletion_send_code': async (_payload: unknown, ctx: { userId: string }) => {
    requireReleaseGate();
    return { sent: await hubAccount.sendDeletionCode(ctx.userId) };
  },

  'hub-account.delete_account': async (
    payload: { confirmation?: unknown; reauth_method?: unknown; code?: unknown; password?: unknown },
    ctx: { userId: string },
  ) => {
    requireReleaseGate();
    const confirmation = assertString(payload?.confirmation, 'confirmation');
    if (confirmation !== 'DELETE_MY_ACCOUNT') throw new Error('invalid confirmation');
    const method = payload?.reauth_method;
    if (method !== 'sms_code' && method !== 'password') throw new Error('invalid reauth_method');
    const body: import('../features/hub_account/types').HubDeleteAccountRequest = {
      confirmation: 'DELETE_MY_ACCOUNT',
      reauth_method: method,
    };
    if (method === 'sms_code') {
      body.code = assertString(payload?.code, 'code');
    } else {
      body.password = assertString(payload?.password, 'password');
    }
    const result = await hubAccount.deleteHubAccount(ctx.userId, body);
    broadcastHubStateChanged({ reason: 'account_deleted' });
    return { deletion: result };
  },
};

export { HubApiError };
