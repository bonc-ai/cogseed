/**
 * Hub account orchestration for the desktop app.
 *
 * Flow (mirrors the Hub API contract):
 *   1. `startLogin`   — GET /auth/login → authorize_url, remember state
 *   2. open browser   — user signs in on the official website; the deep link
 *                       `cogseed://account/callback?code=..&state=..` comes back
 *                       (delivered via `features/connectors/protocol.ts`)
 *   3. `completeLogin`— POST /auth/callback {code,state} → store session
 *                       (encrypted), bind local identity when new account
 *   4. thereafter     — silent refresh before expiry; 401 → refresh → retry
 *
 * Local semantics: signing out (or a failed Hub call) never touches the
 * local identity or its data — only the Hub session and binding metadata.
 */
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { shell } from 'electron';

import { getActiveUserId } from '../users';
import { createLogger } from '../../logger';
import { HubApiError, hubClient, type HubClient } from './client';
import { ensureServiceOriginsResolved } from '../service_origins';
import { saveHubSession, loadHubSession, clearHubSession, hubSessionGeneration, invalidateHubSessionGeneration } from './tokens';
import { resolveBuildIdentity } from '../../util/build-identity';
import { readHubAccountState, writeHubAccountState } from './state';
import { broadcastHubStateChanged } from './account-events';
import type { HubSession, HubBindResult } from './types';

const log = createLogger('hub_account:auth-flow');
const ACCOUNT_CALLBACK_SCHEME = 'cogseed';
const ACCOUNT_CALLBACK_PATH = '/account/callback';

export const ACCOUNT_CALLBACK_URL = `${ACCOUNT_CALLBACK_SCHEME}://account/callback`;

/** Long-lived OAuth state for an in-flight login — validated by the Hub service. */
let _pendingState: string | null = null;

export function _pendingLoginStateForTest(): string | null {
  return _pendingState;
}

function _deviceName(): string {
  return os.hostname() || 'Unknown';
}

function _deviceOs(): string {
  return `${os.platform()} ${os.release()}`;
}

function getOrCreateInstallationId(userId: string): string {
  const state = readHubAccountState(userId);
  if (state.installation_id) return state.installation_id;
  const installation_id = randomUUID();
  writeHubAccountState(userId, { installation_id });
  return installation_id;
}

function _isExpiringSoon(session: HubSession, withinMs: number): boolean {
  const exp = Date.parse(session.access_expires_at);
  if (Number.isNaN(exp)) return true; // unknown expiry → refresh proactively
  return exp - Date.now() <= withinMs;
}

// ── Login ────────────────────────────────────────────────────────────────

/**
 * Begin a Hub login: ask the Hub service for the provider authorize URL and
 * remember the returned state so the deep-link callback can be completed.
 * The caller (IPC layer) opens the browser.
 */
export async function startLogin(
  userId: string,
  client?: HubClient,
): Promise<{ authorize_url: string; state: string }> {
  // 🔴 登录前先确定 Hub 地址（生产优先 / 本地兜底）。默认参数会在函数体执行前
  //    求值，拿不到 await 的机会，所以改成可选参数、在体内解析。
  await ensureServiceOriginsResolved();
  const hub = client ?? hubClient();
  const { authorize_url, state } = await hub.login('web', ACCOUNT_CALLBACK_URL);
  _pendingState = state;
  writeHubAccountState(userId, { pending_login: { state, started_at: new Date().toISOString() } });
  return { authorize_url, state };
}

/**
 * 本机联调用的 mock 登录（dev-only）。
 *
 * Hub 的 `provider=mock` 只在 `NODE_ENV=development` 下签发，返回真实会话的
 * 一次性 code——它不是静态 Token，也不是绕过鉴权，而是「没有官网源码时也能
 * 走正常会话签发」的本机路径。用于本机双客户端冒烟，**不能**作为正常登录的
 * 验收证据。
 *
 * 双保险：显式环境开关 + 非 release 通道。任一不满足都直接拒绝，绝不静默降级。
 */
