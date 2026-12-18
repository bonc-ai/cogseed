/** Source-only discovery, setup and sync. Share and KB OAuth stay in manager. */
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { nowIso, readJson, writeJson } from '../../storage';
import { userLocalConfigDir } from '../../paths';
import { OAuthManager, OAuthConnectionStatus } from './oauth-manager';
import { createFeishuTokenEndpoint, FEISHU_READ_SCOPES } from './feishu/oauth';
import { HttpFeishuApiClient } from './feishu/api-client';
import { createFeishuProvider } from './feishu/provider';
import { PersonalContextCursorStore, PersonalContextRegistry } from './registry';
import { ScopeManifestStore } from './scope-manifest';
import { PersonalContextSyncScheduler, type SyncRunner } from './sync-scheduler';
import type { ConnectorProvider, SyncResult } from './contract';
import {
  beginAuthorizeWithCredentials, closeAuthorizeFlow, createManager, getStatus, resolveFeishuApp,
  FEISHU_OAUTH_CALLBACK_URL, type BeginAuthorizeResult,
} from './manager';

const log = createLogger('personal-context:manager');

const PROVIDER_ID = 'feishu';
/** 仅 exchangeCode 会用到真实 redirectUri；其余端点调用以占位即可 */
const PLACEHOLDER_REDIRECT = 'http://127.0.0.1/oauth/feishu/callback';

export async function beginAuthorize(uid: string, opts: { instanceId?: string } = {}): Promise<BeginAuthorizeResult> {
  const app = await resolveFeishuApp(uid, opts.instanceId);
  return beginAuthorizeWithCredentials(uid, {
    app, providerId: PROVIDER_ID, scopes: FEISHU_READ_SCOPES,
    onConnected() {
      ensureSyncScheduler(uid).start(uid);
      void syncNow(uid).catch((error) => {
        log.warn('feishu initial backfill failed, retried by scheduler', { uid, error: (error as Error).message });
      });
    },
  });
}

/**
 * 组装飞书 provider（同步/发现用）：凭据 → 身份解析（user_info 的
 * tenant_key + union_id）→ HttpFeishuApiClient → ConnectorProvider。
 * 返回 registry/cursors 引用供 IPC 层联动（发现即登记、scope 联动）。
 */
export interface BuiltFeishuProvider {
  provider: ConnectorProvider;
  registry: PersonalContextRegistry;
  cursors: PersonalContextCursorStore;
  identity: { tenant: string; unionId: string };
}

export async function buildFeishuProvider(uid: string): Promise<BuiltFeishuProvider> {
  const { appId, appSecret } = await resolveFeishuApp(uid);
  const endpoint = createFeishuTokenEndpoint({ app: { appId, appSecret, redirectUri: PLACEHOLDER_REDIRECT } });
  const oauth = new OAuthManager(endpoint);
  const credential = await oauth.getCredential(uid, PROVIDER_ID);
  if (!credential) {
    throw new Error('飞书尚未连接，请先完成授权');
  }
  const health = await endpoint.healthCheck(credential.accessToken);
  if (!health.ok || !health.identity?.unionId || !health.identity.tenantKey) {
    throw new Error('飞书身份解析失败，请重新授权');
  }
  const registry = new PersonalContextRegistry();
  const cursors = new PersonalContextCursorStore();
  const provider = createFeishuProvider(new HttpFeishuApiClient({ accessToken: credential.accessToken }), {
    tenant: health.identity.tenantKey,
    unionId: health.identity.unionId,
    registry,
    cursors,
  });
  return {
    provider,
    registry,
    cursors,
    identity: { tenant: health.identity.tenantKey, unionId: health.identity.unionId },
  };
}

// ── 同步调度器 ─────────────────────────────────────────────────────────────
const schedulers = new Map<string, PersonalContextSyncScheduler>();

/** 单轮同步：未连接/需重新授权 → null（调度器跳过）；否则 provider.sync（游标 CAS 内建） */
const syncRunner: SyncRunner = {
  async runSync(uid: string): Promise<SyncResult | null> {
    const status = await getStatus(uid, PROVIDER_ID);
    if (status.kind !== 'connected' || status.needsReauth) return null;
    const built = await buildFeishuProvider(uid);
    return built.provider.sync({ uid, providerId: PROVIDER_ID });
  },
};

/** 获取/创建该用户的同步调度器（per-uid 单例，start 幂等） */
export function ensureSyncScheduler(uid: string): PersonalContextSyncScheduler {
  let scheduler = schedulers.get(uid);
  if (!scheduler) {
    scheduler = new PersonalContextSyncScheduler({ runner: syncRunner });
    schedulers.set(uid, scheduler);
  }
  return scheduler;
}

