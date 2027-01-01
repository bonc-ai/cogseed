/**
 * 「转为我的版本」—— 把一份 Hub 官方副本派生为用户自定义（认知）Skill，**原件保留**。
 *
 * 契约：SKILL 处理规则「转为认知技能不删除原件：原件继续接收上游更新，认知副本独立改进，
 * 两份并存」。本模块只做**编排**：内容复制与自定义 Skill 落地复用既有能力
 * （`skills.ts::adoptCustomSkillFromStagedTree`），不新增第二套 Skill 身份或命名空间。
 *
 * ## 顺序
 *
 * ```
 * ① 提示后果 → 用户确认        ← 未确认不动任何磁盘状态
 * ② 记派生意图（intent journal） ← 只记意图，不记内容
 * ③ 从【版本副本】复制内容树到暂存 ← 官方安装树原封不动
 * ④ 原子提升为自定义 Skill      ← 写 forked_from，指向原件
 * ⑤ 清除派生意图
 * ```
 *
 * ## 两份并存
 *
 * 官方副本（`local/marketplace/skills/<content_id>`）始终保留，继续接收 Hub 上游更新；
 * 认知副本（`cloud/skills/<customId>`）独立改进。两者 id 不同（`customId` 恒不等于
 * `content_id`），显示名也不同——认知副本带 `-my-version` 后缀，避免模型提示按显示名
 * 去重时被官方副本遮蔽（来源排序 builtin/platform 先于 custom）。`forked_from` 记录
 * 副本指向的原件与版本，供夜间链路提案整合上游更新，不静默覆盖。
 *
 * ## 派生之后与 Hub 的隔离
 *
 * 隔离是**结构性**的：派生副本的 id 是新生成的自定义 id，与 `content_id` 不同名，
 * 因此 `isHubManagedContent()` 对它恒为 false —— 更新、停用、pin 来源分派与
 * `hub_content_used` 全都判定不到它。原件则继续按 Hub 内容正常更新。
 *
 * ## 崩溃恢复
 *
 * 意图在 ② 已落盘，版本副本按 FR-048 不随卸载删除。③④ 之间崩溃时，启动恢复扫描凭
 * 意图与仍可校验的版本副本接着把复制与提升做完；版本副本也不在了才放弃并清意图。
 * 官方副本全程不动，不存在「零份」风险。
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { t } from '../../i18n';
import { createLogger } from '../../logger';
import {
  userMarketplaceDir,
  userMarketplaceForkIntentFile,
  userSkillsDir,
  userSystemSkillDir,
} from '../../paths';
import { NAME_DISPLAY_MAX_UNITS } from '../../util/name-limit';
import { installedVersionOf } from './installed-version';
import { resolveVersionCopy, verifyVersionCopy } from './version-store';

const log = createLogger('marketplace/fork-to-custom');

/**
 * FR-054 的后果提示文案键。**由调用方（UI）展示并取得确认**，本模块只校验确认已给出——
 * 主进程不弹窗，也不替用户确认。
 */
export const FORK_CONSEQUENCE_I18N_KEY = 'skills.fork.consequence';

/** 认知副本显示名后缀：与原件区分，避免提示去重遮蔽。自定义 Skill 名须 ASCII（skill_id.ts）。 */
const FORK_NAME_SUFFIX = '-my-version';

function forkBaseName(originalName: string, fallbackId: string): string {
  const asciiName = /^[A-Za-z][A-Za-z0-9_-]*$/.test(originalName) ? originalName : `fork-${fallbackId}`;
  const stem = asciiName.slice(0, Math.max(1, NAME_DISPLAY_MAX_UNITS - FORK_NAME_SUFFIX.length));
  return `${stem}${FORK_NAME_SUFFIX}`;
}

export interface ForkedFrom {
  content_id: string;
  version: string;
  /** 缺省为市场（Hub）派生；系统自带能力派生标 system，version 为系统清单 update_at。 */
  source?: 'marketplace' | 'system';
}

export interface ForkToCustomResult {
  ok: true;
  /** 新生成的自定义 id。**恒不等于 `content_id`**。 */
  customId: string;
  /** 副本名称（带 `-my-version` 后缀，必要时再按同名规则去重）。 */
  name: string;
  forkedFrom: ForkedFrom;
  /** 副本名相对原名改过（带后缀即为 true）。 */
  renamed: boolean;
}

/**
 * 同名冲突 —— 需要**先改名**才能继续（FR-060）。
 *
 * 带上冲突方与建议名称，让上层能按客户端现有同名规则提示改名，而不是只给一句失败。
 */
export class SkillNameConflictError extends Error {
  conflictingSkillIds: string[];

  suggestedName: string;

