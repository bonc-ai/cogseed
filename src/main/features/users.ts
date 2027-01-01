/**
 * Local-machine user registry + active uid lifecycle.
 *
 * `data/users.json` holds the local profile registry. The persisted field
 * names (`current_user_id`, `users[].user_id`) are historical; hosted builds
 * store the real account uid there while logged in. Dev builds use
 * `dev_current_user_id` so local dev account switches do not overwrite the
 * packaged/prod active profile pointer.
 *
 * Hosted CogSeed uses:
 *   - `anonymous` while logged out.
 *   - the server account uid while logged in.
 *
 * the open-source build still calls `initActiveUser()` without options, so first boot
 * keeps the original 8-digit local id.
 *
 * Boot sequence:
 *   1. Read users.json; if absent, create the first profile id and point the
 *      environment-specific current-user field at it.
 *   2. `activateUser(uid)` mkdir's the uid sub-tree, pins
 *      CORE_AGENT_AUTH_DIR, and clears the relevant caches.
 *   3. From there, every feature uses `getActiveUserId()` to obtain the
 *      current profile id.
 *
 * Currently only one profile id is active at a time. The registry shape already
 * accommodates multi-profile scenarios.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  USERS_FILE,
  WS_ROOT,
  userLocalConfigDir,
  userToolResultsDir,
  ensureUserLayout,
} from '../paths';
import { nowIso, genUserId, safeId, readJsonSync, writeJsonSync } from '../storage';
import { createLogger } from '../logger';
import { sweepToolResults } from '../util/tool-result-cap';
import { migrateLegacySessionIds } from '../util/migrate-session-ids';
import { migrateChatsGhostCleanup } from '../util/migrate-chats-ghost-cleanup';
import { migrateAgentLayout } from '../util/migrate-agent-layout';
import { migrateKbToLocalContexts } from '../util/migrate-kb-to-local';
import { migrateProjectLayoutV4 } from '../util/migrate-project-layout-v4';
import { migrateProjectLayoutV5 } from '../util/migrate-project-layout-v5';
import { migrateSpaceDirNames } from '../util/migrate-space-dir';
import { migrateEduSeedLegacyConfig } from '../util/migrate-eduseed-legacy-config';
import { finishBootMigrationRun, runBootMigration } from '../util/migration-report';
import { scheduleBootBackground } from '../util/boot_init';
import { rekeyUserLocalSecretsAfterLocalIdChange } from '../util/rekey-user-local-secrets';
import { maskId } from '../util/log-redact';

const log = createLogger('users');
const ACCOUNT_FILE_NAME = 'account.json';

export const ANONYMOUS_LOCAL_ID = 'anonymous';

export interface UserRecord {
  /** Historical persisted field name. Hosted builds store the real account uid here. */
  user_id: string;
  created_at: string;
}

interface UsersRegistry {
  current_user_id: string;
  dev_current_user_id: string;
  users: UserRecord[];
}

export interface InitActiveUserOptions {
  /** Hosted CogSeed passes `anonymous`; the open-source build omits this and gets a generated 8-digit uid. */
  defaultLocalId?: string;
}

export interface LegacyAccountLocalIdMigrationResult {
  migrated: boolean;
  from?: string;
  to?: string;
  accountUserId?: string;
  reason?:
    | 'no_registry'
    | 'no_migration_needed'
    | 'no_stored_account'
    | 'target_exists'
    | 'rename_failed';
  error?: string;
}

// ── In-memory active uid ─────────────────────────────────────────────────

let ACTIVE_UID: string | null = null;
// Account authority belongs to this owner, independent of best-effort cache
// eviction hooks or the module loader used to reach downstream stores.
let activeUserGeneration = 0;
let activation = new AbortController();

/** Synchronous end of this activation, including a return to the same uid. */
export function activeUserSignal(): AbortSignal {
  return activation.signal;
}
type CurrentUserField = 'current_user_id' | 'dev_current_user_id';
let CURRENT_USER_FIELD: CurrentUserField = 'current_user_id';

