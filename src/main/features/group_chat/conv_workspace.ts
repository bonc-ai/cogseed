/**
 * Per-conversation workspace subdirectory resolver.
 *
 * Semantics:
 *   - Lazy: execution resolution persists the subdirectory choice, but tools
 *     create it only when needed. Read-only resolution never persists or moves
 *     anything. Legacy conversations may still use the workspace root.
 *   - Frozen: once chosen and persisted to `state.json::workspace_dir`, the
 *     subdir basename is never re-derived. Renaming the conv title later
 *     does NOT move the directory.
 *   - Read roots come only from conversation membership and current workspace
 *     selections; a produced-file path cannot grant itself access.
 *
 * New implicit names are neutral and derived only from cid, so read-only
 * previews and first execution agree across title/date changes and concurrent
 * directory creation. Existing frozen names and their migrations stay intact.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { canonicalizePath, isSystemTmpDir, isPathAllowed } from '../../util/path-sandbox';
import { spaceWorkspaceDir } from '../../paths';
import { getWorkspacePath, getWorkspacePathReadOnly } from '../user_workspace';
import { getConversation, type Conversation } from '../chats';
import { readState, replaceWorkspaceDir, setWorkspaceDirOnce } from './state';
import { PLACEHOLDER_TITLES } from './conv_title';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.conv_workspace');

const MAX_SLUG_LEN = 32;

// Windows reserved device names (case-insensitive). A directory bearing
// any of these names cannot be created on Windows — fall back rather than
// fight the OS.
const WINDOWS_RESERVED: ReadonlySet<string> = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const ILLEGAL_CHARS_RE = /[\\/:*?"<>|]/g;

/** Share the execution resolver's explicit-selection contract with read-only
 * consumers. A stale, implicit or system/temp-root binding grants no access. */
export function existingExplicitWorkspace(state: { coding_project_dir?: string; coding_project_dir_explicit?: boolean }): string | undefined {
  const dir = state.coding_project_dir;
  if (state.coding_project_dir_explicit !== true || !dir || !path.isAbsolute(dir)) return undefined;
  try {
    if (fs.statSync(dir).isDirectory() && !isSystemTmpDir(canonicalizePath(dir))) return dir;
  } catch { /* Missing or inaccessible selections are not effective roots. */ }
  return undefined;
}

/** Existing authorization roots for a persisted conversation result. Unlike
 * getConversationWorkspacePath, this neither chooses/persists a slug nor
 * creates or migrates directories. Personal conversations grant only their
 * current read-only resolved scope. Ordinary conversations retain the legacy
 * default/project, space and explicit-selection union. Attachments are scoped by the
 * caller. A missing conversation grants no filesystem access. */
export async function getConversationWorkspaceReadRoots(uid: string, cid: string, current?: Readonly<Conversation>): Promise<string[]> {
  // Source-admitted callers can supply the authoritative row without invoking
  // UI enrichment. Existing callers retain their original lookup/union.
  const conversation = current ?? await getConversation(uid, cid);
  if (!conversation) return [];
  if (conversation.personal_bot_agent_id && !conversation.space_id) {
    const { getPersonalAssistantDirectory } = await import('../agents');
    if (getPersonalAssistantDirectory(uid, conversation.personal_bot_agent_id)) {
      const scoped = await resolveReceptionWorkspaceReadOnly(uid, cid, conversation);
      return scoped ? [scoped.root] : [];
    }
  }
  if (conversation.personal_bot_agent_id) {
    try {
      const scoped = await resolveReceptionWorkspaceReadOnly(uid, cid, conversation);
      return scoped ? [scoped.root] : [];
    } catch { return []; /* Unreadable personal scope grants no fallback roots. */ }
  }
  const roots = [getWorkspacePath(uid, conversation.project_id || undefined)];
  if (conversation.space_id) roots.push(spaceWorkspaceDir(uid, conversation.space_id));
  try {
    const explicit = existingExplicitWorkspace(await readState(uid, cid));
    if (explicit) roots.push(explicit);
  } catch { /* Unreadable state cannot grant an explicit root. */ }
  return [...new Set(roots.filter(Boolean))];
}