  constructor(message: string, conflictingSkillIds: string[], suggestedName: string) {
    super(message);
    this.name = 'SkillNameConflictError';
    this.conflictingSkillIds = conflictingSkillIds;
    this.suggestedName = suggestedName;
  }
}

/** 派生意图记录。**只记意图，不记内容。** */
interface ForkIntent {
  content_id: string;
  version: string;
  name: string;
  created_at: number;
}

/**
 * 暂存目录名。点号前缀 —— `cloud/skills/` 的枚举一律跳过以点开头的目录，
 * 因此提升之前的内容对技能列表与运行时**完全不可见**。
 */
function forkStagingName(hex: string): string {
  return `.fork-${hex}`;
}

/** 原名称取自内容包自身的 SKILL.md（包是内容 SoT），不取目录页 metadata。 */
function readSkillNameFromTree(treeDir: string): string {
  const raw = fs.readFileSync(path.join(treeDir, 'SKILL.md'), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  const frontmatter = match ? match[1] : '';
  const nameLine = /^name:\s*(.+)$/m.exec(frontmatter);
  const value = (nameLine ? nameLine[1] : '').trim();
  return value.replace(/^["']|["']$/g, '').trim();
}

function readForkIntent(uid: string, contentId: string): ForkIntent | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(userMarketplaceForkIntentFile(uid, contentId), 'utf8')) as ForkIntent;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.content_id !== 'string' || typeof parsed.version !== 'string') return null;
    if (!parsed.content_id || !parsed.version) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeForkIntent(uid: string, intent: ForkIntent): void {
  const file = userMarketplaceForkIntentFile(uid, intent.content_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(intent, null, 2), 'utf8');
}

function clearForkIntent(uid: string, contentId: string): void {
  try { fs.rmSync(userMarketplaceForkIntentFile(uid, contentId), { force: true }); }
  catch (err) { log.warn('failed to clear fork intent', { contentId, error: String(err) }); }
}

/** ④ 提升：原子落地为自定义 Skill，并写入 `forked_from`。官方副本保留，不做并存禁止。 */
async function promoteForkStaging(
  uid: string,
  stagingDir: string,
  desiredId: string,
  forkedFrom: ForkedFrom,
): Promise<void> {
  const skills = await import('../skills');
  const adopted = await skills.adoptCustomSkillFromStagedTree({ userId: uid, stagingDir, desiredId, forkedFrom });
  if (!adopted) throw new Error(t('skills.errors.create_failed'));
}

/** ③ 复制：源**必须**是版本副本。返回暂存目录。 */
async function stageForkTree(uid: string, treeDir: string, desiredId: string): Promise<string> {
  const root = userSkillsDir(uid);
  await fsp.mkdir(root, { recursive: true });
  const staging = path.join(root, forkStagingName(randomBytes(6).toString('hex')));
  await fsp.cp(treeDir, staging, { recursive: true });
  // 名称与 id 必须一致：客户端的自定义 Skill 以「id 即 frontmatter name」为不变量
  // （`_renameSkillByFrontmatterIfNeeded` 会按 frontmatter 自动纠正目录名）。去重改名时
  // 同步改写 frontmatter，否则落地后会被自动改名逻辑反复拉扯。
  const staged = readSkillNameFromTree(staging);
  if (staged !== desiredId) rewriteStagedSkillName(staging, desiredId);
  return staging;
}

/** 只改 frontmatter 的 `name:` 一行，内容树其余部分逐字保留（包是内容 SoT）。 */
function rewriteStagedSkillName(stagingDir: string, name: string): void {
  const file = path.join(stagingDir, 'SKILL.md');
  const raw = fs.readFileSync(file, 'utf8');
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(raw);
  if (!match) return;
  const patched = match[2].replace(/^name:\s*.*$/m, `name: "${name.replace(/"/g, '\\"')}"`);
  fs.writeFileSync(file, raw.replace(match[0], `${match[1]}${patched}${match[3]}`), 'utf8');
}

/**
 * 把一份 Hub 官方副本派生为认知 Skill，原件保留、两份并存。
 *
 * @param opts.confirmed 用户已看过 {@link FORK_CONSEQUENCE_I18N_KEY} 的后果提示并确认（FR-054）。
 */
export async function forkOfficialSkillToCustom(
  uid: string,
  contentId: string,
  opts: { confirmed?: boolean } = {},
): Promise<ForkToCustomResult> {
  if (!uid) throw new Error('uid required');
  if (!contentId) throw new Error('contentId required');
  // ① 未确认：不动任何磁盘状态。
  if (opts.confirmed !== true) throw new Error(t('skills.errors.fork_not_confirmed'));

  // 版本取**本机实际已安装版本**——走 `installed-version.ts` 单一入口，读已成功原子落盘的
  // 本地事实。绝不取目录页/清单里的目标版本：那可能领先于本机内容。
  const version = installedVersionOf(uid, contentId);
  if (!version) throw new Error(t('skills.errors.fork_source_unavailable'));
  if (!verifyVersionCopy(uid, contentId, version)) throw new Error(t('skills.errors.fork_source_unavailable'));
  const treeDir = resolveVersionCopy(uid, contentId, version);
  if (!treeDir) throw new Error(t('skills.errors.fork_source_unavailable'));

  let originalName = '';
  try { originalName = readSkillNameFromTree(treeDir); }
  catch { throw new Error(t('skills.errors.fork_source_unavailable')); }
  if (!originalName) throw new Error(t('skills.errors.fork_source_unavailable'));

  const skills = await import('../skills');
  const baseName = forkBaseName(originalName, contentId);
  const nameError = skills.validateSkillName(baseName);
  if (nameError) throw new Error(nameError);
  const customId = skills.reserveFreeCustomSkillId(baseName, uid);
  const forkedFrom: ForkedFrom = { content_id: contentId, version };

  // ② 意图先落盘，③④ 之间崩溃才有恢复依据。
  writeForkIntent(uid, { ...forkedFrom, name: customId, created_at: Date.now() });

  let staging = '';
  try {
    // ③ 复制源是版本副本；官方安装树原封不动，继续接收上游更新。
    staging = await stageForkTree(uid, treeDir, customId);
    // ④ 原子提升 + 写 forked_from。
    await promoteForkStaging(uid, staging, customId, forkedFrom);
    staging = '';
  } catch (err) {
    // 暂存残留一律删：它不是「上一个可用版本」，重做一遍即可从版本副本再复制。
    if (staging) await fsp.rm(staging, { recursive: true, force: true }).catch(() => { /* residue */ });
    log.warn('fork to custom failed; intent journal kept for boot recovery', {
      contentId, version, error: (err as Error).message,
    });
    throw err;
  }

  // ⑤ 派生已完成，意图不再需要。
  clearForkIntent(uid, contentId);
  log.info('forked official copy to custom skill (official retained)', { contentId, version, customId });
  return { ok: true, customId, name: customId, forkedFrom, renamed: customId !== originalName };
}

/**
 * 把一份系统自带能力派生为认知 Skill，原件保留、两份并存。
 *
 * 系统技能不在 marketplace 树下，没有 Hub 版本副本；源是本机系统镜像
 * `local/system/skills/<id>`，基线版本取系统清单 `update_at`（上游更新由安装包
 * 刷新镜像体现，区别于市场的 semver 比较）。系统源始终在本机，无需意图日志恢复，
 * 崩溃残留由启动期 `.fork-*` 清理兜底。派生副本标 `forked_from.source:'system'`，
 * 贡献来源不锁 derived_from_hub。
 */
export async function forkSystemSkillToCustom(
  uid: string,
  skillId: string,
  opts: { confirmed?: boolean } = {},
): Promise<ForkToCustomResult> {
  if (!uid) throw new Error('uid required');
  if (!skillId) throw new Error('skillId required');
  if (opts.confirmed !== true) throw new Error(t('skills.errors.fork_not_confirmed'));

  const treeDir = userSystemSkillDir(uid, skillId);
  if (!fs.existsSync(path.join(treeDir, 'SKILL.md'))) throw new Error(t('skills.errors.fork_source_unavailable'));
  const { readSystemSkillUpdateAt } = await import('../system_skills');
  const updateAt = readSystemSkillUpdateAt(uid, skillId);
  if (!updateAt) throw new Error(t('skills.errors.fork_source_unavailable'));

  let originalName = '';
  try { originalName = readSkillNameFromTree(treeDir); }
  catch { throw new Error(t('skills.errors.fork_source_unavailable')); }
  if (!originalName) throw new Error(t('skills.errors.fork_source_unavailable'));

  const skills = await import('../skills');
  const baseName = forkBaseName(originalName, skillId);
  const nameError = skills.validateSkillName(baseName);
  if (nameError) throw new Error(nameError);
  const customId = skills.reserveFreeCustomSkillId(baseName, uid);
  const forkedFrom: ForkedFrom = { content_id: skillId, version: updateAt, source: 'system' };

  const staging = await stageForkTree(uid, treeDir, customId);
  try {
    await promoteForkStaging(uid, staging, customId, forkedFrom);
  } catch (err) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => { /* residue */ });
    log.warn('fork system skill to custom failed', { skillId, updateAt, error: (err as Error).message });
    throw err;
  }
  log.info('forked system skill to custom skill (original retained)', { skillId, updateAt, customId });
  return { ok: true, customId, name: customId, forkedFrom, renamed: customId !== originalName };
}

