/**
 * Plugin-provided UI — the second half of the external-package story.
 *
 * An external package may ship a UI directory (declared in manifest.json as
 * `ui.entry`, e.g. "ui/index.html"). CogSeed serves it over the
 * `cogseed-plugin://<pkgName>/<relpath>` custom protocol (see
 * registerPluginProtocol in main/index.ts) inside a sandboxed iframe that
 * never sees `window.cogseed`. The page talks to its runtime through the
 * injected bridge (`window.cogseedPlugin`, served at the reserved virtual
 * path `__cogseed/plugin-bridge.js`), which posts
 * `{ __cogseedPlugin: true, type: 'invoke', id, method, params }` messages
 * to the host renderer. The renderer forwards them over the
 * `packages.ui.invoke` IPC and the result travels back the same chain.
 *
 * Backend surface (v1):
 *   - get-info    → package row + manifest summary + masked runtime config.
 *   - runtime     → run one of the plugin's own skill runtime commands
 *                   (manifest `ui.commands` allowlist) via bin/run-skill.cjs,
 *                   with the package's platform config injected from the
 *                   per-package secrets file (machine-private).
 *   - save-config → store the plugin's runtime credentials. The api_key is
 *                   never returned to the renderer afterwards; only a masked
 *                   `configured` flag is.
 *
 * Security invariants:
 *   - `ui.entry` and every served path resolves inside `<pkg>/<uiRoot>/`
 *     (symlink-resolved), regular files only, extension allowlist.
 *   - The bridge exposes no `window.cogseed`; only the allowlisted invoke
 *     methods exist, and every payload is validated field-by-field.
 *   - runtime commands are constrained to skills living inside the package's
 *     own skill_roots AND the manifest `ui.commands` allowlist. Credentials
 *     are injected from main only; the iframe/renderer never receives them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  userPackageDir,
  userPackageSecretsDir,
  PC_ROOT,
} from '../paths';
import { createLogger } from '../logger';
import {
  readPackagesRegistry,
  readPackageManifest,
  listPackageSkills,
  buildPackageCommandEnv,
  runPackageProcessForTest,
  type PackageEntry,
} from './packages';
import { platformApiBase, validatePlatformServerUrl } from './plugin_platform_url';
import { EDUSEED_PACKAGE } from '../../shared/eduseed-bot-contract';
import { eduSeedWriteNeedsApproval, findEduSeedWritePolicy, readEduSeedCommandPolicy } from './eduseed_write_gate';
import { selectedServices } from './service_origins';
import { readPluginOAuth } from './plugin_oauth_store';
import { resolvePluginCredential, getPluginAuthStatus } from './plugin_oauth_flow';
import { getActiveUserGeneration } from './users';

const log = createLogger('plugin-ui');

// ── Bridge (served at the reserved virtual path, not from disk) ──────────

export const PLUGIN_BRIDGE_RELPATH = '__cogseed/plugin-bridge.js';

export const PLUGIN_BRIDGE_JS = `(function(){
  var pending = {};
  var seq = 0;
  function post(type, extra){
    try { parent.postMessage(Object.assign({ __cogseedPlugin: true, type: type }, extra || {}), '*'); }
    catch (e) {}
  }
  function invoke(method, params){
    return new Promise(function(resolve, reject){
      var id = 'p' + (++seq) + '-' + Date.now();
      pending[id] = { resolve: resolve, reject: reject };
      post('invoke', { id: id, method: String(method || ''), params: params });
      setTimeout(function(){
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('plugin invoke timeout: ' + method));
      }, 120000);
    });
  }
  function onMessage(ev){
    if (!ev || ev.source !== parent) return;
    var data = ev && ev.data;
    if (!data || typeof data !== 'object' || data.__cogseedPlugin !== true) return;
    if (data.type === 'invoke-result' && data.id && pending[data.id]) {
      var p = pending[data.id];
      delete pending[data.id];
      if (data.ok) p.resolve(data.result);
      else p.reject(new Error(data.error || 'plugin invoke failed'));
    }
  }
  function resize(px){
    var n = Number(px);
    post('resize', { height: (isFinite(n) && n > 0) ? n : 0 });
  }
  function reportHeight(){
    try {
      var h = Math.max(
        document.documentElement ? document.documentElement.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      if (h > 0) resize(h);
    } catch (e) {}
  }
  try {
    window.addEventListener('message', onMessage);
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', reportHeight);
    else setTimeout(reportHeight, 0);
    window.addEventListener('load', reportHeight);
    if (typeof ResizeObserver !== 'undefined') {
      try { new ResizeObserver(reportHeight).observe(document.documentElement); } catch (e) {}
    } else {
      setInterval(reportHeight, 1000);
    }
  } catch (e) {}
  window.cogseedPlugin = {
    invoke: invoke,
    resize: resize,
    openExternal: function(url){ post('open-external', { url: String(url || '') }); }
  };
})();
`;

// ── UI serving resolution ────────────────────────────────────────────────

const PLUGIN_UI_EXTENSIONS = new Set([
  '.html', '.htm', '.js', '.mjs', '.css', '.json', '.map',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.txt', '.md',
]);

const PLUGIN_UI_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

function isSafePackageName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes('..');
}

/** A relpath with no traversal, absolute, drive, or backslash components. */
function isSafeUiRelPath(rel: unknown): rel is string {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/')) return false;
  const segments = rel.split('/');
  return segments.every((s) => s && s !== '.' && s !== '..' && !s.includes('\\') && !s.includes('\0'));
}

