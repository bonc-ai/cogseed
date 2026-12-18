// DS-02 rev04: real production Renderer competition checks (C01–C04).
// Deferred host replies + real preload push/lexical account lifecycle happen in
// synthetic IPC; the renderer modules themselves are untouched originals.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ds02-competition-'));
app.setPath('userData', path.join(temporary, 'electron'));
const zh = require('../../../src/renderer/locales/zh.json');
const en = require('../../../src/renderer/locales/en.json');

const A = 'ds02-competition-user';
const B = 'ds02-competition-b';
let activeUid = A;
const accounts = {
  [A]: {
    id: A,
    bots: [
      { agent_id: 'ag-a', name: 'Agent A', description_zh: 'A', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
      { agent_id: 'ag-a2', name: 'Agent A2', description_zh: 'A2', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
    ],
    shelf: ['ag-a', 'ag-a2'],
    hidden: [],
    sessions: { 'ag-a': [{ conversation_id: 'conv-a', title: 'A 旧会话', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }] },
  },
  [B]: {
    id: B,
    bots: [{ agent_id: 'ag-b', name: 'Agent B', description_zh: 'B', source: 'custom', enabled: true, runtime: { kind: 'in_process' } }],
    shelf: ['ag-b'],
    hidden: [],
    sessions: { 'ag-b': [{ conversation_id: 'conv-b', title: 'B 会话', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }] },
  },
};
const report = { ...require('../../helpers/fixture-source.cjs').pageReport(root, __filename), failures: [], checks: [], invokes: [], creates: 0, language: 'zh' };
const pending = []; // { channel, account, resolve, payload }
let booted;
let addFailures = 0;
const summary = (account, id) => {
  const bot = account.bots.find((item) => item.agent_id === id) || { agent_id: id, name: id, enabled: true };
  return { agent_id: id, name: bot.name, enabled: bot.enabled, icon: 'bot', color: 'blue', description_zh: bot.description_zh };
};

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', (event) => { event.returnValue = { ok: true, lang: 'zh', tables: { zh, en } }; });
ipcMain.on('cogseed.streamStart', () => {});
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(String(payload.message || ''))) booted?.();
    return { ok: true };
  }
  const uid = activeUid;
  const account = accounts[uid] || accounts[A];
  switch (channel) {
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: A };
    case 'config.getLanguage': return { ok: true, language: report.language };
    case 'config.getLocales': return { ok: true, tables: { zh, en } };
    case 'config.setUiLanguage': report.language = String(payload?.uiLanguage || 'zh'); return { ok: true, uiLanguage: report.language };
    case 'agents.list': return { ok: true, agents: account.bots };
    case 'agents.get': {
      const id = String(payload?.agent_id || '');
      const bot = account.bots.find((item) => item.agent_id === id) || { agent_id: id, name: id, source: 'custom', enabled: true, runtime: { kind: 'in_process' } };
      return { ok: true, agent: { ...bot, workflow: '', skill_list: [], interaction_mode: 'agent' } };
    }
    case 'agents.update': {
      report.invokes.push({ channel, uid, agentId: payload?.agent_id, updates: payload?.updates || payload });
      const bot = account.bots.find((item) => item.agent_id === payload?.agent_id);
      if (bot && payload?.updates?.name) bot.name = payload.updates.name;
      return { ok: true, agent: { ...(bot || { agent_id: payload?.agent_id }), workflow: '', skill_list: [] } };
    }
    case 'agents.create_personal_assistant': {
      report.creates += 1;
      const id = uid === A ? 'saved-A' : 'saved-B';
      const bot = { agent_id: id, name: String(payload?.name || id), description_zh: '', source: 'custom', enabled: true, runtime: { kind: 'in_process' } };
      account.bots.push(bot);
      report.invokes.push({ channel, uid, agentId: id });
      return { ok: true, agent: bot };
    }
    case 'personal_bot.list_bots': {
      const deferred = report.deferBots;
      const body = { ok: true, bots: account.shelf.filter((id) => !account.hidden.includes(id)).map((id) => summary(account, id)), hidden_agent_ids: [...account.hidden] };
      report.invokes.push({ channel, uid, deferred: !!deferred });
      if (deferred) return new Promise((resolve) => { pending.push({ channel, uid, resolve, body, deferred: true }); });
      return body;
    }
    case 'personal_bot.set_shelf_visibility': {
      report.invokes.push({ channel, uid, agentId: payload.agentId, hidden: payload.hidden, deferred: !!report.deferWrites });
      const apply = () => {
        if (payload.hidden) account.hidden = [...new Set([...account.hidden, payload.agentId])];
        else account.hidden = account.hidden.filter((id) => id !== payload.agentId);
        return { ok: true, hidden: payload.hidden };
      };
      if (report.deferWrites) return new Promise((resolve) => { pending.push({ channel, uid, resolve: () => resolve(report.failWrite ? { ok: false, error: 'synthetic write failure' } : apply()), deferred: true, kind: 'visibility' }); });
      return apply();
    }
    case 'personal_bot.add_to_shelf': {
      report.invokes.push({ channel, uid, agentId: payload.agentId });
      if (payload.agentId === 'saved-A' && uid === A && addFailures > 0) { addFailures -= 1; return { ok: false, error: 'synthetic registration failure' }; }
      const apply = () => {
        account.shelf = [...new Set([...account.shelf, payload.agentId])];
        account.hidden = account.hidden.filter((id) => id !== payload.agentId);
        return { ok: true, bot: summary(account, payload.agentId) };
      };
      if (report.deferAdds) return new Promise((resolve) => {
        pending.push({ channel, uid, kind: 'add', resolve: () => resolve(apply()) });
      });
      return apply();
    }
    case 'personal_bot.list_sessions': {
      const agentId = String(payload?.agentId || '');
      const sessions = account.sessions[agentId] || [];
      const body = { ok: true, groups: [{ space_id: null, space_name: null, total: sessions.length, sessions, next_offset: null }] };
      if (report.deferSessions) return new Promise((resolve) => { pending.push({ channel, uid, resolve, body: report.deferSessions.body || body, deferred: true }); });
      return body;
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
  return run(win, `(async () => { const end = performance.now() + ${timeoutMs}; while (!(${expression})) { if (performance.now() > end) throw new Error(${JSON.stringify(label)}); await new Promise(requestAnimationFrame); } return true; })()`);
}
function check(name, fn) { return Promise.resolve().then(fn).then(() => report.checks.push({ name, ok: true }), (e) => report.failures.push({ name, error: (e && e.stack) || String(e) })); }
const railIds = `[...document.querySelectorAll('[data-assistant-shell-id]')].map((b) => b.dataset.assistantShellId)`;
const menuOpen = `document.getElementById('agent-row-menu') && document.getElementById('agent-row-menu').style.display !== 'none'`;
const menuAgent = `document.getElementById('agent-row-menu')?.dataset.agentId || ''`;
const toasts = `(window.__toasts || [])`;
function releaseNext(match, newest = false) {
  let index = pending.findIndex((entry) => !match || match(entry));
  if (newest) {
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (!match || match(pending[i])) { index = i; break; }
    }
  }
  if (index < 0) return null;
  const [entry] = pending.splice(index, 1);
  entry.resolve(entry.body);
  return entry;
}
async function switchAccount(win, uid) {
  activeUid = uid;
  await run(win, `currentUserId = ${JSON.stringify(uid)}`);
}
function push(win, channel, payload) { win.webContents.send(channel, payload); }
async function openRailMenu(win, id) {
  await run(win, `document.querySelector('[data-assistant-shell-id="${id}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
  await wait(win, menuOpen, `rail menu ${id}`);
  // The shared host becomes visible and is then populated; wait for the items.
  await wait(win, `document.getElementById('agent-row-menu')?.dataset.agentId === ${JSON.stringify(id)} && document.querySelector('#agent-row-menu [data-shelf-action]')`, `rail menu items ${id}`);
}
async function waitPending(win, channel, count = 1) {
  for (let i = 0; i < 100; i += 1) {
    if (pending.filter((entry) => entry.channel === channel).length >= count) return;
    await run(win, `new Promise(requestAnimationFrame)`);
  }
  throw new Error(`missing deferred ${channel}: expected ${count}`);
}
async function resetScenario(win) {
  report.deferWrites = false; report.failWrite = false; report.deferBots = false; report.deferSessions = false; report.deferAdds = false;
  push(win, 'hub-account:state-changed', { reason: 'fixture-reset' });
  await switchAccount(win, A);
  while (pending.length) releaseNext();
  accounts[A].shelf = ['ag-a', 'ag-a2']; accounts[A].hidden = [];
  await run(win, `_closeAgentRowMenu()`);
  await run(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  await run(win, `(async () => { prepareTaskConversation(null); await loadPersonalBotDirectory('', { retargetDraft: false }); })()`);
  await wait(win, `${railIds}.includes('ag-a') && ${railIds}.includes('ag-a2')`, 'isolated scenario rail');
}

app.whenReady().then(async () => {
  let win;
  try {
    const boot = new Promise((resolve) => { booted = resolve; });
    win = new BrowserWindow({ show: false, width: 1290, height: 900, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') } });
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    report.capturePage(win);
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);
    await run(win, `(() => { window.__toasts = []; const original = window.uiToast;
      window.uiToast = (...args) => { window.__toasts.push(String(args[0] || '')); return typeof original === 'function' ? original.apply(window, args) : undefined; };
      return true; })()`);
    await run(win, `(async () => { setView('new-chat'); await loadPersonalBotDirectory(); })()`);
    await wait(win, `${railIds}.length >= 1`, 'rail avatars');

    await check('pending hide/add across A→B→A or a new draft never toasts, navigates or switches', async () => {
      await resetScenario(win);
      // Same-account new-draft variant: a pending hide resolves after a new draft.
      await run(win, `prepareTaskConversation('ag-a')`);
      report.deferWrites = true;
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="hide"]').click();`);
      await waitPending(win, 'personal_bot.set_shelf_visibility');
      await run(win, `prepareTaskConversation('ag-a2'); prepareTaskConversation('ag-a'); document.getElementById('chat-input').value = '待保留草稿'`);
      const before = await run(win, `({ view: currentView, assistant: window.getNewTaskAssistant?.()?.agent_id || null, draft: document.getElementById('chat-input').value, toasts: ${toasts}.length })`);
      const readsBeforeReply = report.invokes.filter((entry) => entry.channel === 'personal_bot.list_bots').length;
      releaseNext((entry) => entry.kind === 'visibility');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      const after = await run(win, `({ view: currentView, assistant: window.getNewTaskAssistant?.()?.agent_id || null, draft: document.getElementById('chat-input').value, toasts: ${toasts}.length })`);
      assert.deepEqual({ view: after.view, assistant: after.assistant, draft: after.draft }, { view: before.view, assistant: before.assistant, draft: before.draft },
        'stale hide did not navigate or change the new draft');
      assert.equal(after.toasts, before.toasts, 'stale hide success did not toast');
      assert.equal(report.invokes.filter((entry) => entry.channel === 'personal_bot.list_bots').length, readsBeforeReply,
        'returning to the same assistant is a new draft lifetime; the old hide must not refresh it');
      // A→B→A variant with a failing host reply: still silent, no failure toast.
      report.deferWrites = true;
      report.failWrite = true;
      accounts[A].hidden = [];
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="hide"]').click();`);
      await waitPending(win, 'personal_bot.set_shelf_visibility');
      push(win, 'hub-account:login-result', { result: 'success' });
      await switchAccount(win, B);
      push(win, 'hub-account:state-changed', { reason: 'switch_back' });
      await switchAccount(win, A);
      const toastsBefore = await run(win, `${toasts}.length`);
      const stale = releaseNext((entry) => entry.kind === 'visibility');
      // Make the released reply a failure for the stale-context path.
      if (stale) await run(win, `new Promise((resolve) => setTimeout(resolve, 80))`);
      const toastsAfter = await run(win, `${toasts}.length`);
      assert.equal(toastsAfter, toastsBefore, 'stale hide failure/success is silent across A→B→A');
      report.deferWrites = false;
      report.failWrite = false;
      // Re-adding is a separate async management path with the same ownership rule.
      accounts[A].hidden = ['ag-a'];
      report.deferAdds = true;
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="show"]').click()`);
      await waitPending(win, 'personal_bot.add_to_shelf');
      push(win, 'hub-account:login-result', { result: 'success' }); await switchAccount(win, B);
      push(win, 'hub-account:state-changed', { reason: 'switch_back' }); await switchAccount(win, A);
      const beforeAddReply = await run(win, `({ recipient: getChatRecipient('new-chat'), draft: document.getElementById('chat-input').value, toasts: ${toasts}.length })`);
      releaseNext((entry) => entry.kind === 'add');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 80))`);
      assert.deepEqual(await run(win, `({ recipient: getChatRecipient('new-chat'), draft: document.getElementById('chat-input').value, toasts: ${toasts}.length })`), beforeAddReply,
        'late add does not refresh or toast into the new account lifetime');
      report.deferAdds = false;
    });

    await check('a current assistant hide updates the actual recipient after refreshing the shelf', async () => {
      await resetScenario(win);
      await run(win, `prepareTaskConversation('ag-a')`);
      await openRailMenu(win, 'ag-a');
      await run(win, `document.querySelector('#agent-row-menu [data-shelf-action="hide"]').click()`);
      await wait(win, `!${railIds}.includes('ag-a')`, 'normal hide persisted and refreshed');
      await wait(win, `getChatRecipient('new-chat').kind === 'commander'`, 'the async hide completed its recipient fallback');
      assert.equal(await run(win, `getChatRecipient('new-chat').kind`), 'commander',
        'actual recipient falls back, not merely a catalog lookup that returns null');
      assert.equal(await run(win, `getChatRecipient('new-chat').id || ''`), '', 'no hidden id remains selected');
    });

    await check('hiding a preserved draft assistant does not leave another assistant conversation', async () => {
      await resetScenario(win);
      await run(win, `(() => {
        prepareTaskConversation('ag-a');
        conversations.push({ conversation_id: 'conv-visible-y', personal_bot_agent_id: 'ag-a2', title: '当前助手Y' });
        setView('conversation', 'conv-visible-y', { skipLoad: true });
      })()`);
      await run(win, `window.assistantManagement.setHidden('ag-a', true)`);
      assert.deepEqual(await run(win, `({ view: currentView, cid: currentCid })`),
        { view: 'conversation', cid: 'conv-visible-y' }, 'the visible conversation belongs to a different assistant');
    });

    await check('menu A→B keeps the newest binding and a closed menu is not reopened by an old reply', async () => {
      await resetScenario(win);
      await wait(win, `${railIds}.includes('ag-a') && ${railIds}.includes('ag-a2')`, 'rail for menu race');
      report.deferBots = true;
      await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
      await run(win, `document.querySelector('[data-assistant-shell-id="ag-a2"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
      await waitPending(win, 'personal_bot.list_bots', 2);
      // Release the older A request after the newer B one.
      releaseNext((entry) => entry.channel === 'personal_bot.list_bots', true);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 60))`);
      releaseNext((entry) => entry.channel === 'personal_bot.list_bots');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      assert.equal(await run(win, menuAgent), 'ag-a2', 'the shared menu stays bound to the newest anchor/agent');
      // Closed menu must not be reopened by an older reply.
      await run(win, `_closeAgentRowMenu()`);
      await run(win, `document.querySelector('[data-assistant-shell-id="ag-a"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
      await waitPending(win, 'personal_bot.list_bots');
      await run(win, `_closeAgentRowMenu()`);
      releaseNext((entry) => entry.channel === 'personal_bot.list_bots');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      assert.equal(await run(win, menuOpen), false, 'a closed menu is not reopened by an older reply');
      report.deferBots = false;
    });

    await check('stale shelf snapshots and stale directory/history reads never commit', async () => {
      await resetScenario(win);
      // C02: newer list (hides ag-a) lands first, older list (contains it) later.
      await run(win, `setView('agents')`);
      await wait(win, `document.querySelector('[data-agent-more]')`, 'agents rows before snapshot race');
      await run(win, `loadAgents(true)`);
      await wait(win, `${railIds}.includes('ag-a')`, 'rail before snapshot race');
      report.deferBots = true;
      await run(win, `void window.refreshAgentShelfSnapshot(); true`);
      await waitPending(win, 'personal_bot.list_bots');
      accounts[A].hidden = ['ag-a'];
      await run(win, `void window.refreshAgentShelfSnapshot(); true`);
      await waitPending(win, 'personal_bot.list_bots', 2);
      // Newest request answers with ag-a hidden.
      releaseNext((entry) => entry.channel === 'personal_bot.list_bots', true);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 40))`);
      releaseNext((entry) => entry.channel === 'personal_bot.list_bots');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 100))`);
      report.deferBots = false;
      await wait(win, `document.querySelector('[data-agent-more]')`, 'agents rows for snapshot');
      await run(win, `(() => { const card = [...document.querySelectorAll('.agent-card')].find((c) => (c.textContent || '').includes('Agent A')); card.querySelector('[data-agent-more]').click(); })()`);
      await wait(win, menuOpen, 'agents row menu');
      const label = await run(win, `document.querySelector('#agent-row-menu [data-action="shelf-show"]')?.textContent.trim() || document.querySelector('#agent-row-menu [data-action="shelf-hide"]')?.textContent.trim() || ''`);
      assert.equal(label, '加入常用', 'the older shelf list cannot overwrite the newer snapshot');
      await resetScenario(win);
      // C03 directory: an A read resolved after A→B→A must not add its late bot.
      report.deferBots = true;
      await run(win, `void loadPersonalBotDirectory(); true`);
      await waitPending(win, 'personal_bot.list_bots');
      push(win, 'hub-account:login-result', { result: 'success' }); await switchAccount(win, B);
      push(win, 'hub-account:state-changed', { reason: 'switch_back' }); await switchAccount(win, A);
      const late = pending.find((entry) => entry.channel === 'personal_bot.list_bots');
      if (late) { late.body.bots.push({ agent_id: 'late-bot', name: 'Late Bot', enabled: true, icon: 'bot', color: 'blue' }); releaseNext((entry) => entry === late); }
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      report.deferBots = false;
      assert.equal(await run(win, `${railIds}.includes('late-bot')`), false, 'the stale directory read did not land');
      // C03 history: an A session read resolved after A→B→A must not render.
      await run(win, `(async () => { setView('new-chat'); await loadPersonalBotDirectory(); })()`);
      report.deferSessions = { body: { ok: true, groups: [{ space_id: null, space_name: null, total: 1, sessions: [{ conversation_id: 'late-conv', title: '迟到会话', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }], next_offset: null }] } };
      await run(win, `prepareTaskConversation('ag-a')`);
      await waitPending(win, 'personal_bot.list_sessions');
      push(win, 'hub-account:login-result', { result: 'success' }); await switchAccount(win, B);
      push(win, 'hub-account:state-changed', { reason: 'switch_back' }); await switchAccount(win, A);
      releaseNext((entry) => entry.channel === 'personal_bot.list_sessions');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      report.deferSessions = false;
      assert.equal(await run(win, `document.body.textContent.includes('迟到会话')`), false, 'the stale history read did not render');
    });

    await check('a saved receipt from account A is never submitted into account B after a switch', async () => {
      await resetScenario(win);
      addFailures = 1;
      await run(win, `window.openPersonalAssistantCreator()`);
      await wait(win, `document.getElementById('personal-bot-create-name')`, 'creator for ownership');
      await run(win, `(() => { document.getElementById('personal-bot-create-name').value = '账号A 助手';
        document.getElementById('personal-bot-create-purpose').value = '整理';
        document.getElementById('personal-bot-create-instructions').value = '仅账号A材料';
        document.getElementById('personal-bot-create-name').closest('form').requestSubmit(); })()`);
      await wait(win, `document.querySelector('.ui-form-modal__feedback:not([hidden])')`, 'registration failure');
      const createsAfterA = report.creates;
      const addsToA = report.invokes.filter((entry) => entry.channel === 'personal_bot.add_to_shelf' && entry.agentId === 'saved-A' && entry.uid === A).length;
      // Switch to B (real push + lexical) and retry the old form.
      push(win, 'hub-account:login-result', { result: 'success' });
      await switchAccount(win, B);
      assert.equal(await run(win, `currentUserId`), B, 'the page account is B before retry');
      await run(win, `document.getElementById('personal-bot-create-name').closest('form').requestSubmit()`);
      await wait(win, `document.getElementById('personal-bot-create-name')?.readOnly === false`, 'the reset form is editable');
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      const toB = report.invokes.filter((entry) => entry.uid === B && entry.agentId === 'saved-A');
      assert.equal(toB.length, 0, 'account A saved id was never submitted into B');
      assert.equal(report.creates, createsAfterA, 'the old form did not create a new assistant in B');
      assert.equal(report.invokes.filter((entry) => entry.channel === 'personal_bot.add_to_shelf' && entry.agentId === 'saved-A').length, addsToA, 'no A add was replayed into B');
      assert.equal(await run(win, `document.getElementById('personal-bot-create-name').readOnly`), false, 'B gets a fresh editable form');
      assert.deepEqual(await run(win, `['name','purpose','instructions'].map((id) => { const field = document.getElementById('personal-bot-create-' + id); return [field.readOnly, field.value]; })`),
        [[false, ''], [false, ''], [false, '']], 'the new account does not inherit the previous account form contents');
      assert.equal(await run(win, `document.getElementById('personal-bot-create-avatar').disabled`), false);
      const resetText = await run(win, `document.querySelector('.ui-form-modal__feedback:not([hidden])')?.textContent || ''`);
      assert.ok(resetText.includes('已保存的助手属于之前的账号'), 'the scope reset is explained: ' + resetText);
      // A new explicit submit in B creates B's own saved identity.
      await run(win, `(() => { document.getElementById('personal-bot-create-name').value = '账号B 助手';
        document.getElementById('personal-bot-create-name').closest('form').requestSubmit(); })()`);
      await wait(win, `window.getNewTaskAssistant?.()?.agent_id === 'saved-B'`, 'B created its own saved identity');
      assert.equal(report.creates, createsAfterA + 1, 'a new form creates exactly once in B');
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