/** Legacy title slug derivation; new implicit workspaces use cid names. */
export function slugifyConvTitle(rawTitle: string | undefined | null): string {
  if (!rawTitle) return '';
  let s = rawTitle.trim();
  if (!s) return '';
  if (PLACEHOLDER_TITLES.has(s)) return '';

  // 1. Replace Windows-illegal punctuation with '-' so it shows up as a
  //    separator instead of disappearing.
  s = s.replace(ILLEGAL_CHARS_RE, '-');

  // 2. Collapse any whitespace (incl. newlines / tabs) to single '-'.
  s = s.replace(/\s+/g, '-');

  // 3. Drop control + ASCII punctuation we don't want to keep. Allowlist:
  //      [a-zA-Z0-9_-]  ASCII alnum + underscore + hyphen
  //      \p{L}          any-language Unicode letter (covers CJK, Cyrillic, Arabic, …)
  //      \p{N}          any-language Unicode number
  s = s.replace(/[^\p{L}\p{N}_\-]/gu, '');

  // 4. ASCII letters → lowercase (FS portability). Non-ASCII letters have
  //    no case to lose.
  s = s.replace(/[A-Z]/g, (c) => c.toLowerCase());

  // 5. Collapse runs of '-' and trim leading/trailing '-' or '.'.
  s = s.replace(/-+/g, '-');
  s = s.replace(/^[-.]+|[-.]+$/g, '');

  // 6. Length cap.
  if (s.length > MAX_SLUG_LEN) s = s.slice(0, MAX_SLUG_LEN).replace(/-+$/, '');

  if (!s) return '';
  if (WINDOWS_RESERVED.has(s.toLowerCase())) return '';
  return s;
}

/** Pure naming: no title, uid, date, or filesystem-dependent suffix. */
function implicitWorkspaceDir(cid: string): string {
  return `chat-${createHash('sha256').update(cid).digest('hex').slice(0, 16)}`;
}

/** Return a slug with collisions resolved by `-2` / `-3` / ... suffixing.
 *  Treats an existing dir of the same name as a collision (likely produced
 *  by a different conv with the same title). */
function uniquifySlug(workspaceRoot: string, slug: string): string {
  if (!fs.existsSync(path.join(workspaceRoot, slug))) return slug;
  for (let n = 2; n < 10000; n++) {
    const candidate = `${slug}-${n}`;
    if (!fs.existsSync(path.join(workspaceRoot, candidate))) return candidate;
  }
  return `${slug}-${Date.now()}`;
}

/** 会话工作区随空间归属迁移，解绑、换空间、删除空间均保留文件。
 *  fromSpaceId/toSpaceId：null = userWorkSpace 根；非空 = 空间工作区目录。
 *  依据 state.workspace_dir（相对 slug）计算新旧落点；同盘 rename，跨设备 copy+rm。
 *  幂等：源不存在 → 跳过不搬；目标 slug 被占用 → 选择唯一后缀，避免覆盖/串目录。
 *  失败只告警（文件留旧位置，由惰性迁移兜底）。 */
