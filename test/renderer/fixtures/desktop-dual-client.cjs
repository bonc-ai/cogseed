// Run the production renderer twice in independent Electron profiles.
const { openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session, nativeTheme } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [mode, entry] = process.argv.slice(2);
assert.ok(['first', 'second'].includes(mode));
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-dual-client-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'dual-client-' + mode;
const choices = [
  ['fixture-default', '验收助手甲', 'rocket'],
  ['fixture-chosen', '验收助手乙', 'squirrel-headset'],
];
const externalId = 'fixture-hermes-peer';
const text = '双客户端历史消息验收-' + mode;
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang, require(path.join(root, 'src/renderer/locales', lang + '.json'))]));
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  switch (channel) {
    case 'log.record':
      return { ok: true };
    case 'personal_bot.list_bots':
    case 'personal_bot.workspaces_list':
    case 'personal_bot.remember_assistant':
    case 'personal_bot.thread_page':
    case 'personal_bot.thread_tasks': {
      const result = await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid, sender: event.sender });
      return { ok: true, ...result };
    }
    case 'avatars.getCatalog':
      return { ok: true, catalog: load('features/avatars.ts').getCatalog() };
    case 'agents.list':
      return { ok: true, agents: await load('features/agents.ts').listAgentSummariesForUser(uid) };
    case 'conversations.list':
      return { ok: true, conversations: await load('features/chats.ts').listConversations(uid) };
    case 'spaces.list':
      return { ok: true, spaces: [] };
    case 'user.init': return { ok: true, user_id: uid };
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'config.getLanguage': return { ok: true, language: 'zh' };
    case 'auth.hasConfiguredModel': return { ok: true, configured: true };
    case 'auth.listEntries': return { ok: true, entries: [{ provider: 'openai', model: 'fixture-model', modelName: 'Fixture model' }] };
    case 'auth.listModels': return { ok: true, models: [{ id: 'fixture-model', name: 'Fixture model' }] };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    default: return { ok: true };
  }
});

