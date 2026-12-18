// DS-01 production Renderer @ picker: host availability reasons + controlled
// navigation. Synthetic IPC only; no user data, model, CLI or network.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-availability-'));
app.setPath('userData', path.join(temporary, 'electron'));

const zh = require('../../../src/renderer/locales/zh.json');
const en = require('../../../src/renderer/locales/en.json');
const CID = 'cid-ds01-availability';
const CID_B = 'cid-ds01-availability-b';
const OWNER = 'ag-owner';

const agents = [
  { agent_id: OWNER, name: '主助手', description_zh: '负责本会话', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
  { agent_id: 'ag-native', name: '可协作助手', description_zh: '正常协作', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
  // Stopped assistant: still visible in the directory, but the old executable
  // filter drops it from the @ candidates. DS-01 must explain it instead.
  { agent_id: 'ag-off', name: '已停用 Codex', description_zh: '已停用', source: 'custom', enabled: false, runtime: { kind: 'cli', cli: 'codex' } },
  { agent_id: 'ag-codex', name: 'Codex', description_zh: '外接 CLI', source: 'custom', enabled: true, runtime: { kind: 'cli', cli: 'codex' } },
  { agent_id: 'ag-out', name: '空间外助手', description_zh: '不在本空间', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
  { agent_id: 'ag-perm', name: '受限助手', description_zh: '授权失效', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
  { agent_id: 'ag-unknown', name: '状态未知助手', description_zh: '读取失败', source: 'custom', enabled: true, runtime: { kind: 'in_process' } },
];

function availabilityCandidates(failRead) {
  if (failRead) throw new Error('synthetic availability read failure');
  return [
    { agentId: OWNER, name: '主助手', kind: 'native', selectable: true, reasons: [], capability: { connection: 'not_required', permission: 'not_required' } },
    { agentId: 'ag-native', name: '可协作助手', kind: 'native', selectable: true, reasons: [], capability: { connection: 'not_required', permission: 'not_required' } },
    { agentId: 'ag-off', name: '已停用 Codex', kind: 'native', selectable: false, reasons: ['disabled'], primaryReason: 'disabled', action: 'manage_agent', capability: { connection: 'not_required', permission: 'not_required' } },
    { agentId: 'ag-codex', name: 'Codex', kind: 'external', selectable: false, reasons: ['connection_unready'], primaryReason: 'connection_unready', action: 'manage_connection', capability: { connection: 'unready', permission: 'not_required' } },
    { agentId: 'ag-out', name: '空间外助手', kind: 'native', selectable: false, reasons: ['outside_space'], primaryReason: 'outside_space', action: 'manage_space', capability: { connection: 'not_required', permission: 'not_required' } },
    { agentId: 'ag-perm', name: '受限助手', kind: 'native', selectable: false, reasons: ['permission_denied'], primaryReason: 'permission_denied', action: 'review_permission', capability: { connection: 'not_required', permission: 'denied' } },
    { agentId: 'ag-unknown', name: '状态未知助手', kind: 'native', selectable: false, reasons: ['unknown'], primaryReason: 'unknown', action: 'retry', capability: { connection: 'unknown', permission: 'not_required' } },
  ];
}
const report = { ...require('../../helpers/fixture-source.cjs').pageReport(root, __filename), failures: [], checks: [], availabilityCalls: 0, streams: 0, sends: 0, lang: 'zh' };
let conversationSpace = 'sp-ds01';
let availabilityMode = 'ok';
const pendingAvailability = [];
let booted;

function availabilityReply(mode = availabilityMode) {
  if (mode === 'error' || mode === 'delay-error') return { ok: false, error: 'synthetic availability read failure' };
  if (mode === 'malformed') return { ok: true, candidates: [{ agentId: 'ag-off' }] };
  if (mode === 'ok-b') {
    return { ok: true, ownerAgentId: OWNER, spaceId: 'sp-b', candidates: [
      { agentId: OWNER, name: '主助手', kind: 'native', selectable: true, reasons: [], capability: { connection: 'not_required', permission: 'not_required' } },
      { agentId: 'ag-native', name: '可协作助手', kind: 'native', selectable: true, reasons: [], capability: { connection: 'not_required', permission: 'not_required' } },
    ] };
  }
  return { ok: true, ownerAgentId: OWNER, spaceId: conversationSpace, candidates: availabilityCandidates(false) };
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', (event) => { event.returnValue = { ok: true, lang: 'zh', tables: { zh, en } }; });
ipcMain.on('cogseed.streamStart', (_event, request) => {
  if (request && request.channel === 'conversations.sendStream') report.streams += 1;
});
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(String(payload.message || ''))) booted?.();
    return { ok: true };
  }
  switch (channel) {
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: 'ds01-availability-user' };
    case 'config.getLanguage': return { ok: true, language: report.lang };
    case 'config.getLocales': return { ok: true, tables: { zh, en } };
    case 'config.setUiLanguage': report.lang = String(payload?.uiLanguage || 'zh'); return { ok: true, uiLanguage: report.lang };
    case 'agents.list': return { ok: true, agents };
    case 'personal_bot.list_bots': return { ok: true, bots: agents.filter(a => a.agent_id === OWNER) };
    case 'personal_bot.list_sessions': return { ok: true, groups: [{ space_id: null, space_name: null, total: 1, sessions: [{ conversation_id: CID, title: 'DS-01', personal_bot_agent_id: OWNER }], next_offset: null }] };
    case 'personal_bot.binding': return { ok: true, binding: { agentId: OWNER, bot: agents[0], spaceId: 'sp-ds01', availability: { canSend: true } } };
    case 'personal_bot.collaboration_availability': {
      report.availabilityCalls += 1;
      const mode = availabilityMode;
      if (payload && payload.conversationId) conversationSpace = conversationSpace;
      if (payload && payload.spaceId) conversationSpace = String(payload.spaceId);
      if (mode.startsWith('delay')) {
        return new Promise((resolve) => { pendingAvailability.push({ mode, resolve }); });
      }
      if (mode === 'throw') throw new Error('synthetic availability read failure');
      return availabilityReply(mode);
    }
    case 'fixture.setAvailabilityMode': availabilityMode = String(payload?.mode || 'ok'); return { ok: true };
    case 'fixture.setConversationSpace': conversationSpace = String(payload?.spaceId || ''); return { ok: true };
    case 'fixture.releaseAvailability': {
      // Release the newest pending read first so an older reply can arrive last.
      const entry = pendingAvailability.pop();
      if (entry) entry.resolve(availabilityReply(entry.mode));
      return { ok: true };
    }
    case 'conversations.list': return { ok: true, conversations: [
      { conversation_id: CID, title: 'DS-01', personal_bot_agent_id: OWNER, space_id: 'sp-ds01', permission_mode: 'ask' },
      { conversation_id: CID_B, title: 'DS-01 B', personal_bot_agent_id: OWNER, space_id: 'sp-b', permission_mode: 'ask' },
    ] };
    case 'conversations.get': return { ok: true, conversation: {
      conversation_id: payload?.cid === CID_B ? CID_B : CID,
      title: payload?.cid === CID_B ? 'DS-01 B' : 'DS-01',
      personal_bot_agent_id: OWNER,
      space_id: payload?.cid === CID_B ? 'sp-b' : (conversationSpace || undefined),
      permission_mode: 'ask',
    } };
    case 'conversations.history': return { ok: true, conversation: {
      conversation_id: payload?.cid === CID_B ? CID_B : CID,
      title: payload?.cid === CID_B ? 'DS-01 B' : 'DS-01',
      personal_bot_agent_id: OWNER,
      space_id: payload?.cid === CID_B ? 'sp-b' : (conversationSpace || undefined),
      permission_mode: 'ask',
    }, history: [], next_cursor: null };
    case 'conversations.attachments.list': return { ok: true };
    case 'conversations.taskRefs.list': return { ok: true };
    case 'groupChat.listMembers': return { ok: true, actors: [{ id: OWNER, kind: 'agent', name: '主助手' }] };
    case 'groupChat.runtimeStatus': return { ok: true, processing: false, in_flight: [], active_turns: [] };
    case 'spaces.list': return { ok: true, spaces: [
      { space_id: 'sp-ds01', name: 'DS-01 空间', created_at: '2026-12-02T00:00:00Z' },
      { space_id: 'sp-b', name: 'DS-01 B 空间', created_at: '2026-12-02T00:00:00Z' },
    ] };
    case 'avatars.getCatalog': return { ok: true, catalog: require('../../../src/main/data/avatars.json') };
    case 'auth.hasConfiguredModel': return { ok: true, configured: true };
    case 'auth.listEntries': return { ok: true, entries: [{ provider: 'fixture', model: 'inert', modelAvailable: true }] };
    case 'localAgents.list': return { ok: true, entries: [{ type: 'codex', available: false }] };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    case 'cogseed.task.list': return { ok: true, tasks: [] };
    case 'cogseed.task.conversation': return { ok: true, conversationId: CID, tasks: [], roots: [] };
    case 'recall.candidates.list': return { ok: true };
    case 'cognition.assets.list': return { ok: true };
    case 'recall.projections.pinnedAssets': return { ok: true };
    case 'transcript_glossary.pending': return { ok: true };
    case 'p3394.listWakeRequests': return { ok: true };
    case 'personal_bot.list_rules': return { ok: true, rules: [] };
    case 'personal_bot.routines': return { ok: true, routines: [] };
    case 'personal_bot.delegation_peers': return { ok: true, peers: [] };
    case 'personal_bot.background': return { ok: true };
    default:
      if (/send|runNow/.test(channel)) report.sends += 1;
      return { ok: true };
  }
});

