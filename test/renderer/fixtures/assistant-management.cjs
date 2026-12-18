// DS-02 real production Renderer fixture: rail management menu, hide/re-add,
// disabled membership, keyboard, i18n and narrow width. Synthetic IPC only.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ds02-management-'));
app.setPath('userData', path.join(temporary, 'electron'));
const zh = require('../../../src/renderer/locales/zh.json');
const en = require('../../../src/renderer/locales/en.json');

const agents = [
  { agent_id: 'ag-a', name: 'Agent A', description_zh: 'A', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
  { agent_id: 'ag-off', name: 'Agent Off', description_zh: 'off', source: 'custom', enabled: false, runtime: { kind: 'in_process' } },
];
let shelf = ['ag-a'];
let hidden = [];
const report = { ...require('../../helpers/fixture-source.cjs').pageReport(root, __filename), failures: [], checks: [], invokes: [], logs: [], language: 'zh', uncovered: [] };
let booted;
const botOf = (id) => agents.find((a) => a.agent_id === id);
const summary = (id) => { const a = botOf(id); return { agent_id: id, name: a.name, enabled: a.enabled, icon: 'bot', color: 'blue', description_zh: a.description_zh }; };

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', (e) => { e.returnValue = { ok: true, lang: 'zh', tables: { zh, en } }; });
ipcMain.on('cogseed.streamStart', () => {});
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(String(payload.message||''))) booted?.();
    if (payload?.level === 'error' || payload?.level === 'warn') report.logs.push(payload);
    return { ok: true };
  }
  switch (channel) {
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: 'ds02-management-user' };
    case 'config.getLanguage': return { ok: true, language: report.language };
    case 'config.getLocales': return { ok: true, tables: { zh, en } };
    case 'config.setUiLanguage': report.language = String(payload?.uiLanguage || 'zh'); return { ok: true, uiLanguage: report.language };
    case 'agents.list': return { ok: true, agents };
    case 'personal_bot.list_bots': return { ok: true, bots: shelf.filter((id) => !hidden.includes(id)).map(summary), hidden_agent_ids: hidden };
    case 'personal_bot.set_shelf_visibility': {
      report.invokes.push({ channel, agentId: payload.agentId, hidden: payload.hidden });
      hidden = payload.hidden ? [...new Set([...hidden, payload.agentId])] : hidden.filter((id) => id !== payload.agentId);
      return { ok: true, hidden: payload.hidden };
    }
    case 'personal_bot.list_sessions': return { ok: true, groups: [{ space_id: null, space_name: null, total: 0, sessions: [], next_offset: null }] };
    case 'agents.create_personal_assistant': {
      report.creates = (report.creates || 0) + 1;
      const name = String(payload?.name || '');
      const id = report.creates === 1 ? 'created-bot' : `created-bot-${report.creates}`;
      const agent = { agent_id: id, name, source: 'custom', enabled: true, runtime: { kind: 'in_process' } };
      agents.push(agent);
      if (report.deferCreate) {
        return new Promise((resolve) => { report.releaseCreate = () => resolve({ ok: true, agent }); });
      }
      return { ok: true, agent };
    }
    case 'personal_bot.add_to_shelf': {
      report.invokes.push({ channel, agentId: payload.agentId });
      if (payload.agentId === 'created-bot' && (report.addFailures || 0) > 0) {
        report.addFailures -= 1;
        return { ok: false, error: 'synthetic add failure' };
      }
      shelf = [...new Set([...shelf, payload.agentId])];
      hidden = hidden.filter((id) => id !== payload.agentId);
      return { ok: true, bot: summary(payload.agentId) };
    }
    case 'agents.get': {
      const id = String(payload?.agent_id || '');
      const base = botOf(id) || { agent_id: id, name: 'Created', description_zh: '', source: 'custom', enabled: true, runtime: { kind: 'in_process' } };
      const body = { ok: true, agent: { ...base, workflow: '', skill_list: [], interaction_mode: 'agent' } };
      if (report.deferAgentGetId === id && ++report.agentGetCount === (report.deferAgentGetAt || 2)) {
        return new Promise(resolve => { report.releaseAgentGet = () => resolve(body); });
      }
      return body;
    }
    case 'agents.update': {
      report.invokes.push({ channel, agentId: payload?.agent_id, updates: payload?.updates || payload });
      if ((report.updateFailures || 0) > 0) { report.updateFailures -= 1; return { ok: false, error: 'synthetic update failure' }; }
      const id = String(payload?.agent_id || '');
      const current = botOf(id);
      const updates = payload?.updates || payload;
      // The original owning write has completed; only its IPC receipt is
      // delayed. A later write must remain authoritative on the server.
      if (current && updates?.name) current.name = updates.name;
      if (report.deferUpdate) {
        const body = { ok: true, agent: { ...(current || { agent_id: id }), workflow: '', skill_list: [] } };
        return new Promise((resolve) => {
          report.releaseUpdate = () => { report.deferUpdate = false; resolve(body); };
        });
      }
      return { ok: true, agent: { ...(current || { agent_id: id }), workflow: '', skill_list: [] } };
    }
    case 'conversations.list': return { ok: true, conversations: [] };
    case 'spaces.list': return { ok: true, spaces: [] };
    case 'avatars.getCatalog': return { ok: true, catalog: require('../../../src/main/data/avatars.json') };
    case 'auth.hasConfiguredModel': return { ok: true, configured: true };
    case 'auth.listEntries': return { ok: true, entries: [{ provider: 'fixture', model: 'inert', modelAvailable: true }] };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    default: return { ok: true };
  }
});
const run = (win, code) => win.webContents.executeJavaScript(code, true).catch((error) => { throw new Error(`${code}\n${error && error.stack ? error.stack : error}`); });
async function wait(win, expression, label, timeoutMs = 5000) {
  return run(win, `(async () => { const end = performance.now() + ${timeoutMs}; while (!(await (${expression}))) { if (performance.now() > end) throw new Error(${JSON.stringify(label)}); await new Promise(requestAnimationFrame); } return true; })()`);
}
function check(name, fn) { return Promise.resolve().then(fn).then(() => report.checks.push({ name, ok: true }), (e) => report.failures.push({ name, error: (e && e.stack) || String(e) })); }
const railIds = `[...document.querySelectorAll('[data-assistant-shell-id]')].map((b) => b.dataset.assistantShellId)`;
const menuOpen = `document.getElementById('agent-row-menu') && document.getElementById('agent-row-menu').style.display !== 'none'`;
async function openRailMenu(win, id) {
  await run(win, `document.querySelector('[data-assistant-shell-id="${id}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
  await wait(win, `${menuOpen} && document.getElementById('agent-row-menu').dataset.agentId === ${JSON.stringify(id)}
    && document.querySelector('#agent-row-menu [data-shelf-action="edit"]')`, `rail menu for ${id}`);
}

app.whenReady().then(async () => {
  let win;
  try {
    const boot = new Promise((resolve) => { booted = resolve; });
    win = new BrowserWindow({ show: false, width: 1290, height: 900, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') } });
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    report.capturePage(win);
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);
    await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
    await wait(win, `${railIds}.length >= 1`, 'rail avatars');

    await check('rail right-click opens the shared menu with edit/hide but no delete', async () => {
      await openRailMenu(win, 'ag-a');
      const items = await run(win, `[...document.querySelectorAll('#agent-row-menu .agent-row-menu-item')].map((i) => i.textContent.trim())`);
      assert.ok(items.some((label) => label === '编辑' || /edit/i.test(label)), `edit entry: ${items}`);
      assert.ok(items.includes('移出常用'), `hide entry: ${items}`);
      assert.ok(!items.includes('删除'), 'no delete entry in M1 rail menu');
    });

    await check('rail edit opens a visible original form and saves a spaced display name on the same id', async () => {
      await run(win, `prepareTaskConversation('ag-a')`);
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="edit"]').click()`);
      await wait(win, `(() => { const field = document.getElementById('agents-detail-name-input'); return field && !field.readOnly && field.offsetParent !== null; })()`, 'visible original name editor');
      const createsBefore = report.creates || 0;
      await run(win, `(() => { const field = document.getElementById('agents-detail-name-input'); field.value = '财务 初审员'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('blur')); })()`);
      await wait(win, `window.cogseed.invoke('agents.get', { agent_id: 'ag-a' }).then((r) => r.agent.name === '财务 初审员')`, 'same id renamed through original form');
      assert.ok(report.invokes.some((entry) => entry.channel === 'agents.update' && entry.agentId === 'ag-a' && entry.updates.name === '财务 初审员'));
      // Observe the rail/sidebar projection in an isolated check so a stale
      // name records RED without aborting the rest of the management flow.
      await check('saved name immediately updates the rail accessible name and current sidebar title', async () => {
        await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === '财务 初审员'`, 'rail accessible name follows the save');
        assert.equal(await run(win, `document.querySelector('.assistant-shell-name')?.textContent.trim()`), '财务 初审员');
        assert.equal(await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.dataset.assistantShellId`), 'ag-a');
        await run(win, `setView('agents'); setView('new-chat', null, { preserveTaskContext: true })`);
        await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === '财务 初审员'`, 'rail keeps the saved name after a page switch');
        assert.equal(await run(win, `document.querySelector('.assistant-shell-name')?.textContent.trim()`), '财务 初审员');
        // Re-open the original editor so the surrounding flow can restore the
        // name regardless of whether this observation passed.
        await openRailMenu(win, 'ag-a');
        await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="edit"]').click()`);
        await wait(win, `(() => { const field = document.getElementById('agents-detail-name-input'); return field && !field.readOnly && field.offsetParent !== null; })()`, 'reopen name editor after the view switch');
      });
      assert.equal(report.creates || 0, createsBefore, 'editing never created a replacement assistant');
      await run(win, `(() => { const field = document.getElementById('agents-detail-name-input'); field.value = 'Agent A'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('blur')); })()`);
      await wait(win, `window.cogseed.invoke('agents.get', { agent_id: 'ag-a' }).then((r) => r.agent.name === 'Agent A')`, 'name restored through the same form');
      await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      await wait(win, `${railIds}.includes('ag-a')`, 'rail after editing');
      await openRailMenu(win, 'ag-a');
    });

    await check('hiding the current assistant falls back to default and keeps its draft', async () => {
      await run(win, `(() => { prepareTaskConversation('ag-a'); document.getElementById('chat-input').value = '旧助手草稿'; return true; })()`);
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="hide"]').click();`);
      await wait(win, `window.cogseed && ${railIds} && !${railIds}.includes('ag-a')`, 'rail no longer lists the hidden assistant');
      assert.equal(report.invokes.filter((i) => i.channel === 'personal_bot.set_shelf_visibility' && i.agentId === 'ag-a' && i.hidden === true).length, 1);
      assert.equal(await run(win, `window.getNewTaskAssistant()?.agent_id || null`), null, 'hidden current falls back to default');
      // Re-adding the original id and preparing it again shows the preserved draft.
      await run(win, `window.assistantManagement.setHidden('ag-a', false)`);
      await run(win, `(async () => { await loadPersonalBotDirectory(); prepareTaskConversation('ag-a'); })()`);
      await wait(win, `document.getElementById('chat-input').value.includes('旧助手草稿')`, 'draft preserved for the hidden assistant');
      assert.ok((await run(win, `window.cogseed.invoke('agents.list', {})`)).agents.some((a) => a.agent_id === 'ag-a'), 'the definition still exists');
    });

    await check('the full Agent directory finds and re-adds the hidden original id', async () => {
      await run(win, `window.assistantManagement.setHidden('ag-a', true)`);
      await run(win, `setView('agents');`);
      await wait(win, `document.querySelector('[data-agent-more]')`, 'agents directory rows');
      await run(win, `(() => { const card = [...document.querySelectorAll('.agent-card')].find((c) => (c.textContent || '').includes('Agent A')); card.querySelector('[data-agent-more]').click(); return true; })()`);
      await wait(win, menuOpen, 'agents row menu');
      await run(win, `document.querySelector('#agent-row-menu [data-action="shelf-show"]').click();`);
      await wait(win, `window.cogseed.invoke('personal_bot.list_bots', {}).then((r) => r.bots.some((b) => b.agent_id === 'ag-a'))`, 'original id re-added');
      assert.equal(report.invokes.filter((i) => i.channel === 'personal_bot.add_to_shelf' && i.agentId === 'ag-a').length, 1);
    });

    await check('a disabled assistant can be added without enabling it', async () => {
      await run(win, `setView('agents');`);
      await wait(win, `document.querySelector('[data-agent-more]')`, 'agents rows again');
      await run(win, `(() => { const card = [...document.querySelectorAll('.agent-card')].find((c) => (c.textContent || '').includes('Agent Off')); card.querySelector('[data-agent-more]').click(); return true; })()`);
      await wait(win, menuOpen, 'off row menu');
      await run(win, `document.querySelector('#agent-row-menu [data-action="shelf-show"]').click();`);
      await wait(win, `window.cogseed.invoke('personal_bot.list_bots', {}).then((r) => r.bots.some((b) => b.agent_id === 'ag-off'))`, 'disabled added');
      const bots = await run(win, `window.cogseed.invoke('personal_bot.list_bots', {})`);
      assert.equal(bots.bots.find((b) => b.agent_id === 'ag-off').enabled, false);
      assert.equal(report.invokes.some((i) => i.channel === 'personal_bot.toggle_enabled'
        || (i.channel === 'agents.update' && i.updates && i.updates.enabled !== undefined)), false,
      'adding did not enable the disabled assistant');
    });

    await check('keyboard, i18n and narrow width reach the same menu', async () => {
      await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      await wait(win, `${railIds}.includes('ag-a')`, 'rail back');
      await run(win, `(() => { const b = document.querySelector('[data-assistant-shell-id="ag-a"]'); b.focus(); b.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })); return true; })()`);
      await wait(win, `${menuOpen} && document.getElementById('agent-row-menu').dataset.agentId === 'ag-a'
        && document.querySelector('#agent-row-menu [data-shelf-action="edit"]') === document.activeElement`, 'keyboard menu on ag-a');
      // Check again after the page's deferred composer autofocus has run.
      await run(win, `new Promise(resolve => setTimeout(resolve, 75))`);
      assert.equal(await run(win, `document.activeElement?.dataset.shelfAction || ''`), 'edit',
        'opening with Shift+F10 moves keyboard focus to the first management action');
      await run(win, `setLang('en')`);
      await run(win, `document.getElementById('agent-row-menu').style.display = 'none';`);
      await openRailMenu(win, 'ag-a');
      const label = await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="hide"]').textContent.trim()`);
      assert.equal(label, 'Move out of favorites');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
      win.webContents.debugger.detach();
      await run(win, `new Promise(requestAnimationFrame)`);
      const rect = await run(win, `(() => { const r = document.getElementById('agent-row-menu').getBoundingClientRect(); return { left: r.left, right: r.right, viewport: innerWidth }; })()`);
      assert.ok(rect.left >= 0 && rect.right <= rect.viewport + 1, `menu fits 390px: ${JSON.stringify(rect)}`);
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      win.webContents.debugger.detach();
    });
    await check('savedBot registration failure retries the same id without creating again', async () => {
      await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      report.addFailures = 1;
      await run(win, `window.openPersonalAssistantCreator()`);
      await wait(win, `document.getElementById('personal-bot-create-name')`, 'creator form');
      await run(win, `(() => {
        document.getElementById('personal-bot-create-name').value = '新建 助手';
        document.getElementById('personal-bot-create-purpose').value = '整理';
        document.getElementById('personal-bot-create-name').closest('form').requestSubmit();
        return true;
      })()`);
      await wait(win, `document.querySelector('.ui-form-modal__feedback:not([hidden])')`, 'registration failure feedback');
      await run(win, `document.getElementById('personal-bot-create-name').closest('form').requestSubmit()`);
      for (let i = 0; i < 100 && report.invokes.filter((x) => x.channel === 'personal_bot.add_to_shelf' && x.agentId === 'created-bot').length < 2; i += 1) {
        await run(win, `new Promise((resolve) => setTimeout(resolve, 20))`);
      }
      assert.equal(report.creates, 1, 'create happened exactly once');
      assert.equal(report.invokes.filter((i) => i.channel === 'personal_bot.add_to_shelf' && i.agentId === 'created-bot').length, 2, 'registration retried the same id');
      await wait(win, `!document.getElementById('personal-bot-create-name') && window.getNewTaskAssistant()?.agent_id === 'created-bot'`, 'registration retry actually opened the saved assistant');
    });
    await check('a navigation failure retries the saved identity instead of creating a replacement', async () => {
      await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      const createsBefore = report.creates || 0;
      await run(win, `window.openPersonalAssistantCreator()`);
      await wait(win, `document.getElementById('personal-bot-create-name')`, 'navigation recovery form');
      await run(win, `(() => {
        window.__ds02OriginalSetView = setView;
        setView = function (...args) {
          if (args[0] === 'new-chat') { setView = window.__ds02OriginalSetView; throw new Error('synthetic navigation failure'); }
          return window.__ds02OriginalSetView(...args);
        };
        document.getElementById('personal-bot-create-name').value = '导航 恢复助手';
        document.getElementById('personal-bot-create-name').closest('form').requestSubmit();
      })()`);
      await wait(win, `document.querySelector('.ui-form-modal__feedback:not([hidden])') && !document.getElementById('personal-bot-create-name').closest('form').querySelector('[type="submit"]')?.disabled`, 'navigation failure remains retryable');
      assert.equal(report.creates, createsBefore + 1);
      const savedId = `created-bot-${createsBefore + 1}`;
      await run(win, `document.getElementById('personal-bot-create-name').closest('form').requestSubmit()`);
      await wait(win, `!document.getElementById('personal-bot-create-name') && window.getNewTaskAssistant()?.agent_id === ${JSON.stringify(savedId)}`, 'navigation retry opened the saved id');
      assert.equal(report.creates, createsBefore + 1, 'navigation recovery did not call create again');
      assert.equal(report.invokes.filter((entry) => entry.channel === 'personal_bot.add_to_shelf' && entry.agentId === savedId).length, 2);
    });
    await check('a late create receipt across a real account A→B→A is discarded', async () => {
      await run(win, `(async () => { await setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      report.deferCreate = true;
      const createsBefore = report.creates || 0;
      await run(win, `window.openPersonalAssistantCreator()`);
      await wait(win, `document.getElementById('personal-bot-create-name')`, 'creator form again');
      const before = await run(win, `({ view: currentView, assistant: window.getNewTaskAssistant?.()?.agent_id || null, draft: document.getElementById('chat-input').value })`);
      await run(win, `(() => {
        document.getElementById('personal-bot-create-name').value = '迟到 助手';
        document.getElementById('personal-bot-create-purpose').value = '整理';
        document.getElementById('personal-bot-create-name').closest('form').requestSubmit();
        return true;
      })()`);
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds02-account-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = 'ds02-management-user'`);
      // Release the deferred create from the main process after A→B→A.
      if (report.releaseCreate) report.releaseCreate();
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      const after = await run(win, `({ view: currentView, assistant: window.getNewTaskAssistant?.()?.agent_id || null, draft: document.getElementById('chat-input').value })`);
      assert.deepEqual(after, before, 'the late receipt did not navigate or change the draft');
      assert.equal(report.creates, createsBefore + 1, 'the stale attempt created exactly once');
      await run(win, `document.querySelector('[data-ui-form-cancel]')?.click()`);
      await wait(win, `!document.querySelector('#personal-bot-create-name')`, 'creator really closed before more management actions');
    });
    await check('a late rename receipt across A→B→A does not repaint the new account UI', async () => {
      await run(win, `(async () => { setView('new-chat'); await loadPersonalBotDirectory('ag-a', { retargetDraft: false }); prepareTaskConversation('ag-a'); })()`);
      await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === 'Agent A'`, 'baseline rail name');
      await run(win, `window.cogseed.invoke('agents.get', { agent_id: 'ag-a' }).then((r) => { if (r.agent.name !== 'Agent A') throw new Error('baseline server name mismatch'); return true; })`);
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="edit"]').click()`);
      await wait(win, `(() => { const field = document.getElementById('agents-detail-name-input'); return field && !field.readOnly && field.offsetParent !== null; })()`, 'visible name editor for the late save');
      const createsBefore = report.creates || 0;
      report.deferUpdate = true;
      await run(win, `(() => { const field = document.getElementById('agents-detail-name-input'); field.value = '迟到 改名'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('blur')); return true; })()`);
      for (let i = 0; i < 120 && !report.invokes.some((entry) => entry.channel === 'agents.update' && entry.updates && entry.updates.name === '迟到 改名'); i += 1) {
        await run(win, `new Promise((resolve) => setTimeout(resolve, 25))`);
      }
      assert.ok(report.invokes.some((entry) => entry.channel === 'agents.update' && entry.updates && entry.updates.name === '迟到 改名'), 'the late save reached the original update entry');
      assert.ok(report.releaseUpdate, 'the late update is actually deferred');
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds02-account-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = 'ds02-management-user'`);
      if (report.releaseUpdate) report.releaseUpdate();
      await run(win, `new Promise((resolve) => setTimeout(resolve, 160))`);
      assert.equal(await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label')`), 'Agent A',
        'the late receipt did not repaint the new A generation rail');
      assert.equal(await run(win, `document.querySelector('.assistant-shell-name')?.textContent.trim()`), 'Agent A',
        'the late receipt did not repaint the current sidebar title');
      assert.equal(await run(win, `document.getElementById('agents-detail-name')?.textContent.trim()`), 'Agent A', 'a late save also cannot repaint the new account editor header');
      assert.equal(await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.dataset.assistantShellId`), 'ag-a');
      assert.equal(report.creates || 0, createsBefore, 'the late save never created a replacement assistant');
      // Restore the real server/name through the same open field; this fresh
      // generation save may update the directory normally.
      report.deferUpdate = false;
      await run(win, `(() => { const field = document.getElementById('agents-detail-name-input'); field.value = 'Agent A'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('blur')); return true; })()`);
      await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === 'Agent A'`, 'fresh generation save repaints the rail');
    });
    await check('a saved rename refreshes identity without changing another active assistant or draft', async () => {
      await run(win, `(async () => { await loadPersonalBotDirectory('ag-a', { retargetDraft: false }); prepareTaskConversation('ag-a'); })()`);
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="edit"]').click()`);
      await wait(win, `document.getElementById('agents-detail-name-input')?.readOnly === false`, 'editable original form for navigation race');
      report.deferUpdate = true;
      report.releaseUpdate = null;
      await run(win, `(() => { const field = document.getElementById('agents-detail-name-input'); field.value = '财务 保持选择'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('blur')); })()`);
      const end = Date.now() + 6000;
      while (!report.releaseUpdate) { if (Date.now() > end) throw new Error('rename update not deferred'); await new Promise(resolve => setTimeout(resolve, 10)); }
      await run(win, `prepareTaskConversation('ag-off'); document.getElementById('chat-input').value = '另一助手的草稿'`);
      await wait(win, `window.getNewTaskAssistant()?.agent_id === 'ag-off'`, 'user changed assistant before save returned');
      report.releaseUpdate();
      await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === '财务 保持选择'`, 'saved identity refreshed');
      assert.equal(await run(win, `window.getPersonalBotShellContext().selected?.agent_id`), 'ag-off', 'identity refresh did not change the sidebar owner');
      assert.equal(await run(win, `window.getNewTaskAssistant()?.agent_id`), 'ag-off', 'identity refresh did not retarget the draft');
      assert.equal(await run(win, `document.getElementById('chat-input').value`), '另一助手的草稿');
    });

    await check('two saved names keep the newer receipt when an older save returns last', async () => {
      await run(win, `window.openAssistantEditor('ag-a')`);
      await wait(win, `document.getElementById('agents-detail-name-input')?.readOnly === false`, 'name ordering editor');
      report.deferUpdate = true; report.releaseUpdate = null;
      await run(win, `(() => { const input = document.getElementById('agents-detail-name-input'); input.value = '财务 名称一'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('blur')); })()`);
      const end = Date.now() + 6000;
      while (!report.releaseUpdate) { if (Date.now() > end) throw new Error('first name receipt not held'); await new Promise(resolve => setTimeout(resolve, 10)); }
      const older = report.releaseUpdate;
      report.deferUpdate = false;
      await run(win, `(() => { const input = document.getElementById('agents-detail-name-input'); input.value = '财务 名称二'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('blur')); })()`);
      await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === '财务 名称二'`, 'second receipt current before first returns');
      older();
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label')`), '财务 名称二');
      assert.equal(await run(win, `document.getElementById('agents-detail-name-input').value`), '财务 名称二');
      assert.equal(botOf('ag-a').name, '财务 名称二', 'the actual synthetic owner retained the newer persisted write');
    });

    await check('an older saved receipt cannot replace a newer in-progress input', async () => {
      await run(win, `window.openAssistantEditor('ag-a')`);
      await wait(win, `document.getElementById('agents-detail-name-input')?.readOnly === false`, 'input ownership editor');
      report.deferUpdate = true; report.releaseUpdate = null;
      await run(win, `(() => { const input = document.getElementById('agents-detail-name-input'); input.value = '财务 已保存'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('blur')); })()`);
      const end = Date.now() + 6000;
      while (!report.releaseUpdate) { if (Date.now() > end) throw new Error('saved receipt not held'); await new Promise(resolve => setTimeout(resolve, 10)); }
      await run(win, `(() => { const input = document.getElementById('agents-detail-name-input'); input.value = '财务 尚在输入'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      report.releaseUpdate();
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('agents-detail-name-input').value`), '财务 尚在输入');
      await run(win, `document.getElementById('agents-detail-name-input').dispatchEvent(new Event('blur'))`);
      await wait(win, `document.querySelector('[data-assistant-shell-id="ag-a"]')?.getAttribute('aria-label') === '财务 尚在输入'`, 'new input saved normally');
    });

    await check('a late editor read cannot render A fields into the B editor', async () => {
      report.deferAgentGetId = 'ag-a'; report.agentGetCount = 0; report.releaseAgentGet = null;
      await run(win, `void window.openAssistantEditor('ag-a')`);
      const end = Date.now() + 6000;
      while (!report.releaseAgentGet) { if (Date.now() > end) throw new Error('second editor read not held'); await new Promise(resolve => setTimeout(resolve, 10)); }
      await run(win, `window.openAssistantEditor('ag-off')`);
      await wait(win, `document.getElementById('agents-detail-name-input')?.readOnly === false && document.getElementById('agents-detail-name-input').value === ${JSON.stringify(botOf('ag-off').name)}`, 'B original editor ready before A');
      report.releaseAgentGet();
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('agents-detail-name-input').value`), botOf('ag-off').name, 'A fields were discarded');
      report.deferAgentGetId = null;
    });

    await check('a late initial detail read cannot reclaim the newer B editor', async () => {
      report.deferAgentGetAt = 1; report.deferAgentGetId = 'ag-a'; report.agentGetCount = 0; report.releaseAgentGet = null;
      await run(win, `void window.openAssistantEditor('ag-a')`);
      const end = Date.now() + 6000;
      while (!report.releaseAgentGet) { if (Date.now() > end) throw new Error('initial detail read not held'); await new Promise(resolve => setTimeout(resolve, 10)); }
      await run(win, `window.openAssistantEditor('ag-off')`);
      await wait(win, `document.getElementById('agents-detail-name-input')?.readOnly === false && document.getElementById('agents-detail-name-input').value === ${JSON.stringify(botOf('ag-off').name)}`, 'B original editor ready before A');
      report.releaseAgentGet();
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('agents-detail-name-input').value`), botOf('ag-off').name, 'A fields were discarded');
      report.deferAgentGetId = null; report.deferAgentGetAt = 2;
    });

  } catch (error) {
    report.failures.push({ name: 'fixture', error: (error && error.stack) || String(error) });
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {}
    try { fs.rmSync(temporary, { recursive: true, force: true }); } catch (_) {}
    process.stdout.write(JSON.stringify(report) + '\n');
    app.exit(report.failures.length ? 1 : 0);
  }
});