/**
 * Select which persisted pointer this process owns. `index.ts` calls this
 * once during boot before any registry reads. Tests and the open-source build can omit it
 * and keep the historical `current_user_id` behavior.
 */
export function setUseDevCurrentUserId(useDev: boolean): void {
  CURRENT_USER_FIELD = useDev ? 'dev_current_user_id' : 'current_user_id';
}

/**
 * Return the currently-activated user id. Throws if `activateUser()` has not
 * been called — every user-scoped feature must go through `activateUser` in
 * the boot sequence before being usable.
 */
export function getActiveUserId(): string {
  if (!ACTIVE_UID) {
    throw new Error('no active user — activateUser() must run before any user-scoped feature');
  }
  return ACTIVE_UID;
}

/* Read-only process-local activation generation. Capture it before awaits;
 * uid equality alone cannot distinguish A → B → A. Never persisted. */
export function getActiveUserGeneration(): number {
  return activeUserGeneration;
}

/** For tests / diagnostics — has `activateUser` been called yet? */
export function hasActiveUser(): boolean {
  return ACTIVE_UID !== null;
}

// ── Registry IO ──────────────────────────────────────────────────────────

function readRegistry(): UsersRegistry | null {
  if (!fs.existsSync(USERS_FILE)) return null;
  const data = readJsonSync<Partial<UsersRegistry>>(USERS_FILE);
  if (!data || typeof data !== 'object') return null;
  let cur = typeof data.current_user_id === 'string' ? data.current_user_id : '';
  let devCur = typeof data.dev_current_user_id === 'string' ? data.dev_current_user_id : '';
  const users = Array.isArray(data.users) ? data.users.filter(isValidRecord) : [];
  const hasUser = (uid: string) => !!uid && users.some((u) => u.user_id === uid);
  const wanted = CURRENT_USER_FIELD === 'dev_current_user_id' ? devCur : cur;
  const fallback = CURRENT_USER_FIELD === 'dev_current_user_id' ? cur : devCur;
  let active = wanted;
  let migrated = false;

  if (!active || !hasUser(active)) {
    if (!hasUser(fallback)) return null;
    active = fallback;
  }

  if (!hasUser(cur)) {
    cur = active;
    migrated = true;
  }
  if (!hasUser(devCur)) {
    // Migration: older files did not have dev_current_user_id. A dev process may
    // seed itself from the historical current pointer once; a prod process must
    // not manufacture a dev pointer to the prod account during unrelated uid
    // migrations.
    devCur = CURRENT_USER_FIELD === 'dev_current_user_id' ? cur : ANONYMOUS_LOCAL_ID;
    if (!hasUser(devCur)) {
      users.push({ user_id: devCur, created_at: nowIso() });
    }
    migrated = true;
  }

  const reg: UsersRegistry = { current_user_id: cur, dev_current_user_id: devCur, users };
  if (migrated) writeRegistry(reg);
  return reg;
}

function isValidRecord(v: unknown): v is UserRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<UserRecord>;
  return typeof r.user_id === 'string' && safeId(r.user_id) && typeof r.created_at === 'string';
}

function writeRegistry(reg: UsersRegistry): void {
  writeJsonSync(USERS_FILE, reg);
}

function recordForLocalId(localId: string): UserRecord {
  const reg = readRegistry();
  return reg?.users.find((u) => u.user_id === localId) || { user_id: localId, created_at: nowIso() };
}

function otherCurrentUserField(field: CurrentUserField): CurrentUserField {
  return field === 'current_user_id' ? 'dev_current_user_id' : 'current_user_id';
}

