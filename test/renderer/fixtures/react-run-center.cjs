const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openBotModule } = require('./bot-workbench-nav.cjs');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-run-center-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const uid = 'run-center-fixture';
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
  globalThis.fetch = async () => { throw new Error('Network is disabled in the Run Center fixture'); };
  const indexed = [];
  const indexModule = require.resolve(path.join(root, 'src/main/features/kb_indexer.ts'));
  const index = load('features/kb_indexer.ts');
  require.cache[indexModule].exports = { ...index, enqueue: (_account, file) => indexed.push(file) };
  load('features/users.ts').activateUser(uid);
  load('features/onboarding_state.ts').setOnboardingCompleted(true);
  const { agent_id: agentId } = await load('features/agents.ts').createPersonalAssistantForUser(uid, {
    name: '运行验收助手', instructions: '隔离测试',
  });
  await load('features/personal_bot.ts').addPersonalBotToShelf(uid, agentId);
  const { conversation_id: cid } = await load('features/chats.ts').createConversation(uid, { agentId });
  const store = load('features/cogseed_backend/task-store.ts');
  const lifecycle = load('features/cogseed_backend/lifecycle.ts');
  const createTask = async (key, input = {}, terminal) => {
    const { task } = await store.createCogSeedTask(uid, { requestId: `req-fixture-${key}`, task: key, ...input });
    if (terminal) {
      for (const status of ['queued', 'running', terminal]) await lifecycle.transitionCogSeedTask(uid, task.taskId, status);
    }
    return task.taskId;
  };

  const runRecord = await load('features/group_chat/run_store.ts').createRun({
    uid, cid, submittedText: 'Synthetic assistant run', memberAgentIds: [agentId], mentionAgentIds: [agentId],
  });
  assert.ok(runRecord);
  const conversationRun = await createTask('synthetic-assistant-run', {
    agentId, conversationId: cid, executionKind: 'group-chat', groupChatRunId: runRecord.run_id,
  });
  const wake = load('features/p3394/wake-service.ts');
  const approvals = [];
  const dispatcher = load('features/cogseed_backend/p3394-wake-dispatcher.ts').cogseedWakeDispatcher;
  const originalDispatch = dispatcher.dispatch;
  dispatcher.dispatch = async (userId, request) => {
    approvals.push({ userId, cid: request.conversation_id, id: request.id });
  };
  const other = (await load('features/chats.ts').createConversation(uid, { agentId })).conversation_id;
  const ask = async (conversationId, objective) => {
    const result = await wake.evaluateWake(uid, {
      conversationId, agentId, agentName: '运行验收助手', source: 'ui_select', sourceActorId: 'user',
      taskId: conversationRun, objective, dispatchPayload: { text: 'PRIVATE_DISPATCH_ONLY' },
    });
    assert.equal(result.approved, false);
    return result.request.id;
  };
  const active = await ask(cid, '核对合成报销 <img src=x>');
  const another = await ask(other, '核对另一条合成记录');
  const planned = await createTask('saved-task', { initialStatus: 'planned' });
  const failed = await createTask('failed-task', {}, 'failed');
  const cancelled = await createTask('cancelled-task', {}, 'cancelled');
  const reviewRun = await load('features/group_chat/run_store.ts').createRun({
    uid, cid: other, submittedText: 'Review an expense', memberAgentIds: [agentId], mentionAgentIds: [agentId],
  });
  const pendingReview = await createTask('expense-review', {
    agentId, conversationId: other, executionKind: 'group-chat', groupChatRunId: reviewRun.run_id,
  }, 'completed');
  const child = await createTask('expense-check', {
    agentId, conversationId: other, executionKind: 'group-chat', groupChatRunId: reviewRun.run_id,
    parentTaskId: pendingReview, groupChatTurnId: 'turn-expense', groupChatActorKind: 'agent',
  }, 'failed');
  const { recordGroupChatReview } = load('features/cogseed_backend/group-chat-task-bridge.ts');
  await assert.rejects(recordGroupChatReview(uid, other, reviewRun.run_id, child, 'missing_evidence'), /scope changed/);
  await assert.rejects(recordGroupChatReview(uid, cid, reviewRun.run_id, pendingReview), /scope changed/);
  assert.equal((await store.readCogSeedTask(uid, pendingReview)).reviewStatus, undefined);
  await recordGroupChatReview(uid, other, reviewRun.run_id, pendingReview, 'incomplete_output');
  // A completed task keeps its review state and original CSV even when the
  // Library cannot create the destination. No model or live index is needed.
  const snapshots = load('features/cogseed_backend/published-output-snapshots.ts');
  const expense = path.join(profile, 'expense.csv');
  fs.writeFileSync(expense, '568.00');
  const version = await snapshots.snapshotPublishedOutput(uid, other, expense, [profile]);
  const report = snapshots.publishedOutputSnapshotPath(uid, other, version, 'expense.csv');
  const messages = [
    { id: 'submitted', from: 'user', run_id: reviewRun.run_id },
    { id: 'done', from: agentId, run_id: reviewRun.run_id, produced: [report],
      source_scope: { version: 1, assistant_id: agentId, workspace_id: null } },
  ];
  fs.writeFileSync(load('util/project-layout.ts').conversationMessageFile(uid, other),
    messages.map(row => JSON.stringify(row)).join('\n') + '\n');
  const library = load('paths.ts').userContextsDir(uid);
  fs.mkdirSync(library, { recursive: true });
  const blocker = path.join(library, 'from-tasks');
  fs.writeFileSync(blocker, 'busy', { flag: 'wx' });
  const receipt = await load('features/kb_task_auto_archive.ts').archiveTaskConversationArtifacts({
    userId: uid, taskId: pendingReview, conversationId: other, runId: reviewRun.run_id, status: 'completed',
    anchorMessageId: 'submitted', finishedMessageId: 'done',
  });
  assert.equal(receipt.failed.length, 1);
  fs.unlinkSync(blocker);

  const history = [];
  for (let index = 0; index < 7; index++) {
    const id = await createTask(`completed-run-${index}`, {}, 'completed');
    const updatedAt = new Date(Date.UTC(2026, 10, 12 + index)).toISOString();
    await store.updateCogSeedTask(uid, id, task => ({ ...task, updatedAt }));
    history.push(id);
  }
  const archived = await createTask('archived-task', {}, 'completed');
  await lifecycle.archiveCogSeedTask(uid, archived);

  const { cogseedIpcService } = load('features/cogseed_backend/ipc-service.ts');
  const nativeBoard = await cogseedIpcService.board(uid);
  assert.equal(nativeBoard.tasks.find(task => task.taskId === pendingReview)?.column, 'attention');
  const projectedRun = nativeBoard.tasks.find(task => task.taskId === conversationRun);
  assert.equal(projectedRun.titleKey, 'run_center.task_kind_agent_conversation');
  assert.equal(projectedRun.title, 'Agent conversation');

  window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  load('ipc/index.ts').register();
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  await window.loadFile(rendererEntry);
  const run = code => window.webContents.executeJavaScript(code, true);
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const task = id => query(`[data-run-center-task-id="${id}"]`);
  const title = JSON.stringify(tables.zh[projectedRun.titleKey]);
  const detail = query('[data-run-center-detail]');
  const selectWidth = async width => {
    window.setContentSize(width, 760);
    await waitFor(`window width ${width}`, () => run(`innerWidth === ${width}`));
  };
  const search = async value => run(`(() => {
    const input = document.querySelector('#run-center-panel-tasks input[type="search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await waitFor('BOT account menu', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
  await openBotModule(run, 'run-center');
  await waitFor('task overview with real Runtime state', () => run(`Boolean(${task(conversationRun)} && ${query('[data-run-center-runtime]')})`));
  const wakeRow = id => query(`[data-wake-row="${id}"]`);
  const decide = (id, decision) => run(`${wakeRow(id)}.querySelector('[data-wake-action="${decision}"]').click()`);
  const confirmWake = query('[data-wake-confirm]');
  const cancelWake = query('[data-wake-cancel]');
  await waitFor('both pending wake requests', () => run(`Boolean(${wakeRow(active)} && ${wakeRow(another)})`));
  assert.equal(await run(`document.querySelectorAll('[data-wake-task]').length`), 1);
  assert.ok(await run(`${wakeRow(active)}.textContent.includes('<img src=x>') && !${wakeRow(active)}.querySelector('img')
    && !document.body.textContent.includes('PRIVATE_DISPATCH_ONLY') && !${wakeRow(another)}.querySelector('[data-wake-task]')`));
  await selectWidth(520);
  assert.ok(await run(`${wakeRow(active)}.scrollWidth <= ${wakeRow(active)}.clientWidth + 1`));
  await run(`${wakeRow(active)}.querySelector('[data-wake-task]').click()`);
  await waitFor('opens the bound run only', () => run(`${task(conversationRun)}.getAttribute('aria-current') === 'true'
    && Boolean(${detail}.querySelector('.run-center-back'))`));
  await run(`${detail}.querySelector('.run-center-back').click()`);
  await selectWidth(1200);
  await decide(another, 'reject');
  await waitFor('cancel focused before refusal', () => run(`Boolean(${cancelWake} && document.activeElement === ${cancelWake})`));
  await run(`${cancelWake}.click()`);
  assert.equal((await wake.getWakeRequest(uid, another)).status, 'pending');
  await decide(another, 'approve');
  await waitFor('approval opens', () => run(`Boolean(${confirmWake})`));
  await wake.rejectWakeRequest(uid, another, 'other_window');
  await run(`${confirmWake}.click()`);
  await waitFor('external refusal wins', () => run(`!${wakeRow(another)} && Boolean(${wakeRow(active)})`));
  assert.deepEqual(approvals, []);
  const next = await ask(other, '仅拒绝这次请求');
  await run("document.dispatchEvent(new Event('visibilitychange'))");
  await waitFor('refresh after another window update', () => run(`Boolean(${wakeRow(next)})`));
  await decide(next, 'reject');
  await waitFor('second refusal opens', () => run(`Boolean(${confirmWake})`));
  await run(`${confirmWake}.click()`);
  await waitFor('refused request gone', () => run(`!${wakeRow(next)} && Boolean(${wakeRow(active)})`));
  assert.equal((await wake.getWakeRequest(uid, next)).status, 'rejected');
  assert.equal((await wake.getWakeRequest(uid, active)).status, 'pending');
  await decide(active, 'approve');
  await waitFor('active approval opens', () => run(`Boolean(${confirmWake})`));
  await run(`const button = ${confirmWake}; button.click(); button.click()`);
  await waitFor('confirmed wake removed', () => run(`!${wakeRow(active)} && !${confirmWake}`));
  assert.deepEqual(approvals, [{ userId: uid, cid, id: active }]);
  assert.equal((await wake.getWakeRequest(uid, active)).status, 'executed');
  dispatcher.dispatch = originalDispatch;
  await waitFor('translated task title and registered assistant name', () => run(
    `${task(conversationRun)}.querySelector('.run-center-task-title').textContent === ${title}
      && ${task(conversationRun)}.textContent.includes('运行验收助手')`));
  assert.equal(await run(`${task(conversationRun)}.textContent.includes(${JSON.stringify(tables.zh['run_center.source_agent-conversation'])})
    && ${task(conversationRun)}.querySelector('time[datetime]').dateTime === ${JSON.stringify(projectedRun.updatedAt)}`), true);
  assert.equal(await run(`${task(planned)}.querySelector('.run-center-task-action').textContent`), tables.zh['run_center.start_planned']);
  assert.equal(await run(`${task(pendingReview)}.textContent.includes('待复核')
    && !${task(pendingReview)}.textContent.includes('已完成')
    && Boolean(${task(pendingReview)}.closest('[data-run-center-column="attention"]'))`), true);
  assert.equal(await run(`Boolean(${task(failed)}.closest('[data-run-center-column="attention"]'))`), true);
  assert.equal(await run(`document.querySelectorAll('[data-run-center-column="completed"] [data-run-center-task-id]').length`), 6);
  assert.equal(await run(`Boolean(${task(history[0])})`), false, 'oldest completion is hidden');
  assert.equal(await run(`Boolean(${task(cancelled)})`), false, 'cancelled task is hidden');
  assert.equal(await run(`Boolean(${task(archived)})`), false, 'archived task is hidden');

  const acknowledge = query('[data-run-center-task-action="acknowledge-review"]');
  const reloadReview = query('[data-review-reload]');
  await run(`${task(pendingReview)}.click()`);
  await waitFor('host reason and read action', () => run(`Boolean(${acknowledge} && ${query('[data-review-reason="incomplete_output"]')})`));
  assert.equal(await run(`${query('[data-review-reason]')}.textContent`), tables.zh['rendererNext.review.reason.incomplete_output']);
  const currentAttempt = query('.run-center-line button[aria-current="true"]');
  assert.ok(await run(`${currentAttempt}?.parentElement.textContent.includes('待复核')`));
  await recordGroupChatReview(uid, other, reviewRun.run_id, pendingReview, 'missing_evidence');
  await run(`${acknowledge}.click()`);
  await waitFor('stale detail requires an explicit reload', () => run(`Boolean(${query('[data-review-conflict]')} && ${reloadReview} && !${acknowledge})`));
  assert.equal((await store.readCogSeedTask(uid, pendingReview)).reviewStatus, 'waiting_confirmation');
  await selectWidth(520);
  await run(`${reloadReview}.click()`);
  await waitFor('fresh reasons on narrow detail', () => run(`Boolean(${acknowledge} && ${query('[data-review-reason="missing_evidence"]')})`));
  assert.ok(await run(`${detail}.scrollWidth <= ${detail}.clientWidth + 1`));
  await run(`(() => { const button = ${acknowledge}; button.focus(); button.click(); button.click(); })()`);
  await waitFor('one read receipt without a success claim', () => run(`Boolean(${query('[data-review-acknowledged]')}
    && !${acknowledge} && !${detail}.textContent.includes('已完成') && ${task(pendingReview)}?.closest('[data-run-center-column="completed"]'))`));
  assert.ok(await run(`${currentAttempt}?.parentElement.textContent.includes('已阅')`));
  assert.equal((await store.readCogSeedTask(uid, child)).status, 'failed');
  const confirmed = await store.readCogSeedTask(uid, pendingReview);
  assert.equal(confirmed.reviewVersion, 3);
  assert.equal(confirmed.reviewStatus, 'acknowledged');
  assert.equal(confirmed.archivedAt, undefined);
  const retryArchive = query('[data-run-center-task-action="retry-archive"]');
  await waitFor('archive receipt remains independent of review', () => run(`Boolean(${query('[data-task-archive="failed"]')} && ${retryArchive})`));
  assert.ok(await run(`${detail}.scrollWidth <= ${detail}.clientWidth + 1`));
  await run(`(() => { const button = ${retryArchive}; button.focus(); button.click(); button.click(); })()`);
  await waitFor('only the archive has been recovered', () => run(`Boolean(${query('[data-task-archive="archived"]')}
    && !${retryArchive} && ${query('[data-review-acknowledged]')})`));
  assert.equal(indexed.length, 1);
  assert.equal(fs.readFileSync(path.join(library, indexed[0]), 'utf8'), '568.00');
  assert.equal((await store.readCogSeedTask(uid, pendingReview)).reviewVersion, 3);
  await run(`${detail}.querySelector('.run-center-back').click()`);
  await selectWidth(1200);

  await search(tables.zh[projectedRun.titleKey]);
  await waitFor('Chinese search matches visible translated titles', () => run(`Boolean(${task(conversationRun)} && !${task(planned)})`));
  await selectWidth(520);
  assert.equal(await run(`(() => {
    const columns = document.querySelector('.run-center-columns');
    const toolbar = document.querySelector('.run-center-toolbar');
    return getComputedStyle(columns).gridTemplateColumns.split(' ').length === 1
      && columns.scrollWidth <= columns.clientWidth && toolbar.scrollWidth <= toolbar.clientWidth;
  })()`), true);
  await run(`${task(conversationRun)}.focus(); ${task(conversationRun)}.click()`);
  await waitFor('same translated title in detail', () => run(`${detail}?.querySelector('h3')?.textContent === ${title}`));
  assert.equal(await run(`${detail}.textContent.includes(${JSON.stringify(conversationRun)})`), true);
  const back = query('#run-center-panel-tasks .run-center-back');
  await waitFor('narrow detail focuses Back', () => run(`document.activeElement === ${back}`));
  await run(`${back}.click()`);
  await waitFor('Back restores focus to the same task', () => run(`document.activeElement === ${task(conversationRun)}`));
  await search(history[0]);
  await waitFor('search can find older terminal runs', () => run(`Boolean(${task(history[0])})`));
  await search('');

  await run(`${query('[data-run-center-mode="queue"]')}.click()`);
  await waitFor('full queue includes older and cancelled runs', () => run(`Boolean(${task(history[0])} && ${task(cancelled)})`));
  assert.equal(await run(`Boolean(${task(archived)})`), false);
  await run(`${query('[data-run-center-archive-scope]')}.click()`);
  await waitFor('archive toggle includes archived run', () => run(`Boolean(${task(archived)})`));
}).then(() => finish(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  finish(1);
});

function finish(code) {
  if (window && !window.isDestroyed()) window.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}
