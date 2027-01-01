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
const tables = Object.fromEntries(['zh', 'en', 'ja', 'pt'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const uid = 'run-center-fixture';
let window;

async function waitFor(label, check) {
  const deadline = Date.now() + 5000;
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
  const eventStore = load('features/cogseed_backend/event-store.ts');
  const createTask = async (key, input = {}, terminal, taskText) => {
    const { task } = await store.createCogSeedTask(uid, {
      requestId: `req-fixture-${key}`,
      task: taskText || key,
      ...input,
    });
    if (terminal) {
      for (const status of ['queued', 'running', terminal]) await lifecycle.transitionCogSeedTask(uid, task.taskId, status);
    }
    return task.taskId;
  };

  // Live running task with real execution events for Live Run Card + Timeline verification
  const { task: liveTaskRecord } = await store.createCogSeedTask(uid, {
    requestId: 'req-fixture-live-run',
    task: '深度调研 2026 桌面 AI Agent 编排交互趋势并输出方案',
    agentId,
    conversationId: cid,
  });
  await lifecycle.transitionCogSeedTask(uid, liveTaskRecord.taskId, 'queued');
  await lifecycle.transitionCogSeedTask(uid, liveTaskRecord.taskId, 'running');
  await store.updateCogSeedTask(uid, liveTaskRecord.taskId, task => ({
    ...task,
    executionStartedAt: new Date(Date.now() - 48_000).toISOString(),
  }));
  await eventStore.appendCogSeedTaskEvent(uid, liveTaskRecord.taskId, liveTaskRecord.sessionId, 'tool.finished', {
    toolName: 'read_workspace', isError: false,
  });
  await eventStore.appendCogSeedTaskEvent(uid, liveTaskRecord.taskId, liveTaskRecord.sessionId, 'tool.started', {
    toolName: 'web_search',
  });
  const liveRun = liveTaskRecord.taskId;

  const runRecord = await load('features/group_chat/run_store.ts').createRun({
    uid, cid, submittedText: '整理本周团队周报并提取关键风险', memberAgentIds: [agentId], mentionAgentIds: [agentId],
  });
  assert.ok(runRecord);
  const conversationRun = await createTask('synthetic-assistant-run', {
    agentId, conversationId: cid, executionKind: 'group-chat', groupChatRunId: runRecord.run_id,
  }, undefined, 'Conversation task');

  const wake = load('features/p3394/wake-service.ts');
  const approvals = [];
  const dispatcher = load('features/cogseed_backend/p3394-wake-dispatcher.ts').cogseedWakeDispatcher;
  const originalDispatch = dispatcher.dispatch;
  dispatcher.dispatch = async (userId, request) => {
    approvals.push({ userId, cid: request.conversation_id, id: request.id });
  };
  const other = (await load('features/chats.ts').createConversation(uid, { agentId, personalBotAgentId: agentId })).conversation_id;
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

  const planned = await createTask('saved-task', { initialStatus: 'planned' }, undefined, '整理下周产品发版检查清单');
  const failed = await createTask('failed-task', {}, 'failed', '同步外部知识库索引并校验权限');
  const staleWaiting = await createTask('stale-waiting', {}, 'waiting_user', '确认 Q4 费用报销明细与发票附件');
  const cancelled = await createTask('cancelled-task', {}, 'cancelled', '已取消的历史数据导出');

  const reviewRun = await load('features/group_chat/run_store.ts').createRun({
    uid, cid: other, submittedText: '核对 12 月报销单并归档到资料库', memberAgentIds: [agentId], mentionAgentIds: [agentId],
  });
  const pendingReview = await createTask('expense-review', {
    agentId, conversationId: other, executionKind: 'group-chat', groupChatRunId: reviewRun.run_id,
  }, 'completed', '核对 12 月报销单并归档到资料库');
  const child = await createTask('expense-check', {
    agentId, conversationId: other, executionKind: 'group-chat', groupChatRunId: reviewRun.run_id,
    parentTaskId: pendingReview, groupChatTurnId: 'turn-expense', groupChatActorKind: 'agent',
  }, 'failed', '子步骤：检查报销单 CSV 格式');

  const { recordGroupChatReview } = load('features/cogseed_backend/group-chat-task-bridge.ts');
  await assert.rejects(recordGroupChatReview(uid, other, reviewRun.run_id, child, 'missing_evidence'), /scope changed/);
  await assert.rejects(recordGroupChatReview(uid, cid, reviewRun.run_id, pendingReview), /scope changed/);
  assert.equal((await store.readCogSeedTask(uid, pendingReview)).reviewStatus, undefined);
  await recordGroupChatReview(uid, other, reviewRun.run_id, pendingReview, 'incomplete_output');

  const snapshots = load('features/cogseed_backend/published-output-snapshots.ts');
  const expense = path.join(profile, 'expense.csv');
  fs.writeFileSync(expense, 'item,amount\nCloud,568.00\n');
  const version = await snapshots.snapshotPublishedOutput(uid, other, expense, [profile]);
  const report = snapshots.publishedOutputSnapshotPath(uid, other, version, 'expense.csv');
  const messages = [
    { id: 'submitted', from: 'user', run_id: reviewRun.run_id, text: '核对 12 月报销单并归档到资料库' },
    { id: 'done', from: agentId, run_id: reviewRun.run_id,
      text: '已完成 12 月报销单核对：共计 1 笔云服务费用（¥568.00），已导出结构化明细 expense.csv 供复核确认。',
      produced: [report],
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

  const sampleTitles = [
    '生成 2026 Q4 客户端性能对比报告',
    '排查 P3394 外接网关握手超时日志',
    '汇总客户访谈纪要并提炼三项痛点',
    '优化知识库检索重排召回阈值',
    '核对本月 API 账单与模型额度消耗',
  ];
  const completedIds = [liveRun, pendingReview];
  const dayOffsets = [0, 1, 2, 3, 5];
  for (let index = 0; index < sampleTitles.length; index++) {
    const id = await createTask(`completed-run-${index}`, { agentId }, 'completed', sampleTitles[index]);
    completedIds.push(id);
    const dayAgo = dayOffsets[index] ?? index;
    const createdAt = new Date(Date.now() - dayAgo * 86_400_000 - (index + 2) * 3600_000).toISOString();
    const updatedAt = new Date(Date.parse(createdAt) + (42_000 + index * 19_000)).toISOString();
    await store.updateCogSeedTask(uid, id, task => ({ ...task, createdAt, updatedAt }));
  }
  const archived = await createTask('archived-task', {}, 'completed', '早期归档的历史验收任务');
  await lifecycle.archiveCogSeedTask(uid, archived);

  const { cogseedIpcService } = load('features/cogseed_backend/ipc-service.ts');
  const nativeBoard = await cogseedIpcService.board(uid);
  assert.equal(nativeBoard.tasks.find(task => task.taskId === pendingReview)?.column, 'attention');
  const projectedRun = nativeBoard.tasks.find(task => task.taskId === conversationRun);
  assert.equal(projectedRun.titleKey, 'run_center.task_kind_agent_conversation');
  assert.equal(projectedRun.displayTitle, '整理本周团队周报并提取关键风险');
  assert.equal(nativeBoard.tasks.find(task => task.taskId === pendingReview)?.childCount, 1);
  assert.equal(nativeBoard.tasks.find(task => task.taskId === child)?.isSubTurn, true);
  const projectedLive = nativeBoard.tasks.find(task => task.taskId === liveRun);
  assert.ok(projectedLive?.executionStartedAt, 'live task should project executionStartedAt');
  assert.equal(projectedLive?.lastProgress?.toolName, 'web_search');

  window = new BrowserWindow({ show: false, width: 1280, height: 840, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  load('ipc/index.ts').register();
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  await window.loadFile(rendererEntry);
  const run = code => window.webContents.executeJavaScript(code, true);
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const task = id => query(`[data-run-center-task-id="${id}"]`);
  const detail = query('[data-run-center-detail]');
  const selectWidth = async width => {
    window.setContentSize(width, 780);
    await waitFor(`window width ${width}`, () => run(`innerWidth === ${width}`));
  };
  const setInput = async (selector, value, proto = 'HTMLInputElement') => run(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(${proto}.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const capture = async name => {
    const dir = process.env.COGSEED_RUN_CENTER_EVIDENCE;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 200));
    fs.writeFileSync(path.join(dir, name + '.png'), (await window.webContents.capturePage()).toPNG());
  };

  await waitFor('BOT account menu', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
  const watch = cogseedIpcService.streamDashboardChanges;
  const board = cogseedIpcService.board;
  const listAgents = cogseedIpcService.agents;
  // Hold back directory data until after the first run completes. The
  // fallback must still show the created conversation while a refresh waits.
  const registryReady = Promise.withResolvers();
  const registeredName = '运行验收助手（目录）';
  cogseedIpcService.agents = async function (...args) {
    const result = await listAgents.apply(this, args);
    await registryReady.promise;
    return { ...result, agents: result.agents.map(agent => agent.agentId === agentId
      ? { ...agent, displayName: registeredName, currentTaskId: conversationRun } : agent) };
  };
  let boardReads = 0;
  cogseedIpcService.board = function (...args) {
    boardReads++;
    return board.apply(this, args);
  };
  let subscriptions = 0;
  cogseedIpcService.streamDashboardChanges = async function* (...args) {
    if (++subscriptions === 1) return; // a clean but premature EOF
    yield* watch.apply(this, args);
  };
  await openBotModule(run, 'run-center');
  await waitFor('v10 Run Center renders full-width management console with drawer closed by default', () => run(
    `Boolean(${query('[data-rc-ledger]')} && ${task(liveRun)} && ${task(conversationRun)} && ${query('[data-run-center-runtime]')} && !${detail} && !${query('[data-run-center-launchpad]')})`,
  ));

  await waitFor('resubscribe and refresh after an early dashboard EOF', () => subscriptions === 2 && boardReads >= 2);
  const initialReads = boardReads;
  const liveClock = `${task(liveRun)}.querySelector('.rc-time-readout strong.is-live')`;
  const firstClock = await run(`${liveClock}.textContent`);
  assert.match(firstClock, /^\d{2}:\d{2}$/);
  await waitFor('live time advances without polling the board', () => run(
    `${liveClock}.textContent !== ${JSON.stringify(firstClock)}`));
  assert.equal(boardReads, initialReads, 'updating elapsed time must not poll the board');

  const activeDestination = query('.settings-group-nav [data-settings-destination="run-center"][aria-current="page"]');
  assert.ok(await run(`${activeDestination}?.matches('button.ui-button')`));
  const verifyLabels = async (selector, key) => {
    for (const lang of ['en', 'ja', 'pt', 'zh']) {
      await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
      const expected = tables[lang]['rendererNext.runCenter.' + key];
      await waitFor(key + ' in ' + lang, () => run(`${query(selector)}?.textContent.trim() === ${JSON.stringify(expected)}`));
    }
  };
  for (const lang of ['en', 'ja', 'pt', 'zh']) {
    await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
    const label = tables[lang]['rendererNext.runCenter.notifyToggle'];
    await waitFor('localized notification toggle in ' + lang, () => run(`Boolean(${query('.rc-shell [aria-label="' + label + '"]')})`));
    assert.equal(await run(`${query('[data-run-center-tab="ops"]')}.textContent.trim()`), tables[lang]['rendererNext.runCenter.management']);
    assert.equal(await run(`${query('.rc-exec-band')}.getAttribute('aria-label')`), tables[lang]['rendererNext.runCenter.overviewLabel']);
    assert.equal(await run(`${query('.rc-mgmt-table th.rc-col-time')}.textContent`), tables[lang]['rendererNext.runCenter.durationTime']);
    assert.equal(await run(`${query('[data-run-center-bucket="running"] span')}.textContent`), tables[lang]['rendererNext.runCenter.inProgress']);
    assert.ok((await run(`${task(liveRun)}.textContent`)).includes(tables[lang]['rendererNext.runCenter.toolWeb']));
  }
  // Verify parent+child deduplication, Conversation task placeholder recovery & humanized live progress rendering
  assert.equal(subscriptions, 2, 'a locale change must keep the existing dashboard stream');
  assert.equal(boardReads, initialReads, 'a locale change must not refetch the board');
  cogseedIpcService.streamDashboardChanges = watch;
  assert.equal(await run(`Boolean(${task(pendingReview)})`), true);
  assert.equal(await run(`Boolean(${task(child)})`), false, 'child sub-turn should be collapsed under parent');
  assert.equal(await run(`${task(conversationRun)}.querySelector('.rc-row-title').textContent`), '整理本周团队周报并提取关键风险');
  assert.equal(await run(`${task(liveRun)}.textContent.includes('检索网页资料')`), true, 'live row should display humanized tool progress');
  assert.equal(await run(`Boolean(${task(archived)})`), false, 'archived task folded by default');

  // Capture 01: Full-width v10 Management Console (Light, Drawer closed)
  await capture('01-v10-home-light');

  // Capture 02: Dark Mode Full-width v10 Management Console
  await run(`document.documentElement.setAttribute('data-color-theme', 'dark')`);
  await capture('02-v10-home-dark');
  await run(`document.documentElement.removeAttribute('data-color-theme')`);

  // Verify ⌘K Command Dispatch Modal opens & shows agent picker cleanly
  await run(`${query('[data-rc-open-dispatch]')}.click()`);
  await waitFor('dispatch modal opens', () => run(`Boolean(${query('[data-run-center-launchpad]')})`));
  await verifyLabels('.rc-cmd-title > span', 'launchpadLabel');
  await run(`${query('[data-run-center-pick-agent]')}.click()`);
  await waitFor('inline agent menu opens', () => run(`Boolean(${query('[data-rc-agent-menu="primary"]')})`));
  await capture('05-v10-cmd-modal-light');
  await run(`document.querySelector('[data-run-center-launchpad] .rc-icon-x').click()`);
  await waitFor('dispatch modal closes', () => run(`!${query('[data-run-center-launchpad]')}`));

  // Switch directly while B's collaboration is still in flight. Clicking in
  // that window must never pair the new task with A's approval target.
  const { session: readSession, evidence, collaborationAction } = cogseedIpcService;
  const decisions = [];
  let releaseSecond;
  const holdSecond = new Promise(resolve => { releaseSecond = resolve; });
  let secondRequested = false;
  let liveSessionReads = 0;
  const approve = query('.rc-gate-stack .rc-btn--primary');
  const steer = '[data-run-center-steer-input]';
  cogseedIpcService.session = async function (user, payload) {
    const result = await readSession.call(this, user, payload);
    if (payload.taskId !== liveRun && payload.taskId !== staleWaiting) return result;
    const first = payload.taskId === liveRun;
    if (first) liveSessionReads++;
    if (!first) {
      secondRequested = true;
      await holdSecond;
    }
    const review = { gateId: first ? 'gate-a' : 'gate-b', name: first ? 'node-a' : 'node-b', status: 'pending' };
    return { ...result, collaboration: { ...result.collaboration, reviews: [review] } };
  };
  cogseedIpcService.evidence = async function (user, payload) {
    return payload.taskId === liveRun
      ? { taskId: liveRun, publishes: [{ path: 'only-a.txt', status: 'added' }] }
      : evidence.call(this, user, payload);
  };
  cogseedIpcService.collaborationAction = async function (user, payload) {
    decisions.push(payload);
    return (await readSession.call(this, user, { taskId: payload.taskId })).collaboration;
  };
  try {
    await run(`${task(liveRun)}.click()`);
    await waitFor('first approval, evidence and steering input', () => run(
      `Boolean(${approve} && ${query(steer)} && ${detail}.textContent.includes('node-a') && ${detail}.textContent.includes('only-a.txt'))`,
    ));
    const loadedSessions = liveSessionReads;
    for (const lang of ['ja', 'pt', 'en', 'zh']) {
      await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
      const label = tables[lang]['rendererNext.runCenter.gatePending'].replace('{name}', 'node-a');
      await waitFor('localized approval target in ' + lang, () => run(`${detail}?.textContent.includes(${JSON.stringify(label)})`));
      assert.equal(await run(`${approve}.textContent.trim()`), tables[lang]['rendererNext.runCenter.approveGate']);
    }
    assert.equal(liveSessionReads, loadedSessions, 'translating a drawer must not reload its approval targets');
    const invalidate = item => eventStore.publishDashboardChange(uid, {
      taskId: item.taskId, sessionId: item.sessionId, type: 'tool.started', createdAt: new Date().toISOString(),
    });
    const unrelated = nativeBoard.tasks.find(item => item.taskId === pendingReview);
    const beforeInvalidation = boardReads;
    // Mark the result of the next board read. Wait for the actual React
    // commit before comparing counts, not a fixed IPC latency.
    const readBoard = cogseedIpcService.board;
    const originalTitle = await run(`${task(planned)}.textContent`);
    cogseedIpcService.board = async function (...args) {
      const result = await readBoard.apply(this, args);
      return { ...result, tasks: result.tasks.map(item => item.taskId === planned
        ? { ...item, title: 'updated marker', displayTitle: 'updated marker' } : item) };
    };
    try {
      invalidate(unrelated);
      await waitFor('other task changes are committed', () => run(`${task(planned)}.textContent.includes('updated marker')`));
      assert.ok(boardReads > beforeInvalidation, 'other conversation refreshes the ledger');
      await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      assert.equal(liveSessionReads, loadedSessions, 'unrelated events must not reload the selected drawer');
    } finally { cogseedIpcService.board = readBoard; }
    invalidate(projectedRun);
    invalidate(unrelated);
    await waitFor('mixed changes preserve a same-conversation refresh', () => liveSessionReads > loadedSessions
      && run(`${task(planned)}.textContent === ${JSON.stringify(originalTitle)}`));
    await setInput(steer, 'draft for A', 'HTMLTextAreaElement');
    assert.equal(await run(`${query(steer)}.value`), 'draft for A');
    await run(`${task(staleWaiting)}.click()`);
    await waitFor('second task before its own approval arrives', () => secondRequested && run(
      `${detail}?.dataset.detailTaskId === ${JSON.stringify(staleWaiting)}`,
    ));
    await run(`${approve}?.click()`);
    assert.equal(await run(`Boolean(${approve} || ${detail}.textContent.includes('node-a') || ${detail}.textContent.includes('only-a.txt'))`), false);
    assert.equal(await run(`${query(steer)}.value`), '');
    assert.deepEqual(decisions, []);
    releaseSecond();
    await waitFor('only the new approval is actionable', () => run(`Boolean(${approve} && ${detail}.textContent.includes('node-b'))`));
    await run(`${approve}.click()`);
    await waitFor('approval reaches the host', () => decisions.length > 0);
    assert.deepEqual(decisions, [{ taskId: staleWaiting, action: 'approve-gate', targetId: 'gate-b' }]);
    await run(`${detail}.querySelector('[data-run-center-close]').click()`);
    await waitFor('approval drawer closes', () => run(`!${detail}`));
  } finally {
    releaseSecond();
    Object.assign(cogseedIpcService, { session: readSession, evidence, collaborationAction });
  }

  // Slide open Detail Drawer for liveRun -> verify human checklist & steer bar, then switch to execution trace tab
  const agentShortcut = query('.rc-fleet-pill.is-busy');
  assert.equal(await run(`${agentShortcut}.querySelector('.rc-fleet-pill-tag').textContent.trim()`), tables.zh['run_center.status_running']);
  await run(`${agentShortcut}.click()`);
  await waitFor('live detail drawer shows human progress checklist and steer bar with trace tab inactive by default', () => run(
    `Boolean(${detail}?.dataset.detailTaskId === ${JSON.stringify(liveRun)} && ${query('[data-rc-live-progress]')} && ${query('[data-run-center-steer]')} && !${query('[data-rc-timeline]')})`,
  ));
  await capture('03-v10-drawer-live-light');
  await run(`${query('[data-rc-toggle-trace]')}.click()`);
  await waitFor('execution trace tab opens on demand', () => run(
    `Boolean(${query('[data-rc-timeline]')} && ${query('[data-rc-timeline]')}.textContent.includes('web_search'))`,
  ));

  // Preserve a stale detail response while the real board transitions.
  cogseedIpcService.board = board;
  // The drawer must immediately lose the running action on board refresh.
  const read = cogseedIpcService.read;
  const previousDetail = await read.call(cogseedIpcService, uid, { taskId: liveRun });
  let staleReads = 0;
  cogseedIpcService.read = async function (user, payload) {
    if (payload.taskId !== liveRun) return read.call(this, user, payload);
    staleReads++;
    return previousDetail;
  };
  try {
    assert.equal(previousDetail.status, 'running');
    await lifecycle.transitionCogSeedTask(uid, liveRun, 'completed');
    await waitFor('fresh board overrides stale running detail', () => staleReads > 0 && run(`
      ${detail}?.querySelector('.rc-status-pill')?.dataset.tone === 'completed'
      && !${detail}.querySelector('[data-run-center-task-action="abort"]')`));
  } finally { cogseedIpcService.read = read; }

  // Close Slide-Over Drawer back to full-width table
  await run(`${detail}.querySelector('[data-run-center-close]').click()`);
  await waitFor('detail drawer closes back to full-width table', () => run(`!${detail} && Boolean(${query('[data-rc-ledger]')})`));

  // Verify wake approvals strip & security invariants
  const wakeRow = id => query(`[data-wake-row="${id}"]`);
  const decide = (id, decision) => run(`${wakeRow(id)}.querySelector('[data-wake-action="${decision}"]').click()`);
  const confirmWake = query('[data-wake-confirm]');
  const cancelWake = query('[data-wake-cancel]');
  await waitFor('both pending wake requests', () => run(`Boolean(${wakeRow(active)} && ${wakeRow(another)})`));
  assert.equal(await run(`document.querySelectorAll('[data-wake-task]').length`), 1);
  assert.ok(await run(`${wakeRow(active)}.textContent.includes('<img src=x>') && !${wakeRow(active)}.querySelector('img')
    && !document.body.textContent.includes('PRIVATE_DISPATCH_ONLY')`));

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
  await decide(active, 'approve');
  await waitFor('active approval opens', () => run(`Boolean(${confirmWake})`));
  await run(`${confirmWake}.click()`);
  await waitFor('confirmed wake removed', () => run(`!${wakeRow(active)} && !${confirmWake}`));
  assert.deepEqual(approvals, [{ userId: uid, cid, id: active }]);
  dispatcher.dispatch = originalDispatch;

  // Enter Focused Theater for pendingReview -> verify Deliverables, Real Reply Preview, Review conflict/ack & Archive retry!
  const acknowledge = query('[data-run-center-task-action="acknowledge-review"]');
  const reloadReview = query('[data-review-reload]');
  await run(`${task(pendingReview)}.click()`);
  await waitFor('theater opens with review reason, deliverables, output preview and open-chat button', () => run(
    `Boolean(${acknowledge} && ${query('[data-review-reason="incomplete_output"]')} && ${query('[data-rc-deliverables]')} && ${query('[data-rc-output-preview]')} && ${query(`[data-run-center-open-chat="${pendingReview}"]`)})`,
  ));
  await capture('04-v10-drawer-deliverables-light');

  await recordGroupChatReview(uid, other, reviewRun.run_id, pendingReview, 'missing_evidence');
  await run(`${acknowledge}.click()`);
  await waitFor('stale detail requires reload', () => run(`Boolean(${query('[data-review-conflict]')} && ${reloadReview} && !${acknowledge})`));
  await run(`${reloadReview}.click()`);
  await waitFor('fresh reason loaded', () => run(`Boolean(${acknowledge} && ${query('[data-review-reason="missing_evidence"]')})`));
  await run(`${acknowledge}.click()`);
  await waitFor('acknowledged receipt shown', () => run(`Boolean(${query('[data-review-acknowledged]')} && !${acknowledge})`));
  const retryArchive = query('[data-run-center-task-action="retry-archive"]');
  await waitFor('retry archive action visible', () => run(`Boolean(${query('[data-task-archive="failed"]')} && ${retryArchive})`));
  await run(`${retryArchive}.click()`);
  await waitFor('archive succeeded', () => run(`Boolean(${query('[data-task-archive="archived"]')} && !${retryArchive})`));
  assert.equal(indexed.length, 1);

  // Return to Home
  await run(`${detail}.querySelector('[data-run-center-close]').click()`);
  await waitFor('returned to home', () => run(`!${detail}`));

  // Block the real Main handler before mutation. Neither Esc nor a click
  // can withdraw an irreversible request after it has left the renderer.
  const confirmCleanup = async (method, trigger, confirm) => {
    const original = cogseedIpcService[method];
    let release;
    let calls = 0;
    const hold = new Promise(resolve => { release = resolve; });
    cogseedIpcService[method] = async function (...args) {
      calls++;
      await hold;
      return original.apply(this, args);
    };
    const button = query(confirm);
    const escape = () => run("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    try {
      await run(`${query(trigger)}.click()`);
      await waitFor('idle confirmation', () => run(`Boolean(${button})`));
      await escape();
      await waitFor('Esc dismisses before dispatch', () => run(`!${button}`));
      assert.equal(calls, 0);
      await run(`${query(trigger)}.click()`);
      await waitFor('confirmation reopened', () => run(`Boolean(${button})`));
      await run(`${button}.click()`);
      await waitFor('cleanup request held by Main', () => calls === 1);
      assert.ok(await run(`${button}.disabled && ${button}.previousElementSibling.disabled`));
      await run(`${button}.previousElementSibling.click()`);
      await escape();
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.ok(await run(`${button}?.disabled && ${button}.getAttribute('aria-busy') === 'true'`));
      assert.equal(calls, 1);
    } finally {
      release();
      cogseedIpcService[method] = original;
    }
  };

  // Switch Ledger to Attention tab & verify one-click batch archive of stale waiting_user + failed tasks!
  await run(`${query('[data-run-center-bucket="attention"]')}.click()`);
  await waitFor('attention ledger shows stale waiting and failed tasks with clear button', () => run(
    `Boolean(${task(staleWaiting)} && ${task(failed)} && ${query('[data-run-center-clear-attention]')})`,
  ));
  await confirmCleanup('action', '[data-run-center-clear-attention]', '[data-run-center-clear-confirm]');
  await waitFor('stale attention tasks archived', () => run(`!${task(staleWaiting)} && !${task(failed)}`));

  // Switch Ledger to Archived tab -> verify archived tasks & Purge Archived!
  await run(`${query('[data-run-center-bucket="archived"]')}.click()`);
  await waitFor('archived ledger shows newly archived tasks and purge trigger', () => run(
    `Boolean(${task(staleWaiting)} && ${task(archived)} && ${query('[data-run-center-purge-trigger]')})`,
  ));
  await confirmCleanup('purgeArchived', '[data-run-center-purge-trigger]', '[data-run-center-purge-confirm]');
  await waitFor('archived tasks purged', () => run(`!${task(archived)} && !${task(staleWaiting)}`));

  // Back to All tab + Search by Chinese real title
  await run(`${query('[data-run-center-bucket="all"]')}.click()`);
  await setInput('#run-center-filter-search', '团队周报');
  await waitFor('Chinese search matches real displayTitle', () => run(`Boolean(${task(conversationRun)} && !${task(planned)})`));
  await setInput('#run-center-filter-search', '');

  // Switch to top-level Fleet view -> capture!
  await run(`${query('[data-run-center-tab="agents"]')}.click()`);
  await waitFor('Fleet management view opens', () => run(`Boolean(${query('[data-run-center-executors]')})`));
  await verifyLabels('[data-rc-drawer-tab="fleet"] > span', 'agentsEngines');
  const fleetStatus = query('[data-run-center-executors] .rc-simple-table .rc-status-pill');
  assert.equal(await run(`${fleetStatus}.textContent.trim()`), tables.zh['run_center.status_created']);
  registryReady.resolve();
  await waitFor('registry replaces the fallback', () => run(
    `${query('[data-run-center-executors] .rc-actor-name')}?.textContent === ${JSON.stringify(registeredName)}`));
  assert.equal(await run(`${fleetStatus}.textContent.trim()`), tables.zh['run_center.status_created']);
  await capture('06-v10-fleet-light');
  await run(`${query('[data-rc-drawer-tab="worktrees"]')}.click()`);
  await waitFor('Worktrees tab active', () => run(`Boolean(${query('[data-rc-drawer-tab="worktrees"][aria-selected="true"]')})`));

  await run(`${query('[data-run-center-tab="agents"]')}.click()`);
  await waitFor('Reselecting Fleet returns from Worktrees to executors', () => run(
    `Boolean(${query('[data-rc-drawer-tab="fleet"][aria-selected="true"]')})`,
  ));

  // Switch to top-level Analytics view -> capture!
  await run(`(() => {
    const fleet = ${query('[data-run-center-tab="agents"]')};
    fleet.focus();
    fleet.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  })()`);
  await waitFor('Analytics view opens', () => run(`Boolean(${query('[data-rc-analytics]')})`));
  assert.ok(await run(`document.activeElement === ${query('[data-run-center-tab="stats"][aria-selected="true"]')}
    && ${query('#rc-view')}.getAttribute('aria-labelledby') === document.activeElement.id`));
  await verifyLabels('[data-rc-analytics] .rc-kpi-lbl', 'totalRuns');
  await capture('07-v10-analytics-light');

  // Return to Operations overview
  await run(`${query('[data-run-center-tab="ops"]')}.click()`);
  await waitFor('Returned to Operations overview', () => run(`Boolean(${query('[data-rc-ledger]')})`));

  // Test narrow responsive width (520px) with zero horizontal overflow
  await selectWidth(520);
  await waitFor('cleanup notice clears the ledger', () => run(`!${query('.rc-toast')}`));
  assert.equal(await run(`${agentShortcut}.querySelector('.rc-fleet-pill-tag').textContent.trim()`), tables.zh['run_center.status_created']);
  const narrowLayouts = {};
  for (const lang of ['en', 'ja', 'pt', 'zh']) {
    await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
    const label = tables[lang]['rendererNext.runCenter.management'];
    await waitFor('narrow overview ' + lang, () => run(
      `${query('[data-run-center-tab="ops"]')}?.textContent.trim() === ${JSON.stringify(label)}`));
    const layout = await run(`(() => {
      const shell = document.querySelector('.rc-shell');
      const tab = document.querySelector('[data-run-center-tab="stats"]').getBoundingClientRect();
      const band = document.querySelector('.rc-exec-band').getBoundingClientRect();
      const rows = [...document.querySelectorAll('.rc-mgmt-table tbody tr')].map(row => row.getBoundingClientRect());
      return {
        fits: shell.scrollWidth <= shell.clientWidth + 2 && tab.right <= innerWidth + 1,
        width: innerWidth, height: innerHeight, overview: band.height, firstRow: rows[0]?.top,
        visibleRows: rows.filter(row => row.top >= band.bottom && row.bottom <= innerHeight).length,
        clippedLabels: [...document.querySelectorAll('.rc-exec-band .rc-kpi-lbl')].filter(
          label => label.scrollWidth > label.clientWidth + 1 || label.getBoundingClientRect().right > label.nextElementSibling.getBoundingClientRect().left + 1).length,
      };
    })()`);
    narrowLayouts[lang] = layout;
    assert.ok(layout.fits, 'translated overview tabs fit at 520px in ' + lang);
    assert.equal(layout.clippedLabels, 0, 'overview labels stay clear of counts in ' + lang);
    assert.ok(layout.visibleRows >= 3, 'three full task rows in ' + lang + ' ' + JSON.stringify(layout));
  }
  await waitFor('narrow layout fits without horizontal overflow', () => run(`(() => {
    const shell = document.querySelector('.rc-shell');
    const active = document.querySelector('.settings-group-nav [aria-current="page"]')?.getBoundingClientRect();
    const bounds = shell?.getBoundingClientRect();
    return Boolean(shell && active && bounds) && bounds.width >= innerWidth - 2
      && bounds.right <= innerWidth + 1 && active.left >= 0 && active.right <= innerWidth
      && shell.scrollWidth <= shell.clientWidth + 2;
  })()`));
  assert.ok(await run(`(() => {
    const tabs = document.querySelector('[data-run-center-tab]').parentElement;
    const dispatch = ${query('[data-rc-open-dispatch]')};
    return tabs.scrollWidth <= tabs.clientWidth + 1 && dispatch.getAttribute('aria-label') === dispatch.textContent.trim()
      && dispatch.querySelector('.ui-button__label').getBoundingClientRect().width > 0;
  })()`), 'Active tasks leave every tab visible and the dispatch label visible');
  await capture('08-v10-narrow-light');
  if (process.env.COGSEED_RUN_CENTER_EVIDENCE) {
    fs.writeFileSync(path.join(process.env.COGSEED_RUN_CENTER_EVIDENCE, 'narrow-layouts.json'), JSON.stringify(narrowLayouts, null, 2));
  }
  // A saved plan and a newly created conversation belong in All, not Completed.
  const bucket = key => query(`[data-run-center-bucket="${key}"]`);
  const assertLedger = async (key, ids) => {
    const count = await run(`Number(${bucket(key)}.querySelector('em')?.textContent || 0)`);
    const rows = await run(`Array.from(document.querySelectorAll('tr[data-run-center-task-id]'), row => row.dataset.runCenterTaskId)`);
    assert.equal(count, ids.length, `${key} tab count`);
    assert.deepEqual(rows.sort(), [...ids].sort(), `${key} task membership`);
  };
  await assertLedger('all', [...completedIds, planned, conversationRun]);
  await run(`${bucket('completed')}.click()`);
  await waitFor('completed tab selected', () => run(`${bucket('completed')}.getAttribute('aria-selected') === 'true'`));
  await assertLedger('completed', completedIds);
  await run(`${query('[data-rc-ledger]')}.scrollIntoView({ block: 'start' })`);
  await capture('09-completed-selected');

  await selectWidth(1280);
  await lifecycle.transitionCogSeedTask(uid, planned, 'queued');
  await waitFor('queued plan counts as in progress', () => run(`${bucket('running')}.querySelector('em')?.textContent === '1'`));
  await assertLedger('completed', completedIds);
  await lifecycle.transitionCogSeedTask(uid, planned, 'running');
  await lifecycle.transitionCogSeedTask(uid, planned, 'completed');
  await waitFor('newly completed plan joins the selected tab', () => run(`Boolean(${task(planned)})`));
  await assertLedger('completed', [...completedIds, planned]);
  await capture('10-completed-after-transition');
  await run(`${bucket('all')}.click()`);
  await waitFor('created conversation visible again', () => run(`Boolean(${task(conversationRun)})`));

  // Verify manual refresh receipt + Browser task manual takeover -> return -> completion
  const manager = load('features/cogseed_backend/browser-manager.ts').cogseedBrowserManager;
  const runtimeModule = load('features/cogseed_backend/runtime-controller.ts');
  const browserId = await createTask('manual-browser', { agentId }, undefined, '自动登录后台并抓取运营报表');
  await lifecycle.transitionCogSeedTask(uid, browserId, 'queued');
  const browserTask = await lifecycle.transitionCogSeedTask(uid, browserId, 'running');
  const scope = { userId: uid, requestId: browserTask.requestId, runtimeSessionId: browserTask.runtimeSessionId, readOnlyRoots: [], writableRoots: [] };
  app.once('session-created', isolated => {
    isolated.protocol.handle('https', () => new Response('<html><title>Demo</title><body>Demo page</body></html>',
      { headers: { 'Content-Type': 'text/html' } }));
  });
  const opened = await manager.open(scope, 'https://browser.invalid/check?private=HIDDEN#token');
  assert.ok(!opened.isError, opened.content);
  const isolated = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('https://browser.invalid/'));
  assert.ok(isolated);
  const action = name => query('[data-browser-action="browser-' + name + '"]');
  // Hold the click's response until a newer dashboard event has refreshed the board.
  const originalBoard = cogseedIpcService.board;
  let releaseBoard;
  const held = new Promise(resolve => { releaseBoard = resolve; });
  let refreshReads = 0;
  cogseedIpcService.board = async function (...args) {
    if (++refreshReads === 1) await held;
    return originalBoard.apply(this, args);
  };
  try {
    const refresh = query('[data-run-center-refresh]');
    await run(`${refresh}.click()`);
    await waitFor('manual refresh in progress', () => refreshReads > 0 && run(`${refresh}.disabled`));
    eventStore.publishDashboardChange(uid, {
      type: 'tool.finished', taskId: browserId, sessionId: browserTask.sessionId,
      createdAt: new Date().toISOString(), payload: { name: 'browser_open' },
    });
    await waitFor('manual refresh receipt after dashboard update', () => refreshReads > 1 && run(
      `Boolean(${query('[data-run-center-refresh-notice]')}) && !${refresh}.disabled`,
    ));
  } finally {
    cogseedIpcService.board = originalBoard;
    releaseBoard();
  }
  await waitFor('browser task listed', () => run(`Boolean(${task(browserId)})`));
  // The hydrated registry still points at the created conversation. The
  // shortcut must prefer the actual live browser task for the same agent.
  await run(`${agentShortcut}.click()`);
  await waitFor('live task wins over the registered pending task', () => run(
    `${detail}?.dataset.detailTaskId === ${JSON.stringify(browserId)}`));
  await waitFor('view action visible', () => run(`Boolean(${action('view')})`));
  await run(`${action('view')}.click()`);
  await waitFor('passive isolated preview', () => isolated.isVisible() && !isolated.isEnabled());
  await isolated.webContents.executeJavaScript('document.body.innerHTML = \'<input autocomplete="one-time-code" value="TEST-OTP">\'');
  assert.match((await manager.snapshot(scope)).content, /E_BROWSER_WAF_USER_ACTION_REQUIRED/);
  await lifecycle.transitionCogSeedTask(uid, browserId, 'waiting_user', { errorCode: 'browser_verification_required' });
  await manager.settle(uid, browserTask.runtimeSessionId, scope.requestId, true);
  await waitFor('manual takeover visible', () => run(`Boolean(${action('take')})`));
  assert.ok(await run(`!${detail}.textContent.includes('HIDDEN')`));
  await run(`${action('take')}.click()`);
  await waitFor('handback button visible', () => run(`Boolean(${action('return')})`));
  await isolated.webContents.executeJavaScript('document.body.innerHTML = "<p>Ready</p>"');
  let continuations = 0;
  const local = runtimeModule.createCogSeedRuntimeController({ runtime: {
    async *run(userId, input) {
      continuations++;
      yield { type: 'result', status: 'completed', request_id: input.request_id, runtime_session_id: input.runtime_session_id, text: 'Ready' };
    }, async shutdown() {},
  } });
  const production = runtimeModule.cogseedRuntimeController;
  const originalResume = production.resumeCogSeedTask;
  production.resumeCogSeedTask = local.resumeCogSeedTask.bind(local);
  try {
    await run(`${action('return')}.click()`);
    await waitFor('browser task completes', async () => (await store.readCogSeedTask(uid, browserId)).status === 'completed');
    assert.equal(continuations, 1);
  } finally {
    production.resumeCogSeedTask = originalResume;
    await manager.dispose(uid, browserTask.runtimeSessionId);
  }
}).then(() => finish(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  finish(1);
});

function finish(code) {
  if (window && !window.isDestroyed()) window.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}
