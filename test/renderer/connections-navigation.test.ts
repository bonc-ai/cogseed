import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const root = path.join(__dirname, '../..');
const indexHtml = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
const rendererCss = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');

class FakeClassList {
  classes = new Set<string>();

  constructor(initial: string[] = []) {
    initial.forEach((name) => this.classes.add(name));
  }

  contains(name: string) {
    return this.classes.has(name);
  }

  toggle(name: string, force?: boolean) {
    const enabled = force === undefined ? !this.classes.has(name) : force;
    if (enabled) this.classes.add(name);
    else this.classes.delete(name);
    return enabled;
  }
}

class FakeElement {
  classList: FakeClassList;
  hidden: boolean;
  disabled = false;
  tabIndex = 0;
  focused = false;
  scrolled = false;
  textContent = '';
  innerHTML = '';
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<() => void>>();

  constructor(
    public dataset: Record<string, string>,
    classes: string[] = [],
    hidden = false,
  ) {
    this.classList = new FakeClassList(classes);
    this.hidden = hidden;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) || null;
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolled = true;
  }

  addEventListener(type: string, handler: () => void) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  click() {
    for (const handler of this.listeners.get('click') || []) handler();
  }
}

function loadConnectionsModule() {
  // Use the real navigation labels and translation keys with the production header.
  const tabs = [...indexHtml.matchAll(/<button\b([^>]*\bdata-connections-tab="([^"]+)"[^>]*)>([^<]*)<\/button>/g)]
    .map(([, attributes, name, label]) => {
      const tab = new FakeElement({
        connectionsTab: name,
        i18n: attributes.match(/data-i18n="([^"]+)"/)![1],
      }, ['connections-tab', ...(name === 'agents' ? ['is-active'] : [])]);
      tab.textContent = label;
      return tab;
    });
  const panes = tabs.map((tab) => new FakeElement(
    { connectionsPane: tab.dataset.connectionsTab },
    ['connections-tab-pane'],
    !tab.classList.contains('is-active'),
  ));
  const header = new FakeElement({});
  let locale = 'zh';
  const messages: Record<string, Record<string, string>> = Object.fromEntries(
    ['zh', 'en'].map((language) => [language, JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${language}.json`), 'utf8'))]),
  );
  const listeners = new Map<string, Array<() => void>>();
  const cards = [
    new FakeElement({ connectionsSubentry: 'models' }),
  ];
  const setView = vi.fn();
  const loadAgents = vi.fn();
  const loadRendererFeature = vi.fn(async () => undefined);
  const initTouchpointSettings = vi.fn();
  const document = {
    getElementById(id: string) {
      return id === 'connections-page-header' ? header : null;
    },
    querySelector(selector: string) {
      if (selector === '.connections-tab.is-active') {
        return tabs.find((tab) => tab.classList.contains('is-active')) || null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.connections-tab') return tabs;
      if (selector === '.connections-tab-pane') return panes;
      if (selector === '[data-connections-subentry]') return cards;
      return [];
    },
  };
  const context: any = {
    document,
    initTouchpointSettings,
    loadAgents,
    loadRendererFeature,
    Promise,
    setView,
    t: (key: string) => messages[locale][key] || key,
    window: {
      addEventListener: (type: string, handler: () => void) => {
        const handlers = listeners.get(type) || [];
        handlers.push(handler);
        listeners.set(type, handlers);
      },
    },
  };
  context.window.window = context.window;
  context.window.loadRendererFeature = loadRendererFeature;
  context.window.initTouchpointSettings = initTouchpointSettings;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/ui-page-header.js'), 'utf8'), context);
  context.uiPageHeader = context.window.uiPageHeader;
  const source = fs.readFileSync(path.join(root, 'src/renderer/modules/connections.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'connections.js' });
  return {
    cards, context, header, initTouchpointSettings, loadAgents, loadRendererFeature, panes, setView, tabs, window: context.window,
    changeLanguage(language: string) {
      locale = language;
      // Exercise event ordering: the navigation DOM may still have its old label.
      for (const handler of listeners.get('i18n-change') || []) handler();
    },
  };
}

describe('connections navigation', () => {
  it('keeps the page heading aligned with the visible pane when switching away from Library', () => {
    const { header, panes, tabs, window } = loadConnectionsModule();
    window.initConnections();

    for (const [name, title] of [
      ['sources', '资料库'], ['agents', '智能体'], ['skills', '技能'], ['mcp', 'MCP与工具'], ['touchpoints', 'IM'],
    ]) {
      tabs.find((tab) => tab.dataset.connectionsTab === name)!.click();
      expect(header.innerHTML).toContain(`<h1 class="ui-page-header__title">${title}</h1>`);
      expect(panes.filter((pane) => !pane.hidden).map((pane) => pane.dataset.connectionsPane)).toEqual([name]);
    }
  });

  it('restores the Library heading on re-entry and translates it before navigation labels refresh', () => {
    const { changeLanguage, header, tabs, window } = loadConnectionsModule();
    window.__connectionsPendingTab = 'sources';
    window.initConnections();
    expect(header.innerHTML).toContain('>资料库</h1>');

    changeLanguage('en');
    expect(header.innerHTML).toContain('>Library</h1>');
    window.initConnections();
    expect(header.innerHTML).toContain('>Library</h1>');

    tabs.find((tab) => tab.dataset.connectionsTab === 'agents')!.click();
    expect(header.innerHTML).toContain('>Agents</h1>');
    changeLanguage('zh');
    expect(header.innerHTML).toContain('>智能体</h1>');
  });

  it('uses the resolved tab heading when an obsolete tab name falls back to Agents', () => {
    const { header, window } = loadConnectionsModule();
    window.activateConnectionsTab('sources');
    window.activateConnectionsTab('unknown-tab');
    expect(header.innerHTML).toContain('>智能体</h1>');
  });

  it('matches the five capability entries from the open-source design system', () => {
    // The category tablist lives in the shell sidebar (specs/008-shell-rail-layout).
    const tablistStart = indexHtml.indexOf('class="connections-tabs sidebar-nav" role="tablist" aria-orientation="vertical"');
    expect(tablistStart).toBeGreaterThan(indexHtml.indexOf('data-sidebar-for="connections"'));
    const tablistEnd = indexHtml.indexOf('</div>', tablistStart);
    const tablist = indexHtml.slice(tablistStart, tablistEnd);
    expect([...tablist.matchAll(/data-connections-tab="([^"]+)"/g)].map((match) => match[1])).toEqual([
      'agents', 'mcp', 'skills', 'sources', 'touchpoints',
    ]);
    expect(tablist).toMatch(/connections-tab sidebar-nav-item is-active"[^>]*data-connections-tab="agents"/);
    expect(tablist).toMatch(/connections-tab sidebar-nav-item is-active" role="tab" aria-selected="true"/);
    expect(tablist.match(/role="tab"/g)).toHaveLength(5);
    expect(tablist.match(/tabindex="-1"/g)).toHaveLength(4);
    expect(tablist).not.toContain('data-connections-tab="plugins"');
    expect(tablist).not.toContain('data-connections-tab="models"');
    expect(indexHtml).toContain('id="connections-tools-switcher"');
    expect(indexHtml).toContain('data-connections-tools-view="plugins"');
    expect(indexHtml).not.toContain('id="connections-pane-models"');
    const source = fs.readFileSync(path.join(root, 'src/renderer/modules/connections.js'), 'utf8');
    expect(source).toContain("role: 'tablist'");
    expect(source).toContain("className: 'connections-tools-segments'");
    expect(source).toContain("'data-connections-tools-tab': item.key");
    expect(rendererCss).toMatch(/\.connections-tools-switcher\s*{[^}]*margin-bottom:\s*var\(--space-4\);/s);
    expect(rendererCss).not.toContain('.connections-tools-tab.ui-button.is-active');
  });

  it('keeps the Agent tab inside Connections', () => {
    const { panes, setView, tabs, window } = loadConnectionsModule();

    window.activateConnectionsTab('agents');

    expect(setView).not.toHaveBeenCalled();
    expect(tabs[0].classList.contains('is-active')).toBe(true);
    expect(tabs[1].classList.contains('is-active')).toBe(false);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].tabIndex).toBe(0);
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(tabs[1].tabIndex).toBe(-1);
    expect(panes[0].hidden).toBe(false);
    expect(panes[1].hidden).toBe(true);
  });

  it('moves across enabled tabs with roving focus and ignores IME composition', () => {
    const { context } = loadConnectionsModule();
    const first = new FakeElement({ connectionsTab: 'agents' });
    const disabled = new FakeElement({ connectionsTab: 'mcp' });
    const last = new FakeElement({ connectionsTab: 'skills' });
    disabled.disabled = true;
    const activate = vi.fn();
    const preventDefault = vi.fn();

    expect(context._connectionsHandleTabKey({ key: 'ArrowRight', isComposing: false, keyCode: 0, preventDefault }, [first, disabled, last], first, activate)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(last.focused).toBe(true);
    expect(last.scrolled).toBe(true);
    expect(activate).toHaveBeenCalledWith(last);

    expect(context._connectionsHandleTabKey({ key: 'ArrowLeft', isComposing: true, keyCode: 229, preventDefault }, [first, last], last, activate)).toBe(false);
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('refreshes the full Agent list when the tab becomes active', () => {
    const { loadAgents, window } = loadConnectionsModule();

    window.activateConnectionsTab('agents');

    expect(loadAgents).toHaveBeenCalledWith(false);
  });

  it('keeps the Touchpoints tab inside Connections and loads its settings bundle', async () => {
    const { initTouchpointSettings, loadRendererFeature, panes, setView, tabs, window } = loadConnectionsModule();

    window.activateConnectionsTab('touchpoints');
    await Promise.resolve();

    expect(setView).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.dataset.connectionsTab === 'touchpoints')!.classList.contains('is-active')).toBe(true);
    expect(panes.find((pane) => pane.dataset.connectionsPane === 'touchpoints')!.hidden).toBe(false);
    expect(loadRendererFeature).toHaveBeenCalledWith('settings');
    expect(initTouchpointSettings).toHaveBeenCalled();
  });

  it('routes Models & Quota to Settings configuration without adding a duplicate Connections tab', () => {
    const { cards, setView, window } = loadConnectionsModule();

    window.initConnections();
    cards[0].click();

    expect(setView).toHaveBeenCalledWith('settings', undefined, {
      settingsTab: 'configuration',
      settingsAnchor: 'models',
    });
  });
});
