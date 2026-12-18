/**
 * Shared Feishu OAuth for knowledge-base discovery and sharing. Interactive
 * authorization uses a short-lived callback server on the registered port.
 * The legacy personal context panel and sync scheduler stay in management.ts.
 */
import { shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { nowIso, readJson, writeJson } from '../../storage';
import { userLocalConfigDir } from '../../paths';
import * as messagingRegistry from '../messaging/registry';
import { OAuthManager, OAuthConnectionStatus } from './oauth-manager';
import { buildFeishuAuthorizeUrl, createFeishuTokenEndpoint, FEISHU_SHARE_SCOPES } from './feishu/oauth';
import { startOAuthCallbackServer, type OAuthCallbackServerHandle } from './callback-server';
const log = createLogger('personal-context:manager');

const PROVIDER_ID = 'feishu';
/** 仅 exchangeCode 会用到真实 redirectUri；其余端点调用以占位即可 */
const PLACEHOLDER_REDIRECT = 'http://127.0.0.1/oauth/feishu/callback';

/**
 * OAuth 回调固定端口（实测验证点：飞书要求 redirect_uri 与开发者后台配置
 * 精确一致，动态端口报 20029）。修改端口必须同步更新开发者后台的
 * 重定向 URL 配置：http://127.0.0.1:36415/oauth/feishu/callback
 */
export const FEISHU_OAUTH_CALLBACK_PORT = 36415;
export const FEISHU_OAUTH_CALLBACK_URL = `http://127.0.0.1:${FEISHU_OAUTH_CALLBACK_PORT}/oauth/feishu/callback`;

interface AuthorizeFlow {
  providerId: string;
  handle: OAuthCallbackServerHandle;
}

const flows = new Map<string, AuthorizeFlow>();

function flowKey(uid: string, providerId: string): string {
  return `${uid}:${providerId}`;
}

export interface BeginAuthorizeResult {
  redirectUri: string;
  status: OAuthConnectionStatus & { authorizing?: boolean };
}

export interface FeishuAppCredentials {
  appId: string;
  appSecret: string;
}

/**
 * 独立业务面（例如知识库发现）使用自己的 providerId 与最小 scope 发起授权。
 * 凭据仍只留在 main 进程，渲染层不会获得 access token 或 app secret。
 */
export async function beginAuthorizeWithCredentials(
  uid: string,
  opts: { providerId: string; app: FeishuAppCredentials; scopes: readonly string[]; onConnected?: () => void },
): Promise<BeginAuthorizeResult> {
  const providerId = opts.providerId;
  const appId = opts.app.appId.trim();
  const appSecret = opts.app.appSecret.trim();
  const scopes = [...opts.scopes];
  if (!providerId || !appId || !appSecret || scopes.length === 0) throw new Error('飞书授权配置不完整');
  const existing = flows.get(flowKey(uid, providerId));
  if (existing) {
    await existing.handle.close().catch(() => undefined);
    flows.delete(flowKey(uid, providerId));
  }
  let handle: OAuthCallbackServerHandle;
  try {
    handle = await startOAuthCallbackServer({ port: FEISHU_OAUTH_CALLBACK_PORT });
  } catch (error) {
    throw new Error(`回调端口 ${FEISHU_OAUTH_CALLBACK_PORT} 启动失败：${(error as Error).message}`);
  }
  const endpoint = createFeishuTokenEndpoint({ app: { appId, appSecret, redirectUri: PLACEHOLDER_REDIRECT } });
  const oauth = new OAuthManager(endpoint);
  try {
    const request = await oauth.beginAuthorize(uid, providerId, scopes, (state) =>
      buildFeishuAuthorizeUrl({ appId, appSecret, redirectUri: handle.redirectUri }, state, scopes));
    flows.set(flowKey(uid, providerId), { providerId, handle });
    void shell.openExternal(request.authUrl).catch((error) => log.warn('open external feishu authorize url failed', { providerId, error: (error as Error).message }));
    void handle.wait()
      .then(async ({ code, state }) => {
        const result = await oauth.completeAuthorize(uid, providerId, code, state, handle.redirectUri);
        if (result.kind === 'connected') opts.onConnected?.();
      })
      .catch(async (error) => {
        log.warn('external feishu oauth callback not completed', { providerId, error: (error as Error).message });
        await oauth.cancelAuthorize(uid, providerId).catch(() => undefined);
      })
      .finally(() => flows.delete(flowKey(uid, providerId)));
    return { redirectUri: handle.redirectUri, status: await oauth.getStatus(uid, providerId) };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function getAuthorizeStatusWithCredentials(uid: string, providerId: string, app: FeishuAppCredentials): Promise<OAuthConnectionStatus & { authorizing?: boolean }> {
  const oauth = createManager(app.appId, app.appSecret);
  const status = await oauth.getStatus(uid, providerId);
  return flows.has(flowKey(uid, providerId)) ? { ...status, authorizing: true } : status;
}

export async function getAuthorizedCredentialWithCredentials(
  uid: string,
  providerId: string,
  app: FeishuAppCredentials,
  options: { rejectedAccessToken?: string } = {},
) {
  const oauth = createManager(app.appId, app.appSecret);
  return oauth.getUsableCredential(uid, providerId, options);
}

export async function revokeWithCredentials(
  uid: string,
  providerId: string,
  app: FeishuAppCredentials,
): Promise<OAuthConnectionStatus> {
  await closeAuthorizeFlow(uid, providerId);
  return createManager(app.appId, app.appSecret).revoke(uid, providerId);
}

export async function closeAuthorizeFlow(uid: string, providerId: string): Promise<void> {
  const activeFlow = flows.get(flowKey(uid, providerId));
  if (activeFlow) {
    await activeFlow.handle.close().catch(() => undefined);
    flows.delete(flowKey(uid, providerId));
  }
}

export function createManager(appId: string, appSecret: string): OAuthManager {
  return new OAuthManager(createFeishuTokenEndpoint({
    app: { appId, appSecret, redirectUri: PLACEHOLDER_REDIRECT },
  }));
}

/**
 * 从候选飞书实例中挑一个用于 OAuth 授权。
 * 优先级：feishu（中国版）品牌 > 已连接实例 > 第一个已配置实例。
 * 授权页域名固定 open.feishu.cn（MVP 只做中国版飞书），Lark 实例的
 * appId 在飞书域无法授权，必须优先 brand=feishu，避免用户同时配了
 * 飞书 + Lark 应用时自动选到 Lark。
 */
export function pickFeishuInstance(candidates: Array<{ id: string; feishuTenantBrand?: string; status: { kind: string } }>): string | undefined {
  return (
    candidates.find((item) => item.feishuTenantBrand === 'feishu')?.id
    ?? candidates.find((item) => item.status.kind === 'connected')?.id
    ?? candidates[0]?.id
  );
}

/**
 * 从 messaging 配置中解析飞书应用凭据。优先显式 instanceId；
 * 未指定时用 pickFeishuInstance 选择（飞书品牌优先，其次 connected，再任意）。
 */
export async function resolveFeishuApp(uid: string, instanceId?: string): Promise<{ appId: string; appSecret: string }> {
  const instances = await messagingRegistry.listInstances(uid);
  const candidates = instances.filter((item) => item.platform === 'feishu_lark');
  const chosenId = instanceId ?? pickFeishuInstance(candidates);
  if (!chosenId) {
    throw new Error('未配置飞书机器人：请先在「设置 → 消息平台」完成飞书绑定');
  }
  const loaded = await messagingRegistry.getInstanceWithSecret(uid, chosenId);
  if (!loaded) {
    throw new Error('飞书机器人凭据不可用，请重新绑定');
  }
  return { appId: loaded.secret.appId, appSecret: loaded.secret.appSecret };
}

/**
 * 分享场景授权：凭据源用分享专用应用配置
 * （feishu-share-app.json，可独立于消息机器人配置），scope 固定为写权限集合。
 * 未配置分享应用时抛错（渲染层应先用 kb.share.appConfig.set 保存凭据）。
 */
export async function beginShareAuthorize(uid: string): Promise<BeginAuthorizeResult> {
  const existing = flows.get(flowKey(uid, PROVIDER_ID));
  if (existing) {
    await existing.handle.close().catch(() => undefined);
    flows.delete(flowKey(uid, PROVIDER_ID));
  }
  const { appId, appSecret } = await resolveShareApp(uid); // 分享专用配置优先
  let handle: OAuthCallbackServerHandle;
  try {
    handle = await startOAuthCallbackServer({ port: FEISHU_OAUTH_CALLBACK_PORT });
  } catch (error) {
    throw new Error(
      `回调端口 ${FEISHU_OAUTH_CALLBACK_PORT} 启动失败：${(error as Error).message}。` +
      `请关闭占用该端口的程序后重试（飞书要求回调地址固定，无法自动换端口）。`,
    );
  }
  const endpoint = createFeishuTokenEndpoint({ app: { appId, appSecret, redirectUri: PLACEHOLDER_REDIRECT } });
  const oauth = new OAuthManager(endpoint);
  const scopes = [...FEISHU_SHARE_SCOPES];
  try {
    const request = await oauth.beginAuthorize(uid, PROVIDER_ID, scopes, (state) =>
      buildFeishuAuthorizeUrl({ appId, appSecret, redirectUri: handle.redirectUri }, state, scopes));
    flows.set(flowKey(uid, PROVIDER_ID), { providerId: PROVIDER_ID, handle });
    void shell.openExternal(request.authUrl).catch((error) => {
      log.warn('open feishu share authorize url failed', { error: (error as Error).message });
    });
    void handle.wait()
      .then(async ({ code, state }) => {
        const result = await oauth.completeAuthorize(uid, PROVIDER_ID, code, state, handle.redirectUri);
        log.info('feishu share oauth completed', { status: result.kind });
        if (result.kind === 'connected') {
          void (async () => {
            try {
              const credential = await oauth.getCredential(uid, PROVIDER_ID);
              if (!credential) return;
              const health = await endpoint.healthCheck(credential.accessToken);
              if (health.ok && health.identity?.name) {
                await oauth.setIdentityLabel(uid, PROVIDER_ID, health.identity.name).catch((error) => {
                  log.warn('oauth identity label write failed', { uid, error: (error as Error).message });
                });
              }
            } catch (error) {
              log.warn('feishu share identity resolution failed', { uid, error: (error as Error).message });
            }
          })();
        }
      })
      .catch(async (error) => {
        log.warn('feishu share oauth callback not completed', { error: (error as Error).message });
        await oauth.cancelAuthorize(uid, PROVIDER_ID).catch(() => undefined);
      })
      .finally(() => {
        flows.delete(flowKey(uid, PROVIDER_ID));
      });
    return { redirectUri: handle.redirectUri, status: await oauth.getStatus(uid, PROVIDER_ID) };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** 当前连接状态；授权窗口进行中时附 authorizing 标记 */
export async function getStatus(uid: string, providerId: string): Promise<OAuthConnectionStatus & { authorizing?: boolean; redirectUri?: string }> {
  const { appId, appSecret } = await resolveFeishuApp(uid);
  const oauth = createManager(appId, appSecret);
  const status = await oauth.getStatus(uid, providerId);
  const active = flows.has(flowKey(uid, providerId));
  const withAuthorizing = active ? { ...status, authorizing: true } : status;
  // 回调地址固定（飞书要求与开发者后台配置精确一致），供 UI 引导用户配置。
  return { ...withAuthorizing, redirectUri: FEISHU_OAUTH_CALLBACK_URL };
}

// ── 分享场景凭据（方案 A/B：feishu-share 复用）───────────────────────────
export interface FeishuShareCredential {
  accessToken: string;
  scopes: string[];
  tenantKey: string;
  unionId: string;
  tenantDomain?: string;
}

/** 分享专用飞书应用配置（独立于消息机器人，存 <uid>/local/config/…） */
export interface FeishuShareAppConfig {
  appId: string;
  appSecret: string;
}

const SHARE_APP_CONFIG_FILE = 'feishu-share-app.json';

function shareAppConfigFile(uid: string): string {
  return path.join(userLocalConfigDir(uid), 'personal-context', SHARE_APP_CONFIG_FILE);
}

/** 读取分享专用应用配置；未配置返回 null */
export async function getFeishuShareAppConfig(uid: string): Promise<FeishuShareAppConfig | null> {
  try {
    const raw = await readJson<{ appId?: unknown; appSecret?: unknown }>(shareAppConfigFile(uid));
    if (typeof raw.appId === 'string' && raw.appId.trim() && typeof raw.appSecret === 'string' && raw.appSecret.trim()) {
      return { appId: raw.appId.trim(), appSecret: raw.appSecret.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

/** 保存分享专用应用配置（空值 = 清除） */
export async function setFeishuShareAppConfig(uid: string, config: FeishuShareAppConfig | null): Promise<void> {
  const file = shareAppConfigFile(uid);
  if (!config || !config.appId.trim() || !config.appSecret.trim()) {
    try { fs.unlinkSync(file); } catch { /* noop */ }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await writeJson(file, { appId: config.appId.trim(), appSecret: config.appSecret.trim() });
}

/**
 * 解析分享场景的飞书应用凭据。
 * 优先级：分享专用配置（feishu-share-app.json）→ 消息机器人凭据（兼容已绑定用户）。
 * 与 resolveFeishuApp 的区别：分享不要求绑定消息机器人，独立配置即可用。
 */
async function resolveShareApp(uid: string): Promise<{ appId: string; appSecret: string }> {
  const own = await getFeishuShareAppConfig(uid);
  if (own) return own;
  return resolveFeishuApp(uid); // 回退：已绑定机器人用户无需重复配置
}

/**
 * 获取用于「分享到飞书」的凭据。
 * - 未配置分享应用且未绑定机器人 / 未授权 → 返回 null（调用方引导配置/授权）；
 * - 返回 accessToken + scopes（调用方用 hasFeishuShareScopes 判断是否需重授权）
 *   + 身份（tenantKey/unionId）。
 * 注意：分享需要写权限，若 scopes 只含只读集合，调用方应引导用户用
 * FEISHU_SHARE_SCOPES 重新授权（beginShareAuthorize）。
 */
export async function getFeishuShareCredential(uid: string): Promise<FeishuShareCredential | null> {
  let appId: string;
  let appSecret: string;
  try {
    ({ appId, appSecret } = await resolveShareApp(uid));
  } catch {
    return null; // 未配置分享应用 / 未绑定机器人
  }
  const endpoint = createFeishuTokenEndpoint({ app: { appId, appSecret, redirectUri: PLACEHOLDER_REDIRECT } });
  const oauth = new OAuthManager(endpoint);
  const credential = await oauth.getCredential(uid, PROVIDER_ID);
  if (!credential) return null; // 未授权
  let tenantKey = '';
  let unionId = '';
  try {
    const health = await endpoint.healthCheck(credential.accessToken);
    if (health.ok) {
      tenantKey = health.identity?.tenantKey ?? '';
      unionId = health.identity?.unionId ?? '';
    }
  } catch (error) {
    log.warn('feishu share credential identity check failed', { uid, error: (error as Error).message });
  }
  return {
    accessToken: credential.accessToken,
    scopes: credential.scopes ?? [],
    tenantKey,
    unionId,
  };
}

// ── 租户域名解析（分享链接用：https://{租户域名}.feishu.cn/docx/{token}）───
const TENANT_DOMAIN_CACHE_FILE = 'feishu-tenant-domain.json';

function tenantDomainCacheFile(uid: string): string {
  return path.join(userLocalConfigDir(uid), 'personal-context', TENANT_DOMAIN_CACHE_FILE);
}

/** 读取缓存的租户域名（避免每次分享都调 API） */
export async function getCachedTenantDomain(uid: string): Promise<string | null> {
  try {
    const raw = await readJson<{ domain?: unknown }>(tenantDomainCacheFile(uid));
    return typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : null;
  } catch {
    return null;
  }
}

/** 手动设置租户域名缓存（用户可从飞书文档地址栏获取后填写；空值清除） */
export async function setTenantDomain(uid: string, domain: string | null): Promise<void> {
  const file = tenantDomainCacheFile(uid);
  if (!domain || !domain.trim()) {
    try { fs.unlinkSync(file); } catch { /* noop */ }
    return;
  }
  const clean = domain.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await writeJson(file, { domain: clean, resolvedAt: nowIso() });
}

/**
 * 查询并缓存租户域名（https://{租户域名}.feishu.cn/docx/{token} 的域名部分）。
 * 走 tenant_access_token → GET /open-apis/tenant/v2/tenant/query，需要应用开通
 * tenant:tenant:readonly 权限（后台「权限管理」→ 发布后生效）。
 * 失败返回 null（调用方回退 open.feishu.cn 或用户配置）。
 */
export async function resolveTenantDomain(uid: string): Promise<string | null> {
  const cached = await getCachedTenantDomain(uid);
  if (cached) return cached;
  let appId: string;
  let appSecret: string;
  try {
    ({ appId, appSecret } = await resolveShareApp(uid));
  } catch {
    return null;
  }
  try {
    // 1. 换 tenant_access_token（应用身份，无需用户授权）
    const tokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const tokenBody = (await tokenRes.json()) as { code?: number; tenant_access_token?: string; msg?: string };
    if (tokenBody.code !== 0 || !tokenBody.tenant_access_token) {
      log.warn('tenant domain: tenant token failed', { code: tokenBody.code, msg: tokenBody.msg });
      return null;
    }
    // 2. 查租户信息（name = 租户名，用于拼域名；部分租户返回 display_id）
    const res = await fetch('https://open.feishu.cn/open-apis/tenant/v2/tenant/query', {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenBody.tenant_access_token}` },
    });
    const body = (await res.json()) as { code?: number; data?: { tenant?: { name?: string; display_id?: string } } };
    if (body.code !== 0) {
      log.warn('tenant domain: query failed', { code: body.code });
      return null;
    }
    const tenant = body.data?.tenant;
    // 租户域名 = {租户短域名}.feishu.cn。tenant query 的 name 多为中文名（拼不出
    // 合法域名），只有纯 ASCII 短标识（如 display_id）才能拼。真实短域名通常从
    // 文档 URL 或登录跳转的 redirect_uri 里出现（形如 vcn7socq2ws8.feishu.cn）。
    const candidate = (tenant?.display_id || tenant?.name || '').trim();
    const domain = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(candidate) ? `${candidate}.feishu.cn` : null;
    if (!domain) {
      log.warn('tenant domain: tenant name not usable as domain', { candidate: redactDomain(candidate) });
      return null;
    }
    fs.mkdirSync(path.dirname(tenantDomainCacheFile(uid)), { recursive: true });
    await writeJson(tenantDomainCacheFile(uid), { domain, resolvedAt: nowIso() });
    log.info('tenant domain resolved', { domain });
    return domain;
  } catch (error) {
    log.warn('tenant domain resolve failed', { error: (error as Error).message });
    return null;
  }
}

/** 域名候选打码（避免日志泄露完整租户标识；短域名本身非机密但保持整洁） */
function redactDomain(value: string): string {
  if (value.length <= 4) return '***';
  return `${value.slice(0, 2)}…${value.slice(-2)}`;
}