export function isMockLoginAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.COGSEED_HUB_MOCK_LOGIN || '').trim() !== '1') return false;
  const channel = resolveBuildIdentity().channel;
  return channel !== 'release';
}

export async function startMockLogin(
  userId: string,
  client: HubClient = hubClient(),
): Promise<{ account_id: string; is_new_account: boolean }> {
  if (!isMockLoginAllowed()) {
    throw new HubApiError('AUTH_MOCK_DISABLED', '本地 mock 登录未开启', 400);
  }
  const { state, mock_code: mockCode } = await client.login('mock', ACCOUNT_CALLBACK_URL);
  if (!mockCode) {
    throw new HubApiError('AUTH_MOCK_UNAVAILABLE', 'Hub 未返回 mock code', 400);
  }
  _pendingState = state;
  writeHubAccountState(userId, { pending_login: { state, started_at: new Date().toISOString() } });
  return completeLogin(userId, mockCode, state, client);
}

/** Open the system browser at the authorize URL (user-facing step). */
export async function openAuthorizeUrl(authorizeUrl: string): Promise<void> {
  try {
    await shell.openExternal(authorizeUrl);
  } catch (err) {
    log.warn('failed to open authorize url', { error: (err as Error).message });
    throw err;
  }
}

/** Expected state for the in-flight login — `null` when nothing is pending. */
export function currentLoginState(userId: string): string | null {
  const pending = readHubAccountState(userId).pending_login;
  return pending?.state ?? _pendingState;
}

// ── Deep-link callback ───────────────────────────────────────────────────

/**
 * Complete the OAuth flow from the `cogseed://account/callback` deep link.
 * `state` is verified by the Hub service; we still drop callbacks that carry
 * no matching pending login to avoid surprising logins.
 */
export async function completeLogin(
  userId: string,
  code: string,
  state: string,
  client: HubClient = hubClient(),
): Promise<{ account_id: string; is_new_account: boolean }> {
  const expected = currentLoginState(userId);
  if (!expected) {
    throw new HubApiError('AUTH_NO_PENDING_LOGIN', '没有进行中的登录，请重新发起登录', 400);
  }
  if (expected !== state) {
    throw new HubApiError('AUTH_INVALID_STATE', 'OAuth state 不匹配，请重新登录', 400);
  }

  const generation = hubSessionGeneration(userId);
  const result = await client.callback(code, state, {
    installation_id: getOrCreateInstallationId(userId),
    device_name: _deviceName(),
    device_os: _deviceOs(),
  });
  if (generation !== hubSessionGeneration(userId) || currentLoginState(userId) !== state) {
    throw new HubApiError('AUTH_REQUIRED', 'Login lifecycle changed', 401);
  }
  _persistSession(userId, result.session);
  writeHubAccountState(userId, {
    account_id: result.account.account_id,
    auth_provider: result.account.auth_provider,
    account_status: result.account.status,
    pending_login: undefined,
  });
  // The session is persisted from here on, so the login has succeeded — clear
  // the pending state before the optional bind. Letting a bind failure throw
  // past this point would report a failed login while the user is in fact
  // signed in, and would leave the consumed state pending.
  _pendingState = null;
  const loginIsCurrent = sessionFence(userId);

  let bind: HubBindResult | null = null;
  if (result.is_new_account) {
    try {
      bind = await bindLocalIdentity(userId, result.session.access_token, client);
    } catch (err) {
      // Binding is device metadata, not an auth step; it is retried on the next
      // authenticated call. Surfacing it as a login failure would be wrong.
      log.warn('hub local identity bind failed after login', { error: (err as Error).message });
    }
  }
  loginIsCurrent();
  log.info('hub login completed', { accountId: mask(result.account.account_id), isNew: result.is_new_account, bound: !!bind });
  return { account_id: result.account.account_id, is_new_account: result.is_new_account };
}

function mask(value: string): string {
  return value.length <= 8 ? '****' : `${value.slice(0, 6)}****${value.slice(-4)}`;
}

// ── Bind local identity ──────────────────────────────────────────────────

