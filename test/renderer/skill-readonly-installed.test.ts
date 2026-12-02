/**
 * 自带技能只读列出（2026-10-21「不列出」改「只读列出」）：随包平台技能与系统自带技能
 * 进「已安装」页，看得到、可转为认知技能，但不给停用 / 卸载 / 更新。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const skillsSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/skills.js'), 'utf8');
const catalogSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/catalog.js'), 'utf8');

function baseContext(extra: Record<string, any> = {}): any {
  const window: any = { addEventListener() {}, removeEventListener() {} };
  window.window = window;
  const ctx: any = {
    window, console, setTimeout, clearTimeout,
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ classList: { add() {} }, setAttribute() {}, appendChild() {}, querySelector: () => null, addEventListener() {} }) },
    localStorage: { getItem: () => null, setItem() {} },
    createLogger: () => ({ warn() {}, error() {}, info() {} }),
    t: (key: string) => key,
    escapeHtml: (v: string) => String(v),
    getLang: () => 'zh',
    pickDesc: (s: any) => s.description_zh || s.description_en || '',
    normalizeCatalogSource: (s: string) => {
      const v = String(s || '').toLowerCase();
      return v === 'builtin' || v === 'platform' ? 'marketplace' : v;
    },
    isMarketplaceCatalogSource: (s: string) => {
      const v = String(s || '').toLowerCase();
      return v === 'marketplace' || v === 'builtin' || v === 'platform';
    },
    HubContentStatus: { isHubContentDisabled: () => false },
    catalogUpdateRow: () => null,
    ...extra,
  };
  vm.createContext(ctx);
  return ctx;
}

function loadSkills(extra: Record<string, any> = {}): any {
  const ctx = baseContext(extra);
  vm.runInContext(skillsSource, ctx, { filename: 'skills.js' });
  return ctx;
}

function loadCatalog(extra: Record<string, any> = {}): any {
  const ctx = baseContext({
    uiSwitch: (o: any) => `<switch data-catalog-row-action="toggle" checked="${o.checked}"></switch>`,
    uiIconButton: (o: any) => `<button data-catalog-row-action="${o.attrs['data-catalog-row-action']}"></button>`,
    uiStatusPill: (o: any) => `<pill>${o.label}</pill>`,
    uiButton: (o: any) => `<button>${o.label}</button>`,
    uiSegmentedControl: () => '',
    uiModal: () => null,
    ...extra,
  });
  vm.runInContext(catalogSource, ctx, { filename: 'catalog.js' });
  return ctx;
}

describe('自带技能只读判定', () => {
  it('随包平台技能与系统技能算只读；普通平台 / 自建不算', () => {
    const ctx = loadSkills();
    const f = vm.runInContext('_isSkillReadOnlyInstalled', ctx);
    expect(f({ source: 'marketplace', bundled: true })).toBe(true);
    expect(f({ source: 'system', readOnly: true })).toBe(true);
    expect(f({ source: 'marketplace' })).toBe(false);
    expect(f({ source: 'custom' })).toBe(false);
    expect(f({ source: 'system', ownerAgent: 'a1' })).toBe(false);
  });
});

describe('只读技能的已安装行', () => {
  it('系统技能：只读、恒启用、无更新、带「自带」标记', () => {
    const ctx = loadSkills();
    const row = vm.runInContext('_skillInstalledRow', ctx)({ id: 'expense-protocol', name: '报销协议', source: 'system', readOnly: true, description_zh: '系统自带' }, 'zh');
    expect(row.readOnly).toBe(true);
    expect(row.enabled).toBe(true);
    expect(row.updateVersion).toBe('');
    expect(row.pills).toContainEqual({ label: 'skills.readonly_chip', tone: 'neutral' });
  });

  it('普通平台技能：非只读、保留启停状态', () => {
    const ctx = loadSkills();
    const row = vm.runInContext('_skillInstalledRow', ctx)({ id: 'invoice', name: '发票', source: 'marketplace', enabled: false }, 'zh');
    expect(row.readOnly).toBe(false);
    expect(row.enabled).toBe(false);
    expect(row.pills.some((p: any) => p.label === 'skills.readonly_chip')).toBe(false);
  });
});

describe('首页卡片菜单只读闭环', () => {
  function loadWithMenu(skills: any[]) {
    const menu: any = {
      id: '', className: '', innerHTML: '', style: {}, dataset: {},
      classList: { add() {}, remove() {} },
      setAttribute() {}, appendChild() {}, addEventListener() {},
      querySelectorAll: () => [], querySelector: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    };
    const ctx = baseContext({
      document: {
        getElementById: (id: string) => (id === 'skill-row-menu' ? menu : null),
        createElement: () => ({ ...menu, dataset: {}, style: {} }),
        body: { appendChild() {} },
        querySelectorAll: () => [],
        addEventListener() {},
      },
    });
    ctx.window.innerWidth = 1200;
    ctx.window.innerHeight = 800;
    vm.runInContext(skillsSource, ctx, { filename: 'skills.js' });
    vm.runInContext(`_skillsCache = ${JSON.stringify(skills)}`, ctx);
    return { ctx, menu };
  }
  const anchor = () => ({ closest: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) });

  it('随包 / 系统技能首页菜单不给停用，只留转换；普通平台技能仍有停用', () => {
    const skills = [
      { id: 'b1', name: '随包', source: 'marketplace', bundled: true },
      { id: 's1', name: '系统', source: 'system', readOnly: true },
      { id: 'p1', name: '普通', source: 'marketplace' },
    ];
    for (const [id, source, expectToggle] of [['b1', 'marketplace', false], ['s1', 'system', false], ['p1', 'marketplace', true]] as const) {
      const { ctx, menu } = loadWithMenu(skills);
      vm.runInContext('_openSkillRowMenu', ctx)(anchor(), id, source);
      expect(menu.innerHTML.includes('data-action="toggle-enabled"')).toBe(expectToggle);
      if (id !== 'p1') expect(menu.innerHTML.includes('data-action="fork-to-cognition"')).toBe(true);
    }
  });
});

describe('只读技能的卡片与弹窗', () => {
  it('卡片不渲染启停开关，只留「⋯」', () => {
    const ctx = loadCatalog();
    const html = vm.runInContext('catalogInstalledGridHtml', ctx)([
      { id: 'sys', name: '系统技能', desc: '', enabled: true, readOnly: true, pills: [], avatarHtml: '' },
      { id: 'own', name: '普通技能', desc: '', enabled: true, readOnly: false, pills: [], avatarHtml: '' },
    ], 'skill');
    const sysCard = html.split('data-catalog-row="sys"')[1].split('data-catalog-row="own"')[0];
    expect(sysCard.includes('data-catalog-row-action="toggle"')).toBe(false);
    expect(sysCard.includes('data-catalog-row-action="more"')).toBe(true);
    const ownCard = html.split('data-catalog-row="own"')[1];
    expect(ownCard.includes('data-catalog-row-action="toggle"')).toBe(true);
  });

  it('弹窗只读：只能用，不给停用 / 更新 / 卸载', () => {
    const ctx = loadCatalog();
    const actions = vm.runInContext('catalogPopupActions', ctx)('platform', { installed: true, enabled: true, readOnly: true });
    expect(actions).toEqual({ primary: 'use', secondary: [] });
    const bundled = vm.runInContext('catalogPopupActions', ctx)('platform', { installed: true, enabled: true, bundled: true });
    expect(bundled).toEqual({ primary: 'use', secondary: [] });
    const normal = vm.runInContext('catalogPopupActions', ctx)('platform', { installed: true, enabled: true });
    expect(normal.secondary).toContain('disable');
  });
});