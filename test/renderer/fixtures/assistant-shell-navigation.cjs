// Production Renderer with isolated, synthetic, read-only IPC. No user data.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-shell-'));
app.setPath('userData', path.join(temporary, 'electron'));
const table = require('../../../src/renderer/locales/zh.json');
const bots = [{ agent_id: 'expense', name: '报销测试助手', enabled: true, icon: 'bot', color: 'blue' },
  { agent_id: 'policy', name: '制度测试助手', enabled: true, icon: 'bot', color: 'blue' }];
for (let index=0; index<24; index++) bots.push({ agent_id:'installed-native-'+index, name:'已有原生助手 '+index, enabled:true, icon:'bot', color:'blue' });
const tasks = [
  { id: 'expense-task', title: '报销例程', content: '核对报销', recipient: { kind: 'agent', id: 'expense', name: '旧名字' } },
  { id: 'policy-task', title: '制度例程', content: '核对制度', recipient: { kind: 'agent', id: 'policy' } },
  { id: 'ordinary-task', title: '普通例程', content: '整理', recipient: { kind: 'commander' } },
  { id: 'explicit-owner-task', title: '绑定制度例程', content: '核对绑定', personal_bot: { agentId: 'policy' }, recipient: { kind: 'agent', id: 'expense' } },
].map(t => ({ ...t, schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false, created_at: '2026-11-25T00:00:00Z' }));
for (let index = 0; index < 30; index++) tasks.push({ ...tasks[1], id: 'policy-more-' + index, title: '制度历史例程 ' + index });
const writes = [];
const failures = [];
const delayedLists = [];
let delayList = false;
let completeBoot;
const boot = new Promise(resolve => { completeBoot = resolve; });
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', e => { e.returnValue = { ok: true, lang: 'zh', tables: { zh: table } }; });
ipcMain.on('cogseed.streamStart', () => {});
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (/(?:\.create|\.update|\.delete|\.runNow|\.send|personal_bot\.open)$/.test(channel)) {
    writes.push(channel); return { ok: false };
  }
  switch (channel) {
    case 'log.record':
      if (payload?.module === 'boot' && /^boot total/.test(payload.message)) completeBoot();
      return { ok: true };
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: 'assistant-shell-fixture' };
    case 'config.getLanguage': return { ok: true, language: 'zh' };
    case 'agents.list': return { ok: true, agents: bots };
    case 'personal_bot.list_bots': return { ok: true, bots };
    case 'personal_bot.thread_page': return { items: [], nextCursor: null };
    case 'personal_bot.list_sessions': return { ok: true, groups: [{ space_id: null, space_name: null, total: 0, sessions: [], next_offset: null }] };
    case 'conversations.list': return { ok: true, conversations: [] };
    case 'spaces.list': return { ok: true, spaces: [{ space_id: 'draft-space', name: 'Draft space' }] };
    case 'autoTasks.list':
      if (delayList) return new Promise(resolve => { delayedLists.push(resolve); });
      return { ok: true, tasks };
    case 'fixture.delayLists': delayList = true; return { ok: true };
    case 'fixture.releaseLists': {
      delayList = false;
      for (const release of delayedLists.splice(0)) release({ ok: true, tasks });
      return { ok: true };
    }
    case 'autoTasks.currentDevice': return { ok: true, device: { id: 'fixture-device', name: 'Test' } };
    case 'avatars.getCatalog': return { ok: true, catalog: { icons: [{ id: 'bot' }], colors: [{ id: 'blue', bg: '#123456' }] } };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    case 'catalog.list': return { ok: true, items: [] };
    default: return { ok: true };
  }
});
app.whenReady().then(async () => {
  let win;
  try {
    win = new BrowserWindow({ show: false, width: 1290, height: 900,
      webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') } });
    const run = async code => {
      try { return await win.webContents.executeJavaScript(code, true); }
      catch (err) { throw new Error(code + '\n' + err.stack); }
    };
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);
    await run('(async () => { setView("new-chat"); await loadPersonalBotDirectory(); })()');
    const rail = await run('[...document.querySelectorAll("#app-rail-items .app-rail-item")].filter(e => !e.hidden).map(e => e.querySelector("[data-rail-module]")?.dataset.railModule)');
    assert.deepEqual(rail, ['task'], 'only Tasks stays in the foreground rail');
    await run('window.__canonicalConversationList = document.getElementById("conversation-list")');
    assert.equal(await run('getComputedStyle(document.getElementById("sidebar-collapse-btn")).display'), 'none', 'Tasks has no duplicate titlebar collapse entry');
    await run('document.getElementById("task-nav-btn").click()');
    assert.equal(await run('document.body.classList.contains("sidebar-collapsed")'), true, 'the rail closes the one task sidebar');
    await run('document.getElementById("task-nav-btn").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))');
    assert.equal(await run('document.body.classList.contains("sidebar-peek")'), false, 'the closed task sidebar has no white hover copy');
    assert.equal(await run('document.getElementById("task-nav-btn").getAttribute("aria-expanded")'), 'false');
    await run('document.getElementById("task-nav-btn").click()');
    assert.equal(await run('document.body.classList.contains("sidebar-collapsed")'), false, 'the same rail reopens the fixed sidebar');
    assert.equal(await run('document.getElementById("conversation-list") === window.__canonicalConversationList'), true, 'open and close reuse exactly the same list DOM');
    assert.equal(await run('getComputedStyle(document.getElementById("app-rail")).display'), 'none', 'single unified BOT sidebar hides the duplicate rail in task mode');
    assert.equal(await run('document.querySelector("[data-bot-footer-nav=auto]").textContent.trim()'), '自动任务');
    assert.equal(await run('document.querySelector("#new-chat-btn").textContent.trim()'), '新建会话');
    assert.ok(await run('(() => { const list=document.querySelector(".assistant-shell-bots");const directory=document.querySelector("[data-assistant-shell-directory]"); const r=directory.getBoundingClientRect();return list.scrollHeight>list.clientHeight&&r.top>=0&&r.bottom<=innerHeight; })()'), 'create assistant button stays reachable alongside a long scrollable BOT roster');

    await run('document.querySelector("#new-chat-input").value="添加前保留草稿";document.querySelector("[data-assistant-shell-directory]").click()');
    assert.equal(await run('!!document.querySelector("#personal-bot-create-name")'),true,'rail plus opens the existing assistant creation form immediately');
    assert.equal(await run('document.querySelector("[data-assistant-shell-directory]").getAttribute("aria-label")'),table['personal_bot.create_assistant'],'plus describes its actual action');
    await run('(async () => { for (let i=0;i<120;i++) { if (document.activeElement.id === "personal-bot-create-name") return; await new Promise(requestAnimationFrame); } throw new Error("creation name focus did not settle"); })()');
    assert.equal(await run('document.activeElement.id'),'personal-bot-create-name','creation focuses the name field');
    await run('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await run('new Promise(requestAnimationFrame)');
    assert.equal(await run('!!document.querySelector("#personal-bot-create-name")'),false,'cancel closes the form without creating anything');
    assert.equal(await run('document.activeElement.hasAttribute("data-assistant-shell-directory")'),true,'cancel returns focus to the rail plus');
    await run('document.getElementById("task-nav-btn").click()');
    assert.equal(await run('currentView'), 'new-chat', 'the rail still returns from the assistant directory to Tasks');
    await run('document.querySelector("[data-assistant-shell-directory]").click();document.querySelector("[data-assistant-shell-directory]").click()');
    assert.equal(await run('document.querySelectorAll("#personal-bot-create-name").length'),1,'plus still works on the directory and repeated clicks keep a single form');
    await run('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));setView("new-chat",null,{preserveTaskContext:true})');
    assert.equal(await run('document.querySelector("#new-chat-input").value'),'添加前保留草稿','opening or cancelling addition preserves the current draft');
    assert.deepEqual(writes,[],'opening and cancelling addition neither saves identities nor creates conversations');
    await run('document.querySelector("#new-chat-input").value=""');

    await run('window.navigatePersonalBot("expense")');
    assert.equal(await run('document.querySelectorAll("[data-assistant-shell-directory]").length'), 1, 'one persistent assistant directory');
    assert.equal(await run('document.querySelector("#personal-bot-nav").textContent.trim()'), '', 'no duplicate directory or create action');
    assert.equal(await run('document.querySelector("#assistant-shell-context [data-personal-bot-directory-all]")'), null, 'scope title replaces duplicate all button');
    assert.equal(await run('document.querySelector("#conversation-list").hidden'), true, 'main timeline removes the duplicate sidebar history');
    assert.equal(await run('document.querySelector("#new-chat-btn").hidden'), true, 'the assistant composer is already mounted');
    await run('document.querySelector("#new-chat-input").value = "相同助手不重置"; document.querySelector("[data-assistant-shell-id=expense]").click()');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '相同助手不重置');
    await run('document.querySelector("#new-chat-input").value = ""');
    assert.equal(await run('document.querySelectorAll("[data-assistant-shell-id=expense]").length'), 1, 'single BOT entry in unified sidebar');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('(async () => { for (let i = 0; i < 180; i++) { if (typeof window.loadAutoList === "function") return; await new Promise(requestAnimationFrame); } throw new Error("Automation feature did not load"); })()');
    await run('loadAutoList(true)');
    assert.match(await run('document.querySelector("#auto-list").textContent'), /报销例程/);
    assert.doesNotMatch(await run('document.querySelector("#auto-list").textContent'), /制度例程|普通例程|绑定制度例程/);
    await run('window.cogseed.invoke("fixture.delayLists", {})');
    await run('void loadAutoList(true)');
    await run('document.querySelector("[data-assistant-shell-id=policy]").click()');
    await run('window.cogseed.invoke("fixture.releaseLists", {})');
    assert.equal(await run('currentView'), 'new-chat', 'clicking another assistant from Automation opens that assistant chat');
    assert.equal(await run('window.personalBotThread.active()'), true, 'switched assistant opens its main thread');
    assert.equal(await run('window.personalBotThread.capture().assistantId'), 'policy');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('loadAutoList(true)');
    assert.equal(await run('currentView'), 'auto', 'clicking Automation opens the newly selected assistant automations');
    assert.match(await run('document.querySelector("#auto-list").textContent'), /制度例程/);
    assert.match(await run('document.querySelector("#auto-list").textContent'), /绑定制度例程/);
    await run('window.dispatchEvent(new CustomEvent("personal-bot:conversation", { detail: { cid: "old-conversation", agentId: "expense" } }))');
    assert.equal(await run('window.getAutomationAssistant().agent_id'), 'policy', 'late conversation binding cannot change automation owner');
    await run('window.dispatchEvent(new CustomEvent("personal-bot:conversation", { detail: { cid: "old-ordinary" } }))');
    assert.equal(await run('window.getAutomationAssistant().agent_id'), 'policy', 'late ordinary binding cannot expose all tasks');
    assert.doesNotMatch(await run('document.querySelector("#auto-list").textContent'), /报销例程|普通例程/);
    assert.equal(await run('document.querySelector("#auto-page-header h1").textContent'), table['auto.title']);
    await run('openAutoTaskDialog({})');
    assert.equal(await run('window._autoGetRecipient().id'), 'policy', 'new form prefills selected assistant');
    await run('_hideAutoDialog()');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('personalBotThread.selectSpace("draft-space"); document.querySelector("#new-chat-input").value = "未发送的原草稿"');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    assert.equal(await run('window.getNewChatSpaceId()'), 'draft-space', 'returning from automation preserves draft space');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '未发送的原草稿', 'draft text survives');
    await run('document.querySelector("#new-chat-input").value = ""; _newChatExecOverride = { provider_id: "draft-provider", model_id: "draft-model" }');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    assert.equal(await run('getChatRecipient("new-chat").id'), 'policy', 'empty draft retains selected assistant');
    assert.equal(await run('_newChatExecOverride.model_id'), 'draft-model', 'empty draft retains execution selection');
    await run('setView("new-chat"); setChatRecipient("new-chat", { kind: "agent", id: "builtin-agent", name: "Builtin" }); document.querySelector("#new-chat-input").value = "其他Agent草稿"');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    assert.equal(await run('getChatRecipient("new-chat").id'), 'builtin-agent', 'non-personal Agent draft target survives');
    await run('document.querySelector("[data-assistant-shell-id=commander]").click()');
    await run('document.querySelector("[data-bot-footer-nav=auto]").click()');
    await run('loadAutoList(true)');
    assert.match(await run('document.querySelector("#auto-list").textContent'), /普通例程/,
      'all-assistant view retains ordinary legacy automation');
    await run('document.querySelector("#hub-account-chip").click()');
    await run('new Promise(r => setTimeout(r, 30))');
    const labels = await run('[...document.querySelectorAll("#hub-account-chip-menu [role=menuitem]")].map(e => e.textContent.trim())');
    for (const key of ['sidebar.contacts', 'sidebar.workspace', 'sidebar.kb', 'sidebar.recall', 'sidebar.connections', 'sidebar.run_center']) {
      assert.ok(labels.includes(table[key]), 'preserve menu name: ' + table[key]);
    }
    await run('document.querySelector("[data-chip-action=shell-kb]").click()');
    assert.equal(await run('currentView'), 'kb');
    for (const width of [1290, 768, 390]) {
      win.setSize(width, 900);
      await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
      assert.ok(await run('document.documentElement.scrollWidth <= innerWidth + 1'), width + 'px horizontal fit');
    }
    await run('setView("new-chat", null, { preserveTaskContext: true }); window.setNewChatSpaceId("draft-space"); document.querySelector("#new-chat-input").value = "普通助手保留"; setChatRecipient("new-chat", { kind: "agent", id: "builtin-agent", name: "Builtin" })');
    await run('window.navigatePersonalBot("expense")');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '', 'new assistant does not inherit another recipient draft');
    await run('personalBotThread.selectSpace("draft-space")');
    await run('document.querySelector("#new-chat-input").value = "报销草稿 @制度"; setExecOverride("new-chat", { model: "model-expense", effort: "high" }); composerMembers.setMentionSidecar("new-chat", [{ kind: "agent", id: "policy", name: "制度", start: 5, text: "@制度" }])');
    await run('window.navigatePersonalBot("policy")');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '', 'second assistant has its own draft');
    assert.equal(await run('getExecOverride("new-chat")'), null, 'second assistant does not inherit execution override');
    await run('document.querySelector("#new-chat-input").value = "制度草稿"');
    await run('window.navigatePersonalBot("expense")');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '报销草稿 @制度', 'assistant draft restored');
    assert.equal(await run('getExecOverride("new-chat").model'), 'model-expense', 'execution override restored');
    assert.equal(await run('window.getNewChatSpaceId()'), 'draft-space', 'space remains primary');
    assert.ok(await run('composerMembers.mentionSidecarSnapshot("new-chat").some(member => member.id === "policy")'), 'structured collaboration mention restored');
    await run('document.querySelector("[data-assistant-shell-id=expense]").click()');
    assert.equal(await run('getChatRecipient("new-chat").id'), 'expense', 'reselecting the assistant retains its current draft');
    assert.equal(await run('window.getNewChatSpaceId()'), 'draft-space');
    win.setSize(1290, 900);
    await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
    await run('setView("connections")');
    await run('(async () => { for (let i = 0; i < 180; i++) { if (document.querySelector("button[data-connections-tab=plugins]")) return; await new Promise(requestAnimationFrame); } throw new Error("Connections did not load"); })()');
    const peerTabs = await run('[...document.querySelectorAll(".connections-tab")].map(button => button.dataset.connectionsTab)');
    assert.ok(peerTabs.includes('plugins') && peerTabs.includes('mcp'), 'plugins and MCP are peer tabs');
    await run('activateConnectionsTab("plugins")');
    assert.ok(await run('document.querySelector("#connections-pane-plugins").getClientRects().length > 0'), 'plugin pane is visible');
    assert.equal(await run('document.querySelectorAll("#connections-tools-switcher").length'), 0, 'nested tools switcher removed');
    await run('(async () => { for (let i = 0; i < 180; i++) { if (document.querySelector("[data-plugins-action=install]")) return; await new Promise(requestAnimationFrame); } throw new Error("Plugin list did not render"); })()');
    assert.ok(await run('(() => { const button = document.querySelector("[data-plugins-action=install]"); const rect = button.getBoundingClientRect(); const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return rect.width > 0 && rect.height > 0 && hit?.closest("button") === button; })()'), 'desktop plugin install remains visible and reachable after reparenting');
    await run('activateConnectionsTab("mcp")');
    assert.ok(await run('document.querySelector("#connections-pane-mcp").getClientRects().length > 0'), 'MCP pane is visible');
    assert.deepEqual(writes, [], 'navigation never starts business work');
  } catch (err) { failures.push(String(err.stack || err)); }
  finally {
    if (win) win.destroy();
    process.stdout.write(JSON.stringify({ failures, writes }) + '\n', () => app.exit(failures.length ? 1 : 0));
  }
});
