#!/usr/bin/env node
/**
 * 内置教育包版本一致性门禁。
 *
 * 为什么需要：BOT 的动作面（src/shared/eduseed-bot-contract.ts）与真正执行的
 * resources/builtin-packages/eduseed-course-client 是两份东西。版本不一致时
 * 表现是“命令没反应/契约解析失败”，不是构建错误——所以必须在门口拦住。
 *
 * 校验：
 *   1. 包 manifest.json version == package.json version
 *   2. resources/builtin-packages/_builtin.json 中该包 source_version 相同
 *   3. runtime.js 自报 CURRENT_PLUGIN_VERSION 相同
 *   4. 包声明的生命周期为内置（removable/disableable = false）
 */
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_NAME = 'eduseed-course-client';
const PKG_DIR = join(ROOT, 'resources', 'builtin-packages', PKG_NAME);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const problems = [];

const manifest = readJson(join(PKG_DIR, 'manifest.json'));
const pkg = readJson(join(PKG_DIR, 'package.json'));
const registry = readJson(join(ROOT, 'resources', 'builtin-packages', '_builtin.json'));
const row = (registry.packages || []).find((p) => p && (p.name === PKG_NAME || p.rel_dir === PKG_NAME));
if (!row) problems.push(`_builtin.json 缺少 ${PKG_NAME} 登记行`);

const runtimeSrc = readFileSync(join(PKG_DIR, 'skills', 'eduseed-student-submit', 'scripts', 'runtime.js'), 'utf8');
const runtimeVersion = runtimeSrc.match(/CURRENT_PLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?"([0-9][0-9.]*)"/)?.[1];

if (!manifest.version) problems.push('manifest.json 缺少 version');
if (manifest.version !== pkg.version) problems.push(`manifest=${manifest.version} ≠ package.json=${pkg.version}`);
if (row && row.source_version !== manifest.version) problems.push(`_builtin.json=${row.source_version} ≠ manifest=${manifest.version}`);
if (runtimeVersion !== manifest.version) problems.push(`runtime=${runtimeVersion ?? '(missing)'} ≠ manifest=${manifest.version}`);
if (manifest.lifecycle?.removable !== false) problems.push('lifecycle.removable 必须为 false（内置包不可移除）');
if (manifest.lifecycle?.disableable !== false) problems.push('lifecycle.disableable 必须为 false（内置包不可停用）');
// 0.7.11 写门：宿主按 manifest.command_policy 校验/签发批准文件；缺策略 = 写操作全被拒。
const policy = manifest.command_policy;
if (!policy || typeof policy !== 'object' || !Array.isArray(policy.write_commands) || !policy.write_commands.length) {
  problems.push('manifest.command_policy.write_commands 缺失（0.7.11 写确认硬门依赖它）');
} else {
  const names = new Set(policy.write_commands.map((entry) => typeof entry === 'string' ? entry : entry?.name));
  for (const required of ['submit-project', 'publish-challenge', 'submit-review']) {
    if (!names.has(required)) problems.push(`command_policy 缺少面板写命令 ${required}`);
  }
}

if (problems.length) {
  console.error('[eduseed-pkg] FAIL');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`[eduseed-pkg] OK — ${PKG_NAME}@${manifest.version}（manifest/package/_builtin/runtime 四处一致）`);
