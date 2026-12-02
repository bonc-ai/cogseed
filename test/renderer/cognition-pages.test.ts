import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// 2026-09-21 认知资产迁移:HTML 原型 v7 的页签结构守护(源码级契约)。
// 2026-10-07 旧模块 personal-ontology.js 随停驻页退役删除——同名懒加载组只余
// personal-context-review.js，手动沉淀模块已下线。
// ─────────────────────────────────────────────────────────────────────────────
describe('cognition-assets 页签结构(四个并列入口)', () => {
  const core2 = readFileSync(resolve(__dirname, '../../src/renderer/modules/cognition-assets/core.js'), 'utf8');
  const views2 = readFileSync(resolve(__dirname, '../../src/renderer/modules/cognition-assets/views.js'), 'utf8');
  const html2 = readFileSync(resolve(__dirname, '../../src/renderer/index.html'), 'utf8');

  /** 解析 core.js 的 TABS 数组为 [{id, titleKey}]。 */
  function parseTabs(source: string): Array<{ id: string, titleKey: string }> {
    const start = source.indexOf('const TABS = [');
    const end = source.indexOf('];', start);
    const block = source.slice(start, end);
    const tabs: Array<{ id: string, titleKey: string }> = [];
    for (const m of block.matchAll(/\{ id: '([a-z-]+)', titleKey: '([A-Za-z_.]+)'/g)) {
      tabs.push({ id: m[1], titleKey: m[2] });
    }
    return tabs;
  }

  it('TABS 保持五个并列入口，顺序固定', () => {
    // 2026-11-04：本体与我的认知是并列知识层，不再设「个人本体」父级分组。
    // 2026-11-26：认知树回到第一位，运行总控台与审批换位；总控台顶部保留现状摘要。
    const tabs = parseTabs(core2);
    expect(tabs.map((t) => t.id)).toEqual(['tree', 'settings', 'activity', 'ontology', 'skill']);
    expect(tabs.map((t) => t.titleKey)).toEqual([
      'cognition.tab_tree', 'cognition.tab_control', 'cognition.tab_approval',
      'cognition.tab_ontology', 'cognition.tab_skill',
    ]);
    expect(views2).not.toContain('ca-tabs-group');
    expect(views2).toContain('viewSkillHome');
    expect(views2).toContain('overviewSummaryHtml');
    expect(views2).toContain('viewTree');
    expect(views2).toContain('tree-art');
    expect(views2).not.toContain('treeFigure');
    expect(core2).toContain("'cognition.tab_skill'");
  });

  it('默认路由是运行总控台，认知树是独立页签', () => {
    expect(core2).toContain("route: { name: 'settings'");
    expect(core2).not.toContain("legacyName === 'tree'");
    expect(views2).not.toContain("route.name === 'tree') route = Object.assign({}, route, { name: 'settings' })");
    expect(views2).toContain("else if (route.name === 'tree') body = viewTree(route);");
    expect(core2).toContain("if (route.name === 'tree') return ['ontology', 'summarySkills', 'captures', 'sources']");
    expect(views2).toContain('${overviewSummaryHtml()}');
    // 深链兼容:既有详情路由键一个都不能少(资产/候选/整理/版本/KSTAR)。
    for (const key of ['assetId', 'candidateId', 'captureId', 'kstarEpisodeId']) {
      expect(core2).toContain(`${key}: ''`);
    }
    // 旧路由名在 router.go 入栈前归一(organize/organize-settings)。
    expect(core2).toContain("legacyName === 'organize-settings'");
  });

  it('页面壳只建一次:持久壳 + 内容区局部重绘(旧停驻页已退役)', () => {
    expect(views2).toContain('ca-ontology-mount');
    expect(views2).toContain('unmountPersonalOntology');
    expect(views2).toContain('ca-banner-slot');
    // 2026-10-07 退役:HTML 不再有停车区壳,core 不再有归还逻辑。
    expect(html2).not.toContain('ca-ontology-parking');
    expect(html2).not.toContain('id="panel-personal-ontology"');
    expect(core2).not.toContain('ca-ontology-parking');
    expect(core2).toContain("await load('cognition-ontology')");
    expect(core2).toContain('mountCognitionOntology(mount, resolved)');
    expect(core2).not.toContain('renderPersonalOntology()');
    expect(core2).not.toContain('refreshPersonalOntology');
  });

  it('本体挂载点直接作为整页高度容器的子项，避免多包一层无高度约束的 div', () => {
    expect(views2).toContain(`return '<div id="ca-ontology-mount" class="ca-ontology-mount"></div>';`);
    expect(views2).not.toContain(`'<div><div id="ca-ontology-mount"`);
  });

  it('页签标题四语齐全', () => {
    for (const locale of ['zh', 'en', 'ja', 'pt'] as const) {
      const table = JSON.parse(readFileSync(resolve(__dirname, `../../src/renderer/locales/${locale}.json`), 'utf8'));
      for (const key of ['cognition.tab_tree', 'cognition.tab_approval', 'cognition.tab_control', 'cognition.tab_ontology', 'cognition.tab_skill']) {
        expect(table[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2026-09-21 Phase 10 a11y:tab 方向键漫游与重绘焦点保持(源码级契约)。
// ─────────────────────────────────────────────────────────────────────────────
describe('cognition-assets a11y(Phase 10)', () => {
  const app3 = readFileSync(resolve(__dirname, '../../src/renderer/modules/cognition-assets/app.js'), 'utf8');

  it('tab 行支持 ←/→/Home/End 方向键漫游(委托到 root)', () => {
    expect(app3).toContain('ArrowLeft');
    expect(app3).toContain("event.target.closest('.ca-tabs')");
    expect(app3).toContain("event.target.closest('.ca-tab')");
  });

  it('内容区重绘后焦点不落 body:详情卡内按特征找回，关闭后回列表', () => {
    expect(app3).toContain('#ca-scroll');
    expect(app3).toMatch(/preventScroll/);
    expect(app3).toContain('data-go-asset="${CSS.escape');
    expect(app3).toContain("first(scroll, 'button, [role=\"button\"]')");
    expect(app3).toContain("document.querySelector('.ca-activity-modal-overlay [role=\"dialog\"]')");
    expect(app3).toContain('hadActivityDetail');
    expect(app3).toContain('const activityPanel = root.querySelector(');
    expect(app3).toContain('syncActivityModal');
  });
});
