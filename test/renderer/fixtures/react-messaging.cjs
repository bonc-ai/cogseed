// Production renderer, preload, IPC handlers, account, workspace, registry and ledgers.
// The platform adapter, mobile QR responses and group-chat destination stay offline.
const { openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const { Module } = require('node:module');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const [renderer, profile] = process.argv.slice(2);
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
function substitute(file, exports) {
  const filename = require.resolve(path.join(root, 'src/main', file));
  require.cache[filename] = Object.assign(new Module(filename, module), { filename, loaded: true, exports });
}
const uid = 'im-local';
const outbound = [];
const inbound = [];
let callbacks;
let win;
const status = () => ({ kind: 'connected', checkedAt: new Date().toISOString() });
substitute('features/messaging/adapters.ts', { createAdapter: item => ({
  platform: item.platform,
  async start(signal, cb) {
    callbacks = cb;
    await cb.onStatus(status());
    if (!signal.aborted) await new Promise(done => signal.addEventListener('abort', done, { once: true }));
  },
  async stop() { callbacks = undefined; },
  async checkHealth() { return status(); },
  async sendMessage(target, text) { outbound.push({ target, text }); return { deliveryId: 'fake-' + outbound.length }; },
  async sendCard(target, card) { outbound.push({ target, card }); return { deliveryId: 'fake-card-' + outbound.length }; },
  async updateCard() {},
}) });
substitute('features/group_chat/index.ts', { send: async item => { inbound.push(item); return { ok: true }; } });
substitute('features/group_chat/bus.ts', { isQuiescent: () => true, subscribe: () => () => {} });
globalThis.fetch = async url => {
  if (String(url).includes('/ilink/bot/get_bot_qrcode')) return Response.json({
    qrcode: 'local', qrcode_img_content: 'https://liteapp.weixin.qq.com/local-fixture',
  });
  if (String(url).includes('/ilink/bot/get_qrcode_status')) return Response.json({ status: 'wait' });
  throw new Error('Only the local mobile QR fixture is available');
};
const tables = { zh: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) };
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, cb) => cb({ cancel: true }));
  const users = load('features/users.ts');
  users.activateUser(uid);
  const created = await load('features/spaces.ts').createSpace(uid, { name: '项目 A' });
  assert.ok(created.ok);
  const spaceId = created.space.space_id;
  const manager = load('features/messaging/manager.ts');
  const proactive = load('features/messaging/proactive.ts');
  const confirm = load('features/messaging/proactive-confirm.ts');
  const handlers = { ...load('ipc/messaging.ts').invokeHandlers, ...load('ipc/touchpoints.ts').invokeHandlers };
  const broadcast = (channel, payload) => { win.webContents.send(channel, payload); return true; };
  confirm._setBroadcastForTest(broadcast);
  manager._managerTestHooks.setBroadcastOverride(broadcast);
  const calls = [];
  ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
    assert.equal(event.sender, win.webContents);
    if (channel === 'prefs.getOnboarding') return { completed: true };
    if (channel === 'config.getUiLanguage') return { uiLanguage: 'zh' };
    if (channel === 'personal_bot.list_bots') return { bots: [], hidden_agent_ids: [] };
    if (channel === 'agents.list') return { agents: [] };
    if (channel === 'spaces.list') return { spaces: [created.space] };
    if (!handlers[channel]) return { ok: false };
    calls.push(channel);
    return handlers[channel](payload, { userId: users.getActiveUserId() });
  });
  win = new BrowserWindow({ show: false, width: 1280, height: 840, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => win.webContents.executeJavaScript(code, true);
  const node = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  async function wait(label, condition) {
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(label + ' did not settle');
  }
  const visible = selector => wait(selector, () => run('Boolean(' + node(selector) + '?.getClientRects().length)'));
  const gone = selector => wait('close ' + selector, () => run('!' + node(selector)));
  const click = async selector => {
    await visible(selector + ':not(:disabled)');
    await run(node(selector) + '.click()');
  };
  const fill = (selector, value) => run(`(() => { const e = ${node(selector)}; e.value = ${JSON.stringify(value)};
    e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); })()`);
  const capture = async name => {
    const dir = process.env.COGSEED_IM_SCREENSHOTS;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 130));
    fs.writeFileSync(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG());
  };
  await win.loadFile(renderer);
  await visible('#bot-account-menu-trigger');
  await openBotModule(run, 'connections');
  await click('[data-bot-connections-tab="touchpoints"]');
  await visible('[data-im-add]');
  assert.equal(await run("document.querySelectorAll('[data-im-add]').length"), 4);
  const hint = selector => run(`document.getElementById(${node(selector)}.getAttribute('aria-describedby'))?.textContent`);
  await visible('[data-im-routes]:disabled');
  await visible('[data-im-test]:disabled');
  assert.equal(await hint('[data-im-routes]'), tables.zh['messaging.routing.unchanged']);
  assert.equal(await hint('[data-im-test]'), tables.zh['messaging.routing.test_target']);
  await capture('routing-empty');
  await click('[data-im-add="wechat_personal"]');
  await click('[data-im-scan]');
  await visible('.im-qr');
  assert.ok(await run("document.querySelector('.im-qr').src.startsWith('data:image/')"));
  await click('[data-im-close]');
  await wait('QR cancellation', () => calls.includes('messaging.wechat_qr.cancel'));
  await click('[data-im-add="feishu_lark"]');
  await visible('#im-scope');
  await fill('#im-name', '测试助手');
  await fill('#im-scope', 'space:' + spaceId);
  await fill('#im-public-id', 'cli_0123456789abcdef');
  await fill('#im-secret', 'fixture-only-never-send');
  await fill('#im-owner', 'ou_offline_owner');
  await fill('#im-users', 'ou_offline_owner');
  await click('[data-im-save]');
  await click('[data-im-toggle]');
  await visible('[data-im-item] .ui-status-pill--success');
  const [bot] = await manager.listInstances(uid);
  assert.deepEqual(bot.workspace, { type: 'space', spaceId });
  await click('[data-im-health]');
  await wait('health', () => calls.includes('messaging.health'));
  await fill('#im-route-default', bot.id);
  await visible('[data-im-routes]:not(:disabled)');
  assert.equal(await hint('[data-im-test]'), tables.zh['messaging.routing.test_save_first']);
  await click('[data-im-routes]');
  await visible('[data-im-test]:not(:disabled)');
  assert.equal((await load('features/touchpoints/config.ts').getTouchpointConfig(uid)).defaultInstanceId, bot.id);
  await gone('#im-test-hint');
  assert.equal(await hint('[data-im-routes]'), tables.zh['messaging.routing.saved']);
  await capture('catalog');
  await click('[data-im-toggle]');
  await visible('[data-im-test]:disabled');
  assert.equal(await hint('[data-im-test]'), tables.zh['messaging.routing.test_offline']);
  await click('[data-im-toggle]');
  await visible('[data-im-test]:not(:disabled)');
  await gone('#im-test-hint');
  const message = text => callbacks.onInbound({
    platform: bot.platform, instanceId: bot.id, externalMessageId: text, externalChatId: 'local',
    externalUserId: 'ou_offline_owner', isGroup: false, mentionPresent: false, receivedAt: new Date().toISOString(), text,
  });
  for (const text of ['hello', '/权限', '/遗忘']) await message(text);
  assert.deepEqual(inbound.map(item => item.text), ['hello']);
  assert.equal((await load('features/chats.ts').getConversation(uid, inbound[0].cid)).space_id, spaceId);
  assert.equal(outbound.length, 2);
  await click('[data-im-test]');
  await visible('[data-im-consent]');
  assert.ok(await run("document.activeElement.hasAttribute('data-im-decline')"));
  await capture('consent');
  await run("document.querySelector('dialog').dispatchEvent(new Event('cancel', {cancelable:true}))");
  await gone('[data-im-consent]');
  await visible('[data-im-test]:not(:disabled)');
  assert.equal(outbound.length, 2);
  await click('[data-im-test]');
  await click('[data-im-approve]');
  await visible('[data-im-test]:not(:disabled)');
  assert.ok(outbound[2]?.card);
  await click('[data-bot-connections-tab="agents"]');
  const text = '完整正文\n' + 'abc '.repeat(400) + 'end';
  const send = key => proactive.sendToSelf(uid, { target: 'self', text }, { cid: inbound[0].cid, sourceKey: key });
  const requested = send('approved');
  await visible('[data-im-consent]');
  assert.equal(await run("document.querySelector('[data-im-consent] pre').textContent"), text);
  await click('[data-im-approve]');
  assert.equal((await requested).status, 'sent');
  assert.deepEqual(outbound[3], { target: 'ou_offline_owner', text });
  win.setSize(720, 810);
  await click('[data-bot-connections-tab="touchpoints"]');
  await click('[data-im-unbind]');
  await click('[data-im-back]');
  assert.ok(callbacks);
  await capture('narrow');
  assert.ok(await run("document.querySelector('[data-im-page]').scrollWidth <= document.querySelector('[data-im-page]').clientWidth"));
  await click('[data-im-unbind]');
  await click('[data-im-confirm="unbind"]');
  await gone('[data-im-confirm="unbind"]');
  await visible('[data-im-item] .ui-status-pill--attention');
  await visible('[data-im-toggle]:disabled');
  assert.equal(callbacks, undefined);
  assert.equal((await manager.listInstances(uid))[0].hasCredentials, false);
  await click('[data-im-delete]');
  await click('[data-im-confirm="delete"]');
  await gone('[data-im-item]');
  assert.equal((await manager.listInstances(uid)).length, 0);
  assert.equal(outbound.length, 4);
  console.log('IM desktop passed', [...new Set(calls)].join(', '));
  app.exit(0);
}).catch(async error => {
  console.error(error);
  if (win) console.error(await win.webContents.executeJavaScript("document.body.innerText.slice(-600)"));
  app.exit(1);
});
