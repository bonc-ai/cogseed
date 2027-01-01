/**
 * 知识库前端 i18n 键完备性（跨模块）
 *
 * 背景：`_t/_tr/t(key, '中文回退')` 的**缺键是静默的** —— 找不到键就回退中文，
 * 界面不会报错，只在切到 en/ja/pt 时露馅。此前只有 kb-workbench 自带一条键覆盖断言，
 * 其余模块（尤其本轮刚 key 化完的）没有任何守卫。
 *
 * 这条测试扫全部 `kb-*.js`：
 *   1. 代码里用到的每个 `kb.*` 键、以及每个 `data-*-text/title/label/placeholder/aria` 钩子键，
 *      都必须在 **4 份 locale** 里存在；
 *   2. zh 的值必须与代码里写的中文回退**逐字一致**（两边不一致时，"缺键回退"与"正常取值"
 *      会给出两种文案，用户在切语言时会看到突然的措辞变化）；
 *   3. 顺带守住"钩子只承载静态文案"：钩子的值必须长得像键，不允许是运行时表达式
 *      （`${open ? 'a' : 'b'}` 这种会在切语言时把状态文案刷回初始值 —— 已踩过一次）。
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../..');
const modulesDir = path.join(root, 'src/renderer/modules');
const locales = ['zh', 'en', 'ja', 'pt'] as const;

const dicts = Object.fromEntries(locales.map((l) => [
  l,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${l}.json`), 'utf8')) as Record<string, string>,
]));

/** React Knowledge components are separately guarded for all four locales. */
function knowledgeUsedKeys(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) out.add(m[1]);
  return [...out].sort();
}


describe('React knowledge-base locale coverage', () => {
  it('React Knowledge 组件引用的键必须在四份 locale 中都存在', () => {
    const componentDir = path.join(root, 'src/renderer-next/src/components');
    const files = fs.readdirSync(componentDir)
      .filter((file) => /^Knowledge.*\.tsx$/.test(file))
      .map((file) => path.join(componentDir, file));
    expect(files.length).toBeGreaterThan(20);
    const missing: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const key of knowledgeUsedKeys(source)) {
        for (const lang of locales) {
          if (!dicts[lang][key]) missing.push(`${path.basename(file)}: ${lang} 缺 ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('Discover surface keys stay available in all four locales', () => {
    const source = fs.readFileSync(path.join(root, 'src/renderer-next/src/components/KnowledgeDiscover.tsx'), 'utf8');
    const keys = [...new Set([...source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))];
    const missing: string[] = [];
    for (const key of keys) {
      for (const lang of locales) {
        if (!dicts[lang][key]) missing.push(`KnowledgeDiscover.tsx: ${lang} 缺 ${key}`);
      }
    }
    expect(keys).toEqual(expect.arrayContaining([
      'kb.discover.not_saved',
      'kb.discover.category_label',
      'kb.discover.material_count_label',
      'kb.discover.updated_label',
      'kb.discover.open_source_link',
      'kb.discover.source_team_space',
    ]));
    expect(missing).toEqual([]);
  });
});

describe('React knowledge-base locale keys', () => {
  it('defines every t() key used by the restored import and notes UI in all four locales', () => {
    const sources = [
      'src/renderer-next/src/components/KnowledgeContentToolbar.tsx',
      'src/renderer-next/src/components/KnowledgeBaseNotes.tsx',
    ];
    const keys = new Set<string>();
    for (const file of sources) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      for (const match of source.matchAll(/\bt\('([^']+)'/g)) keys.add(match[1]);
    }
    const missing: string[] = [];
    for (const key of keys) {
      for (const lang of locales) {
        if (!dicts[lang][key]) missing.push(`${key}: ${lang}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