export async function bindLocalIdentity(
  userId: string,
  accessToken: string,
  client: HubClient = hubClient(),
): Promise<HubBindResult> {
  const isCurrent = sessionFence(userId);
  const result = await client.bind(accessToken, {
    local_identity_id: getActiveUserId(),
    installation_id: getOrCreateInstallationId(userId),
    device_name: _deviceName(),
    device_os: _deviceOs(),
  });
  isCurrent();
  writeHubAccountState(userId, {
    device_id: result.device.device_id,
    device_name: result.device.device_name,
    bound: true,
    bound_at: result.bound_at,
  });
  log.info('hub local identity bound', { deviceId: mask(result.device.device_id) });
  return result;
}

// ── Session refresh + authorized calls ───────────────────────────────────

/**
 * Refresh failures the server will not recover from on its own.
 *
 * Only codes that explicitly name the refresh token count as terminal. Anything
 * else (network failure, 5xx, unknown code) stays retryable, because a transient
 * blip must not lock the user out of silent refresh for the rest of the process.
 */
const TERMINAL_HUB_AUTH_CODES = new Set([
  'AUTH_REFRESH_TOKEN_REVOKED',
  'AUTH_REFRESH_TOKEN_EXPIRED',
  'AUTH_INVALID_TOKEN',
]);

/**
 * Does this Hub error code mean the stored refresh token is dead?
 *
 * Also used by the IPC layer, which folds the resulting log burst into one line.
 */
export function isTerminalHubAuthCode(code: string): boolean {
  return TERMINAL_HUB_AUTH_CODES.has(code);
}

/** In-flight refresh per user — concurrent callers share a single request. */
const _refreshInFlight = new Map<string, { generation: number; task: Promise<HubSession> }>();
/** Terminal auth failure per user — suppresses further silent refreshes. */
const _refreshTerminal = new Map<string, { generation: number; error: HubApiError }>();

export function hubSessionRefreshIsTerminal(userId: string): boolean {
  return _refreshTerminal.get(userId)?.generation === hubSessionGeneration(userId);
}

function sessionFence(userId: string): () => void {
  const generation = hubSessionGeneration(userId);
  const sessionId = loadHubSession(userId)?.session_id;
  return () => {
    if (!sessionId || generation !== hubSessionGeneration(userId)
      || loadHubSession(userId)?.session_id !== sessionId) {
      throw new HubApiError('AUTH_REQUIRED', 'Session lifecycle changed', 401);
    }
  };
}

/**
 * Drop cached refresh coordination for one user. Called whenever the stored
 * session changes, because the marker describes a specific credential pair.
 */
function _resetRefreshCoordination(userId: string): void {
  _refreshInFlight.delete(userId);
  _refreshTerminal.delete(userId);
}

/** Test-only: module state would otherwise leak across test cases. */
export function _resetHubAuthStateForTest(): void {
  _refreshInFlight.clear();
  _refreshTerminal.clear();
}

/** Persist a session and re-arm silent refresh (sign-in, or a rotation). */
function _persistSession(userId: string, session: HubSession): void {
  invalidateHubSessionGeneration(userId);
  saveHubSession(userId, session);
  _resetRefreshCoordination(userId);
}

/** Drop the session and any terminal marker (sign-out, account deletion). */
function _discardSession(userId: string): void {
  clearHubSession(userId);
  _resetRefreshCoordination(userId);
}

/**
 * Refresh the Hub session now; throws `HubApiError` when the refresh token is gone/revoked.
 *
 * Concurrent callers share one request, and a terminal failure is remembered so
 * the burst of parallel calls the settings page fires collapses into a single
 * round trip instead of one doomed request each.
 */
