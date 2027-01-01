#!/usr/bin/env node
/**
 * 类名一致性检查（桌面端渲染层）。
 *
 * 为什么有它：今天两端都撞到同一类"半截约定" —— 源码里用了某个类名，样式表里却没有
 * 定义，于是静默降级成无样式（`.agents-detail-exec-*`、`.ui-modal__list/__hint`、
 * `.agent-failure-text`）。反过来也有定义了没人用的类（`.agent-actions`）。这类问题
 * 不会报错、不会被单元测试拦住，只会让界面"看着没排版"。
 *
 * 判定边界（保守优先，宁漏不误报）：
 * - React 生产样式与 JSX 字面类名单独报告，不写入历史基线。
 * - 缺失定义仍校验经典 Renderer 的字面类名和样式。清理旧 CSS 时同时读取
 *   两端的 JS、HTML、TS、TSX 引用，避免把 React 复用、组件参数和动态类名误报为死代码。
 * - 忽略：`data-*`/`aria-*`、单段小写词（可能是第三方或状态类）、含 `${}` 的模板片段、
 *   以 `is-`/`has-` 开头的**复合修饰类**在"定义了没人用"一侧不报（它们只跟基类一起出现）。
 * - `defined-but-unused` 只作提示（默认不影响退出码）：CSS 里存在少量给未来/条件分支用的类，
 *   误报成本比漏报高。
 *
 * 用法：
 *   node scripts/check-class-names.mjs              # 校验（有新增 used-but-undefined 就退出 1）
 *   node scripts/check-class-names.mjs --update-baseline   # 把当前结果固化为 baseline
 *   node scripts/check-class-names.mjs --json       # 机器可读输出
 */
import ts from 'typescript';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(ROOT, 'scripts/class-names-baseline.json');
/** 源码面：渲染层全部 JS 与静态 HTML（`class="…"` 在两者里同一形态）。 */
const SOURCE_ROOT = 'src/renderer';
const SOURCE_EXTENSIONS = ['.js', '.html'];
/** 样式面：渲染层全部 CSS（22 个文件，漏一个就会把它的类名误判成"没定义"）。 */
const STYLE_EXTENSIONS = ['.css'];
/** 生成物/开发用页面不参与。 */
const SKIP_DIRS = new Set(['node_modules', 'profile', 'profile2', 'dist']);
/** 单段小写词太多是第三方/状态类，只检查"像自定义类"的：含 `-` 或 `_`。 */
const CUSTOM_CLASS = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/;

function walk(dir, extensions) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, extensions));
    else if (extensions.some((ext) => full.endsWith(ext))) out.push(full);
  }
  return out;
}

function usedClasses() {
  const used = new Map(); // class -> Set<file>
  const patterns = [
    /class="([^"]*)"/g,
    /className="([^"]*)"/g,
    /classList\.(?:add|remove|toggle|contains)\(\s*'([^']+)'/g,
  ];
  for (const file of walk(join(ROOT, SOURCE_ROOT), SOURCE_EXTENSIONS)) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        for (const raw of match[1].split(/\s+/)) {
          const token = raw.trim();
          if (!token || token.includes('$') || token.includes('{')) continue;
          if (!CUSTOM_CLASS.test(token)) continue;
          const rel = file.slice(ROOT.length + 1);
          if (!used.has(token)) used.set(token, new Set());
          used.get(token).add(rel);
        }
      }
    }
  }
  return used;
}

function definedClasses() {
  const defined = new Map(); // class -> Set<file>
  for (const full of walk(join(ROOT, SOURCE_ROOT), STYLE_EXTENSIONS)) {
    const source = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rel = full.slice(ROOT.length + 1);
    for (const match of source.matchAll(/\.([a-zA-Z][\w-]*)/g)) {
      const token = match[1];
      if (!CUSTOM_CLASS.test(token)) continue;
      if (!defined.has(token)) defined.set(token, new Set());
      defined.get(token).add(rel);
    }
  }
  return defined;
}