/** 立即执行一轮同步（OAuth 完成回调触发首次回填 / IPC 手动触发）；返回 tick 结果 */
export async function syncNow(uid: string): Promise<ReturnType<PersonalContextSyncScheduler['tick']>> {
  return ensureSyncScheduler(uid).tick(uid);
}

/** 撤销/失效时停止该用户的定时同步 */
export function stopSyncScheduler(uid: string): void {
  schedulers.get(uid)?.stop(uid);
}

export interface SetupGuide {
  /** messaging 是否已配置飞书机器人凭据（向导第 0 步） */
  credentialReady: boolean;
  /** 应用 appId（拼开发者后台 URL 用，非机密标识） */
  appId?: string;
  /** 回调地址（必须在开发者后台精确配置） */
  redirectUri: string;
  /** 用户是否已确认配置过回调地址（本机标记，飞书无查询 API） */
  redirectConfigured: boolean;
}

/** 本机标记：用户确认已完成重定向 URL 配置（一次性，防每次授权都拦截） */
function setupGuideStateFile(uid: string): string {
  return path.join(userLocalConfigDir(uid), 'personal-context', 'setup-guide.json');
}

async function isRedirectConfigured(uid: string): Promise<boolean> {
  try {
    const state = await readJson<{ redirectConfigured?: boolean }>(setupGuideStateFile(uid));
    return state.redirectConfigured === true;
  } catch {
    return false;
  }
}

export async function confirmRedirectConfigured(uid: string): Promise<void> {
  await writeJson(setupGuideStateFile(uid), { redirectConfigured: true, confirmedAt: nowIso() });
}

/**
 * 配置向导数据：能自动检测的（凭据）自动检测；回调地址/权限无法检测
 * （飞书不提供修改应用配置的 API），由 UI 按步骤引导用户完成。
 * instanceId 可选：扫码刚绑定的新实例优先（返回该实例的 appId），
 * 否则按 pickFeishuInstance 优先级挑选。
 */
export async function getSetupGuide(uid: string, instanceId?: string): Promise<SetupGuide> {
  let appId: string | undefined;
  let credentialReady = false;
  try {
    const app = await resolveFeishuApp(uid, instanceId);
    appId = app.appId;
    credentialReady = true;
  } catch {
    // 未配置凭据：向导第 0 步引导去消息平台绑定。
  }
  return {
    credentialReady,
    ...(appId ? { appId } : {}),
    redirectUri: FEISHU_OAUTH_CALLBACK_URL,
    redirectConfigured: await isRedirectConfigured(uid),
  };
}

export async function cancelAuthorize(uid: string, providerId: string): Promise<OAuthConnectionStatus> {
  await closeAuthorizeFlow(uid, providerId);
  let appId: string;
  let appSecret: string;
  try {
    ({ appId, appSecret } = await resolveFeishuApp(uid));
  } catch (error) {
    // 机器人凭据已被删除或不可用：无法走正常取消流程，
    // 直接返回 disconnected，让渲染层收敛到可重试状态。
    log.warn('cancelAuthorize: resolveFeishuApp failed, returning disconnected', {
      uid, error: (error as Error).message,
    });
    const fallback: OAuthConnectionStatus = {
      kind: 'disconnected',
      needsReauth: false,
      checkedAt: new Date().toISOString(),
      error: (error as Error).message,
    };
    return fallback;
  }
  const status = await createManager(appId, appSecret).cancelAuthorize(uid, providerId);
  return status;
}

/** 撤销授权：远端 revoke + 本地凭据清除（用户意图优先，远端失败也清本地）；
 *  同时停止定时同步、级联失效注册表资源、清空接入范围（设计稿 §6 撤销语义） */
export async function revoke(uid: string, providerId: string): Promise<OAuthConnectionStatus> {
  const { appId, appSecret } = await resolveFeishuApp(uid);
  const status = await createManager(appId, appSecret).revoke(uid, providerId);
  stopSyncScheduler(uid);
  try {
    const registry = new PersonalContextRegistry();
    await registry.invalidateProvider(uid, providerId, 'oauth revoked');
    await new ScopeManifestStore(registry).clear(uid);
  } catch (error) {
    // 撤销主流程不因清理失败而中断；资源失效可在下次同步/遗忘命令重试
    log.warn('revoke cleanup failed', { uid, error: (error as Error).message });
  }
  return status;
}
