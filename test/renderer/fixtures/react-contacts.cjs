const { openBotModule } = require('./bot-workbench-nav.cjs');
// Isolated React desktop Contacts page. The main-process contacts owner is
// real; its local caches and histories live in an isolated filesystem.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-contacts-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-contacts-fixture';
const otherUid = 'react-contacts-fixture-other';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const contacts = [
  { userId: 'cs_contact_a', name: '联系人甲', phoneMasked: '138****0001', online: true, assistantAgentId: 'assistant-a', defaultAgentId: 'agent-a', defaultWorkspace: 'workspace-a', addedAt: '2026-12-01T00:00:00.000Z' },
  { userId: 'cs_contact_b', name: '联系人乙', phoneMasked: '138****0002', online: false, assistantAgentId: 'assistant-b', defaultAgentId: '', defaultWorkspace: '', addedAt: '2026-12-01T00:00:00.000Z' },
  { userId: 'cs_contact_c', name: '联系人丙', phoneMasked: '138****0003', online: undefined, addedAt: '2026-12-01T00:00:00.000Z' },
];
const requests = [
  { id: 'request-in-pending', direction: 'in', peerUserId: 'cs_contact_a', peerName: '联系人甲', phoneMasked: '138****0001', note: '一起做合成任务', state: 'pending', createdAt: '2026-12-08T09:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' },
  { id: 'request-in-accepted', direction: 'in', peerUserId: 'cs_contact_b', peerName: '联系人乙', phoneMasked: '138****0002', state: 'accepted', createdAt: '2026-12-07T09:00:00.000Z' },
  { id: 'request-out-pending', direction: 'out', peerUserId: 'cs_contact_c', peerName: '联系人丙', phoneMasked: '138****0003', state: 'pending', createdAt: '2026-12-08T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' },
  { id: 'request-out-expired', direction: 'out', peerUserId: 'cs_contact_b', peerName: '联系人乙', phoneMasked: '138****0002', state: 'expired', createdAt: '2026-12-06T10:00:00.000Z' },
  { id: 'request-in-reject', direction: 'in', peerUserId: 'cs_contact_reject', peerName: '待拒绝联系人', phoneMasked: '138****0099', state: 'pending', createdAt: '2026-12-08T09:30:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' },
];
const history = [
  { contactUserId: 'cs_contact_a', direction: 'in', summary: '甲发来的合成往来 A-inside', at: '2026-12-08T11:00:00.000Z' },
  { contactUserId: 'cs_contact_a', direction: 'out', summary: '甲收到的合成往来 A-outside', at: '2026-12-08T11:05:00.000Z' },
  { contactUserId: 'cs_contact_b', direction: 'in', summary: '乙发来的合成往来 B-inside', at: '2026-12-08T12:00:00.000Z' },
];
const calls = { list: 0, requests: 0, history: [], writes: [], lookups: [] };
let requestAddFailure = false;
let releaseOldLookup;
let scopeFailOnce = false;
const historyGates = new Map();
const historyFailures = new Set();
let failRequestsOnce = true;
let a2aUnknownNext = false;
const directoryNames = new Map();
let holdA2aPrepare = false;
let releaseA2aPrepare;
let seededA2aCid = '';
const a2aCalls = { prepare: 0, send: 0, relay: 0, requests: [] };
const a2aSelf = 'fixture-self-account';
let window;
function holdHistory(userId) {
  let release;
  const gate = { entered: false, promise: new Promise(resolve => { release = resolve; }) };
  historyGates.set(userId, gate);
  return { gate, release: () => { historyGates.delete(userId); release(); } };
}
const a2aDeps = {
  selfAccountId: async () => a2aSelf,
  sendDetailed: async (input) => {
    a2aCalls.relay += 1;
    return { ok: true, messageId: `fixture-relay-${Date.now()}-${a2aCalls.relay}` };
  },
};
async function seedA2aConversation() {
  const outbound = load('features/a2a/outbound.ts');
  const result = await outbound.sendA2AQuestion(uid, {
    contactUserId: 'cs_contact_a', text: 'Seeded existing A2A message', mode: 'new', requestId: 'seed-a2a-existing',
  }, a2aDeps);
  if (!result.sent || !result.conversationId) throw new Error(`failed to seed A2A conversation: ${JSON.stringify(result)}`);
  seededA2aCid = result.conversationId;
  a2aCalls.relay = 0;
}
function seed(owner, contacts, requests, history) {
  const store = load('features/contacts/store.ts');
  fs.mkdirSync(path.dirname(store.__paths.contacts(owner)), { recursive: true });
  fs.writeFileSync(store.__paths.contacts(owner), JSON.stringify({ version: 1, contacts }));
  fs.writeFileSync(store.__paths.requests(owner), JSON.stringify({ version: 1, requests }));
  fs.writeFileSync(store.__paths.history(owner), `${history.map(row => JSON.stringify(row)).join('\n')}\n`);
  store.setPhoneLookup(async (_userId, phone) => {
    calls.lookups.push(phone);
    if (phone === '13800000006') await new Promise(resolve => { releaseOldLookup = resolve; });
    if (phone === '13800000004') throw Object.assign(new Error('quota'), { code: 'LOOKUP_QUOTA_EXCEEDED' });
    if (phone === '13800000000') return { registered: false, discoverable: false, is_contact: false };
    if (phone === '13800000001') return { registered: true, discoverable: false, is_contact: false };
    if (phone === '13800000002') return { registered: true, discoverable: true, is_contact: true };
    return { registered: true, discoverable: true, is_contact: false };
  });
}
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  const owner = load('features/users.ts').getActiveUserId();
  if (channel === 'contacts.list') {
    calls.list += 1;
    const entries = await load('features/contacts/store.ts').listContacts(owner);
    return { ok: true, contacts: entries.map(contact => owner === uid && directoryNames.has(contact.userId)
      ? { ...contact, name: directoryNames.get(contact.userId) } : contact) };
  }
  if (channel === 'contacts.requests') {
    calls.requests += 1;
    if (failRequestsOnce) { failRequestsOnce = false; return { ok: false, error: 'synthetic request read failure' }; }
    return { ok: true, requests: await load('features/contacts/store.ts').listRequests(owner) };
  }
  if (channel === 'contacts.history') {
    const userId = String(payload?.userId || '');
    calls.history.push(userId);
    if (historyFailures.delete(userId)) return { ok: false, error: 'synthetic history read failure' };
    const gate = historyGates.get(userId);
    if (gate) {
      gate.entered = true;
      await gate.promise;
    }
    return { ok: true, history: await load('features/contacts/store.ts').listHistory(owner, userId) };
  }
  if (channel === 'a2a.conversations.listForContact') {
    return { ok: true, conversations: await load('features/a2a/conversation-list.ts').listA2AConversationsForContact(owner, String(payload?.contactUserId || '')) };
  }
  if (channel === 'a2a.conversation.prepare') {
    a2aCalls.prepare += 1;
    if (holdA2aPrepare) await new Promise(resolve => { releaseA2aPrepare = resolve; });
    return { ok: true, ...(await load('features/a2a/outbound.ts').prepareA2AQuestion(owner, String(payload?.contactUserId || ''), {
      selfAccountId: async () => a2aSelf,
      newRequestId: () => `fixture-prepare-${a2aCalls.prepare}`,
    })) };
  }
  if (channel === 'a2a.question.send') {
    a2aCalls.send += 1;
    a2aCalls.requests.push({ ...payload });
    const outcome = await load('features/a2a/outbound.ts').sendA2AQuestion(owner, payload, a2aDeps);
    if (a2aUnknownNext) {
      a2aUnknownNext = false;
      return { ok: true, sent: false, error: 'delivery_in_progress', conversationId: outcome.conversationId };
    }
    return { ok: true, ...outcome };
  }
  if (channel === 'a2a.conversationMarker') {
    const conv = await load('features/chats.ts').getConversation(owner, String(payload?.conversationId || ''));
    return { ok: true, marker: conv?.a2a ?? null };
  }
  if (channel === 'conversations.history') {
    const cid = String(payload?.cid || '');
    const conv = await load('features/chats.ts').getConversation(owner, cid);
    if (!conv) return { ok: false, error: 'conversation not found' };
    const page = await load('features/chats.ts').getMessagesPage(owner, cid, 200, undefined, conv.project_id ?? null);
    return { ok: true, conversation: conv, history: page.history };
  }
  if (channel === 'personal_bot.list_bots') return {
    ok: true,
    bots: [{ agent_id: 'fixture-assistant', name: 'Fixture assistant', description: '', enabled: true }],
    hidden_agent_ids: [],
  };
  if (channel === 'agents.list') {
    if (scopeFailOnce) { scopeFailOnce = false; return { ok: false, error: 'synthetic scope option failure' }; }
    return {
      ok: true,
      agents: [
        { agent_id: 'agent-a', name: 'Fixture Agent A' },
        { agent_id: 'agent-b', name: 'Fixture Agent B' },
      ],
    };
  }
  if (channel === 'spaces.list') return {
    ok: true,
    spaces: [
      { space_id: 'workspace-a', name: 'Fixture Workspace A' },
      { space_id: 'workspace-b', name: 'Fixture Workspace B' },
    ],
  };
  if (channel === 'contacts.lookupByPhone') {
    calls.lookupIpc = (calls.lookupIpc ?? 0) + 1;
    try { return { ok: true, lookup: await load('features/contacts/store.ts').lookupPhone(owner, String(payload?.phone || '')) }; }
    catch (error) { return { ok: false, error: error.message, code: error.code }; }
  }
  if (channel === 'contacts.requestAdd') {
    calls.writes.push({ channel, payload });
    if (requestAddFailure) return { ok: false, error: 'synthetic business refusal', code: 'NOT_DISCOVERABLE' };
    return { ok: true, request: await load('features/contacts/store.ts').requestAdd(owner, { phone: String(payload?.phone || '') }) };
  }
  if (channel === 'contacts.acceptRequest' || channel === 'contacts.rejectRequest') {
    calls.writes.push({ channel, payload });
    const id = String(payload?.id || '');
    const result = channel === 'contacts.acceptRequest'
      ? await load('features/contacts/store.ts').acceptRequest(owner, id)
      : await load('features/contacts/store.ts').rejectRequest(owner, id);
    return { ok: true, request: result };
  }
  if (channel === 'contacts.remove') {
    calls.writes.push({ channel, payload });
    return { ok: true, ...(await load('features/contacts/store.ts').deleteContact(owner, String(payload?.userId || ''))) };
  }
  if (channel === 'contacts.setDefaultScope') {
    calls.writes.push({ channel, payload });
    const payloadScope = {};
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'agentId')) payloadScope.agentId = payload.agentId;
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'workspace')) payloadScope.workspace = payload.workspace;
    return { ok: true, contact: await load('features/contacts/store.ts').setDefaultScope(owner, String(payload?.userId || ''), payloadScope) };
  }
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getThinkingLevel') return { level: 'auto' };
  if (channel === 'prefs.getTaskNotifications' || channel === 'prefs.getCloseToTray') return { enabled: true };
  if (channel === 'prefs.getMetacognition') return { enabled: false };
  if (channel === 'prefs.getA2A') return { discoverable: false, assistantQuestions: false };
  if (channel === 'permissions.getLocalExec') return { mode: 'workspace_approval' };
  if (channel === 'config.getLocales') return { tables: {
    ja: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/ja.json'), 'utf8')),
    pt: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/pt.json'), 'utf8')),
  } };
  if (channel === 'config.setUiLanguage') {
    calls.settings = [...(calls.settings || []), payload?.uiLanguage];
    return payload?.uiLanguage === 'ja' && calls.settings.filter(lang => lang === 'ja').length === 1
      ? { ok: false, error: 'synthetic settings failure' }
      : { ok: true, uiLanguage: payload?.uiLanguage };
  }
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel.startsWith('contacts.')) { calls.writes.push({ channel, payload }); return { ok: false, error: 'unsupported contacts write in C2 fixture' }; }
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  seed(uid, contacts, requests, history);
  seed(otherUid, [{ userId: 'cs_contact_other', name: '第二账户联系人', addedAt: '2026-12-08T00:00:00.000Z' }], [], []);
  await seedA2aConversation();
  window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => window.webContents.executeJavaScript(code, true);
  const waitFor = async (label, condition, timeout = 7000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`${label} did not settle`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const setInput = async (selector, value) => run(`(() => {
    try {
      const input = ${query(selector)};
      if (!input) return { ok: false, error: 'input missing' };
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    } catch (error) { return { ok: false, error: String(error && (error.stack || error.message || error)) }; }
  })()`).then(result => { if (result && result.ok === false) throw new Error(result.error); });
  const click = selector => run(`${query(selector)}.click()`);
  const report = { failed: [], passes: [], calls };
  const pass = (label, condition, detail) => {
    if (condition) report.passes.push(label);
    else report.failed.push({ label, detail });
  };
  try {
    await window.loadFile(rendererEntry);
    await waitFor('desktop rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    await click('#bot-account-menu-trigger');
    pass('workspace, contacts, cognition and knowledge base live in the account menu', await run(`(() => {
      const entries = ['workspace', 'contacts', 'recall', 'kb']
        .map(module => document.querySelector('.bot-account-panel:not([hidden]) [data-chip-action="' + module + '"]'));
      return entries.every(entry => entry?.getClientRects().length) && !document.querySelector('[data-bot-nav]');
    })()`));
    await click('.bot-account-panel [data-chip-action="settings"]');
    await waitFor('settings module loaded', () => run(`Boolean(${query('[data-bot-language]')})`));
    pass('settings contains only settings controls', await run(`Boolean(${query('[data-bot-language]')})
      && !${query('main [data-rail-module]')}`));
    await waitFor('settings owns focus after the account menu disappears', () => run(
      `document.activeElement === ${query('main[data-bot-module="settings"]')}`));
    pass('focus leaves the hidden account trigger', await run(`!${query('#bot-account-menu-trigger')}.getClientRects().length`));
    const changeLocale = value => run(`(() => {
      const select = ${query('[data-bot-language]')};
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await changeLocale('en');
    await waitFor('confirmed language applies to settings', () => run(`${query('#bot-settings-title')}?.textContent === 'Settings'`));
    await changeLocale('ja');
    await waitFor('rejected setting shows a failure', () => run(`Boolean(${query('[data-bot-language-error]')})`));
    pass('failed language save retains the previous value', await run(`${query('[data-bot-language]')}?.value === 'en'`));
    await changeLocale('ja');
    await waitFor('language retry updates dynamic tab labels', () => run(`
      ${query('#bot-settings-title')}?.textContent === '設定'
      && ${query('[data-bot-settings-tab="general"]')}?.textContent.includes('一般')
      && !${query('[data-bot-language-error]')}`));
    await changeLocale('pt');
    await waitFor('language outside the boot bundle is translated', () => run(`${query('#bot-settings-title')}?.textContent === 'Configurações'`));
    await changeLocale('zh');
    await waitFor('Chinese restored', () => run(`${query('#bot-settings-title')}?.textContent === '设置'`));
    pass('settings invokes the original language writer', calls.settings.join(',') === 'en,ja,ja,pt,zh');
    await openBotModule(run, 'contacts');
    await waitFor('contacts page', () => run(`Boolean(${query('[data-contacts-page]')})`));
    await waitFor('contacts loaded', () => run(`${query('[data-contact-id="cs_contact_a"]')} !== null`));
    pass('rail opens desktop contacts page', await run(`Boolean(${query('[data-contacts-page]')})`));
    pass('contacts owns the active settings destination with no duplicate assistant sidebar', await run(
      `getComputedStyle(${query('.assistant-sidebar')}).display === 'none'
        && Boolean(${query('.settings-group-nav [data-settings-destination="contacts"][aria-current="page"]')}?.getClientRects().length)`,
    ));

    await setInput('[data-contacts-search]', 'Unmatched fixture contact');
    await waitFor('filtered empty roster', () => run(`Boolean(${query('[data-contacts-status="empty"]')})`));
    pass('empty roster uses the shared empty state across the whole panel', await run(`(() => {
      const empty = ${query('[data-contacts-status="empty"]')};
      const panel = ${query('[role="tabpanel"]')};
      return Boolean(empty.querySelector('.ui-empty-state')) && !${query('[data-contact-detail]')}
        && Math.abs(panel.getBoundingClientRect().width - empty.getBoundingClientRect().width) < 2;
    })()`));
    await setInput('[data-contacts-search]', '');

    await click('[data-contacts-filter="online"]');
    await waitFor('online filter', () => run(`${query('[data-contact-id="cs_contact_a"]')} !== null && ${query('[data-contact-id="cs_contact_b"]')} === null && ${query('[data-contact-id="cs_contact_c"]')} === null`));
    pass('online filter shows only real online contacts', true);
    await click('[data-contacts-filter="all"]');
    await setInput('[data-contacts-search]', '乙');
    await waitFor('name search', () => run(`${query('[data-contact-id="cs_contact_b"]')} !== null && ${query('[data-contact-id="cs_contact_a"]')} === null`));
    pass('local name search filters the real list', true);
    await setInput('[data-contacts-search]', '');

    await run(`${query('[data-contacts-tab="contacts"]')}.focus(); document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`);
    await waitFor('requests read failure', () => run(`Boolean(${query('[data-contacts-requests-status="error"]')})`));
    pass('requests failure is independent', await run(`Boolean(${query('[data-contacts-requests-retry]')})`));
    pass('shared tabs move keyboard focus to requests', await run(`document.activeElement === ${query('[data-contacts-tab="requests"]')}`));
    await click('[data-contacts-requests-retry]');
    await waitFor('requests retry', () => run(`Boolean(${query('[data-request-direction="in"]')}) && Boolean(${query('[data-request-direction="out"]')})`));
    window.setContentSize(520, 720);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    pass('request navigation and actions fit a 520px window', await run(`(() => {
      const main = document.querySelector('main.workspace');
      const bounds = main.getBoundingClientRect();
      const controls = document.querySelectorAll('[data-contacts-tab], .contacts-request-actions button');
      return main.scrollWidth <= main.clientWidth + 1 && controls.length > 2 && [...controls].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.width && rect.left >= bounds.left && rect.right <= bounds.right;
      });
    })()`));
    window.setContentSize(1280, 800);
    pass('incoming and outgoing requests remain separate', await run(`Boolean(${query('[data-request-direction="in"]')}) && Boolean(${query('[data-request-direction="out"]')}) && Array.from(document.querySelectorAll('[data-request-direction="in"]')).some(row => row.textContent.includes('联系人甲'))`));
    pass('request states are visible', await run(`Array.from(document.querySelectorAll('[data-contact-request-id]')).some(row => row.textContent.includes('过期') || row.textContent.includes('等待'))`));
    await click('[data-contacts-tab="contacts"]');

    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('contact detail', () => run(`Boolean(${query('[data-contact-detail-id="cs_contact_a"]')})`));
    await waitFor('contact history', () => run(`${query('[data-contact-history-index="0"]')} !== null`));
    pass('detail shows default Agent and workspace values', await run(`${query('[data-contact-default-agent]')}?.value === 'agent-a' && ${query('[data-contact-default-workspace]')}?.value === 'workspace-a'`));
    pass('detail shows real history', await run(`${query('[data-contact-history-index="0"]')}?.textContent.includes('A-inside')`));

    // History has its own failure/retry path; a failed detail must not empty the
    // contact before the user retries.
    await click('[data-contacts-back]');
    await waitFor('list before history retry', () => run(`Boolean(${query('[data-contact-id="cs_contact_a"]')})`));
    historyFailures.add('cs_contact_a');
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('history failure', () => run(`Boolean(${query('[data-contacts-history-status="error"]')})`));
    pass('history failure has a retry action', await run(`Boolean(${query('[data-contacts-history-retry]')})`));
    await click('[data-contacts-history-retry]');
    await waitFor('history retry success', () => run(`${query('[data-contact-history-index="0"]')}?.textContent.includes('A-inside')`));

    // Interleaved history responses: A is held, B resolves first, A must not
    // overwrite the current selected contact.
    await click('[data-contacts-back]');
    await waitFor('list after detail', () => run(`Boolean(${query('[data-contact-id="cs_contact_a"]')})`));
    const ordered = holdHistory('cs_contact_a');
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('first contact history trapped before delivery', () => ordered.gate.entered);
    await click('[data-contact-id="cs_contact_b"]');
    await waitFor('contact B detail', () => run(`${query('[data-contact-detail-id="cs_contact_b"]')} !== null && ${query('[data-contact-history-index="0"]')}?.textContent.includes('B-inside')`));
    ordered.release();
    await new Promise(resolve => setTimeout(resolve, 120));
    pass('older contact history cannot replace the current selection', await run(`${query('[data-contact-detail-id="cs_contact_b"]')} !== null && !${query('[data-contact-detail-id="cs_contact_b"]')}.textContent.includes('A-inside')`));

    // Exit while a history read is in flight; the delayed result must not show.
    await click('[data-contacts-back]');
    const leaving = holdHistory('cs_contact_a');
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('contact history trapped before leaving', () => leaving.gate.entered);
    await openBotModule(run, 'workspace');
    await waitFor('contacts unmounted', () => run(`!${query('[data-contacts-page]')}`));
    leaving.release();
    await openBotModule(run, 'contacts');
    await waitFor('contacts re-entered', () => run(`Boolean(${query('[data-contacts-page]')})`));
    pass('leaving and returning does not display a late contact receipt', await run(`!${query('[data-contact-detail]')} && !${query('[data-contact-detail-id="cs_contact_a"]')}`));

    // Narrow layout keeps the filter and returns focus to the originating row.
    await waitFor('contacts reloaded', () => run(`Boolean(${query('[data-contact-id="cs_contact_a"]')})`));
    const evidenceDir = process.env.COGSEED_CONTACTS_EVIDENCE_DIR;
    const capture = async name => {
      if (!evidenceDir) return;
      fs.mkdirSync(evidenceDir, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const page = await window.webContents.capturePage();
      if (page.isEmpty()) throw new Error('Contact screenshot is empty');
      fs.writeFileSync(path.join(evidenceDir, `${name}.png`), page.toPNG());
    };
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('wide contacts history before capture', () => run(`Boolean(${query('[data-contact-history-index="0"]')})`));
    window.setContentSize(1280, 800);
    await capture('contacts-macos-1280x800');
    await click('[data-contacts-back]');
    window.setContentSize(760, 720);
    await setInput('[data-contacts-search]', '甲');
    await waitFor('narrow search', () => run(`${query('[data-contact-id="cs_contact_a"]')} !== null`));
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('narrow detail', () => run(`Boolean(${query('[data-contacts-back]')}) && ${query('[data-contacts-back]')}.getClientRects().length > 0`));
    pass('narrow layout replaces the list with details', await run(`!${query('[data-contact-id="cs_contact_a"]')}?.getClientRects().length && Boolean(${query('[data-contact-detail-id="cs_contact_a"]')})`));
    pass('narrow entry focuses the contact heading', await run(`document.activeElement === ${query('[data-contact-detail-heading]')}`));
    await waitFor('narrow contacts history before capture', () => run(`Boolean(${query('[data-contact-history-index="0"]')})`));
    await capture('contacts-macos-760x720');
    await click('[data-contacts-back]');
    await waitFor('narrow back', () => run(`Boolean(${query('[data-contact-id="cs_contact_a"]')})`));
    pass('narrow back preserves the filter and focus', await run(`${query('[data-contacts-search]')}?.value === '甲' && document.activeElement?.dataset?.contactId === 'cs_contact_a'`));

    // Account reset while a history read is in flight: the new Workbench must
    // not show the old request's result.
    window.setContentSize(1280, 800);
    await setInput('[data-contacts-search]', '');
    const previousAccount = holdHistory('cs_contact_a');
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('old account history trapped before switching', () => previousAccount.gate.entered);
    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset clears the old contacts page', () => run(`!${query('[data-contacts-page]')}`));
    await openBotModule(run, 'contacts');
    await waitFor('second account directory', () => run(`Boolean(${query('[data-contact-id="cs_contact_other"]')})`));
    previousAccount.release();
    await click('[data-contact-id="cs_contact_other"]');
    await waitFor('second account history is empty', () => run(`Boolean(${query('[data-contacts-history-status="empty"]')})`));
    pass('account generation rejects a late contact history result', await run(
      `!${query('[data-contact-id="cs_contact_a"]')} && !document.body.textContent.includes('A-inside')`,
    ));
    pass('no contact mutation IPC was called before C2', calls.writes.length === 0);

    // C2: add-contact lookup decisions, request writes, request decisions,
    // default scope writes and delete confirmation all go through the real owner.
    // Switch back to the seeded primary account through the original account event.
    load('features/users.ts').activateUser(uid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('primary account reset', () => run(`!${query('[data-contacts-page]')}`));
    await openBotModule(run, 'contacts');
    await waitFor('contacts after account reset', () => run(`Boolean(${query('[data-contacts-page]')})`));
    await click('[data-contacts-add]');
    await waitFor('add dialog', () => run(`Boolean(${query('[data-contacts-dialog]')})`));
    const addPhoneSelector = '[data-contact-add-phone]';
    const addLookupSelector = '[data-contact-add-lookup]';
    const addRequestSelector = '[data-contact-add-request]';
    const addError = query('[data-contact-add-error]');
    pass('add-contact dialog is a native modal with the phone field focused', await run(
      `${query('[data-contacts-dialog]')}.matches(':modal') && document.activeElement === ${query(addPhoneSelector)}`,
    ));
    await capture('contacts-add-macos-1280x800');
    const lookupCount = calls.lookupIpc ?? 0;
    for (const phone of ['abc', 'abc13800000003', '---', '12']) {
      await setInput(addPhoneSelector, phone);
      await click(addLookupSelector);
      await waitFor('invalid phone feedback', () => run(`${addError}?.textContent.includes('有效的手机号码')`));
    }
    pass('invalid numbers issue no lookup IPC and the refresh button names its page',
      (calls.lookupIpc ?? 0) === lookupCount && await run(`
        ${query('[data-contacts-refresh]')}.getAttribute('aria-label') === '刷新通讯录'`));
    await setInput(addPhoneSelector, '13800000006');
    await run(`${query(addLookupSelector)}.click(); ${query(addLookupSelector)}.click()`);
    await waitFor('old lookup is in flight', () => Boolean(releaseOldLookup));
    await setInput(addPhoneSelector, '13800000000');
    releaseOldLookup();
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    pass('editing the phone ignores the previous lookup and does not spend a second lookup',
      calls.lookups.filter(phone => phone === '13800000006').length === 1
      && await run(`!${query(addRequestSelector)}`));
    await setInput(addPhoneSelector, '13800000000');
    await click(addLookupSelector);
    await waitFor('unregistered lookup', () => run(`Boolean(${addError})`));
    pass('unregistered lookup does not write a request', calls.writes.length === 0);
    await setInput(addPhoneSelector, '13800000001');
    await click(addLookupSelector);
    await waitFor('undiscoverable lookup', () => run(`Boolean(${addError})`));
    pass('undiscoverable lookup remains a business result', calls.writes.length === 0);
    await setInput(addPhoneSelector, '13800000002');
    await click(addLookupSelector);
    await waitFor('already contact lookup', () => run(`Boolean(${addError})`));
    pass('already-contact lookup remains a business result', calls.writes.length === 0);
    await setInput(addPhoneSelector, '13800000004');
    await click(addLookupSelector);
    await waitFor('quota lookup', () => run(`Boolean(${addError})`));
    pass('quota code is preserved and no request is written', calls.writes.length === 0);

    await setInput(addPhoneSelector, '13800000003');
    await click(addLookupSelector);
    await waitFor('eligible lookup', () => run(`Boolean(${query('[data-contact-add-request]')})`));
    await click(addRequestSelector);
    await click(addRequestSelector);
    await waitFor('allowed request written once', () => calls.writes.filter(row => row.channel === 'contacts.requestAdd').length === 1);
    await waitFor('add dialog closes after host record', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('allowed lookup writes one outgoing request', calls.writes.filter(row => row.channel === 'contacts.requestAdd').length === 1);

    await click('[data-contacts-add]');
    await waitFor('second add dialog', () => run(`Boolean(${query('[data-contacts-dialog]')})`));
    requestAddFailure = true;
    await setInput(addPhoneSelector, '13800000005');
    await click(addLookupSelector);
    await waitFor('second eligible lookup', () => run(`Boolean(${query('[data-contact-add-request]')})`));
    await click(addRequestSelector);
    await waitFor('request business failure', () => run(`Boolean(${addError})`));
    pass('request business refusal is shown and dialog remains', await run(`Boolean(${query('[data-contacts-dialog]')})`));
    requestAddFailure = false;
    await click('[data-contact-add-cancel]');
    await waitFor('add dialog canceled', () => run(`!${query('[data-contacts-dialog]')}`));

    await click('[data-contacts-tab="requests"]');
    await waitFor('request actions', () => run(`Boolean(${query('[data-contact-accept]')}) && Boolean(${query('[data-contact-reject]')})`));
    // IPC arrival precedes both the store write and the React list refresh.
    // Verify the rendered result before counting writes or changing tabs.
    const decideTwice = async (id, decision, state) => {
      const row = `[data-contact-request-id="${id}"]`;
      const button = `${row} [data-contact-${decision}]`;
      await waitFor(decision + ' enabled', () => run(`${query(button)}?.disabled === false`));
      await run(`(() => { const button = ${query(button)}; button.click(); button.click(); })()`);
      const label = tables.zh['contacts.state.' + state] || state;
      await waitFor(decision + ' confirmed by request readback', () => run(`
        ${query(row + ' .plugin-status')}?.textContent === ${JSON.stringify(label)} && !${query(button)}
      `));
      const channel = 'contacts.' + decision + 'Request';
      const writes = calls.writes.filter(row => row.channel === channel);
      pass('double ' + decision + ' is item-locked to one write', writes.length === 1 && writes[0].payload.id === id);
    };
    await decideTwice('request-in-reject', 'accept', 'accepted');
    await decideTwice('request-in-pending', 'reject', 'rejected');

    await click('[data-contacts-tab="contacts"]');
    await waitFor('directory refreshed after request decisions', () =>
      run(`Boolean(${query('[data-contact-id="cs_contact_c"]')}?.getClientRects().length)`));
    scopeFailOnce = true;
    await click('[data-contact-id="cs_contact_c"]');
    await waitFor('scope options failure', () => run(`Boolean(${query('[data-contact-scope-options-error]')})`));
    pass('scope options have an independent retry', await run(`Boolean(${query('[data-contact-scope-retry]')})`));
    await click('[data-contact-scope-retry]');
    await waitFor('scope options retry', () => run(`${query('[data-contact-default-agent]')}?.disabled === false && ${query('[data-contact-default-workspace]')}?.disabled === false`));
    await waitFor('contact A list after scope options', () => run(`Boolean(${query('[data-contact-id="cs_contact_a"]')})`));
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('scope options ready', () => run(`${query('[data-contact-default-agent]')}?.disabled === false && ${query('[data-contact-default-workspace]')}?.disabled === false`));
    await run(`(() => {
      const select = ${query('[data-contact-default-agent]')};
      select.value = 'agent-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('default agent saved', () => calls.writes.some(row => row.channel === 'contacts.setDefaultScope' && row.payload.agentId === 'agent-b'));
    pass('default agent select uses the host write path', true);
    await waitFor('default agent read back', () => run(`${query('[data-contact-default-agent]')}?.value === 'agent-b'`));
    await run(`(() => {
      const select = ${query('[data-contact-default-workspace]')};
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('empty workspace sent', () => calls.writes.some(row => row.channel === 'contacts.setDefaultScope' && row.payload.workspace === ''));
    pass('empty default workspace is sent as an empty string', true);

    await click('[data-contact-id="cs_contact_b"]');
    await waitFor('delete target detail', () => run(`Boolean(${query('[data-contact-detail-id="cs_contact_b"]')})`));
    await run(`${query('[data-contact-delete="cs_contact_b"]')}.focus(); ${query('[data-contact-delete="cs_contact_b"]')}.click()`);
    await waitFor('delete confirmation', () => run(`Boolean(${query('[data-contacts-dialog-kind="alert"]')})`));
    pass('delete confirmation focuses cancel', await run(`document.activeElement?.hasAttribute('data-contact-delete-cancel')`));
    window.setContentSize(760, 720);
    await capture('contacts-remove-macos-760x720');
    window.setContentSize(1280, 800);
    const writesBeforeDelete = calls.writes.filter(row => row.channel === 'contacts.remove').length;
    await run(`${query('[data-contacts-dialog-kind="alert"]')}.dispatchEvent(new Event('cancel', { cancelable: true }))`);
    await waitFor('delete canceled', () => run(`!${query('[data-contacts-dialog-kind="alert"]')}`));
    pass('delete cancel performs zero write', calls.writes.filter(row => row.channel === 'contacts.remove').length === writesBeforeDelete);
    pass('cancel restores focus to the deletion trigger', await run(`document.activeElement === ${query('[data-contact-delete="cs_contact_b"]')}`));
    await click('[data-contact-delete="cs_contact_b"]');
    await waitFor('delete confirmation again', () => run(`Boolean(${query('[data-contact-delete-confirm]')})`));
    await click('[data-contact-delete-confirm]');
    await waitFor('delete written once', () => calls.writes.filter(row => row.channel === 'contacts.remove').length === writesBeforeDelete + 1);
    await waitFor('deleted contact leaves list', () => run(`!${query('[data-contact-id="cs_contact_b"]')}`));
    pass('successful delete returns to the list and keeps history file', fs.readFileSync(load('features/contacts/store.ts').__paths.history(uid), 'utf8').includes('B-inside'));

    // C3: existing A2A conversation selection, original history, explicit send,
    // and a new draft that performs no prepare/send before the user clicks Send.
    // Two display names can be indistinguishable even with different source
    // whitespace. Select by the visible masked phone, then verify stable ids.
    const beforeChoice = [a2aCalls.prepare, a2aCalls.send, a2aCalls.relay];
    directoryNames.set('cs_contact_a', '同名联系人  ');
    directoryNames.set('cs_contact_c', '同名联系人');
    await click('[data-contacts-refresh]');
    await setInput('[data-contacts-search]', '同名联系人');
    await waitFor('both names visible', () => run(`document.querySelectorAll('[data-contact-id]').length === 2 &&
      ${query('[data-contact-id="cs_contact_c"]')}?.textContent.includes('138****0003') &&
      ${query('[data-contact-id="cs_contact_a"]')}?.textContent.includes('138****0001')`));
    await click('[data-contact-id="cs_contact_c"]');
    await waitFor('first namesake detail', () => run(`Boolean(${query('[data-contact-start="cs_contact_c"]')})`));
    await click('[data-contact-start="cs_contact_c"]');
    await waitFor('cancel first namesake', () => run(`Boolean(${query('[data-contact-conversation-cancel]')})`));
    await click('[data-contact-conversation-cancel]');
    await waitFor('cancel returns to the selected contact', () => run(`
      !${query('[data-contact-conversation]')} && !${query('[data-contact-conversation-cancel]')} &&
      document.activeElement === ${query('[data-contact-start="cs_contact_c"]')}`));
    pass('choosing and cancelling a namesake performs no outbound work',
      [a2aCalls.prepare, a2aCalls.send, a2aCalls.relay].every((n, i) => n === beforeChoice[i]));
    await click('[data-contact-id="cs_contact_a"]');
    await waitFor('contact detail for C3', () => run(`Boolean(${query('[data-contact-start="cs_contact_a"]')})`));
    await click('[data-contact-start="cs_contact_a"]');
    await waitFor('start conversation dialog', () => run(`Boolean(${query('[data-contact-conversation-confirm]')})`));
    await waitFor('existing A2A conversation listed', () => run(`Boolean(${query('[data-contact-conversation-select]')})`));
    await click('[data-contact-conversation-confirm]');
    await waitFor('existing contact conversation workspace', () => run(`Boolean(${query('[data-contact-conversation]')}) && Boolean(${query('[data-contact-conversation-history]')})`));
    pass('existing conversation keeps the original cid and contact', await run(`${query('[data-contact-conversation]')}?.dataset.contactConversationPeer === 'cs_contact_a'`));
    pass('existing conversation shows stored messages', await run(`document.body.textContent.includes('Seeded existing A2A message')`));
    await capture('contacts-conversation-macos-1280x800');
    const conversationInput = '[data-contact-conversation-input]';
    const conversationSend = '[data-contact-conversation-send]';
    const preparesBeforeExistingSend = a2aCalls.prepare;
    const sendsBeforeExistingSend = a2aCalls.send;
    const relaysBeforeExistingSend = a2aCalls.relay;
    await setInput(conversationInput, 'Continue the original A2A conversation.');
    const beforeRename = await run(`${query('[data-contact-conversation-history]')}.textContent`);
    directoryNames.set('cs_contact_a', '更新昵称 <b>甲</b> & 乙');
    await click('[data-contacts-refresh]');
    await waitFor('open contact refreshes by peer id', () => run(`
      ${query('[data-contact-conversation] h2')}?.textContent.includes('更新昵称 <b>甲</b> & 乙')`));
    pass('rename keeps the original draft and contact without interpreting markup', await run(`
      !${query('[data-contact-conversation] h2 b')} &&
      ${query('[data-contact-conversation]')}.dataset.contactConversationPeer === 'cs_contact_a' &&
      ${query(conversationInput)}.value === 'Continue the original A2A conversation.' &&
      ${query('[data-contact-conversation-history]')}.textContent === ${JSON.stringify(beforeRename)}`));
    pass('editing through a directory refresh does not prepare or send a question',
      [a2aCalls.prepare, a2aCalls.send, a2aCalls.relay].every((n, i) => n === beforeChoice[i]));
    await click(conversationSend);
    await click(conversationSend);
    await waitFor('existing conversation send receipt', () => run(`Boolean(${query('[data-contact-conversation-receipt]')})`));
    pass('existing send is one explicit owner send', a2aCalls.send === sendsBeforeExistingSend + 1 && a2aCalls.prepare === preparesBeforeExistingSend + 1 && a2aCalls.relay === relaysBeforeExistingSend + 1);
    const existingSend = a2aCalls.requests.at(-1);
    pass('existing send keeps contact, mode and cid', existingSend.contactUserId === 'cs_contact_a' && existingSend.mode === 'continue' && existingSend.conversationId === seededA2aCid);
    pass('back from the contact conversation is visible in a wide window', await run(
      `${query('[data-contact-conversation-back]')}.getClientRects().length > 0`,
    ));
    await waitFor('first message reloaded before another send', () => run(`Boolean(${query('[data-contact-conversation-history]')})`));
    await setInput(conversationInput, 'A second question in the same conversation.');
    await click(conversationSend);
    await waitFor('second distinct send receipt', () => run(
      `${query('[data-contact-conversation-receipt]')}?.dataset.contactConversationRequestId !== ${JSON.stringify(existingSend.requestId)}
        && Boolean(${query('[data-contact-conversation-receipt]')})`,
    ));
    pass('a follow-up keeps the original cid and uses a new request id', a2aCalls.requests.at(-1).conversationId === seededA2aCid);
    await click('[data-contact-conversation-back]');
    await waitFor('return to contact detail', () => run(`Boolean(${query('[data-contact-start="cs_contact_a"]')})`));

    // Ending the selected original conversation between selection and Send must
    // stop the write and show the original owner's unavailability.
    await click('[data-contact-start="cs_contact_a"]');
    await waitFor('ended conversation choice', () => run(`Boolean(${query('[data-contact-conversation-select]')})`));
    await click('[data-contact-conversation-confirm]');
    await waitFor('ended conversation workspace', () => run(`Boolean(${query('[data-contact-conversation-input]')})`));
    await load('features/chats.ts').updateA2AMarkersIncludingDeletedAtomic(uid, async marker => {
      if (marker.peer_user_id !== 'cs_contact_a') return null;
      return load('features/a2a/conversation-marker.ts').transitionA2AConversation(marker, 'ended');
    });
    const sendsBeforeEnded = a2aCalls.send;
    await setInput(conversationInput, 'This must not be sent after ending.');
    await click(conversationSend);
    await waitFor('ended conversation send rejected', () => run(`Boolean(${query('[data-contact-conversation-status="error"]')})`));
    pass('ended original conversation rejects the send without a relay', a2aCalls.send === sendsBeforeEnded);
    await click('[data-contact-conversation-back]');

    const preparesBeforeNew = a2aCalls.prepare;
    const sendsBeforeNew = a2aCalls.send;
    const relaysBeforeNew = a2aCalls.relay;
    await click('[data-contact-start="cs_contact_a"]');
    await waitFor('start dialog for new draft', () => run(`Boolean(${query('[data-contact-conversation-mode="new"]')})`));
    await click('[data-contact-conversation-mode="new"]');
    await click('[data-contact-conversation-confirm]');
    await waitFor('new contact draft workspace', () => run(`Boolean(${query('[data-contact-conversation]')})`));
    pass('new draft performs zero prepare or relay before Send', a2aCalls.prepare === preparesBeforeNew && a2aCalls.send === sendsBeforeNew);
    await setInput(conversationInput, 'A new isolated A2A draft.');
    await click(conversationSend);
    await click(conversationSend);
    await waitFor('new draft send receipt', () => run(`Boolean(${query('[data-contact-conversation-receipt]')})`));
    pass('new draft sends once with a new conversation id', a2aCalls.send === sendsBeforeNew + 1 && a2aCalls.relay === relaysBeforeNew + 1 && Boolean(a2aCalls.requests.at(-1).requestId));
    const newSend = a2aCalls.requests.at(-1);
    pass('new draft uses mode new and no preselected cid', newSend.mode === 'new' && !newSend.conversationId);
    await click('[data-contact-conversation-back]');

    await click('[data-contact-start="cs_contact_a"]');
    await waitFor('start dialog for unknown receipt', () => run(`Boolean(${query('[data-contact-conversation-confirm]')})`));
    await waitFor('unknown receipt conversation list', () => run(`Boolean(${query('[data-contact-conversation-select]')})`));
    await click('[data-contact-conversation-confirm]');
    await waitFor('unknown receipt workspace', () => run(`Boolean(${query('[data-contact-conversation-input]')})`));
    await setInput(conversationInput, 'Retry with the original request id.');
    const preparesBeforeUnknown = a2aCalls.prepare;
    a2aUnknownNext = true;
    await click(conversationSend);
    await waitFor('unknown delivery state', () => run(`Boolean(${query('[data-contact-conversation-status="unknown"]')})`));
    const unknownRequest = a2aCalls.requests.at(-1);
    pass('unknown delivery keeps the original request id', Boolean(unknownRequest.requestId));
    const relaysAfterLostReply = a2aCalls.relay;
    await click('[data-contact-conversation-back]');
    await click('[data-contact-start="cs_contact_a"]');
    await waitFor('original conversation available after leaving', () => run(`Boolean(${query('[data-contact-conversation-select]')})`));
    await click('[data-contact-conversation-confirm]');
    await waitFor('original pending receipt remains available', () => run(`Boolean(${query('[data-contact-conversation-retry]')})`));
    pass('unconfirmed request locks the original draft while the workspace is reopened', await run(
      `${query(conversationInput)}.disabled && ${query(conversationInput)}.value === ${JSON.stringify(unknownRequest.text)}`,
    ));
    await click('[data-contact-conversation-retry]');
    await waitFor('retry receipt after unknown delivery', () => run(`Boolean(${query('[data-contact-conversation-receipt]')})`));
    pass('original receipt replays with the original payload and does not send to relay again',
      a2aCalls.prepare === preparesBeforeUnknown + 1 && a2aCalls.relay === relaysAfterLostReply
      && JSON.stringify(a2aCalls.requests.at(-1)) === JSON.stringify(unknownRequest));
    await waitFor('conversation available after replay', () => run(`Boolean(${query('[data-contact-conversation-history]')})`));
    holdA2aPrepare = true;
    await setInput(conversationInput, 'A draft whose preparation outlives its account.');
    const sendsBeforeAccountSwitch = a2aCalls.send;
    await click(conversationSend);
    await waitFor('A2A preparation held before switching the account', () => Boolean(releaseA2aPrepare));
    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('old account workspace removed', () => run(`!${query('[data-contact-conversation]')}`));
    releaseA2aPrepare();
    await openBotModule(run, 'contacts');
    await waitFor('new account contacts visible after switch', () => run(`Boolean(${query('[data-contact-id="cs_contact_other"]')})`));
    pass('late A2A preparation does not dispatch after an account switch', a2aCalls.send === sendsBeforeAccountSwitch);

    window.destroy();
    console.log(JSON.stringify(report));
    process.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    report.failed.push({ label: 'fixture exception', detail: String(error?.stack || error) });
    console.log(JSON.stringify(report));
    window?.destroy();
    process.exit(1);
  }
}).catch(error => { console.error(error); process.exit(1); });
