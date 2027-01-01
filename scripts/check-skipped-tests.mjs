#!/usr/bin/env node
// 硬跳过（it.skip / test.skip / describe.skip）扫描器。
//
// 为什么存在（2026-09-20 审计）：
//   develop 上有 5 处硬跳过，其中一处引用了一份**并不存在**的豁免文档
//   （"Skipped per P7 release-test-waiver"），被测产品代码却仍然活着；
//   而 nightly 里原来那条检查只数文件数、只 ::warning、末尾恒 `exit 0`，
//   并且只匹配 `.skip(`，看不到 `.skipIf(`。结果是"用 skip 静音"这件事
//   没有任何一道会自动变红的关卡。
//
// 现在的口径：
//   - **硬跳过**必须逐条登记在 test/skip-allowlist.json（含理由与登记日期）。
//     出现白名单之外的硬跳过 → 退出码 1，nightly 变红，当天必须处理。
//   - `skipIf` / 条件跳过只统计并打印，不判失败：平台或环境条件跳过是正当用法，
//     但必须"看得见"（它们曾经是覆盖度悄悄流失的地方）。
//   - 白名单里登记了、但代码里已经不存在的条目会提示为"过期条目"（不判失败），
//     提醒顺手清理。
//
// 用法：
//   node scripts/check-skipped-tests.mjs            # 只报告，永远退出 0
//   node scripts/check-skipped-tests.mjs --strict   # 白名单之外一律退出 1
//   node scripts/check-skipped-tests.mjs --root <dir>   # 扫描指定仓库根（自测用）
//
// 复用仓库的 TypeScript 解析测试源码，避免把注释和测试夹具中的字符串误判为跳过。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRootArg(argv) {
  const i = argv.indexOf('--root');
  if (i >= 0 && argv[i + 1]) return path.resolve(argv[i + 1]);
  return REPO_ROOT;
}

const ROOT = readRootArg(process.argv);
const TEST_DIR = path.join(ROOT, 'test');
const CORE_TEST_DIR = path.join(ROOT, 'src', 'core-agent', 'test');
const ALLOWLIST_PATH = path.join(TEST_DIR, 'skip-allowlist.json');

/** 递归收集 Vitest 测试目录内的 *.test.ts（跳过 node_modules 与隐藏目录）。 */
function collectTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      out.push(...collectTestFiles(full));
    } else if (entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

function scanFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  const hard = [];
  const conditional = [];

  if (!/\b(?:skip|skipIf|runIf)\b/.test(text)) return { hard, conditional };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && ['it', 'test', 'describe'].includes(node.expression.text)) {
      const kind = node.expression.text;
      const method = node.name.text;
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      let expr = node;
      while (ts.isParenthesizedExpression(expr.parent)) expr = expr.parent;
      const parent = expr.parent;
      const call = ts.isCallExpression(parent) && parent.expression === expr;
      if (call && (method === 'runIf' || method === 'skipIf')) {
        conditional.push({ file: rel, line, kind: kind + '.' + method, condition: parent.arguments[0]?.getText(source) });
      } else if (method === 'skip') {
        if (ts.isConditionalExpression(parent) && (expr === parent.whenTrue || expr === parent.whenFalse)) {
          // e.g. const suite = enabled ? describe : describe.skip
          conditional.push({ file: rel, line, kind: kind + '.skip', condition: parent.condition.getText(source) });
        } else if (call) {
          const title = parent.arguments[0];
          hard.push({ file: rel, line, kind, title: title && ts.isStringLiteralLike(title)
            ? title.text : title?.getText(source) ?? '(无法解析标题)' });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { hard, conditional };
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST_PATH)) return [];
  const raw = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const list = Array.isArray(raw?.allowed) ? raw.allowed : [];
  for (const [i, entry] of list.entries()) {
    if (!entry?.file || !entry?.title) {
      throw new Error(`test/skip-allowlist.json 第 ${i + 1} 条缺少 file / title`);
    }
  }
  return list;
}

function main() {
  const strict = process.argv.includes('--strict');
  const allowlist = loadAllowlist();
  const files = collectTestFiles(TEST_DIR);
  if (fs.existsSync(CORE_TEST_DIR)) files.push(...collectTestFiles(CORE_TEST_DIR));
  files.sort();

  const hard = [];
  const conditional = [];
  for (const f of files) {
    const r = scanFile(f);
    hard.push(...r.hard);
    conditional.push(...r.conditional);
  }

  const key = (e) => `${e.file}\u0000${e.title}`;
  const allowedKeys = new Map(allowlist.map((e) => [key(e), e]));
  const unexpected = hard.filter((e) => !allowedKeys.has(key(e)));
  const matched = new Set(hard.map(key));
  const stale = allowlist.filter((e) => !matched.has(key(e)));

  console.log(`扫描 ${files.length} 个测试文件`);
  console.log('');
  console.log(`硬跳过（it/test/describe.skip）：${hard.length} 处`);
  for (const e of hard) {
    const ok = allowedKeys.has(key(e));
    console.log(`  ${ok ? '✅' : '❌'} ${e.file}:${e.line}  ${e.title}`);
  }
  if (stale.length) {
    console.log('');
    console.log(`白名单过期条目（代码里已找不到对应硬跳过，请顺手删除）：${stale.length} 条`);
    for (const e of stale) console.log(`  ⚠️  ${e.file}  ${e.title}`);
  }

  console.log('');
  console.log(`skipIf / 条件跳过：${conditional.length} 处（仅报告，不判失败）`);
  for (const e of conditional) {
    console.log(`  · ${e.file}:${e.line}  ${e.kind}  ${e.condition?.replace(/\s+/g, ' ') ?? ''}`);
  }

  if (unexpected.length) {
    console.log('');
    console.log(`::error::发现 ${unexpected.length} 处未登记的硬跳过：`);
    for (const e of unexpected) {
      console.log(`  ${e.file}:${e.line}  ${e.title}`);
    }
    console.log('');
    console.log('处理方式（二选一）：');
    console.log('  1) 去掉 .skip，让用例真正跑起来；');
    console.log('  2) 确属正当延期时，在 test/skip-allowlist.json 里登记 file + title + reason + since，');
    console.log('     并在 PR 描述里写明理由与恢复条件。');
    if (strict) process.exit(1);
    console.log('');
    console.log('（当前为非 --strict 模式：只报告，不判失败）');
  } else {
    console.log('');
    console.log('✅ 所有硬跳过都已在 test/skip-allowlist.json 登记。');
  }
}

main();