export interface PluginUiManifestInfo {
  uiRoot: string;
  entry: string;
  commands: string[];
}

/**
 * Resolve a package's UI manifest (`ui` section). Returns null when the
 * package is not installed, disabled, or ships no UI entry. Package-name
 * matching is case-insensitive (URL hosts are lowercased by the parser;
 * registry names may contain uppercase letters).
 */
export function resolvePluginUiInfo(uid: string, name: string): PluginUiManifestInfo | null {
  if (!isSafePackageName(name)) return null;
  const reg = readPackagesRegistry(uid);
  const want = name.toLowerCase();
  const pkg = reg.packages.find((p) => p.name.toLowerCase() === want);
  if (!pkg || !pkg.enabled) return null;
  const manifest = readPackageManifest(uid, name);
  const ui = manifest?.ui;
  if (!ui || typeof ui.entry !== 'string' || !isSafeUiRelPath(ui.entry)) return null;
  const uiRoot = path.posix.dirname(ui.entry);
  const commands = Array.isArray(ui.commands)
    ? ui.commands.filter((c): c is string => typeof c === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c))
    : [];
  return { uiRoot, entry: ui.entry, commands };
}

export interface PluginUiResolvedFile {
  ok: boolean;
  absPath?: string;
  mime?: string;
  code?: string;
  error?: string;
}

/** Resolve a requested relpath inside the package's UI root (symlink-safe).
 *  The URL path is relative to the PACKAGE root (the workbench iframe uses the
 *  full `ui.entry`, e.g. `cogseed-plugin://pkg/ui/index.html`), and page-relative
 *  asset URLs resolve against it; containment inside `uiRoot` is enforced after
 *  resolution, so `../` segments can never escape the UI subtree. */
export function resolvePluginUiFile(uid: string, name: string, relPath: string): PluginUiResolvedFile {
  const info = resolvePluginUiInfo(uid, name);
  if (!info) return { ok: false, code: 'no_ui', error: 'package has no enabled UI' };
  if (relPath === PLUGIN_BRIDGE_RELPATH) {
    return { ok: false, code: 'reserved', error: 'reserved virtual path must be served separately' };
  }
  if (!isSafeUiRelPath(relPath)) return { ok: false, code: 'bad_path', error: 'unsafe path' };

  // URL host is lowercased by the URL parser — resolve the registry's
  // canonical package name before touching the filesystem.
  const canonical = readPackagesRegistry(uid).packages.find(
    (p) => p.name.toLowerCase() === name.toLowerCase(),
  )?.name;
  if (!canonical) return { ok: false, code: 'no_ui', error: 'package not installed' };
  const pkgDir = userPackageDir(uid, canonical);
  const uiRootAbs = path.resolve(pkgDir, info.uiRoot);
  const candidate = path.resolve(pkgDir, relPath);
  if (candidate !== uiRootAbs && !candidate.startsWith(uiRootAbs + path.sep)) {
    return { ok: false, code: 'bad_path', error: 'path escapes UI root' };
  }
  const ext = path.extname(candidate).toLowerCase();
  if (!PLUGIN_UI_EXTENSIONS.has(ext)) {
    return { ok: false, code: 'bad_ext', error: `extension not allowed: ${ext || '(none)'}` };
  }
  let real: string;
  let realRoot: string;
  let packageRoot: string;
  let st: fs.Stats;
  try {
    packageRoot = fs.realpathSync(pkgDir);
    realRoot = fs.realpathSync(uiRootAbs);
    real = fs.realpathSync(candidate);
    st = fs.statSync(real);
  } catch {
    return { ok: false, code: 'not_found', error: 'file not found' };
  }
  if (!st.isFile()) return { ok: false, code: 'not_file', error: 'not a regular file' };
  if ((realRoot !== packageRoot && !realRoot.startsWith(packageRoot + path.sep))
    || (real !== realRoot && !real.startsWith(realRoot + path.sep))) {
    return { ok: false, code: 'bad_path', error: 'symlink escapes UI root' };
  }
  return { ok: true, absPath: real, mime: PLUGIN_UI_MIME[ext] || 'application/octet-stream' };
}

// ── Runtime config (machine-private, main-only) ──────────────────────────

export interface PluginRuntimeConfig {
  server_url?: string;
  api_key?: string;
  student_id?: string;
  role?: string;
  cohort?: string;
  course_id?: string;
}

