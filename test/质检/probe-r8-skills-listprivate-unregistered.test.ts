/** 已退役的私有技能合并函数、调用点和恒真守卫不得恢复；未注册的
 * skills.listPrivate 通道保持不可调用，仍有效的技能读取与过滤契约保留。 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const repoRoot = path.join(__dirname, '../..');

/** 源文件可能被并发编辑。连续两次读取一致才采纳，不一致时退避 10ms
 * 后重读；达到上限使用最后一次内容，仍由下方契约断言判断结果。 */
function readStabFile(absPath: string, attempts = 6): string {
  let prev = fs.readFileSync(absPath, 'utf8');
  for (let i = 1; i < attempts; i++) {
    const next = fs.readFileSync(absPath, 'utf8');
    if (next === prev) return next;
    prev = next;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return prev;
}

function read(p: string): string {
  return readStabFile(path.join(repoRoot, p));
}

/** 主进程全部通道注册键（分文件字典键 + index.ts 键 + ipcMain.handle 直注）。 */
function mainRegisteredChannels(): Set<string> {
  const keys = new Set<string>();
  const ipcDir = path.join(repoRoot, 'src/main/ipc');
  for (const file of fs.readdirSync(ipcDir).filter((f) => f.endsWith('.ts'))) {
    const text = readStabFile(path.join(ipcDir, file));
    for (const m of text.matchAll(/^\s+'([a-zA-Z0-9_.]+)':/gm)) keys.add(m[1]);
  }
  // ipcMain.handle 直注（preload 直通形态，如 cogseed.relaunch）
  const mainIndex = read('src/main/index.ts');
  for (const m of mainIndex.matchAll(/ipcMain\.handle\(\s*'([a-zA-Z0-9_.]+)'/g)) keys.add(m[1]);
  return keys;
}

describe('skills.listPrivate：渲染调用零注册 + 恒真守卫死代码', () => {
  // 私有技能合并函数、invoke、恒真守卫及配套服务导出均已退役，不能部分恢复。
  it('主靶：旧模块已删除且通道保持零注册', () => {
    expect(fs.existsSync(path.join(repoRoot, 'src/renderer/modules/skills.js'))).toBe(false);
    const registered = mainRegisteredChannels();
    expect(registered.has('skills.listPrivate')).toBe(false);
    const skillsService = read('src/main/features/skills.ts');
    expect(skillsService).not.toContain('export async function listAgentPrivateSkills');
  });

  it('对照组：真实注册的 skills.list / skills.read 在注册集合内（扫描口径有效非漏扫）', () => {
    const registered = mainRegisteredChannels();
    expect(registered.has('skills.list')).toBe(true);
    expect(registered.has('skills.read')).toBe(true);
    expect(registered.has('projects.list')).toBe(false); // 另一个已退役通道同样不在注册集合中。
  });
});