export async function refreshSession(userId: string, client: HubClient = hubClient()): Promise<HubSession> {
  const generation = hubSessionGeneration(userId);
  const terminal = _refreshTerminal.get(userId);
  if (terminal?.generation === generation) throw new HubApiError(terminal.error.code, terminal.error.message, terminal.error.status, terminal.error.details);

  const inFlight = _refreshInFlight.get(userId);
  if (inFlight?.generation === generation) return inFlight.task;
  const isCurrent = sessionFence(userId);

  const task = (async (): Promise<HubSession> => {
    const session = loadHubSession(userId);
    if (!session) throw new HubApiError('AUTH_REQUIRED', '未登录', 401);

    let refreshed;
    try {
      refreshed = await client.refresh(session.refresh_token);
    } catch (err) {
      isCurrent();
      if (err instanceof HubApiError && isTerminalHubAuthCode(err.code)) {
        _refreshTerminal.set(userId, { generation, error: err });
        broadcastHubStateChanged({ reason: 'session_expired' });
        log.warn('hub session can no longer be refreshed; re-login required', {
          code: err.code,
          status: err.status,
        });
      }
      throw err;
    }

    isCurrent();
    const next: HubSession = {
      session_id: session.session_id, // server keeps the same session family across rotation
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      access_expires_at: refreshed.access_expires_at,
      refresh_expires_at: refreshed.refresh_expires_at,
    };
    // Persist directly: clearing coordination here would drop the shared
    // in-flight promise that concurrent callers are still awaiting.
    saveHubSession(userId, next);
    return next;
  })();

  _refreshInFlight.set(userId, { generation, task });
  try {
    return await task;
  } finally {
    if (_refreshInFlight.get(userId)?.task === task) _refreshInFlight.delete(userId);
  }
}

/** Ensure a non-expired session exists (silent refresh when needed). */
export async function ensureFreshSession(userId: string, client: HubClient = hubClient()): Promise<HubSession> {
  const session = loadHubSession(userId);
  if (!session) throw new HubApiError('AUTH_REQUIRED', '未登录', 401);
  if (_isExpiringSoon(session, 5 * 60 * 1000)) return refreshSession(userId, client);
  return session;
}

/**
 * Run an authenticated Hub call with one automatic retry on `AUTH_INVALID_TOKEN`
 * (access token expired between our freshness check and the request).
 */
async function withAuthRetry<T>(
  userId: string,
  fn: (accessToken: string, client: HubClient) => Promise<T>,
  client: HubClient = hubClient(),
): Promise<T> {
  const isCurrent = sessionFence(userId);
  const session = await ensureFreshSession(userId, client);
  isCurrent();
  try {
    const result = await fn(session.access_token, client);
    isCurrent();
    return result;
  } catch (err) {
    isCurrent();
    if (err instanceof HubApiError && err.code === 'AUTH_INVALID_TOKEN') {
      const fresh = await refreshSession(userId, client);
      isCurrent();
      const result = await fn(fresh.access_token, client);
      isCurrent();
      return result;
    }
    throw err;
  }
}

// ── Account-facing operations ────────────────────────────────────────────

export async function getAccountMe(userId: string): Promise<import('./types').HubAccountMe> {
  return withAuthRetry(userId, (token, client) => client.me(token));
}

/** T6: withAuthRetry checks the originating session generation after every
 * await, including late PATCH completion, before IPC can publish success. */
export async function updateProfile(
  userId: string, body: import('./types').HubUpdateProfileRequest,
): Promise<import('./types').HubAccountMe> {
  return withAuthRetry(userId, (token, client) => client.updateProfile(token, body));
}

export async function listDevices(userId: string): Promise<import('./types').HubDevice[]> {
  const { data } = await withAuthRetry(userId, (token, client) => client.listDevices(token));
  return data;
}

export async function revokeDevice(userId: string, deviceId: string): Promise<{ revoked_sessions: number }> {
  return withAuthRetry(userId, (token, client) => client.revokeDevice(token, deviceId));
}

/** Use the same session fence and bounded token-refresh retry for a cross-service Hub request. */
export function withAuthenticatedHubRequest<T>(
  userId: string,
  run: (accessToken: string) => Promise<T>,
): Promise<T> {
  return withAuthRetry(userId, run);
}

export async function listConsents(userId: string): Promise<import('./types').HubConsent[]> {
  return withAuthRetry(userId, (token, client) => client.listConsents(token));
}

