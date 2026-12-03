import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const indexHtml = readFileSync(resolve(__dirname, '../../src/renderer/index.html'), 'utf8');

describe('cognition page header', () => {
  const cases = [
    { route: { name: 'activity' }, title: '审批', body: 'ca-activity-toolbar', state: { candidates: [] } },
    { route: { name: 'settings' }, title: '运行总控台', body: 'ca-settings-cards', state: {} },
    { route: { name: 'ontology' }, title: '本体', body: 'ca-ontology-mount', state: {} },
    { route: { name: 'skill' }, title: '认知技能', body: 'ca-skill-layout', state: { skillHome: { loaded: true, items: [] } } },
  ];

  it('mounts the shared page header above the cognition workspace', () => {
    expect(indexHtml.indexOf('id="cognition-page-header"')).toBeGreaterThan(indexHtml.indexOf('id="panel-recall"'));
    expect(indexHtml.indexOf('id="cognition-page-header"')).toBeLessThan(indexHtml.indexOf('id="ca-root"'));
  });

  it.each(cases)('renders $title in the shared header and keeps its page tools in the body', ({ route, title, body, state }) => {
    const loaded = loadCognitionAssets(state, route);
    const html = loaded.render();

    expect(loaded.pageHeader.innerHTML).toContain('<header class="ui-page-header">');
    expect(loaded.pageHeader.innerHTML).toContain(`<h1 class="ui-page-header__title">${title}</h1>`);
    expect(loaded.pageHeader.innerHTML).toContain('data-shell-header-slot');
    expect(html).toContain(body);
    expect(html).not.toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
  });

  it('updates the title when the route changes', () => {
    const loaded = loadCognitionAssets({}, { name: 'settings' });
    loaded.render();
    expect(loaded.pageHeader.innerHTML).toContain('运行总控台');

    loaded.store.route = { name: 'activity', candidateId: '' };
    loaded.render();

    expect(loaded.pageHeader.innerHTML).toContain('审批');
    expect(loaded.pageHeader.innerHTML).not.toContain('运行总控台');
    expect(loaded.pageHeader.innerHTML).toContain('data-shell-header-slot');
  });
});