const CONFIG_KEY_WHITELIST: Array<keyof PluginRuntimeConfig> = [
  'server_url', 'api_key', 'student_id', 'role', 'cohort', 'course_id',
];

function pluginSecretsFile(uid: string, name: string): string {
  return path.join(userPackageSecretsDir(uid), `${name}.json`);
}

/** Read a package's stored runtime config (empty when absent/corrupt). */
export function readPluginRuntimeConfig(uid: string, name: string): PluginRuntimeConfig {
  if (!isSafePackageName(name)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginSecretsFile(uid, name), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const out: PluginRuntimeConfig = {};
    for (const key of CONFIG_KEY_WHITELIST) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export interface SaveConfigResult {
  ok: boolean;
  error?: string;
  identity?: { resolved: boolean; role?: string; person_id?: string; error?: string };
}

/** API 基址（2026-09-15 修复）：平台挂载在子路径（/edu）下时，
 *  API 调用必须保留路径——validatePlatformServerUrl 返回 origin 会丢掉
 *  /edu，导致 whoami 404 →「无法识别身份」。校验语义与基址语义分离。
 *
 *  2026-09-20：两个函数移入 `plugin_platform_url.ts`（模块 A 的 OAuth 端点
 *  需要同一套基址语义，不能再各写一份）。此处保留导入名不变。 */

/** 凭 API Key 从平台反查身份（`GET /api/agent/whoami`，身份由平台按 key
 *  绑定，不可伪造）。返回 null 表示平台返回了无法识别的身份。 */
export async function resolveIdentityFromPlatform(
  serverUrl: string,
  apiKey: string,
): Promise<{ role: string; person_id: string } | null> {
  const base = platformApiBase(serverUrl);
  if (!base) throw new Error('平台地址不合法（仅支持 http/https，且不含账号密码/查询参数）');
  const res = await fetch(`${base}/api/agent/whoami`, {
    method: 'GET',
    headers: { 'x-api-key': apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean; role?: unknown; person_id?: unknown;
  } | null;
  if (!data || data.ok !== true) return null;
  const role = typeof data.role === 'string' ? data.role : '';
  const personId = typeof data.person_id === 'string' ? data.person_id : '';
  if (role !== 'student' && role !== 'teacher') return null;
  if (!personId) return null;
  return { role, person_id: personId };
}

/** Store a package's runtime config. The api_key is write-only from the UI's
 *  perspective: never surfaced by get-info or any other read path. When the
 *  caller supplies an api_key but no role/student_id, identity is resolved
 *  from the platform (`whoami`) so the user only ever has to paste the key. */
export async function savePluginRuntimeConfig(
  uid: string,
  name: string,
  raw: unknown,
): Promise<SaveConfigResult> {
  if (!isSafePackageName(name)) return { ok: false, error: 'invalid package name' };
  const pkg = readPackagesRegistry(uid).packages.find((p) => p.name === name);
  if (!pkg) return { ok: false, error: 'package not installed' };
  // A disabled package's panel may still be open; it must not persist new
  // runtime credentials until the owner re-enables it.
  if (pkg.enabled === false) return { ok: false, error: 'package disabled' };
  // EduSeed retired its manual API-key connection; identities now come only
  // from the OAuth grant, so stale renderers/IPC cannot write legacy fields.
  if (name === EDUSEED_PACKAGE) {
    return { ok: false, error: '该插件已改为账号授权，不再支持手工配置' };
  }
  const generation = getActiveUserGeneration();
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid config' };
  const input = raw as Record<string, unknown>;

  // 一键粘贴支持两种自带地址的形式：
  //   1) v2 密钥前缀 `eduseed1.<base64url(平台地址)>.<随机>` —— 平台生成时写入
  //      自己服务器的地址（换服务器自动换），这里拆出地址；整串仍是 api_key
  //      （平台认证对整串做哈希）。
  //   2) JSON 接入信息 {"server":"…","api_key":"…"}（/companion 兼容形式）。
  // 规则：密钥/接入信息自带地址为权威——无条件覆盖表单预填或已存的旧
  // server_url（换 key 即换服务器，存量用户无需手动清地址/重下配置）。
  if (typeof input.api_key === 'string') {
    const pasted = input.api_key.trim();
    if (pasted.startsWith('{')) {
      try {
        const blob = JSON.parse(pasted) as Record<string, unknown>;
        const blobKey = typeof blob.api_key === 'string' && blob.api_key.trim() ? blob.api_key.trim() : '';
        const blobServer = typeof blob.server === 'string' && blob.server.trim() ? blob.server.trim() : '';
        if (!blobKey || !blobServer) {
          return { ok: false, error: '接入信息格式不正确（需要 {"server":"…","api_key":"…"}）' };
        }
        input.api_key = blobKey;
        input.server_url = blobServer;
      } catch {
        return { ok: false, error: '接入信息格式不正确（需要合法 JSON）' };
      }
    } else if (pasted.startsWith('eduseed1.')) {
      const rest = pasted.slice('eduseed1.'.length);
      const dot = rest.indexOf('.');
      if (dot <= 0) {
        return { ok: false, error: '密钥格式不正确（eduseed1 前缀不完整）' };
      }
      try {
        const origin = Buffer.from(rest.slice(0, dot), 'base64url').toString('utf8');
        if (!validatePlatformServerUrl(origin)) {
          return { ok: false, error: '密钥内嵌的平台地址不合法' };
        }
        input.server_url = origin;
      } catch {
        return { ok: false, error: '密钥内嵌的平台地址无法解析' };
      }
    }
  }

  // Merge over the stored config so an omitted key (e.g. the write-only
  // api_key left blank in the form) keeps its existing value.
  const out: PluginRuntimeConfig = { ...readPluginRuntimeConfig(uid, name) };
  for (const key of CONFIG_KEY_WHITELIST) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return { ok: false, error: `config.${key} must be a string` };
    const trimmed = value.trim();
    // The api key is write-only from the UI: an empty value means "keep the
    // stored key", never "clear it" (the form cannot display the current one).
    if (key === 'api_key' && !trimmed) continue;
    if (trimmed) out[key] = trimmed.slice(0, 2048);
    else delete out[key];
  }
  const explicitRole = (out.role || '').toLowerCase();
  if (explicitRole && explicitRole !== 'student' && explicitRole !== 'teacher') {
    return { ok: false, error: 'role must be student or teacher' };
  }
  out.role = explicitRole || undefined;
  if (out.server_url && !validatePlatformServerUrl(out.server_url)) {
    return { ok: false, error: '平台地址不合法（仅支持 http/https，且不含账号密码/查询参数）' };
  }

  // 零配置识别：身份以 key 为准。凡是本次提交了新 key，一律按新 key 重新
  // 识别（覆盖表单预填/已存的旧身份——换 key 就必须换身份，防止学生 key
  // 配上教师 ID 之类的错位）；未提交新 key 但缺角色/ID 时也自动识别。
  const keyProvided = typeof input.api_key === 'string' && input.api_key.trim() !== '';
  if (out.api_key && (keyProvided || !out.role || !out.student_id)) {
    const serverUrl = out.server_url || 'http://localhost:3000';
    try {
      const identity = await resolveIdentityFromPlatform(serverUrl, out.api_key);
      if (!identity) {
        // 平台可达但拒绝/无法解析 → key 大概率无效，硬拒（不能拿旧身份配新 key）。
        return {
          ok: false,
          error: '无法识别身份：请检查 API Key 是否正确（建议使用平台最新生成的新版密钥）',
        };
      }
      out.role = identity.role;
      out.student_id = identity.person_id;
      // 换 key 后身份可能换人：清掉旧身份遗留的班级字段（班级由平台侧掌握）。
      if (keyProvided) delete out.cohort;
    } catch (err) {
      // 平台不可达（离线/维护）：仅当本次显式给了角色+ID 才允许落盘兜底，
      // 否则拒绝（缺身份的配置会导致运行时必填项缺失）。
      const explicitRole = typeof input.role === 'string' && input.role.trim() !== '';
      const explicitId = typeof input.student_id === 'string' && input.student_id.trim() !== '';
      if (!explicitRole || !explicitId) {
        log.warn('plugin identity resolve failed', {
          package_name: name,
          error: (err as Error).message,
        });
        return {
          ok: false,
          error: `无法连接平台识别身份（${(err as Error).message}）：请检查密钥对应的平台是否在线`,
        };
      }
      log.warn('plugin identity resolve failed — saving explicit fallback', {
        package_name: name,
        error: (err as Error).message,
      });
    }
  }

  if (generation !== getActiveUserGeneration()) return { ok: false, error: 'session account generation changed' };
  const current = readPackagesRegistry(uid).packages.find(p => p.name === name);
  if (!current) return { ok: false, error: 'package not installed' };
  if (!current.enabled) return { ok: false, error: 'package disabled' };
  if (!samePluginInstallation(pkg, current)) return { ok: false, error: 'package installation changed' };

  try {
    const dir = userPackageSecretsDir(uid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = pluginSecretsFile(uid, name);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on win32 */ }
  } catch (err) {
    log.warn('plugin config save failed', { package_name: name, error: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
  log.info('plugin config saved', { package_name: name, keys: Object.keys(out).length });
  return { ok: true, identity: { resolved: true, role: out.role, person_id: out.student_id } };
}

// ── Invoke surface (bridge → IPC → here) ─────────────────────────────────

/**
 * Clear legacy manual credentials (api_key / student_id / role), preserving the
 * platform URL. Used from the advanced section after moving to OAuth.
 */
export function clearPluginLegacyConfig(uid: string, name: string): { ok: true } | { ok: false; error: string } {
  if (!isSafePackageName(name)) return { ok: false, error: 'invalid package name' };
  const file = pluginSecretsFile(uid, name);
  try {
    if (!fs.existsSync(file)) return { ok: true };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'config file is not an object' };
    delete raw.api_key;
    delete raw.student_id;
    delete raw.role;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on win32 */ }
    log.info('plugin legacy config cleared', { package_name: name });
    return { ok: true };
  } catch (err) {
    log.warn('plugin legacy config clear failed', { package_name: name, error: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

export interface PluginUiInfoResult {
  name: string;
  display_name?: string;
  kind: string;
  enabled: boolean;
  version?: string;
  latest_version?: string;
  min_version?: string;
  roles?: string[];
  license?: { model?: string; unit?: string };
  skill_count: number;
  skills: string[];
  ui?: { entry: string; commands: string[]; entryAvailable: boolean };
  config: {
    configured: boolean;
    has_manual_key?: boolean;
    manual_key_ignored?: boolean;
    key_format?: 'v2' | 'legacy';
    server_url?: string;
    role?: string;
    student_id?: string;
    cohort?: string;
    course_id?: string;
  };
  /**
   * 平台授权状态（模块 A）。**只含掩码与非敏感字段**：
   * 令牌明文既不出现在这里，也不经任何 IPC 到 renderer。
   */
  auth: {
    state: 'A' | 'B' | 'C' | 'D' | 'F';
    method: 'oauth' | 'legacy' | 'none';
    authorized: boolean;
    masked_access: string;
    expires_in_seconds: number;
    needs_refresh: boolean;
    person_id: string;
    role: string;
    server_url: string;
    needs_reauth: boolean;
    corrupt: boolean;
    last_error_code: string;
    has_platform_url: boolean;
    /** 本地是否还有 Hub 登录会话（界面据此避免说"已登录"这种假话）。 */
    hub_signed_in: boolean;
  };
}

/** get-info: package facts + manifest summary + masked config status.
 *  附带平台版本公告的最新版本（凭已存 key 查询，5 分钟缓存；失败静默省略）。
 *
 *  公告是**附带信息**，永远不许挡住这份返回值。详情页拿到 info 才渲染
 *  「课程平台连接」与「对话可用命令」，而这次查询最长要等 8 秒（AbortSignal.timeout），
 *  平台不通时还要每次重来 —— 表现就是"页面先短一截，几秒后突然长出来"。
 *  所以这里**只读缓存**（旧值也用），刷新一律在后台，下一次调用才看到新结果。 */
const _versionAnnounceCache = new Map<string, { ts: number; latest?: string; min?: string }>();
const VERSION_ANNOUNCE_TTL_MS = 5 * 60 * 1000;
// 失败也记一笔退避：否则平台不通时，每打开一次详情页（还包括每个插件的授权检查）
// 都会重发一个 8 秒超时的请求。
const VERSION_ANNOUNCE_RETRY_MS = 60 * 1000;
const _versionAnnounceInflight = new Map<string, Promise<void>>();

/** 后台刷新公告。新鲜、退避中或已有请求在飞行中时什么都不做；失败只记退避，不写假数据。 */
function refreshVersionAnnouncement(base: string, apiKey: string): void {
  const cached = _versionAnnounceCache.get(base);
  const age = cached ? Date.now() - cached.ts : Number.POSITIVE_INFINITY;
  const fresh = !!cached && age < VERSION_ANNOUNCE_TTL_MS;
  // 上一次问过但平台没给出任何版本（含失败）：按退避算，别连点就重发。
  const backingOff = !!cached && !cached.latest && !cached.min && age < VERSION_ANNOUNCE_RETRY_MS;
  if (fresh || backingOff || _versionAnnounceInflight.has(base)) return;
  const task = (async () => {
    try {
      const res = await fetch(`${base}/api/plugin/version`, {
        headers: { 'x-api-key': apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      const data = res.ok
        ? (await res.json().catch(() => null)) as { latest_version?: unknown; min_version?: unknown } | null
        : null;
      const norm = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().replace(/^v/, '') : '');
      const latest = norm(data?.latest_version) || undefined;
      const min = norm(data?.min_version) || undefined;
      _versionAnnounceCache.set(base, {
        ts: Date.now(),
        ...(latest ? { latest } : {}),
        ...(min ? { min } : {}),
      });
    } catch {
      /* 离线/平台不可达：静默。留一条空记录当 60 秒退避，别每次打开都重发 */
      _versionAnnounceCache.set(base, { ts: Date.now() });
    } finally {
      _versionAnnounceInflight.delete(base);
    }
  })();
  _versionAnnounceInflight.set(base, task);
}

export async function pluginUiInfo(uid: string, name: string): Promise<{ ok: boolean; info?: PluginUiInfoResult; error?: string }> {
  if (!isSafePackageName(name)) return { ok: false, error: 'invalid package name' };
  const pkg = readPackagesRegistry(uid).packages.find((p) => p.name === name);
  if (!pkg) return { ok: false, error: 'package not installed' };
  const manifest = readPackageManifest(uid, name);
  const config = readPluginRuntimeConfig(uid, name);
  const uiInfo = resolvePluginUiInfo(uid, name);
  const isEduSeed = name === EDUSEED_PACKAGE;
  // EduSeed：旧版手工 Key / 平台地址已下线，授权状态只认 OAuth。
  const authStatus = getPluginAuthStatus(uid, name,
    isEduSeed ? {} : { apiKey: config.api_key, serverUrl: config.server_url });
  // 只读缓存 + 后台刷新：详情页不再为了版本公告等一次网络往返（见上方注释）。
  // EduSeed 不再用旧 API Key 查询版本公告。
  const announceBase = (!isEduSeed && config.api_key && config.server_url) ? platformApiBase(config.server_url) : null;
  if (announceBase && config.api_key) refreshVersionAnnouncement(announceBase, config.api_key);
  const announce: { latest?: string; min?: string } = (announceBase && _versionAnnounceCache.get(announceBase)) || {};
  // 当前实际连的是生产还是本地（features/service_origins.ts 的启动探测结果）。
  const resolvedServices = (() => {
    const sel = selectedServices();
    return sel
      ? {
          resolved: {
            hub: { base: sel.hub.base, source: sel.hub.source },
            platform: { base: sel.platform.base, source: sel.platform.source },
          },
        }
      : {};
  })();
  const info: PluginUiInfoResult = {
    name: pkg.name,
    ...(manifest?.name?.zh || manifest?.name?.en ? { display_name: manifest.name.zh || manifest.name.en } : {}),
    kind: pkg.kind,
    enabled: pkg.enabled !== false,
    ...(manifest?.version ? { version: manifest.version } : {}),
    ...(announce.latest ? { latest_version: announce.latest } : {}),
    ...(announce.min ? { min_version: announce.min } : {}),
    ...(manifest?.audience_roles?.length ? { roles: manifest.audience_roles } : {}),
    ...(manifest?.license ? { license: manifest.license } : {}),
    skill_count: listPackageSkills(uid, pkg).length,
    skills: listPackageSkills(uid, pkg),
    ...(uiInfo ? { ui: { entry: uiInfo.entry, commands: uiInfo.commands, entryAvailable: resolvePluginUiFile(uid, name, uiInfo.entry).ok } } : {}),
    config: isEduSeed
      ? {
          configured: false,
          ...resolvedServices,
        }
      : {
          configured: !!config.api_key,
          has_manual_key: !!config.api_key,
          manual_key_ignored: authStatus.method === 'oauth',
          // v2 密钥自带平台地址 → 前端隐藏地址输入框；老格式 key 才显示。
          key_format: (config.api_key || '').startsWith('eduseed1.') ? 'v2' : 'legacy',
          ...(config.server_url ? { server_url: config.server_url } : {}),
          ...(config.role ? { role: config.role } : {}),
          ...(config.student_id ? { student_id: config.student_id } : {}),
          ...(config.cohort ? { cohort: config.cohort } : {}),
          ...(config.course_id ? { course_id: config.course_id } : {}),
          ...resolvedServices,
        },
    auth: {
      state: authStatus.state,
      method: authStatus.method,
      authorized: authStatus.authorized,
      masked_access: authStatus.maskedAccess,
      expires_in_seconds: authStatus.expiresInSeconds,
      needs_refresh: authStatus.needsRefresh,
      person_id: authStatus.personId,
      role: authStatus.role,
      server_url: authStatus.serverUrl,
      needs_reauth: authStatus.needsReauth,
      corrupt: authStatus.corrupt,
      last_error_code: authStatus.lastErrorCode,
      has_platform_url: authStatus.hasPlatformUrl,
      hub_signed_in: authStatus.hubSignedIn,
    },
  };
  return { ok: true, info };
}

export interface PluginRuntimeInvoke {
  ok: boolean;
  stdout?: string;
  result?: unknown;
  error?: string;
  /**
   * 凭据不可用时的原因分类（模块 A）。界面据此决定给「重新连接」还是「重试」——
   * 只回码，不回任何令牌相关内容。
   */
  auth_reason?: string;
  needs_reauth?: boolean;
}

function samePluginInstallation(previous: PackageEntry, current: PackageEntry): boolean {
  return previous.installed_at === current.installed_at && previous.commit === current.commit
    && previous.updated_at === current.updated_at;
}

function lastJsonLine(stdout: string, redact: (value: string) => string): { parsed: unknown; raw: string } | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(line, (_key, value: unknown) => {
        if (typeof value === 'string') return redact(value);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), item]));
      });
      return { parsed, raw: line };
    } catch { /* keep scanning */ }
  }
  return null;
}

const RUNTIME_COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
const RUNTIME_COMMAND_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Run one of the plugin's own runtime commands through bin/run-skill.cjs.
 * The command must be in the manifest `ui.commands` allowlist and the skill
 * must live inside the package's own skill_roots. Credentials come from the
 * per-package secrets file; they never enter the renderer.
 */
interface PluginRuntimeInvokeOptions {
  assertAuthority?: (method: 'legacy' | 'oauth', role: string | undefined,
    personId: string | undefined, serverUrl: string) => void;
  /** 已获用户确认的写操作批准文件（0.7.11 写门）；由宿主签发，runtime 单次消费。 */
  writeApprovalFile?: string;
  /** 模型/宿主写工具路径：允许调用 command_policy 声明的写命令（不受插件卡片
   *  ui.commands 白名单限制）。必须同时提供 writeApprovalFile。 */
  allowPolicyCommands?: boolean;
  /** 模型读工具路径（edu_read）：允许调用未列入 ui.commands 的教育包读命令；
   * 写命令仍会被 command_policy 拒绝（必须走 writeApprovalFile 路径）。 */
  allowUnlistedReadCommands?: boolean;
}

export async function invokePluginRuntime(
  uid: string,
  name: string,
  method: string,
  params: unknown,
  options: PluginRuntimeInvokeOptions = {},
): Promise<PluginRuntimeInvoke> {
  if (method !== 'runtime') {
    return { ok: false, error: `unsupported method: ${method}` };
  }
  if (name === EDUSEED_PACKAGE && !options.assertAuthority) {
    return { ok: false, error: 'Use the authorized education BOT for EduSeed actions.' };
  }
  if (!isSafePackageName(name)) return { ok: false, error: 'invalid package name' };
  const pkg = readPackagesRegistry(uid).packages.find((p) => p.name === name);
  if (!pkg || !pkg.enabled) return { ok: false, error: 'package not installed or disabled' };
  const generation = getActiveUserGeneration();
  const uiInfo = resolvePluginUiInfo(uid, name);
  if (!uiInfo) return { ok: false, error: 'package UI not available' };
  if (!(params && typeof params === 'object')) return { ok: false, error: 'params required' };
  const input = params as Record<string, unknown>;
  const skill = typeof input.skill === 'string' ? input.skill : '';
  const command = typeof input.command === 'string' ? input.command : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skill)) return { ok: false, error: 'invalid skill' };
  const listed = uiInfo.commands.includes(command);
  if (options.allowPolicyCommands) {
    if (!options.writeApprovalFile) return { ok: false, error: 'write approval required for unlisted commands' };
  } else if (!listed) {
    if (!options.allowUnlistedReadCommands || name !== EDUSEED_PACKAGE) {
      return { ok: false, error: `command not allowed: ${command}` };
    }
    // 读工具跳过 ui 白名单前再校验一次写策略：需要用户确认的写命令不能走读路径。
    const entry = findEduSeedWritePolicy(readEduSeedCommandPolicy(uid), command);
    if (entry && eduSeedWriteNeedsApproval(entry, input.args)) {
      return { ok: false, error: 'write approval required for this EduSeed command' };
    }
  }
  const skills = listPackageSkills(uid, pkg);
  if (!skills.includes(skill)) return { ok: false, error: `skill not in package: ${skill}` };
  let argsJson = '';
  if (input.args !== undefined) {
    try { argsJson = JSON.stringify(input.args); } catch { return { ok: false, error: 'args must be JSON-serializable' }; }
    if (Buffer.byteLength(argsJson, 'utf8') > 512 * 1024) return { ok: false, error: 'args too large' };
  }

  const config = readPluginRuntimeConfig(uid, name);
  // 🔴 凭据解析（模块 A）：授权令牌优先，手工 API Key 兜底。
  //    刷新发生在**这里**（注入前），插件进程只会看到一个有效令牌——
  //    这也是"插件零改动"能成立的原因（环境变量名 EDUSEED_API_KEY 不变）。
  //
  //    放在 run-skill 之前、script 存在性检查之后是有意的：既避免无谓的
  //    网络刷新，又保证"命令真要跑了"才去动令牌。
  let pcDir = PC_ROOT;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { app } = require('electron') as typeof import('electron');
    if (app && app.isPackaged) pcDir = PC_ROOT.replace(/\bapp\.asar\b/, 'app.asar.unpacked');
  } catch { /* not in electron (tests) */ }
  const script = path.join(pcDir, 'bin', 'run-skill.cjs');
  if (!fs.existsSync(script)) return { ok: false, error: 'run-skill.cjs not found' };

  const isEduSeed = name === EDUSEED_PACKAGE;
  const credential = await resolvePluginCredential(uid, name, isEduSeed ? {} : {
    apiKey: config.api_key,
    serverUrl: config.server_url,
  });
  if (generation !== getActiveUserGeneration()) return { ok: false, error: 'session account generation changed' };
  const current = readPackagesRegistry(uid).packages.find(p => p.name === name);
  if (!current?.enabled) return { ok: false, error: 'package not installed or disabled' };
  if (!samePluginInstallation(pkg, current)) return { ok: false, error: 'package installation changed' };
  if (credential.ok === false) {
    // 不静默失败：把原因与"要不要重新连接"一并回给界面（契约 §4）。
    log.warn('plugin credential unavailable', {
      package_name: name,
      reason: credential.reason,
      needs_reauth: credential.needsReauth,
    });
    return {
      ok: false,
      error: credential.message,
      auth_reason: credential.reason,
      needs_reauth: credential.needsReauth,
    };
  }

  const env = buildPackageCommandEnv(uid, pcDir);
  // Platform credentials injected from main only (renderer/iframe never see
  // the key). EDUSEED_* names are exported for the plugin runtime to read.
  //
  // 🔴 身份字段（学生号/角色）优先取**授权**里的绑定。EduSeed 的旧手工
  //    配置已下线，不再把本机残留的学号/角色/班级/课程注入插件。
  //    其他插件仍保留授权绑定优先、手工配置兜底的既有兼容逻辑。
  const bindingPersonId = readPluginOAuth(uid, name).record.tokens?.binding?.person_id;
  const bindingRole = readPluginOAuth(uid, name).record.tokens?.binding?.role;
  const injected: Record<string, string> = {
    EDUSEED_SERVER_URL: credential.serverUrl || (isEduSeed ? '' : config.server_url) || 'http://localhost:3000',
    EDUSEED_API_KEY: credential.apiKey,
  };
  const studentId = bindingPersonId || (isEduSeed ? undefined : config.student_id);
  const role = bindingRole || (isEduSeed ? undefined : config.role);
  options.assertAuthority?.(credential.method, role, studentId, credential.serverUrl);
  if (studentId) {
    injected.EDUSEED_STUDENT_ID = studentId;
  }
  if (role) {
    injected.EDUSEED_ROLE = role;
  }
  if (!isEduSeed && config.cohort) injected.EDUSEED_COHORT = config.cohort;
  if (!isEduSeed && config.course_id) injected.EDUSEED_COURSE_ID = config.course_id;
  Object.assign(env, injected);
  if (options.writeApprovalFile) env.EDUSEED_WRITE_APPROVAL_FILE = options.writeApprovalFile;

  // 🔴 输出脱敏（安全审计 2026-09-21）：凭据是经**子进程环境变量**交给第三方插件脚本的，
  //    脚本（或它 spawn 的任何 shell/python）只要把它打印出来，令牌就会原样进入 stdout，
  //    再经下面几个 return 回流到渲染层 / tool result / 对话记录
  //    （对话记录会同步到 cloud、也可能发给模型服务）。
  //    run-skill.cjs 已在**流层面**脱敏；这里再兜一层，覆盖
  //    `stdio: 'inherit'` 的孙进程直接写 fd（绕过 JS 层 write）的情况。
  const secretValues = [credential.apiKey, ...(isEduSeed ? [] : [config.api_key])].filter(
    (s): s is string => typeof s === 'string' && s.length >= 8,
  );
  const secretForms = [...new Set(secretValues.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]))];
  const redact = (text: string): string => {
    let out = text ?? '';
    for (const s of secretForms) out = out.split(s).join('***REDACTED***');
    return out;
  };

  const args = [script, skill, 'runtime', '--', command];
  if (argsJson) args.push(argsJson);

  const node = process.env.COGSEED_TEST_NODE || process.execPath;
  log.info('plugin runtime invoke', { package_name: name, skill, command });
  const result = await runPackageProcessForTest(node, args, {
    env,
    timeoutMs: RUNTIME_COMMAND_TIMEOUT_MS,
    maxOutputBytes: RUNTIME_COMMAND_MAX_OUTPUT_BYTES,
  });
  if (generation !== getActiveUserGeneration()) return { ok: false, error: 'session account generation changed' };
  const stdout = redact(result.stdout);
  if (result.error) return { ok: false, stdout, error: redact(result.error) };
  if (result.code === 0) {
    const parsed = lastJsonLine(stdout, redact);
    return { ok: true, stdout, result: parsed ? parsed.parsed : null };
  }
  const parsedErr = lastJsonLine(redact(result.stderr) || stdout, redact);
  const error = parsedErr && typeof parsedErr.parsed === 'object'
    ? String((parsedErr.parsed as Record<string, unknown>).error || parsedErr.raw)
    : (result.stderr.trim() || `run-skill exited ${result.code}`);
  return { ok: false, stdout, error: redact(error).slice(0, 4096) };
}

/**
 * Dispatch a bridge invoke call. v1 methods: get-info / runtime / save-config.
 * save-config is routed through the renderer's native config form, but the
 * bridge may also write config when the plugin UI hosts its own onboarding.
 */
export async function dispatchPluginUiInvoke(
  uid: string,
  name: string,
  method: string,
  params: unknown,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  switch (method) {
    case 'get-info': {
      const info = await pluginUiInfo(uid, name);
      return info.ok ? { ok: true, result: info.info } : info;
    }
    case 'runtime':
      return invokePluginRuntime(uid, name, method, params);
    case 'save-config': {
      const saved = await savePluginRuntimeConfig(uid, name, params);
      return saved.ok ? { ok: true, result: { saved: true, identity: saved.identity } } : saved;
    }
    default:
      return { ok: false, error: `unsupported method: ${method}` };
  }
}
