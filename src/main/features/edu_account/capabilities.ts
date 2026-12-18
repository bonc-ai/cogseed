/**
 * EduSeed 能力目录（客户端侧）。
 *
 * CogSeed 只向平台要“这个账号能用什么”，不在本地判断角色。
 * 返回结构直接给渲染层渲染一张 EduSeed 卡；令牌、binding 细节不离开主进程。
 */
import { ensureFreshSession } from '../hub_account/auth-flow';
import { joinApiUrl, resolveEduSeedBase } from '../plugin_platform_url';
import { getPluginAuthStatus } from '../plugin_oauth_flow';
import { readPluginRuntimeConfig } from '../plugin_ui';
import { getInstance } from '../connectors/manager';
import { createLogger } from '../../logger';

/** The course plugin this EduSeed account is rendered for. */
export const EDU_PLUGIN_PACKAGE = 'eduseed-course-client';

const log = createLogger('edu-account');

export type EduIdentityView = {
  identity_id: string;
  login_id: string;
  role: 'student' | 'teacher' | 'admin';
  person_id: string;
  name: string;
  org_id: string | null;
  status: string;
};

export type EduCapabilityView = {
  capability_id: string;
  title: string;
  description: string;
  type: 'skill' | 'mcp_tool';
  risk: 'read' | 'write';
  requires_approval: boolean;
  identity_id: string;
  identity_role: string;
  identity_name: string;
  org_id: string | null;
  mcp_tool: string | null;
  skill: string | null;
  available: boolean;
};

/**
 * 本机授权（device grant）视图。
 *
 * 与 `connected` 的区别（**不要混用**）：
 *   · `connected` = 平台侧"这个 CogSeed 账号已绑定教育身份"，是**账号关系**；
 *   · `local`     = 这台机器当前是否持有可用的授权令牌，是**设备授权**。
 * 两者都成立才算"这台机器现在能用"（`local.effective && connected`）。
 * 生产上必须分开：撤销本机授权不应删掉账号关系，而账号关系存在也不代表本机能用。
 */
export type EduLocalGrantView = {
  plugin: {
    method: 'oauth' | 'legacy' | 'none';
    authorized: boolean;
    needs_reauth: boolean;
    expires_in_seconds: number;
    person_id: string;
    role: string;
    last_error_code: string;
  };
  mcp: { connected: boolean; status: string };
  /** 本机还存着旧版手工 API Key（是否真的可用由平台席位检查回答，本地不猜）。 */
  legacy_present: boolean;
  /** 任一 audience 的**授权令牌**当前可用（legacy 不算：它只是一份待验证的密钥）。 */
  effective: boolean;
};

export type EduCapabilityPayload = {
  ok: true;
  connected: boolean;
  account: { account_id: string; display_name: string; status: string; roles: string[] } | null;
  identities: EduIdentityView[];
  capabilities: EduCapabilityView[];
  connections: Array<{ binding_id: string; role: string; person_id: string; status: string; bound_at: string }>;
  next_action: 'connect' | 'none';
  local: EduLocalGrantView;
};

/** 读本机授权状态（只读、best-effort；失败按"没有授权"呈现，不阻塞能力目录）。 */
export function readEduLocalGrant(userId: string): EduLocalGrantView {
  let plugin: EduLocalGrantView['plugin'] = {
    method: 'none',
    authorized: false,
    needs_reauth: true,
    expires_in_seconds: 0,
    person_id: '',
    role: '',
    last_error_code: '',
  };
  try {
    const cfg = readPluginRuntimeConfig(userId, EDU_PLUGIN_PACKAGE);
    const status = getPluginAuthStatus(userId, EDU_PLUGIN_PACKAGE, {
      apiKey: cfg.api_key,
      serverUrl: cfg.server_url,
    });
    plugin = {
      method: status.method,
      authorized: status.authorized,
      needs_reauth: status.needsReauth,
      expires_in_seconds: status.expiresInSeconds,
      person_id: status.personId,
      role: status.role,
      last_error_code: status.lastErrorCode,
    };
  } catch (err) {
    log.warn('local plugin grant read failed', { error: (err as Error)?.message || String(err) });
  }

  let mcp: EduLocalGrantView['mcp'] = { connected: false, status: 'none' };
  try {
    const instance = getInstance(userId, 'eduseed');
    const status = instance?.status?.kind || (instance ? 'ready' : 'none');
    mcp = { connected: !!instance && status !== 'error', status };
  } catch (err) {
    log.warn('local mcp grant read failed', { error: (err as Error)?.message || String(err) });
  }

  return {
    plugin,
    mcp,
    legacy_present: plugin.method === 'legacy' && !!plugin.authorized,
    effective: (plugin.method === 'oauth' && plugin.authorized) || mcp.connected,
  };
}

export type EduCapabilityResult = EduCapabilityPayload | { ok: false; code: string; error: string };

export async function fetchEduCapabilities(userId: string): Promise<EduCapabilityResult> {
  const base = resolveEduSeedBase(undefined);
  if (!base) return { ok: false, code: 'NO_PLATFORM_URL', error: '没有可用的 EduSeed 平台地址' };

  let session;
  try {
    session = await ensureFreshSession(userId);
  } catch (err) {
    const code = (err as { code?: string })?.code || 'AUTH_REQUIRED';
    return { ok: false, code, error: 'CogSeed 登录已失效，请重新登录后再试' };
  }

  let res: Response;
  try {
    res = await fetch(joinApiUrl(base, '/api/edu/me/capabilities'), {
      headers: { Authorization: `Bearer ${session.access_token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    return { ok: false, code: 'NETWORK_ERROR', error: '无法连接 EduSeed 平台' };
  }

  let json: unknown = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  const body = json as (Omit<EduCapabilityPayload, 'ok'> & { ok?: boolean; error?: string }) | null;
  if (!res.ok || !body || (body as { ok?: boolean }).ok === false) {
    const code = res.status === 401 ? 'AUTH_REQUIRED' : 'CAPABILITIES_FAILED';
    log.warn('capabilities fetch failed', { status: res.status, code });
    return { ok: false, code, error: body?.error || `能力目录读取失败（HTTP ${res.status}）` };
  }
  return {
    ok: true,
    connected: !!body.connected,
    account: body.account ?? null,
    identities: Array.isArray(body.identities) ? body.identities : [],
    capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
    connections: Array.isArray(body.connections) ? body.connections : [],
    next_action: body.next_action === 'none' ? 'none' : 'connect',
    // 设备侧授权：卡片/详情页用它区分「教育身份已绑定」与「这台机器现在能用」。
    local: readEduLocalGrant(userId),
  };
}