export async function setConsent(userId: string, scope: string): Promise<import('./types').HubConsent> {
  return withAuthRetry(userId, (token, client) => client.setConsent(token, scope));
}

export async function revokeConsent(userId: string, scope: string): Promise<import('./types').HubConsent> {
  return withAuthRetry(userId, (token, client) => client.revokeConsent(token, scope));
}

/**
 * 注销账号（P3394 DEL-02/03/04）：
 *  1. 服务端重新认证 + 二次确认，成功后立即撤销全部 Session/设备访问；
 *  2. 本地按 DEL-03 清除 Hub 登录态与账号资料展示，呈现与普通退出登录相同的
 *     未登录状态（保留 installation_id，日后重新登录可复用设备行）。
 * 本机 CogSeed 数据不删除、不上传、不改变（云端注销与本机数据是独立决定）。
 */
export async function deleteHubAccount(
  userId: string,
  payload: import('./types').HubDeleteAccountRequest,
): Promise<import('./types').HubDeletionResult> {
  const result = await withAuthRetry(userId, (token, client) => client.deleteAccount(token, payload));
  _discardSession(userId);
  writeHubAccountState(userId, {
    bound: false,
    account_id: undefined,
    auth_provider: undefined,
    device_id: undefined,
    device_name: undefined,
    account_status: undefined,
    bound_at: undefined,
    pending_login: undefined,
  });
  log.info('hub account deletion requested; local hub session cleared', { accountId: mask(result.account_id) });
  return result;
}

/** 注销前影响矩阵（DEL-01）。 */
export async function getDeletionImpact(userId: string): Promise<import('./types').HubDeletionImpact> {
  return withAuthRetry(userId, (token, client) => client.deletionImpact(token));
}

/** 向账号绑定手机号发送注销重新认证验证码（DEL-02）。 */
export async function sendDeletionCode(userId: string): Promise<import('./types').HubDeletionSendCodeResult> {
  return withAuthRetry(userId, (token, client) => client.sendDeletionCode(token));
}

// ── Logout / sign-out ────────────────────────────────────────────────────

/**
 * Sign out of the Hub account: revoke the session server-side (best-effort),
 * clear encrypted credentials and binding metadata. The local identity and
 * its data are intentionally preserved.
 */
export async function logout(userId: string, client: HubClient = hubClient()): Promise<void> {
  const session = loadHubSession(userId);
  _discardSession(userId);
  _pendingState = null;
  writeHubAccountState(userId, {
    bound: false,
    account_id: undefined,
    auth_provider: undefined,
    device_id: undefined,
    device_name: undefined,
    account_status: undefined,
    bound_at: undefined,
    pending_login: undefined,
  });
  if (session) {
    try {
      await client.logout(session.access_token);
    } catch (err) {
      log.warn('hub logout request failed; local session already cleared', { error: (err as Error).message });
    }
  }
  log.info('hub account signed out locally');
}

// ── Status for the renderer ──────────────────────────────────────────────

export interface HubStatusView {
  signed_in: boolean;
  account_id: string | null;
  auth_provider: string | null;
  account_status: string | null;
  hub_reachable: boolean;
  access_expires_at: string | null;
}

/** Renderer-safe status snapshot (no tokens).
 *  P3394 ACCOUNT-03 / DEVICE-05：不下发 LocalIdentity 绑定状态（bound）与设备内部标识
 *  （device_id）——渲染端不应展示这些内部技术状态；主进程状态文件仍保留，供内部逻辑使用。 */
export async function getHubStatus(userId: string): Promise<HubStatusView> {
  const state = readHubAccountState(userId);
  const session = loadHubSession(userId);
  const reachable = await hubClient().healthz().catch(() => false);
  return {
    signed_in: !!session && !!state.account_id,
    account_id: state.account_id ?? null,
    auth_provider: state.auth_provider ?? null,
    account_status: state.account_status ?? null,
    hub_reachable: reachable,
    access_expires_at: session?.access_expires_at ?? null,
  };
}
