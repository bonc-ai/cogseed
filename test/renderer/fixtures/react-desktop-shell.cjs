const { app, BrowserWindow, ipcMain, nativeTheme, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const renderer = path.resolve(process.argv[2]);
const [profile, expected, system, next] = process.argv.slice(3);
app.setPath('userData', profile || fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-desktop-')));
const tables = { zh: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) };

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', (_event, { channel }) => {
  switch (channel) {
    case 'personal_bot.list_bots':
      return { bots: [], hidden_agent_ids: [] };
    case 'spaces.list': return { spaces: [] };
    case 'agents.list': return { agents: [] };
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
    { id: 'settings', attribute: 'data-bot-settings-tab', expected: ['data', 'configuration', 'account', 'usage', 'general', 'appearance', 'security', 'about'] },
    { id: 'recall', attribute: 'data-cognition-tab', expected: ['tree', 'activity', 'ontology', 'skill', 'settings'] },
    { id: 'run-center', attribute: 'data-run-center-tab', expected: ['tasks', 'agents', 'collaboration', 'executions'] },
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
      window.setContentSize(width, 720);
      await until('Content width', () => run(`innerWidth === ${width}`));
      for (const { id, attribute, expected } of modules) {
        if (!await visible('#bot-account-menu-trigger')) await click('.bot-mobile-directory-back');
        await click('#bot-account-menu-trigger');
        await click(`.bot-account-panel:not([hidden]) [data-chip-action="${id}"]`);
        const main = `main[data-bot-module="${id}"]`;
        const tablist = `${main} .module-subnav [role="tablist"]`;
        await until(`${id} tablist`, () => visible(tablist));
        const layout = await run(`(() => {
          const nav = ${q(tablist)};
          const main = nav.closest('main');
          const navBox = nav.closest('.module-subnav').getBoundingClientRect();
          const panelBox = main.querySelector('[role="tabpanel"]:not([hidden])').getBoundingClientRect();
          return {
            navLeftOfPanel: navBox.right <= panelBox.left + 1,
            navAbovePanel: navBox.bottom <= panelBox.top + 1,
            tabs: [...nav.querySelectorAll('[' + ${JSON.stringify(attribute)} + ']')]
              .map(tab => tab.getAttribute(${JSON.stringify(attribute)})),
            orientation: nav.getAttribute('aria-orientation'),
            noOverflow: main.scrollWidth <= main.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1,
          };
        })()`);
        for (const key of expected) assert.ok(layout.tabs.includes(key), `${id} is missing ${key}`);
        const vertical = id !== 'recall' && width >= 901;
        assert.equal(layout.orientation, vertical ? 'vertical' : 'horizontal', `${id} orientation at ${width}`);
        assert.ok(vertical ? layout.navLeftOfPanel : layout.navAbovePanel, `${id} navigation position at ${width}`);
        assert.ok(layout.noOverflow, `${id} overflows horizontally at ${width}`);
        if (width === 520) await until(`${id} keyboard focus`, () => run(`document.activeElement === ${q(main)}`));
        if (id === 'recall') {
          const ontology = '[data-cognition-tab="ontology"]';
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
        if (evidenceDir && (width === 1280 || width === 520)) {
          fs.mkdirSync(evidenceDir, { recursive: true });
          await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          fs.writeFileSync(path.join(evidenceDir, `${id}-${width}.png`), (await window.webContents.capturePage()).toPNG());
        }
      }
    }
    await click('.bot-mobile-directory-back');
    await click('#bot-account-menu-trigger');
    await click('.bot-account-panel [data-chip-action="settings"]');
    await click('[data-bot-settings-back]');
    await until('Settings returns to previously open run center', () => visible('main[data-bot-module="run-center"]'));
    console.log('Desktop navigation, overflow, focus and settings history verified at 1280, 950, 760 and 520px.');
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    window.destroy();
    app.exit(1);
  }
}).catch(error => { console.error(error); app.exit(1); });