function replaceCurrentLocalId(reg: UsersRegistry, from: string, to: string): UsersRegistry {
  if (from === to) return reg;
  const fromRecord = reg.users.find((u) => u.user_id === from);
  const existingTarget = reg.users.find((u) => u.user_id === to);
  const otherField = otherCurrentUserField(CURRENT_USER_FIELD);
  const nextCurrent = reg[CURRENT_USER_FIELD] === from ? to : reg[CURRENT_USER_FIELD];
  const keepFrom = reg[otherField] === from || nextCurrent === from;
  const nextUsers = reg.users.filter((u) => u.user_id !== to && (keepFrom || u.user_id !== from));
  if (keepFrom && !nextUsers.some((u) => u.user_id === from)) {
    nextUsers.push(fromRecord || { user_id: from, created_at: nowIso() });
  }
  nextUsers.push(existingTarget || { user_id: to, created_at: fromRecord?.created_at || nowIso() });
  return {
    current_user_id: CURRENT_USER_FIELD === 'current_user_id' ? nextCurrent : reg.current_user_id,
    dev_current_user_id: CURRENT_USER_FIELD === 'dev_current_user_id' ? nextCurrent : reg.dev_current_user_id,
    users: nextUsers,
  };
}

function localRoot(localId: string): string {
  return path.join(WS_ROOT, localId);
}

export function localIdRootExists(localId: string): boolean {
  if (!safeId(localId)) return false;
  return fs.existsSync(localRoot(localId));
}

export function accountUserIdToLocalId(accountUserId: string): string {
  const localId = String(accountUserId || '');
  if (!safeId(localId)) throw new Error(`invalid account user id: ${String(accountUserId)}`);
  return localId;
}

export function isAnonymousLocalId(localId?: string): boolean {
  return (localId ?? ACTIVE_UID ?? '') === ANONYMOUS_LOCAL_ID;
}

export function readStoredAccountUserIdForLocalId(localId: string): string | null {
  if (!safeId(localId)) return null;
  try {
    const file = path.join(userLocalConfigDir(localId), ACCOUNT_FILE_NAME);
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const accountUserId = obj && typeof obj === 'object' && typeof obj.user_id === 'string'
      ? obj.user_id
      : '';
    if (!accountUserId) return null;
    accountUserIdToLocalId(accountUserId);
    return accountUserId;
  } catch {
    return null;
  }
}

/**
 * Compatibility for hosted builds shipped before account uid directories:
 * if users.json points at any old local id and that directory has a stored
 * logged-in account, rename the directory to the real account uid before
 * account bootstrap reads account.json.
 */
export function migrateLegacyLoggedInLocalIdToAccountLocalId(): LegacyAccountLocalIdMigrationResult {
  const reg = readRegistry();
  if (!reg) return { migrated: false, reason: 'no_registry' };

  const from = reg[CURRENT_USER_FIELD];
  const accountUserId = readStoredAccountUserIdForLocalId(from);
  if (!accountUserId) return { migrated: false, from, reason: 'no_stored_account' };

  let to: string;
  try {
    to = accountUserIdToLocalId(accountUserId);
  } catch (err) {
    return { migrated: false, from, accountUserId, reason: 'no_stored_account', error: (err as Error).message };
  }
  if (to === from) {
    writeRegistry(replaceCurrentLocalId(reg, from, to));
    return { migrated: false, from, to, accountUserId, reason: 'no_migration_needed' };
  }

  const fromRoot = localRoot(from);
  const toRoot = localRoot(to);
  if (fs.existsSync(toRoot)) {
    writeRegistry(replaceCurrentLocalId(reg, from, to));
    log.warn('legacy logged-in uid target already exists; switched registry without rename', { from: maskId(from), to: maskId(to) });
    return { migrated: false, from, to, accountUserId, reason: 'target_exists' };
  }

  try {
    fs.renameSync(fromRoot, toRoot);
    rekeyUserLocalSecretsAfterLocalIdChange({ fromLocalId: from, toLocalId: to, accountUserId });
    writeRegistry(replaceCurrentLocalId(reg, from, to));
    log.info('legacy logged-in directory migrated to account uid', { from: maskId(from), to: maskId(to) });
    return { migrated: true, from, to, accountUserId };
  } catch (err) {
    log.warn('legacy logged-in uid migration failed', { from: maskId(from), to: maskId(to), error: (err as Error).message });
    return { migrated: false, from, to, accountUserId, reason: 'rename_failed', error: (err as Error).message };
  }
}

