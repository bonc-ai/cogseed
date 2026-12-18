const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-transcript-react-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang, require(`../../../src/renderer/locales/${lang}.json`)]));
const uid = 'react-transcript-fixture';
const text = '会议约定由周航补齐项目资料，刘青复核附件。';
const docId = 'meeting-transcript-fixture';
const items = [
  { entryRef: 'term-1', wrong: '周航', correct: '周杭', action: 'replace', riskLevel: 'high', count: 1, context: text, ignoredCount: 0 },
  { entryRef: 'term-2', wrong: '刘青', correct: '刘清', action: 'replace', riskLevel: 'high', count: 1, context: text, ignoredCount: 0 },
];
let window;

async function waitFor(label, predicate) {
  const deadline = Date.now() + 5000;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  } while (Date.now() < deadline);
  throw new Error(label);
}

async function seed(name, messageId) {
  const { agent_id: id } = await load('features/agents.ts').createPersonalAssistantForUser(uid, { name, instructions: 'Isolated fixture' });
  await load('features/personal_bot.ts').addPersonalBotToShelf(uid, id);
  const { conversation_id: cid } = await load('features/chats.ts').createConversation(uid, { agentId: id, personalBotAgentId: id });
  const file = load('util/project-layout.ts').conversationMessageFile(uid, cid);
  fs.writeFileSync(file, JSON.stringify({ id: messageId, ts: new Date().toISOString(), from: 'user', to: ['commander'], text }) + '\n');
  return { id, cid, messageId };
}

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_event, done) => done({ cancel: true }));
  globalThis.fetch = async () => { throw new Error('Network disabled for transcript fixture'); };
  load('features/users.ts').activateUser(uid);
  load('features/onboarding_state.ts').setOnboardingCompleted(true);
  const first = await seed('会议助手', 'meeting-source');
  const second = await seed('其他助手', 'unrelated-source');
  const glossary = load('features/transcript-confirmation.ts');

  window = new BrowserWindow({ show: false, width: 1160, height: 780, webPreferences: {
    preload: path.join(root, 'src/main/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false,
  } });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  const calls = [];
  const deleteReplies = [];
  const visible = [];
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, channel !== 'cogseed.invoke' ? listener : (event, request) => {
    if (request.channel === 'transcript_glossary.visible') visible.push(request.payload.confirm_id);
    if (request.channel === 'transcript_glossary.confirm') calls.push(request.payload);
    if (request.channel === 'delete_file.respond') deleteReplies.push(request.payload);
    return listener(event, request);
  });
  try { load('ipc/index.ts').register(); } finally { ipcMain.handle = handle; }
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  await window.loadFile(rendererEntry);
  const run = js => window.webContents.executeJavaScript(js, true);
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const exists = selector => run(`Boolean(${node(selector)})`);
  const click = selector => run(`${node(selector)}.click()`);
  const select = async entry => {
    const assistant = `[data-assistant-shell-id="${entry.id}"]`;
    await waitFor('assistant directory ready', () => exists(assistant));
    await click(assistant);
    await waitFor('original conversation loaded', () => exists(`[data-thread-message-id="${entry.messageId}"]`));
  };
  const panel = `[data-transcript-glossary-card="${first.cid}"]`;
  const check = ref => `${panel} input[data-glossary-ref="${ref}"]`;
  const create = () => glossary.createGlossaryConfirmation({ userId: uid, cid: first.cid, text, docId, items });

  await select(second);
  const hidden = await create();
  const apply = `${panel} [data-transcript-glossary-apply]`;
  const none = `${panel} [data-transcript-glossary-none]`;
  assert.equal(hidden.visible, false);
  assert.equal(await exists(panel), false);

  await select(first);
  await waitFor('waiting confirmation restored in its original conversation', () => exists(check('term-1')));
  await window.loadFile(rendererEntry);
  await select(first);
  await waitFor('pending token survives reopening the renderer', () => exists(check('term-1')));
  assert.equal(await run(`document.querySelectorAll(${JSON.stringify(panel)}).length`), 1);
  for (const width of [1280, 800]) {
    window.setContentSize(width, 800);
    await waitFor('correction width', () => run(`innerWidth === ${width}`));
    assert.equal(await run(`${node(panel)}.scrollWidth <= ${node(panel)}.clientWidth + 1`), true);
    assert.equal(await run(`${node(panel)}.innerText.includes('周航 → 周杭') &&
      ${node(panel)}.querySelector('h3').innerText.includes('2') && ${node(panel)}.innerText.includes('需确认')`), true);
    assert.equal(await run(`${node(apply)}.disabled && !${node(none)}.disabled &&
      [...${node(panel)}.querySelectorAll('input')].every(box => !box.checked)`), true);
    await click(apply);
    await click(check('term-1'));
    assert.equal(await run(`${node(apply)}.disabled`), false);
    await click(check('term-1'));
    assert.equal(await run(`${node(apply)}.disabled`), true);
    assert.equal(await run(`${node(none)}.focus(); document.activeElement === ${node(none)}`), true);
  }
  assert.deepEqual(calls, []);
  await click(check('term-1'));
  assert.equal(await run(`${node(check('term-1'))}.checked && !${node(check('term-2'))}.checked`), true);
  await run(`(() => { const action = ${node(apply)}; action.click(); action.click(); })()`);
  await waitFor('successful choice receipt', () => exists(`${panel} [role="status"]`));
  assert.deepEqual(glossary.consumeGlossaryConfirmation(hidden.token, text, { userId: uid, cid: first.cid, docId }),
    { outcome: 'accepted', acceptedIds: ['term-1'], decidedIds: ['term-1', 'term-2'] });

  assert.deepEqual(calls, [{ confirm_id: hidden.token, accepted: ['term-1'], accept_all: false }]);
  const live = await create();
  assert.equal(live.visible, true, 'the visible React card acknowledges the original token');
  window.setContentSize(550, 760);
  await waitFor('new card stays visible at narrow width', () => run(`innerWidth === 550
    && [...document.querySelectorAll('[data-transcript-glossary-card]')].every(card => card.getBoundingClientRect().right <= innerWidth)`));
  await click(`${panel} [data-transcript-glossary-none]`);
  await waitFor('empty selection consumed by original owner', () =>
    glossary.listPendingGlossaryConfirmations(uid, first.cid).length === 0);
  assert.deepEqual(glossary.consumeGlossaryConfirmation(live.token, text, { userId: uid, cid: first.cid, docId }),
    { outcome: 'accepted', acceptedIds: [], decidedIds: ['term-1', 'term-2'] });
  assert.deepEqual(calls[1], { confirm_id: live.token, accepted: [], accept_all: false });
  await waitFor('none receipt', () => run(`[...document.querySelectorAll('${panel} [role=status]')].filter(row => row.textContent.trim()).length === 2`));
  window.setContentSize(1160, 780);
  const extra = [
    { ...items[0], entryRef: 'low', riskLevel: 'low', ignoredCount: 2 },
    { ...items[1], entryRef: 'medium', wrong: '<img src=x>', fromModel: true, riskLevel: 'medium' },
    { ...items[0], entryRef: 'remove', action: 'delete' },
  ];
  const batch = await glossary.createGlossaryConfirmation({ userId: uid, cid: first.cid, text, docId, items: extra });
  assert.ok(batch.visible);
  assert.equal(await exists(`${panel} img`), false);
  assert.equal(await run(`${node(check('medium'))}.parentElement.innerText.includes('<img src=x>')`), true);
  assert.equal(await run(`${node(check('remove'))}.parentElement.innerText.includes('删除')`), true);
  for (const ref of ['remove', 'medium', 'low']) {
    assert.equal(await run(`${node(check(ref))}.checked`), false);
    await click(check(ref));
  }
  await click(apply);
  await waitFor('all references decided', () => calls.length === 3 && glossary.listPendingGlossaryConfirmations(uid, first.cid).length === 0);
  assert.deepEqual(calls[2], { confirm_id: batch.token, accepted: ['low', 'medium', 'remove'], accept_all: true });
  assert.deepEqual(glossary.consumeGlossaryConfirmation(batch.token, text, { userId: uid, cid: first.cid, docId }).acceptedIds,
    ['low', 'medium', 'remove']);
  const reply = await glossary.createGlossaryConfirmation({ userId: uid, cid: first.cid, text, docId, items, agentId: first.id, taskId: 'synthetic-reply' });
  assert.ok(reply.visible);
  const push = event => window.webContents.send('transcript_glossary.confirmation_required', event);
  push({ cid: first.cid, confirm_id: reply.token, items });
  push({ cid: first.cid, confirm_id: 'unknown', status: 'resolved', accepted: [] });
  assert.equal(glossary.resolveGlossaryTextReply(uid, { cid: first.cid, agentId: first.id,
    taskId: 'synthetic-reply', text: '周航 不改，其他都改' }), true);
  await waitFor('text reply locks original card', () => run(`${node(check('term-1'))}?.disabled && ${node(check('term-2'))}?.disabled`));
  assert.equal(await run(`!${node(check('term-1'))}.checked && ${node(check('term-2'))}.checked && ${node(apply)}.disabled && ${node(none)}.disabled`), true);
  assert.equal(await run(`document.querySelectorAll('${panel} [data-glossary-ref]').length`), 2);
  assert.ok(await run(`${node(check('term-2'))}.closest('section').querySelector('[role=status]').textContent.includes('1')`));
  assert.equal(calls.length, 3, 'text acknowledgement never sends another decision');
  const paired = await Promise.all(['one','two'].map(part => glossary.createGlossaryConfirmation({
    userId: uid, cid: first.cid, text, docId: docId + part, turnId: 'same-turn',
    items: [{ ...items[0], entryRef: 'shared-ref', wrong: part }],
  })));
  assert.ok(paired.every(card => card.visible));
  const pair = `${node(check('shared-ref'))}.closest('section')`;
  assert.equal(await run(`${pair}.querySelectorAll('[data-glossary-ref]').length`), 2);
  await click(check('shared-ref'));
  assert.deepEqual(await run(`[...${pair}.querySelectorAll('input')].map(box => box.checked)`), [true, false]);
  await run(`${pair}.querySelector('[data-transcript-glossary-apply]').click()`);
  await waitFor('same turn submitted with distinct tokens', () => calls.length === 5);
  assert.deepEqual(calls.slice(-2), [
    { confirm_id: paired[0].token, accepted: ['shared-ref'], accept_all: true },
    { confirm_id: paired[1].token, accepted: [], accept_all: false },
  ]);
  await waitFor('completed paired decision', () => exists(check('shared-ref')).then(found => !found));
  await run(`document.body.style.visibility = 'hidden'`);
  const invisible = await create();
  assert.equal(invisible.visible, false);
  assert.equal(visible.includes(invisible.token), false, 'hidden panel never acknowledges a visible decision');
  assert.equal(calls.length, 5);
  await run(`document.body.style.visibility = ''`);
  await select(second);
  assert.equal(await exists(panel), false);
  await verifyFileApprovals();

  async function verifyFileApprovals() {
    // The same production timeline hosts inline file requests. No model or
    // actual user files participate in this fixture.
    const deletion = load('model/core-agent/delete-file-confirm.ts');
    const owner = { userId: uid, cid: first.cid, agentId: first.id };
    const request = (name, turn_id) => deletion.requestConfirmation(name, { ...owner, turn_id });
    const del = '[data-delete-request]';
    const allow = '[data-delete-act="ok"]';
    const refuse = '[data-delete-act="cancel"]';
    const history = () => fs.readFileSync(load('util/project-layout.ts').conversationMessageFile(uid, first.cid), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === 'user');
    const invisible = request('hidden.txt', 'offscreen');
    assert.equal(await deletion.waitForConfirmationVisible(invisible, 180), false);
    assert.equal(await exists(del), false);
    deletion.cancelConfirmation(invisible);
    await select(first);
    const names = ['a<unsafe>.txt', 'b.txt'];
    const ask = async (turn, paths) => {
      const ids = paths.map(name => request(name, turn));
      assert.deepEqual(await Promise.all(ids.map(id => deletion.waitForConfirmationVisible(id))), paths.map(() => true));
      await waitFor('delete card controls', () => exists(allow + ':enabled'));
      return ids;
    };
    const declined = await ask('reject', names);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('[data-delete-request] code'), el => el.textContent)"), names);
    assert.equal(await exists('unsafe'), false);
    assert.equal(await run(node(del + ' h3') + '.textContent'), '确认删除 2 个文件');
    await click(refuse);
    await waitFor('declined batch receipt', () => exists('[data-delete-receipt="cancelled"]'));
    assert.equal(await run(node('[data-delete-receipt="cancelled"]') + '.innerText'), '已取消 2 个文件');
    declined.forEach((id, index) => assert.equal(deletion.consumeGrantedConfirmation(id, names[index], owner).outcome, 'denied'));
    assert.equal(history().length, 1);
    const [gated] = await ask('needs-approval', ['gated.txt']);
    await click(allow);
    await waitFor('wake receipt does not claim a dispatch', () =>
      run(node('[data-delete-receipt="confirmed"]') + "?.innerText.includes('等待用户批准唤醒')"));
    assert.deepEqual(history()[1].to, ['user']);
    assert.equal(history()[1].wake_requests[0].agent_id, first.id);
    assert.equal(deletion.consumeGrantedConfirmation(gated, 'gated.txt', owner).outcome, 'granted');
    await load('features/cogseed_backend/task-store.ts').createCogSeedTask(uid, {
      requestId: 'req-file-deletion', task: '删除指定附件', agentId: first.id,
      conversationId: first.cid, executionKind: 'group-chat', groupChatRunId: 'approval-source', groupChatActorKind: 'agent',
    });
    const tokens = await ask('one', names);
    const [later] = await ask('two', ['other.txt']);
    await window.loadFile(rendererEntry);
    await select(first);
    await waitFor('independent batches restored', () => run("document.querySelectorAll('[data-delete-act=ok]:enabled').length === 2"));
    assert.deepEqual(await run("Array.from(document.querySelectorAll('[data-delete-request]'), card => Array.from(card.querySelectorAll('code'), el => el.textContent))"), [names, ['other.txt']]);
    load('features/group_chat/bus.ts')._setActorTurnPreBodyHookForTest(async () => { throw new Error('Stop before model'); });
    await run('(() => { const btn = ' + node(allow) + '; btn.click(); btn.click(); })()');
    await waitFor('approved batch receipt', () => exists('[data-delete-receipt="confirmed"]'));
    assert.equal(await run(node('[data-delete-receipt="confirmed"]') + '.innerText'), '已确认删除 2 个文件');
    await waitFor('one continuation in the original conversation', () => history().length === 3);
    assert.equal(history()[2].text, load('i18n.ts').t('delete.confirm_continue'));
    assert.deepEqual(history()[2].to, [first.id]);
    assert.deepEqual(deleteReplies, [{ confirm_ids: declined, granted: false },
      { confirm_ids: [gated], granted: true }, { confirm_ids: tokens, granted: true }]);
    tokens.forEach((id, index) => assert.equal(deletion.consumeGrantedConfirmation(id, names[index], owner).outcome, 'granted'));
    assert.equal(deletion.consumeGrantedConfirmation(later, 'other.txt', owner).outcome, 'pending');
    await select(second);
    assert.equal(await exists(del), false);
    assert.equal(history().length, 3);
  }
}).then(() => finish(0), error => {
  console.error(error.stack || error);
  finish(1);
});

function finish(code) {
  if (window && !window.isDestroyed()) window.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
  app.exit(code);
}
