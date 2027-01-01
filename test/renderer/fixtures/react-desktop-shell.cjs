const { app, BrowserWindow, ipcMain, nativeTheme, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openBotModule } = require('./bot-workbench-nav.cjs');

const root = path.resolve(__dirname, '../../..');
const renderer = path.resolve(process.argv[2]);
const [profile, expected, system, next] = process.argv.slice(3);
app.setPath('userData', profile || fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-desktop-')));
const tables = { zh: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) };

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
let agentReads = 0;
ipcMain.handle('cogseed.invoke', (_event, { channel }) => {
  switch (channel) {
    case 'personal_bot.list_bots':
      return { bots: [], hidden_agent_ids: [] };
    case 'spaces.list': return { spaces: [] };
    case 'agents.list': agentReads++; return { agents: [] };
    case 'config.getUiLanguage': return { uiLanguage: 'zh' };
    case 'prefs.getOnboarding': return { completed: true };
    case 'prefs.getThinkingLevel': return { level: 'auto' };
    case 'prefs.getTaskNotifications':
    case 'prefs.getCloseToTray': return { enabled: true };
    case 'prefs.getMetacognition': return { enabled: false };
    case 'prefs.getA2A': return { discoverable: false, assistantQuestions: false };
    case 'permissions.getLocalExec': return { mode: 'workspace_approval' };
    case 'kstar.nightly.status': return {
      ok: true,
      settings: { enabled: false, nightlyStart: '02:00', nightlyEnd: '04:00' },
      window: { state: 'paused' },
      runtime: { running: false, stopRequested: false, total: 0, done: 0 },
      recentRuns: [],
    };
    case 'cogseed.task.list': return { tasks: [], groups: [] };
    case 'cogseed.runtime.status': return { backend: 'fixture', activeTaskCount: 0, activeTaskIds: [] };
    case 'kstar.episodes.list': return { episodes: [] };
    default: return { ok: false, error: 'Channel unavailable in desktop layout fixture' };
  }
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  const window = new BrowserWindow({
    show: false, width: 1280, height: 800,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false,
      preload: path.join(root, 'src/main/preload.js'),
    },
  });
  const run = code => window.webContents.executeJavaScript(code, true);
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const visible = selector => run(`Boolean(${q(selector)}?.getClientRects().length)`);
  const click = selector => run(`(() => {
    const element = ${q(selector)};
    if (!element?.getClientRects().length) throw new Error('Target is not visible: ' + ${JSON.stringify(selector)});
    element.click();
  })()`);
  async function until(label, condition) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(label + ' did not become ready');
  }
  const evidenceDir = process.env.COGSEED_CLASSIC_DESKTOP_SCREENSHOTS;
  const modules = [
    { id: 'workspace' }, { id: 'kb' }, { id: 'connections' }, { id: 'contacts' },
    { id: 'settings', attribute: 'data-bot-settings-tab', expected: ['data', 'configuration', 'account', 'usage', 'general', 'appearance', 'security', 'about'] },
    { id: 'recall', attribute: 'data-cognition-tab', expected: ['tree', 'activity', 'ontology', 'skill', 'settings'] },
    { id: 'run-center', attribute: 'data-run-center-tab', expected: ['ops', 'agents', 'stats'] },
  ];
  const scheme = () => run('getComputedStyle(document.documentElement).colorScheme');
  async function openAppearance() {
    await until('Account menu trigger', () => visible('#bot-account-menu-trigger'));
    await click('#bot-account-menu-trigger');
    await click('.bot-account-panel [data-chip-action="settings"]');
    await until('Appearance tab', () => visible('[data-bot-settings-tab="appearance"]'));
    await click('[data-bot-settings-tab="appearance"]');
    await until('Appearance preference', () => visible('#bot-appearance-theme'));
  }
  async function selectAppearance(value) {
    await run(`(() => {
      const control = ${q('#bot-appearance-theme')};
      control.value = ${JSON.stringify(value)};
      control.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  async function verifyAppearance() {
    const selector = q('#bot-appearance-theme');
    const selection = () => run(`${selector}.value`);
    await openAppearance();
    assert.equal(await selection(), 'system');
    assert.deepEqual(await run(`[...${selector}.options].map(option => option.text)`), ['浅色', '深色', '跟随系统']);
    await until('System dark on first launch', async () => await scheme() === 'dark');
    await selectAppearance('light');
    await until('Explicit light takes effect under a dark system', async () => await scheme() === 'light');

    await window.loadFile(renderer);
    await openAppearance();
    assert.equal(await selection(), 'light');
    assert.equal(await scheme(), 'light');
    await selectAppearance('dark');
    await until('Explicit dark takes effect', async () => await scheme() === 'dark');
    const colors = await run(`(() => {
      const colors = ['bg', 'sidebar-bottom', 'surface', 'surface-2'].map(name =>
        getComputedStyle(document.documentElement).getPropertyValue('--color-' + name).trim());
      return colors;
    })()`);
    assert.equal(new Set(colors).size, colors.length, 'Dark surfaces have distinct layers');
    for (const color of colors) {
      assert.match(color, /^#[0-9a-f]{6}$/i);
      const channels = color.slice(1).match(/../g).map(value => parseInt(value, 16));
      assert.ok(Math.max(...channels) < 70 && Math.max(...channels) - Math.min(...channels) <= 10, color);
    }
    window.setContentSize(520, 720);
    await until('Narrow appearance control', async () => await run(
      `innerWidth === 520 && ${selector}.getBoundingClientRect().right <= innerWidth
        && document.documentElement.scrollWidth <= innerWidth`,
    ));
    nativeTheme.themeSource = 'light';
    await until('System switched to light', () => run("matchMedia('(prefers-color-scheme: light)').matches"));
    assert.equal(await scheme(), 'dark', 'Explicit mode ignores OS appearance changes');
    await selectAppearance('system');
    await until('System light is restored', async () => await scheme() === 'light');
    nativeTheme.themeSource = 'dark';
    await until('System mode tracks live OS changes', async () => await scheme() === 'dark');
    window.setContentSize(1280, 800);
    await until('Desktop appearance width', () => run('innerWidth === 1280'));
    if (evidenceDir) {
      fs.mkdirSync(evidenceDir, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.writeFileSync(path.join(evidenceDir, 'appearance-dark.png'), (await window.webContents.capturePage()).toPNG());
    }
    nativeTheme.themeSource = 'light';
    await until('System light again', async () => await scheme() === 'light');
    await click('[data-bot-settings-back]');
  }
  try {
    nativeTheme.themeSource = system || 'dark';
    await window.loadFile(renderer);
    if (profile) {
      await openAppearance();
      const selected = () => run(`${q('#bot-appearance-theme')}.value`);
      assert.equal(await selected(), expected);
      assert.equal(await scheme(), expected === 'system' ? system : expected);
      if (next) {
        await selectAppearance(next);
        await until('New selection and palette', async () => await selected() === next &&
          await scheme() === (next === 'system' ? system : next));
      } else {
        nativeTheme.themeSource = 'light';
        await until('OS appearance still tracked after process restart', async () => await scheme() === 'light');
      }
      console.log(JSON.stringify({ expected, system, selected: await selected(), effective: await scheme() }));
      window.close();
      app.quit();
      return;
    }
    await verifyAppearance();
    await until('Account menu trigger', () => visible('#bot-account-menu-trigger'));
    for (const width of [1280, 950, 760, 520]) {
      let headerBaseline, tabsBaseline;
      window.setContentSize(width, 720);
      await until('Content width', () => run(`innerWidth === ${width}`));
      if (width === 1280) {
        await until('desktop directory visible', () => visible('[data-bot-sidebar-collapse]'));
        const devtools = window.webContents.debugger;
        devtools.attach('1.3');
        try {
          await devtools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
          await run(`${q('#bot-account-menu-trigger')}.focus()`);
          const press = (keyCode, modifiers = []) => {
            for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode, modifiers });
          };
          press('Tab');
          await until('Tab moves to the directory divider', () => run(`document.activeElement === ${q('.bot-sidebar-resize[role="separator"]')}`));
          assert.ok(await run(`document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).borderInlineEndWidth === '2px'`));
          press('Tab', ['shift']);
          await until('Shift+Tab returns to account', () => run(`document.activeElement === ${q('#bot-account-menu-trigger')}`));
          assert.deepEqual(await run(`({ focused: document.hasFocus(), visible: document.activeElement.matches(':focus-visible'),
            outline: getComputedStyle(document.activeElement).outlineStyle })`), { focused: true, visible: true, outline: 'solid' });
          press('Up');
          await until('ArrowUp opens settings shortcut', () => run(`document.activeElement === ${q('.bot-account-panel [data-chip-action="settings"]')}`));
          press('Escape');
          await until('Escape restores the trigger', () => run(`document.activeElement === ${q('#bot-account-menu-trigger')}
            && ${q('#bot-account-menu-trigger')}.getAttribute('aria-expanded') === 'false'`));
        } finally { devtools.detach(); }
      }
      for (const { id, attribute, expected } of modules) {
        if (!await visible('#bot-account-menu-trigger')) await click('.main-bot .thread-directory-back');
        if (id === 'settings') {
          await click('#bot-account-menu-trigger');
          assert.equal(await run(`(() => {
            const items = [...document.querySelectorAll('.bot-account-panel:not([hidden]) [role="menuitem"]')];
            return items.length > 0 && items.every(item => {
              const icon = item.querySelector('svg');
              return icon?.getBoundingClientRect().width === 16 && item.scrollWidth <= item.clientWidth + 1;
            });
          })()`), true, 'Account menu labels and icons fit at ' + width);
          await click('.bot-account-panel:not([hidden]) [data-chip-action="settings"]');
        } else {
          await openBotModule(run, id);
        }
        const main = `main[data-bot-module="${id}"]`;
        await until(`${id} visible`, () => visible(main));
        await until(`${id} keyboard focus`, () => run(`document.activeElement === ${q(main)}`));
        assert.equal(await visible('.assistant-sidebar'), false, `hidden directory on ${id} at ${width}`);
        await until(`${id} active settings destination`, () => visible('.settings-group-nav [aria-current="page"]'));
        const navigation = await run(`(() => {
          const nav = ${q('.settings-group-nav')};
          const active = nav.querySelector('[aria-current="page"]');
          const panel = ${q('#bot-settings-panel[role="region"]')};
          const navBox = nav.getBoundingClientRect();
          const panelBox = panel.getBoundingClientRect();
          return {
            connected: nav.querySelectorAll('[aria-current="page"]').length === 1
              && active.getAttribute('aria-controls') === panel.id && panel.getAttribute('aria-labelledby') === active.id,
            area: active.dataset.settingsDestination ?? 'settings',
            settings: Array.from(nav.querySelectorAll('[data-bot-settings-tab]'), item => item.dataset.botSettingsTab),
            before: navBox.right <= panelBox.left + 1, above: navBox.bottom <= panelBox.top + 1,
          };
        })()`);
        assert.ok(navigation.connected, `${id} controls its named region at ${width}`);
        assert.equal(navigation.area, id);
        assert.ok(width > 700 ? navigation.before : navigation.above, `${id} group navigation at ${width}`);
        if (id === 'settings') assert.deepEqual(navigation.settings.sort(), [...expected].sort());
        assert.ok(await run(`${q(main)}.scrollWidth <= ${q(main)}.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1`), `${id} overflows at ${width}`);
        if (['workspace', 'kb', 'connections', 'contacts', 'recall', 'run-center'].includes(id)) {
          await until(`${id} module mounted`, () => visible(`${main} #bot-settings-panel .module-header`));
          const header = await run(`(() => {
            const main = ${q(main)};
            const node = main.querySelector('#bot-settings-panel .module-header');
            const heading = node?.querySelector('h1');
            if (!heading) return null;
            const rect = node.getBoundingClientRect();
            const title = heading.getBoundingClientRect();
            const windowTitle = document.querySelector('.window-drag-bar .bot-window-title');
            const top = windowTitle?.getBoundingClientRect();
            const tabs = node.querySelector('[role="tablist"]');
            return {
              name: heading.textContent, module: main.getAttribute('aria-label'),
              hiddenHeading: title.width <= 1 && title.height <= 1 && getComputedStyle(heading).position === 'absolute',
              windowTitle: windowTitle?.textContent,
              aboveTabs: top && top.width > 0 && top.bottom <= rect.top && Math.abs(top.left + top.width / 2 - innerWidth / 2) < 1,
              position: getComputedStyle(node).position, height: rect.height,
              divider: getComputedStyle(node).borderBottomWidth,
              tabStart: tabs && tabs.getBoundingClientRect().left - rect.left,
              bounds: { x: 0, y: 0, width: innerWidth, height: Math.ceil(rect.bottom) },
              fits: node.scrollWidth <= node.clientWidth + 1,
              gutter: parseFloat(getComputedStyle(node).paddingLeft),
              tabsOverflow: tabs && tabs.scrollWidth - tabs.clientWidth,
              geometry: [rect.left, rect.top, rect.width, getComputedStyle(node).borderBottom],
            };
          })()`);
          assert.ok(header && header.name && header.name === header.module && header.fits,
            `${id} has an accessible name and fits at ${width}: ${JSON.stringify(header)}`);
          assert.ok(header.hiddenHeading, `${id} should not repeat its name next to the tabs`);
          if (process.platform === 'darwin') {
            assert.equal(header.windowTitle, header.module);
            assert.ok(header.aboveTabs, `${id} title centered in window bar at ${width}`);
          }
          assert.equal(header.height, 44, `${id} header height at ${width}`);
          assert.equal(header.position, 'sticky');
          assert.equal(header.divider, '1px');
          if (id !== 'workspace') {
            assert.ok(header.tabsOverflow !== null && header.tabsOverflow <= 1,
              `${id} tabs overflow by ${header.tabsOverflow}px at ${width}`);
            assert.ok(Math.abs(header.tabStart - header.gutter) < 1, `${id} tabs start at the page gutter`);
            tabsBaseline ??= header.tabStart;
            assert.equal(header.tabStart, tabsBaseline, `${id} tab alignment at ${width}`);
          }
          if (evidenceDir) {
            fs.mkdirSync(evidenceDir, { recursive: true });
            await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            const image = await window.webContents.capturePage(header.bounds);
            fs.writeFileSync(path.join(evidenceDir, `header-${id}-${width}.png`), image.toPNG());
          }
          headerBaseline ??= header.geometry;
          assert.deepEqual(header.geometry, headerBaseline, `${id} toolbar and divider alignment at ${width}`);
        }
        if (evidenceDir && (width === 1280 || width === 520)) {
          fs.mkdirSync(evidenceDir, { recursive: true });
          await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          fs.writeFileSync(path.join(evidenceDir, `${id}-${width}.png`), (await window.webContents.capturePage()).toPNG());
        }
        if (id === 'connections') {
          const refresh = '[data-connections-agents-refresh]';
          assert.ok(await run(`(() => {
            const panel = document.querySelector('[data-bot-connections-panel="agents"]');
            const tab = document.getElementById(panel.getAttribute('aria-labelledby'));
            const filters = panel.querySelector('[data-agents-view="all"]').closest('[role="group"]').getBoundingClientRect();
            const action = ${q(refresh)}.getBoundingClientRect();
            return tab?.getAttribute('aria-selected') === 'true'
              && ![...panel.querySelectorAll('h1,h2,h3')].some(h => h.textContent.trim() === tab.textContent.trim())
              && filters.right <= action.left && Math.abs(filters.top + filters.height / 2 - action.top - action.height / 2) < 1;
          })()`), `Agent filters and refresh share a row without repeating the selected tab at ${width}`);
          if (width === 520) {
            await click('[data-agents-view="mine"]');
            await until('My agents selected', () => visible('[data-agents-view="mine"][aria-pressed="true"]'));
            const before = agentReads;
            await click(refresh);
            await until('Refresh retains My agents', () => agentReads > before && run(
              `!${q(refresh)}.disabled && ${q('[data-agents-view="mine"]')}.getAttribute('aria-pressed') === 'true'`));
          }
        }
        const back = async () => {
          await click('[data-bot-settings-back]');
          await until(`Back from ${id} restores focus at ${width}`, () => run(
            `Boolean(${q('main[data-bot-module="task"]')}) && !document.querySelector('.bot-window-title') && document.activeElement === ${q('#bot-account-menu-trigger')}
              && ${q('#bot-account-menu-trigger')}.getClientRects().length > 0`));
        };
        if (!attribute || id === 'settings') { await back(); continue; }
        const tablist = `${main} #bot-settings-panel .module-header [role="tablist"]`;
        await until(`${id} tablist`, () => visible(tablist));
        const layout = await run(`(() => {
          const nav = ${q(tablist)};
          const main = nav.closest('#bot-settings-panel');
          const navBox = nav.closest('.module-header, .module-subnav').getBoundingClientRect();
          const panelBox = main.querySelector('[role="tabpanel"]:not([hidden])').getBoundingClientRect();
          return {
            navLeftOfPanel: navBox.right <= panelBox.left + 1,
            navAbovePanel: navBox.bottom <= panelBox.top + 1,
            tabs: [...nav.querySelectorAll('[' + ${JSON.stringify(attribute)} + ']')]
              .map(tab => tab.getAttribute(${JSON.stringify(attribute)})),
            orientation: nav.getAttribute('aria-orientation'),
          };
        })()`);
        for (const key of expected) assert.ok(layout.tabs.includes(key), `${id} is missing ${key}`);
        assert.equal(layout.orientation, 'horizontal', `${id} orientation at ${width}`);
        assert.ok(layout.navAbovePanel, `${id} navigation position at ${width}`);
        if (id === 'recall') {
          const ontology = '[data-cognition-tab="ontology"]';
          assert.ok(await run(`(() => {
            const setting = ${q('.recall-display-settings')};
            return setting?.querySelector('[role="switch"]')?.getClientRects().length > 0
              && setting.getBoundingClientRect().top >= ${q(tablist)}.getBoundingClientRect().bottom;
          })()`), `Recall display preference remains visible below tabs at ${width}`);
          if (process.platform === 'darwin') {
            assert.ok(await run(`(() => {
              const drag = document.querySelector('.app-shell--bot > .window-drag-bar');
              const tab = ${q(ontology)};
              const box = tab.getBoundingClientRect();
              return drag && getComputedStyle(drag).getPropertyValue('-webkit-app-region') === 'drag'
                && drag.getBoundingClientRect().height > 0 && drag.getBoundingClientRect().bottom <= box.top
                && tab.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
            })()`), `drag region must leave the ontology tab clickable at ${width}`);
          }
          await click(ontology);
          await until('ontology panel opens', () => visible('#cognition-panel-ontology'));
          await click('[data-cognition-tab="activity"]');
          await until('activity panel opens', () => visible('#cognition-panel-activity'));
          await click('[data-cognition-tab="ontology"]');
          await until('ontology panel restored', () => visible('#cognition-panel-ontology'));
        }
        if (id === 'run-center') {
          await click('[data-bot-settings-tab="general"]');
          await until('settings within the same shell', () => visible('main[data-bot-module="settings"]'));
        }
        await back();
      }
    }
    console.log('Desktop navigation, overflow, focus and settings history verified at 1280, 950, 760 and 520px.');
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    window.destroy();
    app.exit(1);
  }
}).catch(error => { console.error(error); app.exit(1); });