export async function migrateConversationWorkspace(
  uid: string,
  cid: string,
  fromSpaceId: string | null,
  toSpaceId: string | null,
): Promise<{ moved: boolean }> {
  let workspaceDir: string | undefined;
  try {
    const st = await readState(uid, cid);
    workspaceDir = st.workspace_dir;
  } catch { /* no state */ }
  if (!workspaceDir) return { moved: false };

  // 目标空间绑定了本地项目目录 → 该空间在用户自己的目录里原地工作，没有"空间
  // 工作区子目录"可搬。搬过去只会把文件藏进一个不再被当作 cwd 的目录里。
  if (toSpaceId && await _resolveSpaceProjectDir(uid, toSpaceId)) return { moved: false };

  const { spaceWorkspaceDir } = await import('../../paths');
  const from = fromSpaceId
    ? path.join(spaceWorkspaceDir(uid, fromSpaceId), workspaceDir)
    : path.join(getWorkspacePath(uid), workspaceDir);
  const destinationRoot = toSpaceId
    ? spaceWorkspaceDir(uid, toSpaceId)
    : getWorkspacePath(uid);
  const intendedTo = path.join(destinationRoot, workspaceDir);
  if (path.resolve(from) === path.resolve(intendedTo)) return { moved: false };
  if (!fs.existsSync(from)) return { moved: false };
  const destinationSlug = uniquifySlug(destinationRoot, workspaceDir);
  const to = path.join(destinationRoot, destinationSlug);

  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  } catch (err) {
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
      fs.rmSync(from, { recursive: true, force: true });
    } catch (err2) {
      log.warn(`migrate conv workspace failed cid=${cid}: ${(err2 as Error).message}`);
      return { moved: false };
    }
  }

  if (destinationSlug !== workspaceDir) {
    try {
      const persisted = await replaceWorkspaceDir(uid, cid, workspaceDir, destinationSlug);
      if (persisted.workspace_dir !== destinationSlug) {
        log.warn(`workspace slug changed during migration cid=${cid}; moved files remain at dir=${destinationSlug}`);
        return { moved: false };
      }
    } catch (err) {
      log.warn(`persist migrated workspace slug failed cid=${cid}: ${(err as Error).message}`);
      return { moved: false };
    }
  }

  log.info(`migrated conv workspace uid=${uid} cid=${cid} ${fromSpaceId ?? 'user'}->${toSpaceId ?? 'user'} dir=${destinationSlug}`);
  return { moved: true };
}

/**
 * 只读解析「这次接待会用到哪一个目录」（T4 / D4 单根契约）。
 *
 * 按执行优先级只读预览，不持久化选择——不选
 * slug、不建目录、不迁移、不改 state。预览与确认前的展示用它，执行仍以
 * `marker.workspace`（确认时写入的单一根）为准。
 *
 * 优先级与既有解析器一致：显式目录（已存在且不是系统临时目录）→ 空间/项目根
 * → 已冻结的 `workspace_dir` → 仅按 cid 派生的中性目录名。
 * 无会话记录或显式选择已失效时返回 null，不回落到更宽的目录。
 */