/**
 * 重新安装官方版前的同名检查（FR-060）。
 *
 * 只在**显式重装**时判定：自动撒种与周期更新不受影响。命中时抛
 * {@link SkillNameConflictError}，让上层按客户端现有同名规则**先提示改名**。
 * 派生副本带 `-my-version` 后缀，正常不会与原件同名；此检查兜底任何同名的自定义 Skill。
 *
 * ⚠️ 判据是**显示名称**，不是 `forked_from`——`forked_from` 只写不读（FR-057）。
 */
export async function assertOfficialReinstallNameIsFree(officialName: string): Promise<void> {
  const name = (officialName || '').trim();
  if (!name) return;
  const skills = await import('../skills');
  const conflicts = skills.findCustomSkillIdsByDisplayName(name);
  if (conflicts.length === 0) return;
  throw new SkillNameConflictError(
    t('skills.errors.fork_rename_required', { name }),
    conflicts,
    skills.reserveFreeCustomSkillId(name),
  );
}

/** 按客户端现有改名能力为派生副本改名（FR-060 的执行侧）。 */
export async function renameForkedCustomSkill(skillId: string, newName: string): Promise<string> {
  const skills = await import('../skills');
  const error = skills.validateSkillName(newName);
  if (error) throw new Error(error);
  skills.assertCustomSkillIdAvailable(newName);
  const updated = await skills.updateCustomSkill(skillId, { name: newName });
  if (!updated) throw new Error(t('skills.errors.skill_not_found', { id: skillId }));
  return updated.id;
}

