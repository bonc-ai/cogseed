import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EDUSEED_PACKAGE,
  eduSeedRead,
  eduSeedWrite,
} from '../../../src/shared/eduseed-bot-contract';

// EduSeed BOT 契约 × 内置包内容一致性。
//
// 为什么需要它：BOT 的动作面由 `src/shared/eduseed-bot-contract.ts` 的 zod schema
// 定义，而真正执行的是内置包 `resources/builtin-packages/eduseed-course-client`
// 里的 runtime。两者版本各自演进时，缺一条命令只会表现为运行时
// `command not allowed` / 契约解析失败，属于“上线才发现”的静默断链。
// 这里把 schema 当作唯一事实源，反向校验包与运行时是否覆盖。

const pkgDir = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'resources',
  'builtin-packages',
  EDUSEED_PACKAGE,
);
const runtimePath = path.join(pkgDir, 'skills', 'eduseed-student-submit', 'scripts', 'runtime.js');
const readJson = (file: string): Record<string, any> => JSON.parse(fs.readFileSync(file, 'utf8'));

/** 从 discriminatedUnion 的 Zod schema 里取出全部 action 字面量。 */
function unionActions(schema: unknown): string[] {
  const anySchema = schema as {
    options?: Array<{ shape?: { action?: { value?: unknown } } }>;
    _def?: { options?: Array<{ shape?: { action?: { value?: unknown } } }> };
  };
  const options = anySchema.options ?? anySchema._def?.options ?? [];
  return options
    .map((option) => option.shape?.action?.value)
    .filter((value): value is string => typeof value === 'string');
}

function runtimeHelpCommands(): string[] {
  const result = spawnSync(process.execPath, [runtimePath, 'help'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  const line = (result.stdout ?? '').split('\n').find((l) => l.startsWith('{"ok"'));
  expect(line, `runtime help produced no JSON (stderr: ${result.stderr})`).toBeTruthy();
  return (JSON.parse(line as string).commands as Array<{ command: string }>).map((c) => c.command);
}

describe('eduseed BOT contract × bundled package', () => {
  it('内置包三处版本一致，且生命周期声明为内置不可移除/停用', () => {
    const manifest = readJson(path.join(pkgDir, 'manifest.json'));
    const pkg = readJson(path.join(pkgDir, 'package.json'));
    const registry = readJson(path.join(pkgDir, '..', '_builtin.json'));
    const row = (registry.packages as Array<Record<string, unknown>>).find(
      (p) => p?.name === EDUSEED_PACKAGE || p?.rel_dir === EDUSEED_PACKAGE,
    );
    expect(row, `_builtin.json 缺少 ${EDUSEED_PACKAGE} 登记行`).toBeTruthy();
    expect(manifest.version).toBe(pkg.version);
    expect(row?.source_version).toBe(manifest.version);
    expect(manifest.lifecycle?.removable).toBe(false);
    expect(manifest.lifecycle?.disableable).toBe(false);
  });

  it('BOT 契约的 6 读 + 3 写动作都在包命令白名单与运行时里', () => {
    const actions = [...unionActions(eduSeedRead), ...unionActions(eduSeedWrite)];
    expect(actions.length).toBe(9);

    const manifest = readJson(path.join(pkgDir, 'manifest.json'));
    const allowed: string[] = manifest.ui?.commands ?? [];
    for (const action of actions) expect(allowed).toContain(action);

    const runtime = new Set(runtimeHelpCommands());
    for (const action of actions) expect(runtime.has(action)).toBe(true);
  });

  it('BOT 调用到的技能存在且入口可执行', () => {
    const skills = ['eduseed-teacher-publish', 'eduseed-student-submit'];
    for (const skill of skills) {
      const dir = path.join(pkgDir, 'skills', skill);
      expect(fs.existsSync(path.join(dir, 'SKILL.md')), `${skill}/SKILL.md 缺失`).toBe(true);
      expect(fs.existsSync(path.join(dir, 'scripts', 'runtime.js')), `${skill}/runtime.js 缺失`).toBe(true);
    }
  });

  it('运行时是“单一真实实现 + 转发壳”，避免同版本下多份行为分叉', () => {
    const skillsDir = path.join(pkgDir, 'skills');
    const skills = fs.readdirSync(skillsDir).filter((name) =>
      fs.existsSync(path.join(skillsDir, name, 'SKILL.md')),
    );
    const primary = 'eduseed-student-submit';
    expect(skills).toContain(primary);
    const others = skills.filter((s) => s !== primary);
    expect(others.length).toBeGreaterThan(0);
    const shims = others.map((s) => fs.readFileSync(path.join(skillsDir, s, 'scripts', 'runtime.js'), 'utf8'));
    expect(new Set(shims).size).toBe(1);
    expect(shims[0]).toContain(primary);
    // 主实现里必须自报与 manifest 相同的版本（否则 BOT 的版本徽章/自更新判断会错）
    const manifest = readJson(path.join(pkgDir, 'manifest.json'));
    const runtimeSrc = fs.readFileSync(runtimePath, 'utf8');
    const runtimeVersion = runtimeSrc.match(
      /CURRENT_PLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?"([0-9][0-9.]*)"/,
    )?.[1];
    expect(runtimeVersion).toBe(manifest.version);
  });
});