export async function resolveReceptionWorkspaceReadOnly(
  uid: string,
  cid: string,
  current?: Readonly<Conversation>,
  options: { includeLogicalRoot?: boolean } = {},
): Promise<{ root: string; source: 'explicit' | 'space' | 'project' | 'default'; logicalRoot?: string } | null> {
  const conversation = current ?? await getConversation(uid, cid);
  if (!conversation) return null;
  const state = await readState(uid, cid, current ? conversation.project_id || null : undefined);
  let personalSpaceProjectDir: string | undefined;
  let personalSpaceLogicalDir: string | undefined;
  if (conversation.personal_bot_agent_id && conversation.space_id) {
    const { safeId } = await import('../../storage');
    const { getSpace, normaliseSpaceProjectDir } = await import('../spaces');
    if (!safeId(conversation.space_id)) return null;
    const space = await getSpace(uid, conversation.space_id);
    // A live explicit selection may override the space folder, but cannot
    // revive a deleted space. Revalidate a configured binding; genuine absence
    // uses this space's own implicit workspace, never another scope's root.
    if (!space) return null;
    if (state.coding_project_dir_explicit !== true) {
      let configuredProjectDir: unknown = space.project_dir;
      if (configuredProjectDir === undefined) {
        // getSpace normalizes malformed fields to undefined. Distinguish that
        // from actual absence before permitting an unbound implicit workspace.
        const { readJson } = await import('../../storage');
        const { spaceMetaFile } = await import('../../paths');
        const stored = await readJson<Record<string, unknown>>(spaceMetaFile(uid, conversation.space_id));
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
        configuredProjectDir = stored.project_dir;
      }
      if (configuredProjectDir !== undefined) {
        const checked = normaliseSpaceProjectDir(configuredProjectDir);
        if (!checked.ok) return null;
        personalSpaceProjectDir = checked.path;
        personalSpaceLogicalDir = (configuredProjectDir as string).trim();
      }
    }
  }
  // A reception must fail closed on a broken explicit selection, rather than
  // borrowing the ordinary execution resolver's missing-directory fallback.
  if (state.coding_project_dir_explicit === true) {
    const explicit = existingExplicitWorkspace(state);
    return explicit ? {
      root: canonicalizePath(explicit), source: 'explicit',
      ...(options.includeLogicalRoot ? { logicalRoot: explicit } : {}),
    } : null;
  }
  if (conversation.personal_bot_agent_id && !conversation.space_id) {
    const { getPersonalAssistantDirectory } = await import('../agents');
    const directory = getPersonalAssistantDirectory(uid, conversation.personal_bot_agent_id);
    if (directory) {
      const root = existingExplicitWorkspace({ coding_project_dir: directory, coding_project_dir_explicit: true });
      return root ? { root: canonicalizePath(root), source: 'explicit',
        ...(options.includeLogicalRoot ? { logicalRoot: root } : {}) } : null;
    }
  }
  if (personalSpaceProjectDir) return {
    root: personalSpaceProjectDir, source: 'space',
    ...(options.includeLogicalRoot ? { logicalRoot: personalSpaceLogicalDir } : {}),
  };
  const projectId = conversation.project_id || undefined;
  const spaceId = conversation.space_id || undefined;
  if (spaceId) {
    const { safeId } = await import('../../storage');
    const { getSpace } = await import('../spaces');
    if (!safeId(spaceId) || !(await getSpace(uid, spaceId))) return null;
  }
  const root = spaceId ? spaceWorkspaceDir(uid, spaceId) : getWorkspacePathReadOnly(uid, projectId);
  const source = spaceId ? 'space' : (projectId ? 'project' : 'default');
  let slug = state.workspace_dir;
  if (slug && (slug === '.' || slug === '..' || /[\\/]/.test(slug) || path.isAbsolute(slug))) return null;
  if (!slug) slug = implicitWorkspaceDir(cid);
  const target = path.join(root, slug);
  if (!isPathAllowed(target, [root])) return null;
  // Opt-in provenance for a retained host lease. Keep the actual selected
  // lexical landing before realpath resolution, including an implicit slug
  // that may itself be a symlink. Existing callers retain their result shape.
  return { root: canonicalizePath(target), source, ...(options.includeLogicalRoot ? { logicalRoot: target } : {}) };
}

/** 空间绑定的本地项目目录：可用时返回该绝对路径，否则 null（回退空间工作区）。
 *
 *  语义：空间创建时绑定、空间内所有会话共享；会话级 `coding_project_dir`
 *  仍然更具体、优先级更高。每次解析都重读一次空间元数据（小 JSON）而不是
 *  加缓存——绑定/解绑/目录消失必须立刻生效，宁可多一次读盘也不要陈旧工作区。 */
async function _resolveSpaceProjectDir(uid: string, spaceId: string): Promise<string | null> {
  try {
    const { getSpace, isUsableSpaceProjectDir } = await import('../spaces');
    const space = await getSpace(uid, spaceId);
    const bound = space?.project_dir;
    if (!bound) return null;
    if (isUsableSpaceProjectDir(bound)) return bound;
    log.warn(`space project_dir unusable — falling back to space workspace sid=${spaceId} dir=${bound}`);
    return null;
  } catch (err) {
    log.warn(`space project_dir resolve failed sid=${spaceId}: ${(err as Error).message}`);
    return null;
  }
}