// ── Activation ───────────────────────────────────────────────────────────

/**
 * Activate `uid` as the live user for this process:
 *   - mkdir the full `<uid>/{cloud,local}/*` skeleton.
 *   - Point `CORE_AGENT_AUTH_DIR` at `<uid>/local/config/`. core-agent's
 *     `resolveAuthDir()` reads the env var on every call, so runtime
 *     switching is safe.
 *   - Clear the relevant module-level caches (session-store, auth,
 *     config).
 *   - Write the environment-specific current-user pointer back to users.json.
 *
 * Callers are typically `boot` and account login/logout transitions.
 */
export function activateUser(uid: string): void {
  if (!safeId(uid)) throw new Error(`invalid user id: ${String(uid)}`);

  ensureUserLayout(uid);

  // Bound the machine-local Result Store on user activation: purge entries
  // older than 7 days, then evict oldest remaining session entries above the
  // default 1GB quota. Best-effort; failure must not block activation. These
  // are CLI/local-agent outputs. Resumable core-agent refs live beside their
  // cloud session and are deleted with that conversation's lifecycle.
  try { sweepToolResults(userToolResultsDir(uid), 7); }
  catch (err) { log.warn('sweepToolResults failed', { uid: maskId(uid), error: (err as Error).message }); }

  // Strip legacy session_id prefixes (aiteam- / cogseed-) once.
  // Idempotent: after the stamp lands, subsequent startups are no-ops.
  // See util/migrate-session-ids.ts for details.
  runBootMigration(uid, 'session-ids', () => migrateLegacySessionIds(uid));

  // Agent layout migration: `agents/<aid>.json` →
  // `agents/<aid>/agent.json`, and `meta/<aid>/*` →
  // `agents/<aid>/meta/*`. Likewise idempotent + stamped. See
  // util/migrate-agent-layout.ts + docs/plans/agent-as-directory.md.
  runBootMigration(uid, 'agent-layout', () => migrateAgentLayout(uid));

  // KB vector store moved from cloud/contexts/.kb → local/contexts/.kb
  // (multi-device-sync batch 2 — index is machine-private, never crosses
  // devices). Idempotent + stamped. See util/migrate-kb-to-local.ts.
  runBootMigration(uid, 'kb-to-local', () => migrateKbToLocalContexts(uid));

  // v4 project-contained layout: move project-scoped conversations,
  // automation tasks, sessions, attachments/artifacts, and project Library
  // files under projects/<pid>/... before feature modules start using paths.
  runBootMigration(uid, 'project-layout-v4', () => migrateProjectLayoutV4(uid));

  // v5 space-scoped layout (删项目层，空间化重构阶段 0)：把有 space_id 的项目的
  // 会话/会话状态/附件/产物搬到 cloud/spaces/<sid>/... 并把会话索引 space_id 落地。
  // 幂等（marker + 加锁）。🔴 注意：本迁移搬完文件后，执行路径（conversationLayout /
  // resolveProjectScope）仍在读 projects/，需阶段 4（T4.1）改空间根后才能对外——
  // 中间态（阶段 0~3）若对真实数据启动，已绑定空间的会话会暂时不可见。开发期勿对
  // 真实数据跑完整 app，或用全新 uid 验证。
  runBootMigration(uid, 'project-layout-v5', () => migrateProjectLayoutV5(uid));

  // 空间内容目录命名迁移：`spaces/<sid>/` → `spaces/<空间名>/`（`.space-id` 标记
  // 绑定归属，访达/资源管理器目录名与空间名一致）。幂等：有标记的目录直接跳过。
  // 放在 v5 之后——v5 搬移可能新建 `<sid>` 目录，随后统一改名。
  runBootMigration(uid, 'space-dir-names', () => migrateSpaceDirNames(uid));

  // EduSeed 旧版手工 API Key / 可编辑平台地址已下线：清理本地残留，只保留
  // OAuth 授权、教育 BOT 与历史。幂等，已执行过的用户直接跳过。
  runBootMigration(uid, 'eduseed-legacy-config', () => migrateEduSeedLegacyConfig(uid));

  // Convert old sync ghosts (index row exists, jsonl already gone) into
  // record-level tombstones so the new merge logic can propagate the delete.
  // Runs after project-layout migration so project-scoped rows are checked
  // in their new `projects/<pid>/chats/` home.
  runBootMigration(uid, 'chats-ghost-cleanup', () => migrateChatsGhostCleanup(uid));

  // 统一上报：一条摘要 + <uid>/local/migrations-report.json
  finishBootMigrationRun(uid);

  // Pin core-agent's auth/state dir to this uid's local/config/.
  // `resolveAuthDir()` re-reads this env var on every call (see
  // core-agent/src/auth/store.ts::resolveAuthDir), so switching at runtime is
  // safe — we just need to flush any downstream in-memory caches after.
  process.env.CORE_AGENT_AUTH_DIR = userLocalConfigDir(uid);

  // Invalidate downstream caches (best-effort; modules may not be loaded yet).
  try {
    const store = require('../model/core-agent/session-store');
    if (typeof store?._evictAll === 'function') store._evictAll();
  } catch { /* not loaded yet */ }
  try {
    const cognitionStore = require('./cognition_kernel/store');
    if (typeof cognitionStore?.clearCognitionStoreReadCache === 'function') cognitionStore.clearCognitionStoreReadCache();
  } catch { /* not loaded yet */ }
  try {
    const kstarCutover = require('./kstar/kstar-legacy-cutover-migrate');
    if (typeof kstarCutover?.resetKstarLegacyCutoverMigrationCache === 'function') kstarCutover.resetKstarLegacyCutoverMigrationCache();
  } catch { /* not loaded yet */ }
  try {
    const pinnedContext = require('./cognition/pinned-context');
    if (typeof pinnedContext?.resetPinnedContextMigrationCache === 'function') pinnedContext.resetPinnedContextMigrationCache();
  } catch { /* not loaded yet */ }
  try {
    const runner = require.cache[require.resolve('../model/core-agent/runner')];
    if (runner && typeof (runner.exports as any)?.invalidateConfig === 'function') {
      (runner.exports as any).invalidateConfig();
    }
  } catch { /* not loaded yet */ }

  ACTIVE_UID = uid;
  activeUserGeneration++;
  const outgoing = activation;
  activation = new AbortController();
  outgoing.abort();

  // Persist the current-user flip for this environment.
  const reg = readRegistry();
  if (reg) {
    if (reg[CURRENT_USER_FIELD] !== uid) {
      reg[CURRENT_USER_FIELD] = uid;
      if (!reg.users.some((u) => u.user_id === uid)) {
        reg.users.push({ user_id: uid, created_at: nowIso() });
      }
      writeRegistry(reg);
    }
  } else {
    writeRegistry({
      current_user_id: uid,
      dev_current_user_id: uid,
      users: [{ user_id: uid, created_at: nowIso() }],
    });
  }

  log.info('active user changed', { userId: maskId(uid) });
  if (process.env.NODE_ENV !== 'test') {
    const generation = activeUserGeneration;
    scheduleBootBackground('assistants:recover-confirmed-creations', async signal => {
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      const creator = await import('./personal_bot_creation');
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      await creator.recoverPendingPersonalAssistantCreations(uid, signal);
    }, 0, { resourceClass: 'disk', preferIdle: true });
    scheduleBootBackground('groups:recover-confirmed-creations', async signal => {
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      const groups = await import('./group_chat/create-group');
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      await groups.recoverPendingGroups(uid, signal);
    }, 0, { resourceClass: 'disk', preferIdle: true });
    scheduleBootBackground('workspaces:recover-confirmed-creations', async signal => {
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      const workspaces = await import('./personal_bot_workspace');
      if (signal?.aborted || ACTIVE_UID !== uid || activeUserGeneration !== generation) return;
      await workspaces.recoverPendingWorkspaces(uid, signal);
    }, 0, { resourceClass: 'disk', preferIdle: true });
  }
}

