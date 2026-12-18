/**
 * EduSeed 写操作确认硬门（BOT 宿主侧）。
 *
 * 规则数据只有一个来源：已安装插件包 manifest 的 `command_policy`
 * （由 kit 生成并校验；见 eduseed-course-plugin/docs/write-approval-protocol.md）。
 * 本模块只做三类薄适配：
 *   1. 读取 command_policy（写命令清单 / when / role）；
 *   2. 在用户确认后签发一次性批准文件（0600，绑定命令与完整参数、带过期）；
 *   3. 调用结束后清理文件。
 *
 * runtime 在执行写命令前会校验并消费 `EDUSEED_WRITE_APPROVAL_FILE`；
 * 没有批准文件时返回 CONFIRM_REQUIRED 且零副作用，因此模型走 bash 绕过不了。
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EDUSEED_PACKAGE } from '../../shared/eduseed-bot-contract';
import { userEduWriteApprovalsDir, userPackageDir } from '../paths';
import { readPackagesRegistry } from './packages';

export type EduSeedCommandRole = 'student' | 'teacher' | 'both';
export type EduSeedWriteWhen = 'always' | 'apply';

export interface EduSeedWritePolicyEntry {
  name: string;
  when: EduSeedWriteWhen;
  role?: EduSeedCommandRole;
}

export interface EduSeedCommandPolicy {
  version: number;
  confirm?: string;
  write_commands: EduSeedWritePolicyEntry[];
}

const ROLES = new Set<EduSeedCommandRole>(['student', 'teacher', 'both']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 读取当前安装包（用户目录 local/packages）的 command_policy；缺失/损坏返回 null。 */
export function readEduSeedCommandPolicy(userId: string): EduSeedCommandPolicy | null {
  const pkg = readPackagesRegistry(userId).packages.find((item) => item.name === EDUSEED_PACKAGE);
  if (!pkg) return null;
  try {
    const manifestPath = path.join(userPackageDir(userId, EDUSEED_PACKAGE), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { command_policy?: unknown };
    const policy = manifest?.command_policy;
    if (!isPlainObject(policy) || policy.version !== 1 || !Array.isArray(policy.write_commands)) return null;
    const writeCommands: EduSeedWritePolicyEntry[] = [];
    for (const raw of policy.write_commands) {
      if (typeof raw === 'string') {
        writeCommands.push({ name: raw, when: 'always' });
        continue;
      }
      if (!isPlainObject(raw) || typeof raw.name !== 'string') continue;
      const when: EduSeedWriteWhen = raw.when === 'apply' ? 'apply' : 'always';
      const role = typeof raw.role === 'string' && ROLES.has(raw.role as EduSeedCommandRole)
        ? raw.role as EduSeedCommandRole : undefined;
      writeCommands.push({ name: raw.name, when, ...(role ? { role } : {}) });
    }
    if (!writeCommands.length) return null;
    return {
      version: 1,
      ...(typeof policy.confirm === 'string' ? { confirm: policy.confirm } : {}),
      write_commands: writeCommands,
    };
  } catch {
    return null;
  }
}

export function findEduSeedWritePolicy(
  policy: EduSeedCommandPolicy | null,
  command: string,
): EduSeedWritePolicyEntry | undefined {
  return policy?.write_commands.find((entry) => entry.name === command);
}

/** 该命令+参数此刻是否必须已经获得用户确认（when=apply 的命令仅 apply 需要）。 */
export function eduSeedWriteNeedsApproval(entry: EduSeedWritePolicyEntry, args: unknown): boolean {
  if (entry.when === 'apply') return isPlainObject(args) && args.mode === 'apply';
  return true;
}

export function eduSeedWriteRoleAllowed(entry: EduSeedWritePolicyEntry, role: string): boolean {
  return !entry.role || entry.role === 'both' || entry.role === role;
}

/** 用户确认后签发一次性批准文件；runtime 校验通过即删除。 */
export function issueEduSeedWriteApproval(
  userId: string,
  input: { command: string; args: unknown; approvalId?: string; ttlMs?: number },
): { file: string; expiresAt: string } {
  const dir = userEduWriteApprovalsDir(userId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort on non-POSIX */ }
  const file = path.join(dir, `${randomBytes(16).toString('hex')}.json`);
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? 5 * 60_000)).toISOString();
  const record = {
    version: 1,
    command: input.command,
    args: isPlainObject(input.args) ? input.args : {},
    expiresAt,
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
  };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  return { file, expiresAt };
}

/** 无论 runtime 是否消费成功，宿主都在 finally 里再清一次（幂等）。 */
export function removeEduSeedWriteApproval(file: string | undefined): void {
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* already consumed */ }
}
