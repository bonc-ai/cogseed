import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const rendererRoot = resolve(__dirname, '../../src/renderer');
const read = (file: string) => readFileSync(resolve(rendererRoot, file), 'utf8');

describe('resource page composition integration', () => {
  it('opts in only the four resource routes', () => {
    const html = read('index.html');
    const routes = [...html.matchAll(/class="panel ui-resource-page" id="panel-([^"]+)"/g)]
      .map((match) => match[1])
      .sort();

    expect(routes).toEqual(['auto', 'connections', 'recall', 'workspace']);
    expect(html).toContain('<section class="panel" id="panel-run-center">');
    expect(html).toContain('<section class="panel" id="panel-kb">');
  });

  it('keeps navigation optional and preserves existing page hooks', () => {
    const html = read('index.html');
    const automation = html.slice(html.indexOf('id="panel-auto"'), html.indexOf('id="panel-run-center"'));
    const cognitionAssetsView = read('modules/cognition-assets/views.js');
    const workspace = read('modules/workspace.js');
    const workspaceCenter = workspace.slice(
      workspace.indexOf('<div class="ws-center-header">'),
      workspace.indexOf('function _spaceCardHtml'),
    );

    expect(automation).not.toContain('role="tablist"');
    expect(workspaceCenter).not.toContain('role="tablist"');
    expect(workspaceCenter).not.toContain('ws-space-tabs');
    expect(cognitionAssetsView).toContain('data-act="tab" data-id="${tab.id}"');
    // 2026-09-15 重构：路由名收敛为 overview / review / organize。
    expect(cognitionAssetsView).toContain("route.name === 'organize'");
    expect(html).toContain('data-connections-tab="touchpoints"');
    expect(workspace).toContain('ws-space-tabs');
  });

  it('loads the shared composition after legacy page styles in the classic page', () => {
    const production = read('index.html');
    expect(production.indexOf('resource-pages.css')).toBeGreaterThan(production.indexOf('style.css'));
    expect(production.indexOf('resource-pages.css')).toBeGreaterThan(production.indexOf('ui-components.css'));
    expect(production.indexOf('resource-pages.css')).toBeGreaterThan(production.indexOf('workspace.css'));
    expect(production.indexOf('resource-pages.css')).toBeGreaterThan(production.indexOf('recall-local.css'));
  });

  it('owns one responsive gutter and one tabbed-page whitespace rhythm', () => {
    const css = read('resource-pages.css');

    expect(css).toContain('--resource-page-gutter: var(--space-6);');
    // Page headers keep the shared uiPageHeader padding (specs/008 D12).
    expect(css).not.toContain('--shell-header-inset');
    expect(css).toContain('padding: var(--space-6) var(--resource-page-inset) var(--space-7);');
    expect(css).toContain('.ui-resource-page .connections-container { padding-top: var(--space-3); }');
    expect(css).toContain('@media (max-width: 1280px)');
    expect(css).toContain('--resource-page-gutter: var(--space-5);');
    expect(css).toContain('@media (max-width: 960px)');
    expect(css).toContain('--resource-page-gutter: var(--space-4);');
  });

  it('keeps the active underline and transparent fill on the connections tabs', () => {
    const css = read('resource-pages.css');
    const tabRule = css.slice(
      css.indexOf('.ui-resource-page .connections-tab {'),
      css.indexOf('.ui-resource-page .connections-tab:focus-visible'),
    );

    expect(tabRule).toContain('.connections-tab.is-active');
    expect(tabRule).toContain('background: transparent;');
    expect(tabRule).toContain('box-shadow: none;');
    expect(tabRule).toContain('border-bottom-color: var(--color-accent);');
    expect(tabRule).not.toContain('color-mix(');
  });

});
