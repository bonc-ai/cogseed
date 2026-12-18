import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const root = path.join(__dirname, '../..');
const connectionSource = fs.readFileSync(path.join(root, 'src/renderer/modules/connections.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');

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
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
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

  querySelectorAll(_selector: string): FakeElement[] { return []; }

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
  // Keep actual DIV ancestry, including legacy hidden wrappers, rather than
  // inventing one pane per nav item (which masks inaccessible plugin hosts).
  const divs: FakeElement[] = [];
  const stack: FakeElement[] = [];
  for (const match of indexHtml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<\/?div\b[^>]*>/g)) {
    const tag = match[0];
    if (tag.startsWith('</')) { stack.pop(); continue; }
    const dataset: Record<string, string> = {};
    for (const [, key, value] of tag.matchAll(/data-([\w-]+)="([^"]*)"/g)) {
      dataset[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    }
    const element = new FakeElement(dataset, tag.match(/class="([^"]*)"/)?.[1].split(/\s+/) || [], /\shidden(?=[\s>])/.test(tag));
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    if (id) element.setAttribute('id', id);
    element.parentElement = stack.at(-1) || null;
    element.parentElement?.children.push(element);
    divs.push(element);
    stack.push(element);
  }
  const panes = divs.filter((element) => element.classList.contains('connections-tab-pane'));
  const pluginRoot = divs.find((element) => element.getAttribute('id') === 'plugins-root')!;
  const isVisible = (element: FakeElement | null): boolean => !element || (!element.hidden && isVisible(element.parentElement));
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
  const loadRendererFeature = vi.fn(async (): Promise<void> => undefined);
  const initTouchpointSettings = vi.fn();
  const loadConnectors = vi.fn(async () => undefined);
  const verifyConnectors = vi.fn();
  const renderConnectorsGrid = vi.fn();
  const renderPlugins = vi.fn();
  let pluginNavMounted = false;
  const pluginNav = {
    set outerHTML(html: string) {
      const attributes = html.match(/^<button\b([^>]*)>/)![1];
      const tab = new FakeElement({ connectionsTab: 'plugins', i18n: 'connections.tab.plugins' },
        attributes.match(/class="([^"]+)"/)![1].split(/\s+/));
      tab.textContent = html.match(/class="ui-button__label">([^<]*)</)![1];
      tabs.splice(2, 0, tab);
      pluginNavMounted = true;
    },
  };
  const document = {
    getElementById(id: string) {
      if (id === 'connections-plugin-nav') return pluginNavMounted ? null : pluginNav;
      return id === 'connections-page-header' ? header : divs.find((element) => element.getAttribute('id') === id) || null;
    },
    querySelector(selector: string) {
      if (selector === '[data-connections-tab="plugins"] .ui-button__label') return tabs.find(tab => tab.dataset.connectionsTab === 'plugins') || null;
      if (selector === '.connections-tab.is-active') {
        return tabs.find((tab) => tab.classList.contains('is-active')) || null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.connections-tab') return tabs;
      if (selector === '.connections-tab-pane') return panes;
      if (selector === '[data-connections-subentry]') return cards;
      if (selector === '[data-connections-tools-view]') return divs.filter((element) => element.dataset.connectionsToolsView);
      return [];
    },
  };
  const context: any = {
    document, loadConnectors, verifyConnectors, _renderConnectorsGrid: renderConnectorsGrid,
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
  context.window.renderPlugins = renderPlugins;
  context.window.window = context.window;
  context.window.loadRendererFeature = loadRendererFeature;
  context.window.initTouchpointSettings = initTouchpointSettings;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/ui-page-header.js'), 'utf8'), context);
  context.uiPageHeader = context.window.uiPageHeader;
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/ui-button.js'), 'utf8'), context);
  context.uiButton = context.window.uiButton;
  const source = fs.readFileSync(path.join(root, 'src/renderer/modules/connections.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'connections.js' });
  return {
    cards, context, document, header, isVisible, listeners, loadConnectors, verifyConnectors, renderConnectorsGrid, renderPlugins, pluginRoot, initTouchpointSettings, loadAgents, loadRendererFeature, panes, setView, tabs, window: context.window,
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
      ['sources', '资料库'], ['agents', '助手与智能体'], ['skills', '技能'], ['mcp', 'MCP与工具'], ['plugins', '插件'], ['touchpoints', 'IM'],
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
    expect(header.innerHTML).toContain('>Assistants and agents</h1>');
    changeLanguage('zh');
    expect(header.innerHTML).toContain('>助手与智能体</h1>');
  });

  it('uses the resolved tab heading when an obsolete tab name falls back to Agents', () => {
    const { header, window } = loadConnectionsModule();
    window.activateConnectionsTab('sources');
    window.activateConnectionsTab('unknown-tab');
    expect(header.innerHTML).toContain('>助手与智能体</h1>');
  });

  it('places Plugins beside MCP in the existing connection navigation', () => {
    // The category tablist lives in the shell sidebar (specs/008-shell-rail-layout).
    const tablistStart = indexHtml.indexOf('class="connections-tabs sidebar-nav" role="tablist" aria-orientation="vertical"');
    expect(tablistStart).toBeGreaterThan(indexHtml.indexOf('data-sidebar-for="connections"'));
    const tablistEnd = indexHtml.indexOf('</div>', tablistStart);
    const tablist = indexHtml.slice(tablistStart, tablistEnd);
    expect([...tablist.matchAll(/data-connections-tab="([^"]+)"/g)].map((match) => match[1])).toEqual([
      'agents', 'mcp', 'plugins', 'skills', 'sources', 'touchpoints',
    ]);
    expect(tablist).toMatch(/connections-tab sidebar-nav-item is-active"[^>]*data-connections-tab="agents"/);
    expect(tablist).toMatch(/connections-tab sidebar-nav-item is-active" role="tab" aria-selected="true"/);
    expect(tablist.match(/role="tab"/g)).toHaveLength(5);
    expect(tablist).toContain('id="connections-plugin-nav"');
    expect(connectionSource).toContain("pluginNav.outerHTML = uiButton(");
    expect(tablist.match(/tabindex="-1"/g)).toHaveLength(4);
    expect(tablist).not.toContain('data-connections-tab="models"');
    expect(indexHtml).not.toContain('id="connections-tools-switcher"');
    expect(indexHtml).not.toContain('data-connections-tools-tab=');
    expect(indexHtml).not.toContain('data-connections-tools-view=');
    expect(indexHtml).not.toContain('id="connections-pane-models"');
  });

  it('opens Plugins on initial entry, restores it and translates its heading', async () => {
    const { changeLanguage, header, isVisible, loadAgents, loadConnectors, loadRendererFeature, pluginRoot, tabs, window } = loadConnectionsModule();
    window.__connectionsPendingTab = 'plugins';
    window.initConnections();
    await Promise.resolve();
    expect(window.__connectionsPendingTab).toBe('');
    expect(tabs.find((tab) => tab.classList.contains('is-active'))?.dataset.connectionsTab).toBe('plugins');
    expect(isVisible(pluginRoot)).toBe(true);
    expect(header.innerHTML).toContain('>插件</h1>');
    expect(loadRendererFeature).toHaveBeenCalledWith('plugins');
    expect(loadAgents).not.toHaveBeenCalled();
    expect(loadConnectors).not.toHaveBeenCalled();
    window.initConnections();
    changeLanguage('en');
    expect(header.innerHTML).toContain('>Plugins</h1>');
  });

  it('deep links and legacy tool links select peer panes with one stable plugin root', async () => {
    const { document, isVisible, panes, pluginRoot, tabs, window } = loadConnectionsModule();
    const pluginPane = panes.find((pane) => pane.dataset.connectionsPane === 'plugins');
    const mcpPane = panes.find((pane) => pane.dataset.connectionsPane === 'mcp');
    expect(pluginPane).toBeDefined();
    expect(pluginPane?.parentElement).toBe(mcpPane?.parentElement);
    for (const [entry, target] of [
      ['activateConnectionsTab', 'plugins'], ['activateConnectionsToolsView', 'mcp'],
      ['activateConnectionsToolsView', 'plugins'], ['activateConnectionsTab', 'skills'],
      ['activateConnectionsTab', 'mcp'], ['activateConnectionsTab', 'plugins'],
    ]) {
      window[entry](target);
      await Promise.resolve();
      expect(panes.filter((pane) => !pane.hidden).map((pane) => pane.dataset.connectionsPane)).toEqual([target]);
      expect(isVisible(pluginRoot)).toBe(target === 'plugins');
      expect(document.getElementById('plugins-root')).toBe(pluginRoot);
      const selected = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true');
      expect(selected.map((tab) => tab.dataset.connectionsTab)).toEqual([target]);
      expect(selected[0].tabIndex).toBe(0);
      expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
    }
  });

  it('loads the plugin feature only on demand and keeps MCP priming independent', async () => {
    const { loadConnectors, loadRendererFeature, renderConnectorsGrid, renderPlugins, verifyConnectors, window } = loadConnectionsModule();
    let finishLoad!: () => void;
    loadRendererFeature.mockImplementation(() => new Promise<void>((resolve) => { finishLoad = resolve; }));
    window.initConnections();
    expect(loadRendererFeature).not.toHaveBeenCalled();
    window.activateConnectionsTab('plugins');
    expect(loadRendererFeature).toHaveBeenCalledWith('plugins');
    expect(renderPlugins).not.toHaveBeenCalled();
    expect(loadConnectors).not.toHaveBeenCalled();
    finishLoad();
    await Promise.resolve();
    expect(renderPlugins).toHaveBeenCalledOnce();
    window.activateConnectionsToolsView('mcp');
    await Promise.resolve();
    expect(loadConnectors).toHaveBeenCalledOnce();
    expect(verifyConnectors).toHaveBeenCalledOnce();
    window.activateConnectionsTab('mcp');
    expect(loadConnectors).toHaveBeenCalledOnce();
    expect(renderConnectorsGrid).toHaveBeenCalledOnce();
  });

  it('opens the plugin center through the existing connection host', () => {
    const { isVisible, pluginRoot, setView, window } = loadConnectionsModule();
    setView.mockImplementation(() => window.initConnections());
    window.openPluginsCenter();
    expect(setView).toHaveBeenCalledWith('connections');
    expect(isVisible(pluginRoot)).toBe(true);
    expect(window.__connectionsPendingTab).toBe('');
    window.initConnections();
    expect(isVisible(pluginRoot)).toBe(true);
  });

  it('preserves a plugin entry until deferred connection initialization consumes it', async () => {
    const { isVisible, pluginRoot, tabs, window } = loadConnectionsModule();
    window.openPluginsCenter();
    expect(window.__connectionsPendingTab).toBe('plugins');
    window.initConnections();
    await Promise.resolve();
    expect(window.__connectionsPendingTab).toBe('');
    expect(isVisible(pluginRoot)).toBe(true);
    expect(tabs.find((tab) => tab.classList.contains('is-active'))?.dataset.connectionsTab).toBe('plugins');
    window.activateConnectionsToolsView('mcp');
    window.initConnections();
    expect(tabs.find((tab) => tab.classList.contains('is-active'))?.dataset.connectionsTab).toBe('mcp');
    expect(isVisible(pluginRoot)).toBe(false);
  });

  it('includes Plugins in the existing vertical keyboard navigation', () => {
    const { context, isVisible, pluginRoot, tabs, window } = loadConnectionsModule();
    window.initConnections();
    window.activateConnectionsTab('mcp');
    const mcp = tabs.find((tab) => tab.dataset.connectionsTab === 'mcp')!;
    const plugins = tabs.find((tab) => tab.dataset.connectionsTab === 'plugins')!;
    expect(plugins).toBeDefined();
    const activate = (tab: FakeElement) => window.activateConnectionsTab(tab.dataset.connectionsTab);
    const preventDefault = vi.fn();
    context._connectionsHandleTabKey({ key: 'ArrowDown', preventDefault }, tabs, mcp, activate);
    expect(plugins.focused).toBe(true);
    expect(isVisible(pluginRoot)).toBe(true);
    context._connectionsHandleTabKey({ key: 'ArrowUp', preventDefault }, tabs, plugins, activate);
    expect(mcp.focused).toBe(true);
    expect(isVisible(pluginRoot)).toBe(false);
  });

  it('keeps the existing plugin module and auth return handlers on the same visible root', async () => {
    const { context, isVisible, listeners, pluginRoot, window } = loadConnectionsModule();
    const pushes = new Map<string, (change: unknown) => void>();
    window.cogseed = {
      invoke: vi.fn(async () => ({ ok: true, packages: [] })),
      onPushEvent: (name: string, handler: (change: unknown) => void) => pushes.set(name, handler),
    };
    context.document.addEventListener = vi.fn();
    context.setTimeout = vi.fn();
    context.uiToast = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/plugins.js'), 'utf8'), context);
    window.activateConnectionsTab('plugins');
    await Promise.resolve();
    await Promise.resolve();
    expect(window.cogseed.invoke).toHaveBeenCalledWith('packages.list', undefined);
    expect(pluginRoot.innerHTML).toContain('plugins-view-list');
    // A mounted plugin view is what the unchanged module checks on auth return.
    pluginRoot.children = [new FakeElement({})];
    window.activateConnectionsTab('mcp');
    pluginRoot.innerHTML = '';
    pushes.get('packages:auth-changed')!({ result: 'success' });
    expect(pluginRoot.innerHTML).toContain('plugins-view-list');
    expect(context.uiToast).toHaveBeenCalled();
    window.activateConnectionsTab('plugins');
    await Promise.resolve();
    pluginRoot.innerHTML = '';
    pushes.get('hub-account:login-result')!({});
    expect(pluginRoot.innerHTML).toContain('plugins-view-list');
    pluginRoot.innerHTML = '';
    for (const handler of listeners.get('focus') || []) handler();
    expect(pluginRoot.innerHTML).toContain('plugins-view-list');
    expect(context.setTimeout).toHaveBeenCalledWith(expect.any(Function), 1500);
    expect(isVisible(pluginRoot)).toBe(true);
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
