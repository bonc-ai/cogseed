// Real BOT renderer, shared dialogs and production preload. Only IPC replies are synthetic.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openBotModule } = require('./bot-workbench-nav.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'service-owner-ui-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();
const root = path.resolve(__dirname, '../../..');
const tables = {
  en: require('../../../src/renderer/locales/en.json'),
  zh: require('../../../src/renderer/locales/zh.json'),
};
const node = { id: 'remote-one', label: 'Remote review', endpoint: 'https://peer.invalid', expected_identity: 'cogseed', enabled: true };
const capability = 'workspace.summary.read.v1';
const options = {
  contacts: [{ accountId: 'peer-account', name: 'Peer' }],
  agents: [{ agentId: 'receiver', name: 'Receiving BOT' }],
  pins: [
    { id: 'pin-one', accountId: 'peer-account', botId: 'caller', applicationId: 'cogseed', endpoint: node.endpoint },
    { id: 'wrong-node-pin', accountId: 'other-account', botId: 'other-caller', applicationId: 'cogseed', endpoint: 'https://other.invalid' },
    { id: 'wrong-app-pin', accountId: 'peer-account', botId: 'caller', applicationId: 'another-app', endpoint: node.endpoint },
  ],
  workspaces: [
    { spaceId: 'ws', name: 'Fixture', workspaceRoot: '/synthetic/selected' },
    { spaceId: 'ws2', name: 'Other', workspaceRoot: '/synthetic/changed' },
  ],
  capabilities: [capability],
};
const calls = [];
const received = action => calls.filter(call => call.action === action);
let signedIn = true;
let win;

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'en', tables }; });
ipcMain.handle('cogseed.invoke', (event, { channel, payload }) => {
  if (event.sender !== win.webContents) throw new Error('Unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [], hidden_agent_ids: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'agents.list') return { ok: true, agents: [] };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'en' };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'p3394.external.list') return { ok: true, entries: [], gateways: [], peers: [] };
  if (channel === 'p3394.remote.list') return { ok: true, nodes: [node] };
  if (channel === 'p3394.remote.test') {
    calls.push({ action: 'test', payload });
    return { ok: true, peer_agent_id: node.expected_identity };
  }
  if (channel === 'p3394.remote.service.options') {
    assert.deepEqual(payload, { nodeId: node.id });
    return signedIn ? { ok: true, options } : { ok: false, error: 'service_account_required' };
  }
  if (channel.startsWith('p3394.remote.service.')) {
    const action = channel.slice('p3394.remote.service.'.length);
    return new Promise(resolve => calls.push({ action, payload, resolve }));
  }
  return { ok: false, error: 'unsupported fixture request' };
});

async function verify() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
  win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  await win.loadFile(process.argv[2]);
  const run = code => win.webContents.executeJavaScript(code, true);
  const el = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const dialog = 'dialog[open][data-contacts-dialog]';
  const submit = '[data-service-submit]';
  const cancel = '[data-service-cancel]';
  const detail = '[data-remote-node-detail="remote-one"]';
  const waitFor = async (label, check) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`Expected ${label}. Calls: ${calls.map(call => call.action).join(', ')}`);
  };
  const visible = selector => waitFor(selector, () => run(`Boolean(${el(selector)}?.getClientRects().length)`));
  const click = async selector => {
    await visible(selector + ':enabled');
    await run(`${el(selector)}.click()`);
  };
  const close = async () => {
    await click(cancel);
    await waitFor('service dialog closed', () => run(`!${el(dialog)}`));
  };
  const open = async action => {
    await click(detail);
    await click(`[data-remote-service-action="${action}"]`);
  };
  const set = async (id, value) => {
    await visible('#' + id);
    await run(`(() => {
      const field = ${el('#' + id)};
      const select = field instanceof HTMLSelectElement;
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set;
      setter.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }));
    })()`);
  };
  const reviewed = text => waitFor(text, () => run(`${el(dialog)}?.innerText.includes(${JSON.stringify(text)})`));
  const previewText = text => waitFor(text, () => run(`${el('[data-service-preview]')}?.innerText.includes(${JSON.stringify(text)})`));
  const alert = text => waitFor('inline error ' + text, () => run(`${el(dialog + ' [role=alert]')}?.innerText.includes(${JSON.stringify(text)})`));
  const request = async action => {
    const count = received(action).length;
    await click(submit);
    await waitFor(action, () => received(action).length > count);
    assert.equal(received(action).length, count + 1);
    return received(action).at(-1);
  };
  const selectGrant = async () => {
    await open('grant');
    await visible('#service-workspace');
    assert.ok(await run(`Boolean(${el(dialog + ' form')})`));
    assert.equal(await run(`${el('#service-workspace')}.value`), '');
    assert.deepEqual(await run(`Array.from(${el('#service-pin')}.options).map(option => option.value).filter(Boolean)`), ['pin-one']);
    await set('service-pin', 'pin-one');
    await set('service-target', 'receiver');
    await set('service-workspace', '/synthetic/selected');
    await set('service-expiry', '2030-01-01T00:00:00.000Z');
  };
  const preview = (call, snapshot) => ({ ok: true, preview: {
    ...call.payload, workspaceRoot: call.payload.workspace, scopeDigest: 'digest-' + snapshot, snapshot,
    targetName: 'Receiving BOT', callerAccountId: 'peer-account', callerBotId: 'caller',
  } });
  const locale = lang => run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: ${JSON.stringify(lang)} } }))`);
  await visible('#bot-account-menu-trigger');
  await openBotModule(run, 'connections');
  await click('[data-bot-connections-tab="external"]');
  await visible(detail);
  await click('[data-external-remote-open]');
  await visible('[data-external-remote-endpoint]');
  assert.equal(await run(`Boolean(${el('[data-remote-service-action]')})`), false);
  await run(`${el(dialog)}.dispatchEvent(new Event('cancel', { cancelable: true }))`);
  await waitFor('unsaved connection dismissed', () => run(`!${el(dialog)}`));
  assert.equal(calls.length, 0, 'reading or opening a connection must never pair or authorize');

  await selectGrant();
  const first = await request('preview');
  assert.deepEqual(first.payload, {
    pinId: 'pin-one', targetBotId: 'receiver', capability, workspace: '/synthetic/selected', expiresAt: '2030-01-01T00:00:00.000Z',
  });
  await visible(submit + ':disabled');
  await run(`${el(submit)}.click()`);
  first.resolve(preview(first, 'preview-one'));
  for (const text of ['peer-account', 'caller', 'Receiving BOT', '/synthetic/selected', '2030-01-01', 'digest-preview-one']) {
    await previewText(text);
  }
  assert.equal(received('preview').length, 1, 'busy preview cannot be submitted twice');
  assert.equal(received('confirm').length, 0);
  await locale('zh');
  await reviewed(tables.zh['remote_service.workspace']);
  assert.equal(await run(`${el('#service-workspace')}.value`), '/synthetic/selected');
  await locale('en');
  await reviewed(tables.en['remote_service.workspace']);

  await set('service-workspace', '/synthetic/changed');
  const second = await request('preview');
  assert.equal(second.payload.workspace, '/synthetic/changed');
  assert.equal(received('confirm').length, 0, 'changed directory requires a fresh preview');
  second.resolve(preview(second, 'preview-two'));
  await previewText('/synthetic/changed');
  await previewText('digest-preview-two');
  const stale = await request('confirm');
  assert.deepEqual(stale.payload, { ...second.payload, expectedPreviewSnapshot: 'preview-two', confirmation: 'owner-confirmed' });
  stale.resolve({ ok: false, error: 'service_execution_preview_changed' });
  await alert(tables.en['remote_service.stale']);
  const third = await request('preview');
  third.resolve({ ok: false, error: 'service_account_required' });
  await alert('Hub');
  assert.equal(received('confirm').length, 1, 'stale confirmation cannot be reused');
  await close();

  await open('import');
  const receipt = { grant: { id: 'signed-one', scopeDigest: 'opaque-one' }, signature: 'fixture' };
  await set('service-receipt-pin', 'pin-one');
  await set('service-receipt-json', JSON.stringify(receipt));
  const imported = await request('importReceipt');
  assert.deepEqual(imported.payload, { pinId: 'pin-one', receipt });
  imported.resolve({ ok: true, grantId: receipt.grant.id, scopeDigest: receipt.grant.scopeDigest });
  await reviewed('signed-one');
  await reviewed('opaque-one');
  assert.equal(received('confirm').length, 1, 'import must not create a new local grant');
  await close();

  await open('pair');
  await set('service-account', 'peer-account');
  await set('service-peer-bot', 'caller');
  await set('service-application', 'cogseed');
  await set('service-public-key', 'public-key-fixture');
  const pairing = await request('pairPreview');
  assert.deepEqual(pairing.payload, {
    remoteNodeId: node.id, peerAccountId: 'peer-account', peerBotId: 'caller', applicationId: 'cogseed', publicKey: 'public-key-fixture',
  });
  pairing.resolve({ ok: true, preview: { ...pairing.payload, endpoint: node.endpoint, publicKeyFingerprint: 'verified-key-fingerprint', snapshot: 'pair-one' } });
  await previewText('verified-key-fingerprint');
  assert.equal(received('pairConfirm').length, 0);
  const paired = await request('pairConfirm');
  assert.deepEqual(paired.payload, { ...pairing.payload, expectedPreviewSnapshot: 'pair-one', confirmation: 'owner-confirmed' });
  paired.resolve({ ok: true, nodeId: node.id, pinId: 'pin-one' });
  await waitFor('pairing settled', () => run(`!${el(dialog)}`));
  assert.equal(received('confirm').length, 1, 'pairing must not authorize any service');

  signedIn = false;
  await open('grant');
  await alert('Hub');
  assert.equal(await run(`Boolean(${el('#service-target')})`), false, 'no invented options without account scope');
  await close();
  signedIn = true;

  await selectGrant();
  const late = await request('preview');
  await close();
  await selectGrant();
  late.resolve(preview(late, 'closed-dialog'));
  const retry = await request('preview');
  const mismatch = preview(retry, 'wrong-recipient');
  mismatch.preview.targetBotId = 'wrong-bot';
  retry.resolve(mismatch);
  await alert(tables.en['remote_service.stale']);
  assert.equal(received('confirm').length, 1, 'neither late nor mismatched previews authorize');
  await close();

  await selectGrant();
  await run(`${el('#service-workspace')}.add(new Option('Forged', '/synthetic/forged'))`);
  await set('service-workspace', '/synthetic/forged');
  const before = calls.length;
  await run(`${el(submit)}.click()`);
  await alert(tables.en['remote_service.workspace_error']);
  assert.equal(calls.length, before, 'an injected directory must not reach the owner service');
  await close();

  await selectGrant();
  const final = await request('preview');
  final.resolve(preview(final, 'accepted'));
  await previewText('/synthetic/selected');
  await previewText('digest-accepted');
  const confirmed = await request('confirm');
  assert.deepEqual(confirmed.payload, { ...final.payload, expectedPreviewSnapshot: 'accepted', confirmation: 'owner-confirmed' });
  const grant = { id: 'new-grant', scopeDigest: 'digest-accepted', targetBotId: final.payload.targetBotId, expiresAt: final.payload.expiresAt };
  const signedReceipt = { grant, signature: 'synthetic-signature' };
  confirmed.resolve({ ok: true, grant, receipt: signedReceipt });
  await reviewed('new-grant');
  await reviewed('digest-accepted');
  assert.deepEqual(await run(`JSON.parse(${el('#service-signed-receipt')}.value)`), signedReceipt);
  await close();
  await click('[data-remote-test="remote-one"]');
  await waitFor('connection probe', () => received('test').length === 1);
  assert.deepEqual(received('test')[0].payload, { id: node.id });
  await visible('[data-remote-test="remote-one"]:enabled');
  assert.equal(received('pairConfirm').length, 1);
  assert.equal(received('confirm').length, 2, 'probing a connection cannot grant access');

  await selectGrant();
  const oldAccount = await request('preview');
  win.webContents.send('hub-account:login-result', { result: 'success' });
  await waitFor('account switch clears service permissions', () => run(`!${el(dialog)} && !${el('[data-connections-page]')}`));
  oldAccount.resolve(preview(oldAccount, 'previous-account'));
  await openBotModule(run, 'connections');
  await click('[data-bot-connections-tab="external"]');
  await visible(detail);
  assert.equal(await run(`Boolean(${el(dialog)})`), false, 'previous account preview must not reopen');
  assert.equal(received('confirm').length, 2);
  process.stdout.write('Service owner UI passed\n');
}

app.whenReady().then(verify).catch(error => {
  process.stderr.write(String(error.stack || error) + '\n');
  process.exitCode = 1;
}).finally(() => {
  win?.destroy();
  fs.rmSync(profile, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