// A reference is evidence against deletion, not a new required CSS definition.
// Include class strings passed to helpers and selector lookups on both surfaces.
function referencedClasses() {
  const refs = new Set();
  const roots = [SOURCE_ROOT, 'src/renderer-next/src'];
  for (const root of roots) {
    for (const file of walk(join(ROOT, root), ['.js', '.html', '.ts', '.tsx'])) {
      if (file.split(/[\\/]/).includes('vendor')) continue;
      const source = readFileSync(file, 'utf8');
      const prefixes = new Set();
      const values = new Set();
      function collect(text, template = false) {
        for (const match of text.matchAll(/(?<![\w-])[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+(?![\w-])/g)) {
          refs.add(match[0]);
        }
        if (template) {
          const prefix = text.match(/(?:^|[\s"'.])([a-z][\w-]*-)$/);
          if (prefix) prefixes.add(prefix[1]);
        } else if (/^[a-z][\w-]*$/.test(text)) values.add(text);
      }
      if (file.endsWith('.html')) {
        collect(source.replace(/<!--[\s\S]*?-->/g, ''));
        continue;
      }
      function visit(node) {
        if (ts.isStringLiteralLike(node)) collect(node.text);
        else if (ts.isTemplateLiteralToken(node)) collect(node.text, node.kind !== ts.SyntaxKind.TemplateTail);
        ts.forEachChild(node, visit);
      }
      visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
      // Match class prefixes with possible literal suffixes in the same module.
      for (const prefix of prefixes) for (const value of values) refs.add(prefix + value);
    }
  }
  return refs;
}

// The production renderer uses shared CSS as well as its own styles.
// Only count files actually imported by the app, including nested @imports.
// Structural and automation hooks can intentionally have no CSS selector.
function reactStyleReferences() {
  const used = new Map();
  const defined = new Set();
  const styles = new Set();
  function collectStyles(file) {
    if (styles.has(file)) return;
    styles.add(file);
    const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of source.matchAll(/@import\s+['"](\.[^'"]+\.css)['"]/g)) {
      collectStyles(resolve(dirname(file), match[1]));
    }
    for (const match of source.matchAll(/\.([a-zA-Z][\w-]*)/g)) defined.add(match[1]);
  }
  for (const file of walk(join(ROOT, 'src/renderer-next/src'), ['.ts', '.tsx'])) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isImportDeclaration(node) && /^\..*\.css$/.test(node.moduleSpecifier.text)) {
        collectStyles(resolve(dirname(file), node.moduleSpecifier.text));
      }
      if (ts.isJsxAttribute(node) && node.name.getText(source) === 'className') {
        const value = node.initializer;
        const expr = value && ts.isJsxExpression(value) ? value.expression : value;
        if (expr && ts.isStringLiteralLike(expr)) {
          for (const token of expr.text.split(/\s+/)) {
            if (!CUSTOM_CLASS.test(token)) continue;
            if (!used.has(token)) used.set(token, new Set());
            used.get(token).add(file.slice(ROOT.length + 1));
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (!styles.size || !used.size) throw new Error('React class scan found no production styles or JSX usage');
  return {
    styles: styles.size,
    literalClasses: used.size,
    unmatched: [...used].filter(([name]) => !defined.has(name)).map(([name, files]) => ({ name, files: [...files] })),
  };
}

const react = reactStyleReferences();
const references = referencedClasses();
const used = usedClasses();
const defined = definedClasses();
const usedButUndefined = [...used.keys()].filter((name) => !defined.has(name)).sort();
const definedButUnused = [...defined.keys()]
  .filter((name) => !used.has(name) && !references.has(name))
  // 状态/修饰类（`is-…` / `has-…`）常按条件拼接，静态扫描看不到用法，单列出来噪音太大。
  .filter((name) => !/(^|-)(is|has)-/.test(name))
  .sort();

const argv = new Set(process.argv.slice(2));
let baseline = { definedButUnused: [], usedButUndefined: [] };
try {
  baseline = { ...baseline, ...JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) };
} catch {
  /* 首次运行没有 baseline */
}

if (argv.has('--update-baseline')) {
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ definedButUnused, usedButUndefined }, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `[class-names] baseline 已更新：used-but-undefined ${usedButUndefined.length} 条、`
      + `defined-but-unused ${definedButUnused.length} 条 → ${BASELINE_PATH.slice(ROOT.length + 1)}`,
  );
  process.exit(0);
}

const newUndefined = usedButUndefined.filter((name) => !baseline.usedButUndefined?.includes(name));
const newUnused = definedButUnused.filter((name) => !baseline.definedButUnused?.includes(name));

if (argv.has('--json')) {
  console.log(JSON.stringify({ definedButUnused, newUndefined, newUnused, usedButUndefined, react }, null, 2));
} else {
  console.log(
    `[class-names] 已定义类名 ${defined.size} 个 / 源码用到 ${used.size} 个；`
      + `baseline 覆盖 used-but-undefined ${baseline.usedButUndefined?.length ?? 0} 条、`
      + `defined-but-unused ${baseline.definedButUnused?.length ?? 0} 条`,
  );
  console.log(`[class-names] React 导入样式 ${react.styles} 份，字面类名 ${react.literalClasses} 个，未匹配选择器 ${react.unmatched.length} 个（含结构和测试标记，详见 --json）`);
  if (newUndefined.length) {
    console.error(`\n[class-names] ✗ 新增「用了没定义」的类名 ${newUndefined.length} 条：`);
    for (const name of newUndefined) {
      console.error(`  ${name}`);
      for (const file of used.get(name) ?? []) console.error(`    ← ${file}`);
    }
  }
  if (newUnused.length) {
    console.log(`\n[class-names] 提示：「定义了没人用」新增 ${newUnused.length} 条（不影响退出码）`);
    for (const name of newUnused) console.log(`  ${name}`);
  }
  if (!newUndefined.length) console.log('[class-names] ✓ 没有新增「用了没定义」的类名');
}

process.exit(newUndefined.length ? 1 : 0);