/**
 * Boot-time entrypoint — read users.json and activate this environment's
 * current-user pointer. If none exists, activate `defaultLocalId` (hosted:
 * anonymous) or generate the legacy 8-digit uid (the open-source build).
 */
export function initActiveUser(opts: InitActiveUserOptions = {}): UserRecord {
  const reg = readRegistry();
  if (reg) {
    const activeUid = reg[CURRENT_USER_FIELD];
    const rec = reg.users.find((u) => u.user_id === activeUid) || {
      user_id: activeUid,
      created_at: nowIso(),
    };
    activateUser(rec.user_id);
    return rec;
  }
  // First boot — no registry yet.
  const firstLocalId = opts.defaultLocalId || genUserId();
  if (!safeId(firstLocalId)) throw new Error(`invalid default local id: ${String(firstLocalId)}`);
  const rec: UserRecord = { user_id: firstLocalId, created_at: nowIso() };
  activateUser(rec.user_id);
  log.info('first-boot: created user', { userId: maskId(rec.user_id) });
  return rec;
}

export function switchToAccountLocalId(accountUserId: string): UserRecord {
  const localId = accountUserIdToLocalId(accountUserId);
  const current = ACTIVE_UID;
  if (current && current !== localId && isAnonymousLocalId(current) && !localIdRootExists(localId)) {
    const reg = readRegistry();
    const fromRoot = localRoot(current);
    const toRoot = localRoot(localId);
    try {
      if (fs.existsSync(fromRoot)) {
        fs.renameSync(fromRoot, toRoot);
        rekeyUserLocalSecretsAfterLocalIdChange({ fromLocalId: current, toLocalId: localId, accountUserId });
        if (reg) writeRegistry(replaceCurrentLocalId(reg, current, localId));
        log.info('anonymous directory adopted by account uid', { from: maskId(current), to: maskId(localId) });
      }
    } catch (err) {
      log.warn('anonymous directory adoption failed; falling back to account uid activation', {
        from: maskId(current),
        to: maskId(localId),
        error: (err as Error).message,
      });
    }
  }
  activateUser(localId);
  return recordForLocalId(localId);
}

export function switchToAnonymousLocalId(): UserRecord {
  const current = ACTIVE_UID;
  if (current === ANONYMOUS_LOCAL_ID) return recordForLocalId(ANONYMOUS_LOCAL_ID);
  if (current && current !== ANONYMOUS_LOCAL_ID) {
    const anonymousRoot = localRoot(ANONYMOUS_LOCAL_ID);
    try {
      fs.rmSync(anonymousRoot, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    } catch (err) {
      log.warn('fresh anonymous directory reset failed; reusing existing directory', {
        root: anonymousRoot,
        error: (err as Error).message,
      });
    }
  }
  activateUser(ANONYMOUS_LOCAL_ID);
  return recordForLocalId(ANONYMOUS_LOCAL_ID);
}

/**
 * Back-compat shim for callers still on the old name. New code should
 * use `initActiveUser()` in the boot path and `getActiveUserId()` elsewhere.
 */
export async function getOrCreateSelfUser(): Promise<UserRecord> {
  if (hasActiveUser()) {
    const reg = readRegistry();
    const rec = reg?.users.find((u) => u.user_id === getActiveUserId());
    return rec || { user_id: getActiveUserId(), created_at: nowIso() };
  }
  return initActiveUser();
}
