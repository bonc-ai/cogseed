#!/usr/bin/env node
/**
 * validate-plugin.mjs —— 插件仓库质量门（CI 用，也供发布前本地自检）
 * 检查：
 *   1. manifest.json 合法且含必填字段
 *   2. skills/<name>/SKILL.md frontmatter 有 name+description，scripts/runtime.js 存在
 *      （对齐 cogseed-pkg 扫描：skills/ 下子目录含 SKILL.md 即识别）
 *   3. 20 个挑战 challenge.yaml + rubric.json 齐全且 rubric 总分=100
 *   4. 版本号一致：manifest / package.json / _builtin.json 三处必须相同，
 *      且都不为空（2026-12-12 曾因写模式截断 package.json 导致安装后无法解析）
 *   5. runtime 冒烟：EDUSEED_MOCK=1 help 输出合法 JSON
 * 用法：node scripts/validate-plugin.mjs
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
let failures = 0;
const fail = (msg) => { console.error(`❌ ${msg}`); failures++; };
const ok = (msg) => console.log(`✅ ${msg}`);

// 1. manifest
try {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  for (const field of ["manifest_version", "name", "version", "skill_roots", "license"]) {
    if (manifest[field] === undefined) fail(`manifest.json 缺字段 ${field}`);
  }
  ok(`manifest.json 合法（course_id=${manifest.course_id ?? "课程无关/运行时解析"} version=${manifest.version}）`);
} catch (e) {
  fail(`manifest.json 解析失败: ${e.message}`);
}

// 1.5 版本一致性（三处单一事实来源的守卫）
try {
  const rawPkg = readFileSync(join(root, "package.json"), "utf8");
  const rawManifest = readFileSync(join(root, "manifest.json"), "utf8");
  if (!rawPkg.trim()) fail("package.json 是空文件（曾因写模式先截断再读导致）");
  if (!rawManifest.trim()) fail("manifest.json 是空文件");
  const pkg = rawPkg.trim() ? JSON.parse(rawPkg) : {};
  const manifest = rawManifest.trim() ? JSON.parse(rawManifest) : {};
  const builtinPath = join(root, "..", "_builtin.json");
  let builtinVersion = "";
  try {
    const builtin = JSON.parse(readFileSync(builtinPath, "utf8"));
    // manifest.name 是 {zh,en} 对象，用目录名（rel_dir）匹配 _builtin 行
    const pkgDirName = root.split("/").pop();
    const row = (builtin.packages || []).find((p) => p && (p.rel_dir === pkgDirName || p.name === pkgDirName));
    builtinVersion = row?.source_version ?? "";
  } catch (e) {
    fail(`_builtin.json 读取失败: ${e.message}`);
  }
  const versions = [
    ["manifest.json", manifest.version],
    ["package.json", pkg.version],
    ["_builtin.json", builtinVersion],
  ];
  for (const [file, v] of versions) {
    if (!v || String(v).trim() === "") fail(`${file} 缺少 version`);
  }
  const distinct = new Set(versions.map(([, v]) => String(v || "").trim()).filter(Boolean));
  if (distinct.size > 1) {
    fail(`版本号不一致：${versions.map(([f, v]) => `${f}=${v || "(空)"}`).join("，")}。三处必须相同`);
  } else if (distinct.size === 1) {
    ok(`版本一致：${[...distinct][0]}（manifest / package / _builtin）`);
  }
} catch (e) {
  fail(`版本一致性检查失败: ${e.message}`);
}

// 1.6 运行时自报版本必须与 manifest 一致。
// 2026-12-14 发现包声明 0.7.10、runtime.js 内仍是 0.7.9：插件自更新/版本公告
// 读的是运行时里的这个常量，不一致会让用户看到错误的“有新版本/可升级”判断。
try {
  const runtimeFile = join(root, "skills", "eduseed-student-submit", "scripts", "runtime.js");
  const runtimeSrc = readFileSync(runtimeFile, "utf8");
  const m = runtimeSrc.match(/CURRENT_PLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?"([0-9][0-9.]*)"/);
  const manifestVersion = String(JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).version || "");
  if (!m) fail("runtime.js 未找到 CURRENT_PLUGIN_VERSION");
  else if (m[1] !== manifestVersion) fail(`runtime 自报版本 ${m[1]} ≠ manifest ${manifestVersion}`);
  else ok(`runtime 自报版本一致：${m[1]}`);
} catch (e) {
  fail(`runtime 版本一致性检查失败: ${e.message}`);
}

// 2. skills
const skillsDir = join(root, "skills");
const skillDirs = readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory());
// 期望技能 = skills/ 下所有带 SKILL.md 的目录（新增技能不必改这里）
const expectedSkills = skillDirs.filter((d) => existsSync(join(skillsDir, d, "SKILL.md")));
for (const s of expectedSkills) {
  if (!skillDirs.includes(s)) { fail(`技能目录缺失: ${s}`); continue; }
  const md = readFileSync(join(skillsDir, s, "SKILL.md"), "utf8");
  if (!/^---\nname:\s*\S+/m.test(md)) fail(`${s}/SKILL.md frontmatter 缺 name`);
  if (!/description:\s*\S+/m.test(md)) fail(`${s}/SKILL.md frontmatter 缺 description`);
  if (!existsSync(join(skillsDir, s, "scripts", "runtime.js"))) fail(`${s}/scripts/runtime.js 缺失`);
  ok(`技能 ${s} 结构完整`);
}

// 3. 做薄原则：插件不得携带课程内容（超哥指示：内容在服务端，客户端只是查）
if (existsSync(join(root, "challenges"))) {
  fail("插件不应携带 challenges/（课程内容在服务端：飞书挑战表 + eduseed-platform/content/frozen）");
} else {
  ok("插件保持精简（不含课程内容，内容在服务端）");
}

// 3.5 推荐卡片产品口径：固定 3 条 + 领取状态持久化
try {
  const cardJs = readFileSync(join(root, "ui", "recommend-card.js"), "utf8");
  if (!cardJs.includes("items.slice(0, 3)")) fail("ui/recommend-card.js 缺少固定 3 条截断");
  if (!cardJs.includes("eduseed.claimed.v1:")) fail("ui/recommend-card.js 缺少领取状态持久化");
  if (!cardJs.includes("暂无更多推荐")) fail("ui/recommend-card.js 缺少无证据时换一批禁用态");
  ok("推荐卡片口径通过（固定 3 条 / 已领取持久化 / 无证据禁用换一批）");
} catch (e) {
  fail(`ui/recommend-card.js 读取失败: ${e.message}`);
}

// 4. runtime 冒烟（mock，无凭证）
let runtimeCommands = null;
let runtimeCommandRoles = null;
try {
  const out = execFileSync(process.execPath, [join(skillsDir, "eduseed-student-submit", "scripts", "runtime.js"), "help"], {
    env: { ...process.env, EDUSEED_MOCK: "1", EDUSEED_STUDENT_ID: "ci-check" },
    encoding: "utf8",
    timeout: 30000,
  });
  const parsed = JSON.parse(out.trim().split("\n").pop());
  if (!parsed.ok || !Array.isArray(parsed.commands) || parsed.commands.length < 20) {
    fail(`runtime help 冒烟失败: ${out.slice(0, 200)}`);
  } else {
    runtimeCommands = new Set(parsed.commands.map((c) => c.command));
    runtimeCommandRoles = new Map(parsed.commands.map((c) => [c.command, c.role]));
    ok(`runtime 冒烟通过（${parsed.commands.length} 命令）`);
  }
} catch (e) {
  fail(`runtime 冒烟失败: ${e.message}`);
}

// 4.5 command_policy（写操作硬门的唯一事实源）
// 写命令清单必须覆盖所有平台/外部副作用命令；宿主在用户确认后签发批准文件，
// runtime 执行前校验批准文件（见 runtime.js __eduCheckWriteApproval）。
try {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  const policy = manifest.command_policy;
  if (!policy || typeof policy !== "object") {
    fail("manifest.command_policy 缺失（0.7.11 起写确认硬门依赖它）");
  } else {
    if (policy.version !== 1) fail("command_policy.version 必须为 1");
    if (policy.confirm !== "required") fail('command_policy.confirm 必须为 "required"');
    if (!Array.isArray(policy.write_commands) || policy.write_commands.length === 0) {
      fail("command_policy.write_commands 必须非空数组");
    } else {
      const seen = new Set();
      for (const entry of policy.write_commands) {
        const name = typeof entry === "string" ? entry : entry?.name;
        const when = typeof entry === "string" ? "always" : entry?.when ?? "always";
        if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) { fail(`command_policy 非法命令名: ${JSON.stringify(entry)}`); continue; }
        if (seen.has(name)) fail(`command_policy 重复命令: ${name}`);
        seen.add(name);
        if (when !== "always" && when !== "apply") fail(`command_policy ${name} 的 when 只能是 always/apply`);
        if (runtimeCommands && !runtimeCommands.has(name)) fail(`command_policy 引用了 runtime 未声明的命令 ${name}`);
        const role = typeof entry === "string" ? undefined : entry?.role;
        if (role !== undefined && !["student", "teacher", "both"].includes(role)) fail(`command_policy ${name} 的 role 只能是 student/teacher/both`);
        if (role !== undefined && runtimeCommandRoles?.has(name) && runtimeCommandRoles.get(name) !== role) {
          fail(`command_policy ${name} 的 role=${role} 与 runtime role=${runtimeCommandRoles.get(name)} 不一致`);
        }
      }
      if (seen.size > 0) ok(`command_policy 合法（写命令 ${seen.size} 个）`);
    }
  }
} catch (e) {
  fail(`command_policy 检查失败: ${e.message}`);
}

console.log(failures === 0 ? "\n🎉 插件质量门通过" : `\n⚠️  ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
