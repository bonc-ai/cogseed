const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-assistant-delete-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'assistant-delete-fixture';
let window;

async function waitFor(label, check) {
  const deadline = Date.now() + 4000;
  do {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  throw new Error(`Expected ${label}`);
}

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
  globalThis.fetch = async () => { throw new Error('Network is disabled in the deletion fixture'); };
  load('features/users.ts').activateUser(uid);
  load('features/onboarding_state.ts').setOnboardingCompleted(true);
  const agents = load('features/agents.ts');
  const bots = load('features/personal_bot.ts');
  const recycle = load('features/recycle_bin.ts');
  const assistant = await agents.createPersonalAssistantForUser(uid, { name: '隔离助手', instructions: '隔离测试' });
  const other = await agents.createPersonalAssistantForUser(uid, { name: '另一个隔离助手', instructions: '隔离测试' });
  for (const row of [assistant, other]) await bots.addPersonalBotToShelf(uid, row.agent_id);
  await load('features/cogseed_backend/task-store.ts').createCogSeedTask(uid, {
    agentId: other.agent_id, requestId: 'req-delete-fixture-incomplete', conversationId: 'delete-fixture-conversation',
    task: 'Keep this assistant because its task is unfinished',
  });
  window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  load('ipc/index.ts').register();
  ipcMain.on('cogseed:bootI18n', event => {
    event.returnValue = { ok: true, lang: 'zh', tables: {
      zh: require('../../../src/renderer/locales/zh.json'), en: require('../../../src/renderer/locales/en.json'),
    } };
  });
  await window.loadFile(rendererEntry);
  const run = code => window.webContents.executeJavaScript(code, true);
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => {
    await waitFor(`visible ${selector}`, () => run(`Boolean(${query(selector)}?.getClientRects().length)`));
    await run(`${query(selector)}.focus(); ${query(selector)}.click()`);
  };
  const row = id => `[data-assistant-shell-id="${id}"]`;
  const remove = '[data-assistant-delete]';
  const cancel = '[data-assistant-delete-cancel]';
  const confirm = '[data-assistant-delete-confirm]';
  const ordered = await bots.listPersonalBotBots(uid);
  const current = id => `${query(row(id))}?.getAttribute('aria-current') === 'page'`;
  const timelineVisible = `Boolean(${query('[data-composer-input]')}?.getClientRects().length)`;
  await waitFor('startup to select the first assistant and open its workspace', () => run(`${current(ordered[0].agent_id)} && ${timelineVisible}`));
  const rememberedId = ordered[1].agent_id;
  await click(row(rememberedId));
  await waitFor('last assistant to be saved', () => run(`window.cogseed.invoke('personal_bot.list_bots', {}).then(result => result.last_assistant_id === ${JSON.stringify(rememberedId)})`));
  window.setContentSize(620, 760);
  await window.loadFile(rendererEntry);
  await waitFor('a narrow reopened window to restore the last assistant workspace', () => run(`${current(rememberedId)} && ${timelineVisible}`));
  // Exercise a quick cancel before the next paint. A late panel focus
  // must not steal focus back from the restored delete button.
  const rapidCancel = await run(`(async () => {
    const toggle = ${query('[data-thread-panel-toggle=tasks]')};
    toggle.focus();
    toggle.click();
    await Promise.resolve();
    const trigger = ${query(remove)};
    trigger.focus();
    trigger.click();
    await Promise.resolve();
    const cancel = ${query(cancel)};
    const cancelFocused = document.activeElement === cancel;
    cancel.click();
    await Promise.resolve();
    const restored = document.activeElement === trigger;
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { cancelFocused, restored, afterFrame: document.activeElement === trigger };
  })()`);
  assert.deepEqual(rapidCancel, { cancelFocused: true, restored: true, afterFrame: true });
  await waitFor('details to expand the narrow window', () => run('innerWidth > 620'));
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor('Escape to restore the narrow window and details toggle', () =>
    run(`innerWidth === 620 && document.activeElement === ${query('[data-thread-panel-toggle=tasks]')}`));
  window.setContentSize(1200, 800);
  await window.loadFile(rendererEntry);
  await waitFor('the reopened window to restore the last assistant', () => run(`${current(rememberedId)} && ${timelineVisible}`));

  await click(row(other.agent_id));
  assert.equal(await run(`${query('[data-thread-panel-toggle=tasks]')}.getAttribute('aria-expanded')`), 'false');
  await click('[data-thread-panel-toggle=tasks]');
  assert.ok(await run(`document.activeElement === ${query('#assistant-thread-panel-title')}`));
  assert.ok(await run(`${query(remove)}.classList.contains('ui-button--danger') && Boolean(${query(remove)}.closest('.thread-inspector-delete'))`));
  await click(remove);
  await click(confirm);
  await waitFor('unfinished work to block deletion', () => run(`${query('dialog[open] [role=alert]')}?.textContent.includes('未结束的任务')`));
  assert.ok(await agents.getAgentForUser(uid, other.agent_id));
  assert.equal((await recycle.listRecycleBatches(uid)).length, 0);
  await click(cancel);

  await click(row(assistant.agent_id));
  await click('[data-thread-panel-toggle=tasks]');
  await click(remove);
  await waitFor('cancel to receive initial focus', () => run(`document.activeElement === ${query(cancel)}`));
  await click(cancel);
  await waitFor('the delete trigger to recover focus', () => run(`document.activeElement === ${query(remove)}`));
  assert.ok(await agents.getAgentForUser(uid, assistant.agent_id), 'cancel leaves the original assistant');
  assert.equal((await recycle.listRecycleBatches(uid)).length, 0);

  await click(remove);
  await click(confirm);
  await waitFor('assistant to disappear and dialog to close', () => run(`!${query(row(assistant.agent_id))} && !${query(confirm)}`));
  assert.equal(await agents.getAgentForUser(uid, assistant.agent_id), null);
  assert.ok(await agents.getAgentForUser(uid, other.agent_id));
  await window.loadFile(rendererEntry);
  await waitFor('startup to fall back from a deleted assistant', () => run(`${current(other.agent_id)} && ${timelineVisible}`));
  const batches = await recycle.listRecycleBatches(uid);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].kind, 'agent');
  await click('#bot-account-menu-trigger');
  await click('.bot-account-panel:not([hidden]) [data-chip-action="settings"]');
  await click('[data-bot-settings-tab="data"]');
  const restoreLabel = require('../../../src/renderer/locales/zh.json')['settings.recycle.restore'];
  const buttonForText = (selector, text) => `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(button => button.textContent.trim() === ${JSON.stringify(text)})`;
  const restore = buttonForText('[data-bot-settings-panel="data"] button', restoreLabel);
  await waitFor('recycled assistant to be offered for restoration', () => run(`Boolean(${restore})`));
  await run(`${restore}.click()`);
  await click('dialog[open] .contacts-dialog-actions .primary-button');
  await waitFor('the archived assistant to be restored', async () => Boolean(await agents.getAgentForUser(uid, assistant.agent_id)));
  await waitFor('the sidebar to list the restored assistant', () => run(`Boolean(${query(row(assistant.agent_id))})`));
}).then(() => finish(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  finish(1);
});

function finish(code) {
  if (window && !window.isDestroyed()) window.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}