export interface ForkRecoveryReport {
  completed: string[];
  discarded: string[];
}

/**
 * 启动期恢复被打断的派生。官方副本全程保留，恢复只关心副本是否落地：
 *   - 派生副本已存在 → 派生其实已完成，只是意图没来得及清 → 清意图；
 *   - 版本副本仍可校验 → **接着把复制与提升做完**（用户已确认过的意图）；
 *   - 版本副本也没了 → 无从完成 → 清意图并如实记日志（官方副本仍在，用户可重试）。
 *
 * 形态参照 `marketplace.ts::cleanupOrphanedStagingDirs`：只碰点号前缀的残留，
 * 任何一条失败都不影响其余，也不抛给启动流程。
 */
export async function recoverInterruptedForks(uid: string): Promise<ForkRecoveryReport> {
  const report: ForkRecoveryReport = { completed: [], discarded: [] };
  if (!uid) return report;

  // 暂存残留先清：意图记录才是完成派生的依据，残留的半份复制没有价值。
  const skillsRoot = userSkillsDir(uid);
  try {
    for (const e of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith('.fork-')) continue;
      try { fs.rmSync(path.join(skillsRoot, e.name), { recursive: true, force: true }); }
      catch (err) { log.warn('failed to clean fork staging residue', { dir: e.name, error: String(err) }); }
    }
  } catch { /* 目录还不存在 */ }

  let intents: string[];
  try {
    intents = fs.readdirSync(userMarketplaceDir(uid))
      .filter((n) => n.startsWith('.fork-intent-') && n.endsWith('.json'));
  } catch {
    return report;
  }

  const skills = await import('../skills');
  for (const file of intents) {
    const contentId = file.slice('.fork-intent-'.length, -'.json'.length);
    const intent = readForkIntent(uid, contentId);
    if (!intent || intent.content_id !== contentId) {
      clearForkIntent(uid, contentId);
      report.discarded.push(contentId);
      continue;
    }
    try {
      if (await skills.getCustomSkillForUser(uid, intent.name)) {
        clearForkIntent(uid, contentId);
        continue;
      }
      const treeDir = verifyVersionCopy(uid, contentId, intent.version)
        ? resolveVersionCopy(uid, contentId, intent.version)
        : null;
      if (!treeDir) {
        log.warn('cannot finish interrupted fork: no verifiable version copy left', {
          contentId, version: intent.version,
        });
        clearForkIntent(uid, contentId);
        report.discarded.push(contentId);
        continue;
      }
      const customId = skills.reserveFreeCustomSkillId(intent.name, uid);
      const staging = await stageForkTree(uid, treeDir, customId);
      try {
        await promoteForkStaging(uid, staging, customId, {
          content_id: contentId, version: intent.version,
        });
      } catch (err) {
        await fsp.rm(staging, { recursive: true, force: true }).catch(() => { /* residue */ });
        throw err;
      }
      clearForkIntent(uid, contentId);
      report.completed.push(contentId);
      log.info('finished interrupted fork at startup', { contentId, version: intent.version, customId });
    } catch (err) {
      // 意图**保留**：这一轮没做成不代表下一轮做不成，丢掉意图才是真的丢掉用户的决定。
      log.warn('fork recovery failed for this content; intent kept', {
        contentId, error: (err as Error).message,
      });
    }
  }
  return report;
}