function run(win, code) {
  return win.webContents.executeJavaScript(code, true).catch((error) => {
    throw new Error(`${code}\n${error && error.stack ? error.stack : String(error)}`);
  });
}
async function wait(win, expression, label, timeoutMs = 5000) {
  return run(win, `(async () => { const end = performance.now() + ${timeoutMs}; while (!(${expression})) { if (performance.now() > end) throw new Error(${JSON.stringify(label)}); await new Promise(requestAnimationFrame); } return true; })()`);
}
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { report.checks.push({ name, ok: true }); },
    (error) => { report.failures.push({ name, error: (error && error.stack) || String(error) }); });
}

app.whenReady().then(async () => {
  let win;
  try {
    const boot = new Promise((resolve) => { booted = resolve; });
    win = new BrowserWindow({
      show: false, width: 1290, height: 900,
      webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') },
    });
    const web = win.webContents;
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    report.capturePage(win);
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);

    const rowHelpers = `(() => {
      window.__rowByName = (name) => [...document.querySelectorAll('.composer-member-row')]
        .find((row) => row.querySelector('.skill-picker-item-name')?.textContent === name) || null;
      window.__rowNames = () => [...document.querySelectorAll('.composer-member-row')]
        .map((row) => row.querySelector('.skill-picker-item-name')?.textContent || '');
      return true;
    })()`;
    const closePicker = async () => {
      await run(win, `(() => { try { window.closeComposerPopovers && window.closeComposerPopovers(); } catch (_) {}
        const picker = document.getElementById('agent-picker'); if (picker) picker.style.display = 'none'; return true; })()`);
    };
    const openPicker = async (expectRows = true) => {
      await closePicker();
      await run(win, `document.getElementById('chat-recipient-chip').click();`);
      await wait(win, `document.getElementById('agent-picker') && document.getElementById('agent-picker').style.display !== 'none'`, 'picker opens');
      if (expectRows) await wait(win, `__rowByName('已停用 Codex')`, 'availability rows render');
    };
    const backToConversation = async () => {
      await run(win, `setView('conversation', ${JSON.stringify(CID)}, { skipLoad: true });`);
      await wait(win, `document.getElementById('chat-input') && document.getElementById('chat-input').offsetParent !== null`, 'conversation composer visible');
    };

    await run(win, rowHelpers);
    await run(win, `setView('conversation', ${JSON.stringify(CID)}, { skipLoad: true }); loadConversationHistory(${JSON.stringify(CID)});`);
    await wait(win, `document.getElementById('chat-recipient-chip')`, 'conversation composer ready');
    await run(win, `document.getElementById('chat-input').value = '保留的草稿内容'; syncChatRichComposerFromTextarea && syncChatRichComposerFromTextarea('chat-input');`);
    await run(win, `window.composerMembers.addMember('conversation', { kind: 'agent', id: 'ag-gone', name: '已失效助手' });`);

    // ── zh: host availability reasons + controlled entry ──────────────────
    await openPicker();
    await wait(win, `__rowByName('已停用 Codex')`, 'stopped assistant is visible with a reason');
    await wait(win, `__rowByName('Codex')`, 'external assistant row');

    await check('stopped assistant is explained and not selectable', async () => {
      const info = await run(win, `(() => { const row = __rowByName('已停用 Codex'); return {
        unavailable: row?.dataset.composerMemberUnavailable || '',
        memberAttr: row?.hasAttribute('data-composer-member') || false,
        lock: !!row?.querySelector('.composer-member-lock'),
        checkbox: !!row?.querySelector('[role="checkbox"], input[type="checkbox"]'),
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        manage: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(info.unavailable, 'ag-off');
      assert.equal(info.memberAttr, false, 'a stopped assistant must not be selectable');
      assert.equal(info.lock, true, 'the shared lock icon marks the excluded row');
      assert.equal(info.checkbox, false);
      assert.equal(info.text, '已停用，当前不能参与协作');
      assert.equal(info.manage, 'manage_agent');
    });
    await check('external unready and outside-space rows carry their own reasons', async () => {
      const ext = await run(win, `(() => { const row = __rowByName('Codex'); return {
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        manage: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(ext.text, '尚未连接或连接未就绪');
      assert.equal(ext.manage, 'manage_connection');
      const out = await run(win, `(() => { const row = __rowByName('空间外助手'); return {
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        manage: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(out.text, '当前空间未包含该助手');
      assert.equal(out.manage, 'manage_space');
    });
    await check('permission denial and unknown state keep their own words and entry', async () => {
      const perm = await run(win, `(() => { const row = __rowByName('受限助手'); return {
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        manage: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(perm.text, '当前操作尚未获得所需授权');
      assert.equal(perm.manage, 'review_permission');
      const unknown = await run(win, `(() => { const row = __rowByName('状态未知助手'); return {
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        manage: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(unknown.text, '暂时无法核实可用性');
      assert.equal(unknown.manage, 'retry');
    });
    await check('fixed owner row has no reason and no manage action', async () => {
      const owner = await run(win, `(() => { const row = __rowByName('主助手'); return {
        fixed: !!row?.dataset.composerMemberFixed,
        manage: !!row?.querySelector('[data-composer-member-manage]'),
      }; })()`);
      assert.equal(owner.fixed, true);
      assert.equal(owner.manage, false);
    });
    await check('already selected invalid member remains removable without being selectable', async () => {
      const before = await run(win, `(() => { const row = __rowByName('已失效助手'); return {
        member: row?.dataset.composerMember || '',
        checkbox: !!row?.querySelector('[data-composer-member-check]'),
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
      }; })()`);
      assert.equal(before.member, 'ag-gone', 'the retained row keeps its removable member binding');
      assert.equal(before.checkbox, true);
      await run(win, `__rowByName('已失效助手').click();`);
      await wait(win, `!window.composerMembers.isMember('conversation', 'ag-gone')`, 'retained member removal');
    });
    await check('duplicate rows are not created for the owner or a host candidate', async () => {
      const names = await run(win, `__rowNames()`);
      for (const name of ['主助手', '已停用 Codex', '可协作助手']) {
        assert.equal(names.filter((value) => value === name).length, 1, `${name} appears once`);
      }
    });
    await check('manage action navigates to the original page without sending', async () => {
      const diag = await run(win, `(async () => {
        const before = currentView;
        const fnType = typeof window.openAssistantAvailabilityTarget;
        try { await window.openAssistantAvailabilityTarget('manage_agent', 'ag-off'); }
        catch (error) { return { before, fnType, error: String((error && error.message) || error) }; }
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { before, after: currentView, fnType, setViewType: typeof setView };
      })()`);
      assert.equal(diag.after, 'connections', `managed navigation opens the original agents surface: ${JSON.stringify(diag)}`);
      assert.equal(await run(win, `(() => { const tab = document.querySelector('[data-connections-tab="agents"]');
        return !!tab && (tab.classList.contains('is-active') || tab.getAttribute('aria-selected') === 'true'); })()`), true,
        'the Agents tab of the original Connections page is active');
      await run(win, `document.getElementById('chat-recipient-chip') && null;`);
      await wait(win, `document.getElementById('agent-picker').style.display === 'none'`, 'picker closes on navigation');
      assert.equal(report.streams, 0, 'no send stream started');
      assert.equal(report.sends, 0, 'no send IPC');
      assert.equal(await run(win, `document.getElementById('chat-input').value`), '保留的草稿内容', 'composer draft is preserved');
    });
    await check('space action navigates to the original space configuration', async () => {
      await backToConversation();
      await openPicker();
      await wait(win, `__rowByName('空间外助手')`, 'space row back');
      const spaceDiag = await run(win, `(async () => {
        try { await window.openAssistantAvailabilityTarget('manage_space', 'ag-out'); }
        catch (error) { return { error: String((error && error.message) || error) }; }
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { after: currentView };
      })()`);
      assert.equal(spaceDiag.after, 'workspace', `space navigation: ${JSON.stringify(spaceDiag)}`);
    });
    await check('read failure shows a retry that recovers the reasons', async () => {
      await backToConversation();
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'error' })`);
      await openPicker(false);
      await wait(win, `document.querySelector('.composer-availability-hint')`, 'availability failure hint');
      assert.equal(await run(win, `document.querySelector('.composer-availability-hint').textContent.includes('暂时无法读取协作可用性')`), true);
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await run(win, `document.querySelector('[data-composer-availability-retry]').click();`);
      await wait(win, `__rowByName('已停用 Codex')`, 'reasons recover after retry');
    });
    await check('four-locale keys exist for every visible availability string', async () => {
      const keys = [
        'composer.members.reason.disabled', 'composer.members.reason.connection_unready',
        'composer.members.reason.permission_denied', 'composer.members.reason.outside_space',
        'composer.members.reason.deleted', 'composer.members.reason.unknown',
        'composer.members.reason_more', 'composer.members.manage',
        'composer.members.retry_availability', 'composer.members.availability_failed',
      ];
      for (const lang of ['zh', 'en', 'ja', 'pt']) {
        const table = require(`../../../src/renderer/locales/${lang}.json`);
        for (const key of keys) assert.equal(typeof table[key], 'string', `${lang} ${key}`);
      }
    });
    await check('English renders the same reasons through t()', async () => {
      await run(win, `setLang('en')`);
      await wait(win, `__rowByName('已停用 Codex') && __rowByName('已停用 Codex').querySelector('.skill-picker-item-desc').textContent === 'This assistant is stopped and cannot collaborate right now'`, 'English reason text');
      assert.equal(await run(win, `document.querySelector('[data-composer-member-manage="manage_agent"]')?.textContent || ''`), 'Manage');
      await run(win, `setLang('zh')`);
    });
    await check('keyboard reaches the managed action and the picker stays inside a narrow viewport', async () => {
      await backToConversation();
      web.debugger.attach('1.3');
      await web.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
      web.debugger.detach();
      await run(win, `new Promise(requestAnimationFrame)`);
      // Reopen after the resize so the popover is positioned against 390px.
      if (await run(win, `document.getElementById('agent-picker').style.display !== 'none'`)) {
        await run(win, `document.getElementById('agent-picker').style.display = 'none';`);
      }
      await openPicker(false);
      await wait(win, `__rowByName('已停用 Codex')?.querySelector('[data-composer-member-manage="manage_agent"]')`, 'narrow verified rows');
      const fit = await run(win, `(() => { const picker = document.getElementById('agent-picker'); const r = picker.getBoundingClientRect();
        return { right: r.right, left: r.left, width: r.width, viewport: innerWidth, scroll: document.documentElement.scrollWidth }; })()`);
      assert.ok(fit.width > 0);
      assert.ok(fit.left >= 0 && fit.right <= fit.viewport + 1, `picker fits 390px: ${JSON.stringify(fit)}`);
      assert.ok(fit.scroll <= fit.viewport + 1, 'no horizontal overflow');
      await run(win, `__rowByName('已停用 Codex').querySelector('[data-composer-member-manage]').focus();`);
      assert.equal(await run(win, `document.activeElement?.dataset?.composerMemberManage`), 'manage_agent', 'manage button is keyboard focusable');
      web.debugger.attach('1.3');
      await web.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      web.debugger.detach();
    });
    await check('canonical ok:false and malformed success are read failures, never "not found"', async () => {
      await backToConversation();
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'error' })`);
      await openPicker(false);
      await wait(win, `document.querySelector('.composer-availability-hint')`, 'ok:false hint');
      const errorRow = await run(win, `(() => { const row = __rowByName('可协作助手'); return {
        unavailable: row?.dataset.composerMemberUnavailable || '',
        member: row?.hasAttribute('data-composer-member') || false,
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
        retry: row?.querySelector('[data-composer-member-manage]')?.dataset.composerMemberManage || '',
      }; })()`);
      assert.equal(errorRow.unavailable, 'ag-native', 'a failed read keeps the configured candidate visible as unverified');
      assert.equal(errorRow.member, false, 'no new selection while the host fact is unreadable');
      assert.equal(errorRow.text, '暂时无法核实可用性');
      assert.equal(errorRow.retry, 'retry');
      await run(win, `__rowByName('可协作助手')?.click();`);
      assert.equal(await run(win, `window.composerMembers.isMember('conversation', 'ag-native')`), false, 'a failed read cannot add a selectable row');
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'malformed' })`);
      await run(win, `document.querySelector('[data-composer-availability-retry]').click();`);
      await wait(win, `document.querySelector('.composer-availability-hint')`, 'malformed success hint');
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await run(win, `document.querySelector('[data-composer-availability-retry]').click();`);
      await wait(win, `__rowByName('已停用 Codex')`, 'ready rows after malformed retry');
    });
    await check('a slow read is loading, not selectable, and late results never leak across conversations', async () => {
      await backToConversation();
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'delay' })`);
      await closePicker();
      await run(win, `document.getElementById('chat-recipient-chip').click();`);
      await wait(win, `document.getElementById('agent-picker').style.display !== 'none'`, 'loading picker opens');
      await wait(win, `__rowByName('可协作助手')`, 'loading row');
      const loading = await run(win, `(() => { const row = __rowByName('可协作助手'); return {
        member: row?.hasAttribute('data-composer-member') || false,
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
      }; })()`);
      assert.equal(loading.member, false, 'a pending read cannot be selected');
      assert.equal(loading.text, '正在读取可用性…');
      await run(win, `__rowByName('可协作助手')?.click();`);
      assert.equal(await run(win, `window.composerMembers.isMember('conversation', 'ag-native')`), false, 'clicking a loading row does not add it');
      // Switch to conversation B while A's read is still pending.
      await run(win, `setView('conversation', ${JSON.stringify(CID_B)}, { skipLoad: true });`);
      await wait(win, `document.getElementById('chat-input') && document.getElementById('chat-input').offsetParent !== null`, 'conversation B composer');
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok-b' })`);
      await openPicker(false);
      await wait(win, `__rowByName('可协作助手') && !__rowByName('已停用 Codex')`, 'conversation B rows');
      await run(win, `window.cogseed.invoke('fixture.releaseAvailability', {})`);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 150));`);
      const bRows = await run(win, `__rowNames()`);
      assert.ok(!bRows.includes('已停用 Codex'), 'A-space result cannot overwrite the B conversation range');
      assert.ok(bRows.includes('可协作助手'));
      // Account switch clears the cache: no A/B rows survive.
      await run(win, `window.currentUserId = 'ds01-other-account'`);
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'delay-b' })`);
      await closePicker();
      await run(win, `document.getElementById('chat-recipient-chip').click();`);
      await wait(win, `document.getElementById('agent-picker').style.display !== 'none'`, 'account switch picker');
      await wait(win, `__rowByName('可协作助手') && !__rowByName('已停用 Codex')`, 'account switch has no stale rows');
      await run(win, `window.cogseed.invoke('fixture.releaseAvailability', {})`);
      await wait(win, `__rowNames().length > 0`, 'account rows resolve');
      await run(win, `window.currentUserId = 'ds01-availability-user'`);
    });
    await check('auto/project targets never query or overwrite the conversation range', async () => {
      const entryOf = `(() => { const entry = window.composerMembers.availabilityFor('conversation');
        return entry ? { state: entry.state, spaceId: entry.spaceId === undefined ? null : entry.spaceId } : null; })()`;
      const beforeEntry = await run(win, entryOf);
      const before = report.availabilityCalls;
      await run(win, `window.currentUserId = 'ds01-availability-user';`);
      await run(win, `window.composerMembers.refreshAvailability('auto')`);
      await run(win, `window.composerMembers.refreshAvailability('project')`);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120));`);
      assert.equal(report.availabilityCalls, before, 'unsupported targets issue no availability query');
      assert.equal(await run(win, `window.composerMembers.availabilityState('auto')`), 'idle');
      assert.deepEqual(await run(win, entryOf), beforeEntry, 'auto/project never rewrites the conversation range');
    });
    await check('a ready result omitting a configured agent and a late same-scope reply cannot offer it', async () => {
      await backToConversation();
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok-b' })`);
      await openPicker(false);
      await wait(win, `__rowByName('可协作助手')`, 'ready rows without the stopped agent');
      const ghost = await run(win, `(() => { const row = __rowByName('空间外助手'); return {
        unavailable: row?.dataset.composerMemberUnavailable || '',
        member: row?.hasAttribute('data-composer-member') || false,
        text: row?.querySelector('.skill-picker-item-desc')?.textContent || '',
      }; })()`);
      assert.equal(ghost.unavailable, 'ag-out', 'a ready result that omits a configured agent leaves it unverified');
      assert.equal(ghost.member, false, 'the omitted agent cannot be offered');
      assert.equal(ghost.text, '暂时无法核实可用性');
      // Same scope, two in-flight reads: the newer error lands first, the older
      // success arrives last and must not overwrite it.
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'delay' })`);
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'delay-error' })`);
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await run(win, `window.cogseed.invoke('fixture.releaseAvailability', {})`);
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'error'`, 'newer error lands');
      await run(win, `window.cogseed.invoke('fixture.releaseAvailability', {})`);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 150));`);
      assert.equal(await run(win, `window.composerMembers.availabilityState('conversation')`), 'error',
        'the older ready reply cannot overwrite the newer error');
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await run(win, `document.querySelector('[data-composer-availability-retry]').click();`);
      await wait(win, `__rowByName('已停用 Codex')?.querySelector('[data-composer-member-manage="manage_agent"]')`, 'rows recover');
    });
    await check('body mentions cannot add a stopped member while members mode can still remove it', async () => {
      await backToConversation();
      await run(win, `window.composerMembers.addMember('conversation', { kind: 'agent', id: 'ag-off', name: '已停用 Codex' })`);
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await closePicker();
      const openMentions = `(async () => {
        const input = document.getElementById('chat-input');
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: '@', code: 'Digit2', shiftKey: true, bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 60));
        return document.getElementById('agent-picker')?.dataset.composerMode || '';
      })()`;
      assert.equal(await run(win, openMentions), 'mentions', 'the real body @ mode opened');
      await wait(win, `document.getElementById('agent-picker').style.display !== 'none'`, 'mentions picker visible');
      await wait(win, `__rowByName('已停用 Codex')`, 'stopped member row in mentions');
      const row = await run(win, `(() => { const node = __rowByName('已停用 Codex'); return {
        member: node?.hasAttribute('data-composer-member') || false,
        unavailable: node?.dataset.composerMemberUnavailable || '',
        text: node?.querySelector('.skill-picker-item-desc')?.textContent || '',
      }; })()`);
      assert.equal(row.member, false, 'mentions cannot insert a stopped member');
      assert.equal(row.unavailable, 'ag-off');
      assert.equal(row.text, '已停用，当前不能参与协作');
      await run(win, `__rowByName('已停用 Codex')?.click();`);
      assert.equal(await run(win, `document.getElementById('chat-input').value.includes('已停用 Codex')`), false,
        'mouse click did not insert a mention');
      // A real Arrow/Enter round: the stopped member must not become a mention.
      await run(win, `(() => { const search = document.getElementById('agent-picker-search'); search.focus();
        const fire = (key) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        fire('ArrowDown'); fire('Enter'); return true; })()`);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 80))`);
      assert.equal(await run(win, `document.getElementById('chat-input').value.includes('已停用 Codex')`), false,
        'Arrow/Enter did not add the stopped member as a mention');
      // Members mode keeps the removal contract.
      await closePicker();
      await run(win, `document.getElementById('chat-recipient-chip').click();`);
      await wait(win, `document.getElementById('agent-picker').style.display !== 'none' && document.getElementById('agent-picker').dataset.composerMode === 'members'`, 'members picker');
      await wait(win, `__rowByName('已停用 Codex')?.querySelector('[data-composer-member-check]')`, 'retained member checkbox');
      await run(win, `__rowByName('已停用 Codex').click();`);
      await wait(win, `!window.composerMembers.isMember('conversation', 'ag-off')`, 'members mode removed the stopped member');
    });
    await check('idle blocks only supported scopes; auto/project keep the legacy candidate path', async () => {
      // A fresh conversation has no availability entry yet (idle).
      await run(win, `setView('conversation', ${JSON.stringify(CID_B)}, { skipLoad: true });`);
      await wait(win, `document.getElementById('chat-input') && document.getElementById('chat-input').offsetParent !== null`, 'fresh conversation');
      const rowsOf = `(target) => {
        const fragment = window.composerMembers.buildPickerList(target, 'members', '');
        return [...fragment.querySelectorAll('.composer-member-row')].map((row) => ({
          name: row.querySelector('.skill-picker-item-name')?.textContent || '',
          unavailable: row.dataset.composerMemberUnavailable || '',
          member: row.hasAttribute('data-composer-member'),
        }));
      }`;
      const freshConversation = await run(win, `(() => { const rows = (${rowsOf})('conversation');
        return rows.filter((row) => row.name === '可协作助手' || row.name === '空间外助手'); })()`);
      // Selected members stay removable, but nothing unverified may be offered.
      assert.ok(freshConversation.some((row) => row.name === '空间外助手' && row.unavailable === 'ag-out' && !row.member),
        'an unrequested conversation scope offers nothing new: ' + JSON.stringify(freshConversation));
      assert.ok(freshConversation.every((row) => row.member || row.unavailable),
        'no new selectable row in an unrequested conversation scope: ' + JSON.stringify(freshConversation));
      assert.equal(await run(win, `window.composerMembers.availabilityState('new-chat')`), 'idle');
      const freshDraft = await run(win, `(() => { const rows = (${rowsOf})('new-chat');
        return rows.filter((row) => row.name === '可协作助手' || row.name === '空间外助手'); })()`);
      assert.ok(freshDraft.some((row) => row.name === '空间外助手' && row.unavailable && !row.member),
        'an unrequested new-chat scope offers nothing new: ' + JSON.stringify(freshDraft));
      assert.ok(freshDraft.every((row) => row.member || row.unavailable),
        'no new selectable row in an unrequested new-chat scope: ' + JSON.stringify(freshDraft));
      // auto/project have no availability scope and must keep the legacy path.
      const autoRows = await run(win, `(() => { const rows = (${rowsOf})('auto');
        return rows.filter((row) => row.name === '可协作助手'); })()`);
      assert.ok(autoRows.length > 0 && autoRows.every((row) => row.member && !row.unavailable),
        'auto keeps the ordinary selectable candidates: ' + JSON.stringify(autoRows));
      const projectRows = await run(win, `(() => { const rows = (${rowsOf})('project');
        return rows.filter((row) => row.name === '可协作助手'); })()`);
      assert.ok(projectRows.length > 0 && projectRows.every((row) => row.member && !row.unavailable),
        'project keeps the ordinary selectable candidates: ' + JSON.stringify(projectRows));
      // Retained invalid member is still removable in members mode.
      await run(win, `window.composerMembers.addMember('conversation', { kind: 'agent', id: 'ag-gone', name: '已失效助手' })`);
      const retained = await run(win, `(() => { const rows = (${rowsOf})('conversation');
        const row = rows.find((item) => item.name === '已失效助手'); return row || null; })()`);
      assert.ok(retained && retained.member === true, 'a selected invalid member stays removable: ' + JSON.stringify(retained));
      await run(win, `setView('conversation', ${JSON.stringify(CID)}, { skipLoad: true });`);
      await wait(win, `document.getElementById('chat-input') && document.getElementById('chat-input').offsetParent !== null`, 'back to the main conversation');
    });
    await check('account A→B→A and authoritative space changes isolate the range before any getter', async () => {
      await backToConversation();
      await run(win, `window.cogseed.invoke('fixture.setConversationSpace', { spaceId: 'sp-ds01' })`);
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'ready'`, 'old space ready');
      await run(win, `window.composerMembers.availabilityFor('conversation').__rev05 = true;`);
      // One execution segment starts a deferred read; no availability getter is
      // called until after A→B→A and the old reply release.
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'delay' })`);
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      web.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds01-account-b'`);
      web.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = 'ds01-availability-user'`);
      await run(win, `window.cogseed.invoke('fixture.releaseAvailability', {})`);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 120))`);
      assert.equal(await run(win, `window.composerMembers.availabilityFor('conversation') === null`), true,
        'A→B→A cleared the range and rejected the old reply');
      assert.equal(await run(win, `window.composerMembers.availabilityState('conversation')`), 'idle');
      // U02: with a bridge, an idle supported range must not offer candidates.
      const idleRow = await run(win, `(() => {
        const fragment = window.composerMembers.buildPickerList('conversation', 'members', '');
        const node = [...fragment.querySelectorAll('.composer-member-row')]
          .find((row) => row.querySelector('.skill-picker-item-name')?.textContent === '空间外助手');
        return node ? { unavailable: node.dataset.composerMemberUnavailable === 'ag-out',
          member: node.hasAttribute('data-composer-member') } : null; })()`);
      assert.ok(idleRow && idleRow.unavailable === true, 'an unrequested supported range is not offerable: ' + JSON.stringify(idleRow));
      // Old ready entry is gone and a candidate is not offerable while idle.
      await run(win, `window.cogseed.invoke('fixture.setAvailabilityMode', { mode: 'ok' })`);
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'ready'`, 'ready again');
      // Authoritative metadata changes; the cached binding deliberately keeps sp-ds01.
      await run(win, `(() => { const row = conversations.find((item) => item.conversation_id === ${JSON.stringify(CID)}); row.space_id = 'sp-b'; return true; })()`);
      await run(win, `window.cogseed.invoke('fixture.setConversationSpace', { spaceId: 'sp-b' })`);
      assert.equal(await run(win, `window.composerMembers.availabilityFor('conversation') === null`), true,
        'the old-space entry is not reusable once the authoritative metadata moved');
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'idle'`, 'idle before the manual refresh');
      assert.equal(await run(win, `String(window.getPersonalBotConversationBinding(${JSON.stringify(CID)})?.spaceId || '')`), 'sp-ds01',
        'cached binding still holds the old space (counterexample)');
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'ready'`, 'space move read lands');
      assert.equal(await run(win, `window.composerMembers.availabilityFor('conversation').spaceId`), 'sp-b',
        'the response follows the authoritative space');
      // Unbind: same rule, no fallback to the previous space.
      await run(win, `(() => { const row = conversations.find((item) => item.conversation_id === ${JSON.stringify(CID)}); delete row.space_id; return true; })()`);
      await run(win, `window.cogseed.invoke('fixture.setConversationSpace', { spaceId: '' })`);
      assert.equal(await run(win, `window.composerMembers.availabilityFor('conversation') === null`), true,
        'an unbind also invalidates the old entry before refresh');
      await run(win, `(() => { void window.composerMembers.refreshAvailability('conversation'); return true; })()`);
      await wait(win, `window.composerMembers.availabilityState('conversation') === 'ready'`, 'unbind read lands');
      assert.equal(await run(win, `String(window.composerMembers.availabilityFor('conversation').spaceId || '')`), '',
        'an unbind response carries no space');
      await run(win, `(() => { const row = conversations.find((item) => item.conversation_id === ${JSON.stringify(CID)}); row.space_id = 'sp-ds01'; return true; })()`);
      await run(win, `window.cogseed.invoke('fixture.setConversationSpace', { spaceId: 'sp-ds01' })`);
    });
  } catch (error) {
    report.failures.push({ name: 'fixture', error: (error && error.stack) || String(error) });
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) { /* ignore */ }
    try { fs.rmSync(temporary, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    process.stdout.write(JSON.stringify(report) + '\n');
    app.exit(report.failures.length ? 1 : 0);
  }
});