/** Resolve the execution directory, persisting a stable slug when needed.
 * Missing conversation records retain the legacy root-workspace contract.
 * The slug directory is created by producing tools, not by slug selection;
 * an existing legacy directory may be migrated to its current space here. */
export async function getConversationWorkspacePath(uid: string, cid: string): Promise<string> {
  let conversation: Conversation | null;
  try {
    conversation = await getConversation(uid, cid);
  } catch (err) {
    log.warn(`getConversation failed cid=${cid}: ${(err as Error).message} — falling back to root`);
    return getWorkspacePath(uid);
  }
  return workspaceForConversation(uid, cid, conversation);
}

/** Capture membership and cwd together. An unreadable conversation cannot
 * grant a fallback execution directory. Missing legacy records still can. */
export async function resolveTurnWorkspace(uid: string, cid: string) {
  const conversation = await getConversation(uid, cid);
  const workingDir = await workspaceForConversation(uid, cid, conversation);
  return { conversation, workingDir };
}

async function workspaceForConversation(uid: string, cid: string, conversation: Conversation | null): Promise<string> {
  if (!conversation) return getWorkspacePath(uid);
  const isPersonalBot = !!conversation.personal_bot_agent_id;
  const projectId = typeof conversation.project_id === 'string' && conversation.project_id || undefined;
  const spaceId = typeof conversation.space_id === 'string' && conversation.space_id || undefined;

  // Resolve fixed personal space authority before touching any legacy
  // fallback root, slug persistence or workspace migration. Reuse the same
  // read-only decision as result readers rather than provisioning a fallback.
  if (isPersonalBot && spaceId) {
    const scoped = await resolveReceptionWorkspaceReadOnly(uid, cid, conversation);
    if (!scoped) {
      throw new Error('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE: choose the working folder again');
    }
    return scoped.root;
  }

  // 空间会话 → 空间工作区根（产物按空间分开存放）
  let root: string;
  if (spaceId) {
    root = spaceWorkspaceDir(uid, spaceId);
  } else {
    root = getWorkspacePath(uid, projectId);
  }

  // 导入会话 / 详情页自定义：coding_project_dir（绝对路径，原始 Agent 项目
  // 目录）优先——Agent 工具与文件列表都以它为准。目录已不存在时防御性
  // 回退到会话工作区（工具不在缺失目录跑）；系统/临时目录（旧版误绑定
  // $TMPDIR 等）同样回退，避免把系统临时文件当工作区。文件列表单独读
  // coding_project_dir 向用户如实显示「已被移动或删除」并引导重新选择。
  const state = await readState(uid, cid).catch((error: unknown) => {
    if (isPersonalBot) throw error;
    return undefined;
  });
  const explicit = state && existingExplicitWorkspace(state);
  if (explicit) return explicit;
  if (state?.coding_project_dir_explicit === true) {
    if (isPersonalBot) {
      throw new Error('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE: choose the working folder again');
    }
    if (state.coding_project_dir && path.isAbsolute(state.coding_project_dir)) {
      log.warn(`coding_project_dir missing or system/tmp cid=${cid} dir=${state.coding_project_dir} — using default workspace for execution`);
    }
  }
  if (isPersonalBot && !spaceId && conversation.personal_bot_agent_id) {
    const { getPersonalAssistantDirectory } = await import('../agents');
    const directory = getPersonalAssistantDirectory(uid, conversation.personal_bot_agent_id);
    if (directory) {
      const root = existingExplicitWorkspace({ coding_project_dir: directory, coding_project_dir_explicit: true });
      if (!root) throw new Error('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE: choose the working folder again');
      return canonicalizePath(root);
    }
  }

  // 空间绑定的本地项目目录（Codex 式工作区）：空间级默认，在用户自己的项目里
  // 原地工作、不复制。优先级：会话显式 coding_project_dir > 空间绑定 > 空间工作区子目录
  // —— 显式选择永远最具体，空间绑定只是这层空间的默认值。
  // 目录被删 / 外接盘未挂载 → 回退空间工作区：绝不让会话跑在一个不存在的 cwd 上。
  if (spaceId) {
    const bound = await _resolveSpaceProjectDir(uid, spaceId);
    if (bound) return bound;
  }

  // Fast path: state already has a workspace_dir baked in.
  const cur = await readState(uid, cid);
  if (cur.workspace_dir) {
    const target = path.join(root, cur.workspace_dir);
    // 惰性迁移：空间会话旧工作区在 userWorkSpace/<dir>（迁移前根），搬到空间目录。
    // 幂等：新路径存在即跳过；同盘 rename，跨设备 copy+rm；失败只告警不阻断。
    // 防串保护：历史目录可能被多个会话共用（旧 slug 冲突，如两会话同标题共用「你好」）——
    // 若 legacy 目录含「非本会话 produced 记录」的文件，说明是共享目录，只搬本会话
    // produced 文件（不搬整个目录，避免把别的会话产物搬错空间）。
    if (spaceId && !fs.existsSync(target)) {
      const legacy = path.join(getWorkspacePath(uid), cur.workspace_dir);
      if (fs.existsSync(legacy)) {
        const moveEntry = (from: string, to: string): void => {
          try {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.renameSync(from, to);
          } catch {
            try { fs.cpSync(from, to, { recursive: true }); fs.rmSync(from, { recursive: true, force: true }); } catch { /* best effort */ }
          }
        };
        // 收集本会话 produced 记录的文件名（确定归属）
        const producedNames = new Set<string>();
        try {
          const { getMessages } = await import('../chats');
          const messages = await getMessages(uid, cid, 1000);
          for (const m of messages) {
            for (const p of m.produced || []) {
              if (typeof p === 'string' && p) producedNames.add(path.basename(p));
            }
          }
        } catch { /* 读消息失败 → 走整目录迁移 */ }
        const isShared = producedNames.size > 0
          && fs.readdirSync(legacy).some((name) => !name.startsWith('.') && !producedNames.has(name));
        if (isShared) {
          // 共享目录：只搬本会话 produced 文件
          let moved = 0;
          for (const name of producedNames) {
            const from = path.join(legacy, name);
            if (fs.existsSync(from)) { moveEntry(from, path.join(target, name)); moved += 1; }
          }
          log.info(`migrated shared space conv workspace (produced-only) uid=${uid} sid=${spaceId} cid=${cid} dir=${cur.workspace_dir} moved=${moved}`);
        } else {
          try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.renameSync(legacy, target);
            log.info(`migrated space conv workspace uid=${uid} sid=${spaceId} cid=${cid} dir=${cur.workspace_dir} -> space root`);
          } catch (err) {
            try {
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.cpSync(legacy, target, { recursive: true });
              fs.rmSync(legacy, { recursive: true, force: true });
              log.info(`migrated space conv workspace (copy) uid=${uid} sid=${spaceId} cid=${cid} dir=${cur.workspace_dir}`);
            } catch (err2) {
              log.warn(`migrate space conv workspace failed cid=${cid}: ${(err2 as Error).message}`);
            }
          }
        }
      }
    }
    return target;
  }

  const slug = implicitWorkspaceDir(cid);

  // Persist the choice. setWorkspaceDirOnce is idempotent: if a concurrent
  // call beat us to it, our slug is dropped and we re-read the winner. The
  // directory is NOT created here — see the function-level comment above.
  const persisted = await setWorkspaceDirOnce(uid, cid, slug);
  const finalSlug = persisted.workspace_dir || slug;
  log.info(`cid=${cid} workspace_dir=${finalSlug} (lazy-mkdir)`);
  return path.join(root, finalSlug);
}