async function seed() {
  load('features/users.ts').activateUser(uid);
  const paths = load('paths.ts');
  const agents = load('features/agents.ts');
  const bots = load('features/personal_bot.ts');
  for (const [id, name, icon] of choices) {
    const dir = path.join(paths.userAgentsDir(uid), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: id, name, icon, color: 'mint', workflow: '仅用于本地验收',
    }));
  }
  const remote = path.join(paths.userAgentsDir(uid), externalId);
  fs.mkdirSync(remote, { recursive: true });
  fs.writeFileSync(path.join(remote, 'agent.json'), JSON.stringify({
    agent_id: externalId, name: '验收外接助手', icon: 'rocket', color: 'mint',
    runtime: { kind: 'p3394-gateway', cli: 'hermes' },
  }));
  agents.invalidateAgentListCacheForUser(uid);
  for (const [id] of choices) await bots.addPersonalBotToShelf(uid, id);
  const conversation = await load('features/chats.ts').createConversation(uid, {
    personalBotAgentId: choices[0][0], agentId: choices[0][0], title: '历史验收记录',
  });
  const cid = conversation.conversation_id;
  const file = load('util/project-layout.ts').conversationMessageFile(uid, cid);
  fs.writeFileSync(file, [
    { id: 'source-message', from: choices[0][0], to: ['user'], ts: '2026-12-01T00:00:00Z', text },
    { id: 'peer-message', from: externalId, to: ['user'], ts: '2026-12-01T00:01:00Z', text: 'Hermes 的历史回执' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  return { bots: await bots.listPersonalBotBots(uid), cid };
}

app.once('will-quit', () => {
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

app.whenReady().then(async () => {
  let win;
  try {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, callback) => callback({ cancel: true }));
    nativeTheme.themeSource = 'light';
    const { bots, cid } = await seed();
    win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
    } });
    const run = async code => {
      try { return await win.webContents.executeJavaScript(code, true); }
      catch (error) { throw new Error(`Renderer step failed (${mode}) ${code.slice(0, 320)}`, { cause: error }); }
    };
    const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const until = async (label, condition, describe = () => '') => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await condition()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`${label} ${await describe()}`.trim());
    };
    const waitFrame = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    async function capture(label) {
      const dir = process.env.COGSEED_DUAL_EVIDENCE_DIR;
      if (!dir) return;
      await run('Promise.all([...document.querySelectorAll(".avatar-img")].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {})))');
      await waitFrame();
      fs.mkdirSync(dir, { recursive: true });
      const image = await win.webContents.capturePage();
      assert.ok(!image.isEmpty());
      fs.writeFileSync(path.join(dir, `${mode}-${label}.png`), image.toPNG());
    }
    await win.loadFile(entry);
    const images = {};
    for (const [id] of choices) {
      const bot = bots.find(row => row.agent_id === id);
      assert.ok(bot);
      const row = query(`[data-assistant-shell-id="${id}"]`);
      const selector = `${row}?.querySelector('.avatar-img')`;
      await until(`Unloaded portrait for ${mode}/${id}`, () => run(`${selector}?.naturalWidth > 0`), () => run(`JSON.stringify({
        view: typeof currentView === 'string' ? currentView : null,
        directory: window.getPersonalBotShellContext?.(),
        rows: [...document.querySelectorAll('[data-assistant-shell-id]')].map(node => [node.dataset.assistantShellId, node.querySelector('img')?.src]),
      })`));
      const src = await run(`${selector}.getAttribute('src')`);
      assert.ok(src.includes(bot.icon), src);
      images[id] = bot.icon;
    }
    const nav = await run('[...document.querySelectorAll("[data-rail-module]")].map(node => node.dataset.railModule)');
    {
      assert.deepEqual(nav, []);
      assert.equal(await run(`Boolean(${query('.assistant-sidebar #auto-btn')})`), false);
      await run(`${query('#bot-account-menu-trigger')}.click()`);
      await until('Account menu opens with the module destinations', () =>
        run(`Boolean(document.querySelector('.bot-account-panel:not([hidden]) [data-chip-action="workspace"]')
          && document.querySelector('.bot-account-panel:not([hidden]) [data-chip-action="settings"]')
          && !document.querySelector('[data-bot-nav]')
          && !document.querySelector('.bot-account-panel :is([data-chip-action="task"], [data-chip-action="auto"], [data-chip-action="groups"])'))`));
      await run(`${query('#bot-account-menu-trigger')}.click()`);
    }
    assert.equal(await run(`Boolean(${query(`[data-assistant-shell-id="${externalId}"]`)})`), false);
    const firstRow = query('[data-assistant-shell-id="fixture-default"]');
    await run(`${firstRow}.click()`);
    await until(`Stored conversation not visible in ${mode}`, () => run(`document.body.textContent.includes(${JSON.stringify(text)})`));
    const spaceLabel = query(`[data-thread-message-id="source-message"] .message-origin`);
    assert.equal(await run(`${spaceLabel}?.textContent.trim()`), tables.zh['personal_bot.thread_unknown_space']);
    assert.equal(await run(`document.body.textContent.includes(${JSON.stringify('双客户端历史消息验收-' + (mode === 'first' ? 'second' : 'first'))})`), false);
    const composerStyles = await run(`(() => {
      const pick = selector => getComputedStyle(document.querySelector(selector));
      const card = pick('.composer-card');
      const editor = pick('[data-composer-input]');
      const recipient = pick('[data-composer-recipient]');
      const menu = pick('[data-composer-recipient-menu]');
      return {
        card: [card.maxWidth, card.padding, card.gap, card.borderRadius, card.boxShadow],
        editor: [editor.minHeight, editor.maxHeight, editor.padding, editor.fontSize],
        recipient: [recipient.height, recipient.padding, recipient.borderRadius, recipient.fontSize],
        menu: [menu.width, menu.maxHeight, menu.borderRadius, menu.boxShadow],
      };
    })()`);
    {
      const headerAvatar = query('.thread-identity .avatar-img');
      await until('Selected thread uses the avatar', () => run(`${headerAvatar}?.naturalWidth > 0`));
      assert.ok(await run(`${headerAvatar}.src.includes(${JSON.stringify(images['fixture-default'])})`));
      const peer = query('[data-thread-message-id="peer-message"] .avatar-img');
      await until('The actual Hermes author has its own avatar', () => run(`${peer}?.naturalWidth > 0`));
      assert.ok(await run(`${peer}.src.includes('hermes')`));
      const recipient = query('[data-composer-recipient]');
      const menu = query('[data-composer-recipient-menu]');
      await run(`${recipient}.click()`);
      await until('The compact default-space picker is open', () => run(`${menu}.matches(':popover-open')`));
      await until('Current assistant is available before filtering', () => run(`Boolean(${menu}.querySelector('[data-picker-choice]'))`));
      await run(`(() => {
        const field = ${menu}.querySelector('[data-picker-search]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'no-match-84592');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until('No results message appears after searching', () => run(`Boolean(${menu}.querySelector('[data-composer-recipient-empty]'))`));
      assert.ok(await run(`(() => {
        const menu = document.querySelector('[data-composer-recipient-menu]');
        const empty = menu.querySelector('[data-composer-recipient-empty]');
        return menu.getBoundingClientRect().width === 250 && getComputedStyle(empty).fontSize === '12px';
      })()`));
      assert.ok(await run(`!${query('[data-composer-target-space]')} && !${query('.composer-space-name')}`));
      assert.doesNotMatch(await run(`${query('.composer-card')}.innerText`), /本次发送到/);
      await capture('composer-default');
      await run(`(() => {
        const option = ${menu}.querySelector('button');
        option.focus();
        option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`);
      await until('Escape closes the compact picker and restores focus', () =>
        run(`!${menu}.matches(':popover-open') && document.activeElement === ${recipient}`));
    }
    await capture('desktop');
    {
      const taskToggle = query('[data-thread-panel-toggle="tasks"]');
      await run(`if (${taskToggle}.getAttribute('aria-expanded') === 'false') ${taskToggle}.click()`);
      await until('Desktop keeps the conversation beside its task panel', () => run(`
        ${query('.thread-inspector')}.getClientRects().length &&
        ${query('.thread-history')}.getClientRects().length > 0`));
      await capture('desktop-details');
      await run(`${query('[data-thread-panel-close]')}.click()`);
      const railBackground = () => run(`getComputedStyle(${query('.assistant-sidebar')}).backgroundImage`);
      const lightRail = await railBackground();
      assert.match(lightRail, /linear-gradient/);
      assert.equal(await run('document.documentElement.dataset.colorTheme'), 'light');
      nativeTheme.themeSource = 'dark';
      await until('Dark mode recolors the navigation rail', async () => (await railBackground()) !== lightRail);
      assert.ok(await run(`${query('.thread-identity .avatar-img')}.naturalWidth > 0`));
      assert.equal(await run('document.documentElement.dataset.colorTheme'), 'dark');
      assert.match(await railBackground(), /linear-gradient/);
      await capture('dark');
      nativeTheme.themeSource = 'light';
      await until('Light mode restores the navigation rail', async () => (await railBackground()) === lightRail);
      assert.equal(await run('document.documentElement.dataset.colorTheme'), 'light');
    }
    win.setContentSize(660, 720);
    await waitFrame();
    {
      const back = query('[data-thread-directory-back]');
      await until('Narrow view offers a return to the roster', () => run(`${back}?.getClientRects().length > 0`));
      const searchRow = query('.search-form-row');
      const searchToggle = query('[data-thread-panel-toggle="search"]');
      assert.equal(await run(`${searchRow}.getClientRects().length`), 0);
      const detailsToggle = query('[data-thread-panel-toggle="tasks"]');
      await run(`${detailsToggle}.click()`);
      await until('Narrow details exposes history search', () => run(`Boolean(${searchToggle}?.getClientRects().length)`));
      await run(`${searchToggle}.click()`);
      await until('Search opens in the secondary panel', () => run(`${searchRow}.getClientRects().length > 0`));
      assert.equal(await run(`getComputedStyle(${searchRow}).flexWrap`), 'nowrap');
      await capture('narrow-search');
      await run(`${query('[data-thread-panel-close]')}.click()`);
      await until('Back from search restores the history search control', () => run(`document.activeElement === ${searchToggle}`));
      await run(`${query('[data-thread-panel-close]')}.click()`);
      await until('Closing details restores the assistant control', () => run(`document.activeElement === ${detailsToggle}`));
      const draft = query('[data-composer-input]');
      await run(`Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(${draft}, '保留的草稿'); ${draft}.dispatchEvent(new Event('input', { bubbles: true }));`);
      await run(`${back}.click()`);
      await waitFrame();
      assert.equal(await run(`document.activeElement === ${firstRow}`), true);
      await capture('narrow-directory');
      await run(`${firstRow}.click()`);
      await waitFrame();
      assert.equal(await run('document.activeElement.id'), 'assistant-thread-title');
      await until('Reopening the assistant restores its own history', () =>
        run(`${query('[data-thread-message-id="source-message"]')}?.textContent.includes(${JSON.stringify(text)})`));
      assert.equal(await run(`${draft}.value`), '保留的草稿');
      await run(`${back}.click()`);
      await openBotModule(run, 'kb');
      await openBotModule(run, 'task', 'fixture-default');
      await until('Returning from knowledge base restores the visible composer', () =>
        run(`Boolean(${draft}?.getClientRects().length)`));
      assert.equal(await run(`${draft}.value`), '保留的草稿');
      assert.ok(await run('document.documentElement.scrollWidth === innerWidth'));
    }
    await capture('narrow');
    {
      win.setContentSize(400, 720);
      await waitFrame();
      const measured = await run(`(() => {
        const controls = [...document.querySelectorAll('.composer-card .composer-chip, .composer-card .composer-tool-button, .composer-card .bot-model-select')];
        const rectangle = element => {
          const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
          return { left, right, top, bottom, width, height, send: element.hasAttribute('data-composer-send'), className: element.className };
        };
        return { card: rectangle(document.querySelector('.composer-card')), controls: controls.map(rectangle) };
      })()`);
      if (process.env.COGSEED_DUAL_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.COGSEED_DUAL_EVIDENCE_DIR, mode + '-controls.json'), JSON.stringify(measured, null, 2));
      await capture('composer-narrow');
      const { card, controls } = measured;
      assert.equal(controls.length, 6, 'the default-only composer exposes the add-workspace entry without a space switcher');
      assert.equal(controls.filter(control => control.send).length, 1);
      for (const [index, bounds] of controls.entries()) {
        assert.ok(bounds.width > 0 && bounds.left >= card.left && bounds.right <= card.right
          && bounds.top >= card.top && bounds.bottom <= card.bottom, JSON.stringify(bounds));
        assert.equal(bounds.height, bounds.send ? 32 : 28, bounds.className);
        for (const other of controls.slice(0, index)) {
          assert.ok(bounds.left >= other.right || bounds.right <= other.left
            || bounds.top >= other.bottom || bounds.bottom <= other.top, JSON.stringify([bounds, other]));
        }
      }
    }
    if (process.env.COGSEED_DUAL_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.COGSEED_DUAL_EVIDENCE_DIR, mode + '.json'), JSON.stringify({ mode, images, composerStyles, nav }, null, 2));
    console.log(JSON.stringify({ mode, nav: [...new Set(nav)], images, sourceCid: cid, readHistory: true, composerStyles }));
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    win?.destroy();
    app.exit(1);
  }
});
