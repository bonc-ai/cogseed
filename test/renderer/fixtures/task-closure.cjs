// DS-03 real production Renderer fixture: task closure status/wait/recovery/
// outputs and stale-response isolation. Synthetic IPC only; no real model.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-closure-'));
app.setPath('userData', path.join(temporary, 'electron'));
const zh = require('../../../src/renderer/locales/zh.json');
const en = require('../../../src/renderer/locales/en.json');

const UID = 'ds03-closure-user';
const CID = 'cid-task-closure';
const ORDINARY_CID = 'cid-ordinary-closure';
let projectionCid = CID;
const bot = { agent_id: 'closure-bot', name: 'Closure Bot', description_zh: 'Closure', source: 'custom', enabled: true, runtime: { kind: 'in_process' } };
const output = { name: 'closure-plan.md', version: '2', receiptRef: 'receipt-closure', snapshotPath: '/tmp/closure-plan.md', collection: { status: 'added' } };
let projectionDelivered = false;
let detailsOnlyRoot = false;
let includeGate = false;
let gateApproved = false;
let gateTaskId = 'root-gate';
let deferGateDetails = false;
let deferBoard = false;
const pendingGateDetails = [];
const pendingBoards = [];
let bindingSpace = null;
let sessionPresentation = null;
let projectionExtraOutput = false;
let deferProjection = false;
const pending = [];
const report = { ...require('../../helpers/fixture-source.cjs').pageReport(root, __filename), failures: [], checks: [], invokes: [], writes: [] };
let booted;

function task(overrides) {
  return { rootTaskId: overrides.taskId, conversationId: projectionCid, agentId: bot.agent_id, executionKind: 'cogseed-native', outputs: [], actions: {}, ...overrides };
}
function projection() {
  const roots = [
    task({
      taskId: 'root-1', title: '当前根任务', status: 'completed',
      resultDeliveryState: projectionDelivered ? 'delivered' : 'pending-recovery',
      executionState: 'completed',
      outputs: [output, ...(projectionExtraOutput ? [{ name: 'closure-extra.md', receiptRef: 'receipt-extra', realPath: '/tmp/closure-extra.md' }] : [])],
      actions: { recoverResult: !projectionDelivered, abort: false, retry: false, resume: false },
      recovery: { mode: projectionDelivered ? 'none' : 'verify-receipt', entry: 'recover-result', taskId: 'root-1' },
      createdAt: '2026-12-01T00:00:03.000Z', updatedAt: '2026-12-01T00:00:04.000Z',
      children: [],
    }),
    task({
      taskId: 'root-2', title: '结果未知任务', status: 'failed', errorCode: 'runtime_restart',
      resultDeliveryState: 'unknown', executionState: 'failed',
      actions: { retry: false, abort: false, resume: false, recoverResult: false },
      recovery: { mode: 'inspect', entry: 'open-task', taskId: 'root-2' },
      createdAt: '2026-12-01T00:00:02.000Z', updatedAt: '2026-12-01T00:00:02.500Z',
      children: [],
    }),
    task({
      taskId: 'root-3', title: '等待表单任务', status: 'waiting_user', resultDeliveryState: 'not-applicable',
      waitingFor: { who: 'user', what: 'form', entry: 'native-form', taskId: 'root-3', formId: 'form-1', messageId: 'message-1', requestId: 'req-1' },
      actions: { abort: true },
      createdAt: '2026-12-01T00:00:01.500Z', updatedAt: '2026-12-01T00:00:01.800Z',
      children: [],
    }),
    task({
      taskId: 'root-bg', title: '后台待核对任务', status: 'background', resultDeliveryState: 'unknown',
      executionState: 'background', actions: {},
      createdAt: '2026-12-01T00:00:05.000Z', updatedAt: '2026-12-01T00:00:05.500Z',
      children: [],
    }),
    task({
      taskId: 'plan-old', title: '旧准备任务', status: 'planned', resultDeliveryState: 'not-applicable',
      actions: { start: true },
      createdAt: '2026-12-01T00:00:00.500Z', updatedAt: '2026-12-01T00:00:00.800Z',
      children: [],
    }),
  ];
  if (includeGate) roots.push(task({ taskId: gateTaskId, sessionId: 'session-closure', title: '等待原审批', status: 'running', createdAt: '2026-12-01T00:00:10Z', resultDeliveryState: 'not-applicable', actions: {}, children: [] }));
  if (detailsOnlyRoot) roots.unshift(task({ taskId: 'details-proof', title: 'DETAILS_CURRENT', status: 'completed', resultDeliveryState: 'delivered', createdAt: '2026-12-01T00:00:06Z', children: [] }));
  const children = [
    task({ taskId: 'child-1', title: '子步骤一', status: 'completed', resultDeliveryState: 'not-applicable', parentTaskId: 'root-1', rootTaskId: 'root-1',
      outputs: [], actions: { abort: false, retry: false, resume: false, recoverResult: false },
      createdAt: '2026-12-01T00:00:03.100Z', updatedAt: '2026-12-01T00:00:03.400Z' }),
    task({ taskId: 'child-2', title: '子步骤二', status: 'completed', resultDeliveryState: 'not-applicable', parentTaskId: 'root-1', rootTaskId: 'root-1',
      outputs: [], actions: { abort: false, retry: false, resume: false, recoverResult: false },
      createdAt: '2026-12-01T00:00:03.500Z', updatedAt: '2026-12-01T00:00:03.800Z' }),
  ];
  const rootsWithChildren = roots.map((item) => item.taskId === 'root-1' ? { ...item, children } : item);
  return { ok: true, conversationId: projectionCid, tasks: rootsWithChildren, roots: rootsWithChildren };
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', (event) => { event.returnValue = { ok: true, lang: 'zh', tables: { zh, en } }; });
ipcMain.on('cogseed.streamStart', (_event, request) => { report.invokes.push({ channel: 'stream', name: request?.channel || '', payload: request?.payload || {} }); });
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(String(payload.message || ''))) booted?.();
    return { ok: true };
  }
  switch (channel) {
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: UID };
    case 'config.getLanguage': return { ok: true, language: 'zh' };
    case 'config.getUiLanguage': return { ok: true, uiLanguage: 'zh' };
    case 'config.setUiLanguage': return { ok: true, uiLanguage: payload?.uiLanguage || 'zh' };
    case 'config.getLocales': return { ok: true, tables: { zh, en } };
    case 'avatars.getCatalog': return { ok: true, catalog: require('../../../src/main/data/avatars.json') };
    case 'agents.list': return { ok: true, agents: [bot] };
    case 'personal_bot.list_bots': return { ok: true, bots: [{ agent_id: bot.agent_id, name: bot.name, enabled: true, icon: 'bot', color: 'blue' }] };
    case 'personal_bot.binding': if (payload?.cid === ORDINARY_CID) return { ok: true, binding: null }; return { ok: true, binding: { agentId: bot.agent_id, bot, spaceId: bindingSpace, spaceName: bindingSpace ? 'Space B' : null, availability: { canSend: true } } };
    case 'personal_bot.open': return { ok: true, conversation_id: CID, agent_id: bot.agent_id, mode: 'latest' };
    case 'personal_bot.list_sessions': return { ok: true, groups: [{ space_id: null, space_name: null, total: 1,
      sessions: [{ conversation_id: CID, title: '任务闭环', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }], next_offset: null }] };
    case 'conversations.list': return { ok: true, conversations: [{ conversation_id: CID, title: '任务闭环', personal_bot_agent_id: bot.agent_id, space_id: bindingSpace, permission_mode: 'ask' }, { conversation_id: ORDINARY_CID, title: '普通会话', permission_mode: 'ask' }] };
    case 'conversations.history': return { ok: true, conversation: { conversation_id: CID, title: '任务闭环', personal_bot_agent_id: bot.agent_id, space_id: bindingSpace, permission_mode: 'ask' }, history: [
      { _msg_id: 'message-1', id: 'message-1', role: 'assistant', content: '请填写原表单',
        form: { form_id: 'form-1', fields: [{ id: 'note', label: '备注', type: 'text', required: false }], values: {}, submitted: false } },
    ], next_cursor: null };
    case 'groupChat.listMembers': return { ok: true, actors: [{ id: bot.agent_id, kind: 'agent', name: bot.name }] };
    case 'cogseed.task.conversation': {
      report.invokes.push({ channel, cid: payload?.conversationId || '' });
      if (deferProjection) return new Promise((resolve) => pending.push({ resolve, body: projection() }));
      return projection();
    }
    case 'cogseed.session.read': {
      const taskId = String(payload?.taskId || '');
      if (taskId === gateTaskId) { const body = { ok: true, session: { sessionId: 'session-closure' }, collaboration: {
        task: projection().roots.find(row => row.taskId === taskId), tasks: projection().roots,
        session: { sessionId: 'session-closure' }, workflow: { steps: [] }, actors: [], conflicts: [], activity: [],
        reviews: [{ gateId: 'gate-1', status: gateApproved ? 'approved' : 'needs_review' }],
        presentation: { presentedState: 'running', blockedBy: 'gate', waitingFor: { who: 'user', what: 'approval', entry: 'review-gate', taskId: gateTaskId, gateId: 'gate-1' } },
      } }; if (deferGateDetails) return new Promise(resolve => pendingGateDetails.push({ resolve, body })); return body; }
      return { ok: true, collaboration: {
        task: { taskId, conversationId: projectionCid, status: taskId === 'root-bg' ? 'background' : 'completed' },
        tasks: [], presentation: sessionPresentation,
      } };
    }
    case 'groupChat.markFormSubmitted': {
      report.invokes.push({ channel, cid: payload?.cid, msgId: payload?.msgId, formId: payload?.formId });
      return { ok: true, submission: { text: 'submitted form values', agent_id: bot.agent_id, submit_request_id: 'submit-1', continuation_pending: true } };
    }
    case 'cogseed.task.action': {
      report.invokes.push({ channel, taskId: payload?.taskId, action: payload?.action, requestId: payload?.requestId || '' });
      if (payload?.action === 'recover-result') projectionDelivered = true;
      return { ok: true };
    }
    case 'workspace.statPath': {
      report.invokes.push({ channel, path: payload?.path || '' });
      return { ok: true, exists: true, isFile: true, path: payload?.path || '' };
    }
    case 'cogseed.task.list': { const body = { ok: true, tasks: includeGate ? projection().roots.map(row => ({ ...row, sessionId: 'session-closure' })) : [], groups: [] }; if (deferBoard) return new Promise(resolve => pendingBoards.push({ resolve, body })); return body; }
    case 'cogseed.agent.list': return { ok: true, agents: [] };
    case 'cogseed.worktree.list': return { ok: true, worktrees: [] };
    case 'cogseed.collaboration.action': report.invokes.push({ channel, ...payload }); gateApproved = true; return { ok: true };
    case 'p3394.execution.list': return { ok: true, executions: [] };
    case 'personal_bot.list_rules': return { ok: true, rules: [] };
    case 'personal_bot.routines': return { ok: true, routines: [] };
    case 'personal_bot.delegation_peers': return { ok: true, peers: [] };
    case 'spaces.list': return { ok: true, spaces: [] };
    case 'auth.hasConfiguredModel': return { ok: true, configured: true };
    case 'auth.listEntries': return { ok: true, entries: [{ provider: 'fixture', model: 'inert', modelAvailable: true }] };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    default: return { ok: true };
  }
});
const run = (win, code) => win.webContents.executeJavaScript(code, true).catch((error) => { throw new Error(`${code}\n${error && error.stack ? error.stack : error}`); });
async function wait(win, expression, label, timeoutMs = 6000) {
  return run(win, `(async () => { const end = performance.now() + ${timeoutMs}; while (!(${expression})) { if (performance.now() > end) throw new Error(${JSON.stringify(label)}); await new Promise(requestAnimationFrame); } return true; })()`);
}
function check(name, fn) { return Promise.resolve().then(fn).then(() => report.checks.push({ name, ok: true }), (e) => report.failures.push({ name, error: (e && e.stack) || String(e) })); }
const workbench = `document.getElementById('chat-side-workbench')`;
const card = (id) => `document.querySelector('[data-personal-bot-task-id="${id}"]')`;
async function openDetails(win) {
  if (await run(win, `${workbench} && !${workbench}.hidden`)) return;
  await run(win, `document.querySelector('[data-personal-bot-show-details]').click()`);
  await wait(win, `${workbench} && !${workbench}.hidden && document.querySelector('[data-personal-bot-task-id]')`, 'workbench task cards');
  // Expand the original operations and earlier-task disclosures if present.
  await run(win, `(() => { for (const key of ['operations', 'history']) {
    const group = document.querySelector('[data-personal-bot-disclosure=' + key + '] details:not([open])');
    if (group) group.querySelector('summary')?.click();
  } return true; })()`);
  await run(win, `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  await wait(win, `${card('root-1')}`, 'history task card root-1');
}
async function waitPending(count) {
  const end = Date.now() + 6000;
  while (pending.length < count) {
    if (Date.now() > end) throw new Error('expected deferred projection count ' + count + ', got ' + pending.length);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function closeDetails(win) {
  await run(win, `(() => { const close = document.getElementById('chat-side-close'); if (close && !${workbench}.hidden) close.click(); return true; })()`);
  await wait(win, `${workbench}.hidden || ${workbench}.offsetParent === null`, 'workbench closed');
}

app.whenReady().then(async () => {
  let win;
  try {
    const boot = new Promise((resolve) => { booted = resolve; });
    win = new BrowserWindow({ show: false, width: 1290, height: 900, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') } });
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    report.capturePage(win);
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);
    sessionPresentation = { presentedState: 'waiting-collaborator', deliveryState: 'unknown', recovery: { mode: 'none', taskId: 'root-bg' } };
    await run(win, `(async () => { setView('conversation', ${JSON.stringify(CID)}); })()`);
    await wait(win, `document.getElementById('chat-input') && document.getElementById('chat-input').offsetParent !== null`, 'conversation ready');
    await wait(win, `document.querySelector('[data-personal-bot-show-details]')`, 'details entry');
    await openDetails(win);

    await check('root with completed+pending-recovery stays the current root and is never shown delivered', async () => {
      const text = await run(win, `${card('root-1')}.innerText`);
      assert.ok(text.includes('已完成'), `completed status: ${text}`);
      assert.ok(text.includes('结果尚未送达会话') || text.includes('结果待投递'), `pending delivery: ${text}`);
      assert.equal(await run(win, `!!document.querySelector('[data-personal-bot-task-id="child-1"]') && !document.querySelector('[data-personal-bot-task-id="child-1"]').closest('[data-personal-bot-task-id="root-1"]')`), false,
        'children are not top-level roots');
      assert.equal(await run(win, `document.querySelector('[data-personal-bot-task-id="plan-old"]') ? document.querySelector('[data-personal-bot-task-id="plan-old"]').innerText.includes('已完成') : false`), false,
        'the old planned task is not presented as a completed root');
      await closeDetails(win);
      await openDetails(win);
      const reopened = await run(win, `${card('root-1')}.innerText`);
      assert.ok(reopened.includes('结果尚未送达会话') || reopened.includes('结果待投递'), 'reopen keeps pending delivery (no false delivered)');
    });

    await check('host presented state drives the card label instead of the raw status', async () => {
      await openDetails(win);
      const text = await run(win, `${card('root-bg')}.innerText`);
      assert.ok(text.includes(zh['personal_bot.status_waiting_collaborator']), 'host waiting-collaborator label: ' + text);
      assert.ok(!text.includes('后台运行'), 'the raw background enum is not presented as running: ' + text);
      assert.ok(await run(win, `document.getElementById('personal-bot-focus-actions').innerText.includes(${JSON.stringify(zh['personal_bot.status_waiting_collaborator'])})`), 'the conversation header uses the same host state as the task card');
    });

    await check('unknown outcome has no retry entry and recovery uses the original recover-result taskId', async () => {
      assert.equal(await run(win, `!!document.querySelector('[data-personal-bot-task-action="retry"][data-personal-bot-task="root-2"]')`), false,
        'unknown result exposes no retry button');
      const unknownText = await run(win, `${card('root-2')}.innerText`);
      assert.ok(unknownText.includes('未知') || unknownText.includes('核对'), 'unknown is explained: ' + unknownText);
      await run(win, `document.querySelector('[data-personal-bot-task-action="recover-result"][data-personal-bot-task="root-1"]').click()`);
      await wait(win, `window.cogseed.invoke('cogseed.task.conversation', { conversationId: ${JSON.stringify(CID)} }).then(() => true)`, 'refresh after recovery');
      const action = report.invokes.find((entry) => entry.channel === 'cogseed.task.action');
      assert.ok(action, 'recover-result used the original action channel');
      assert.equal(action.taskId, 'root-1');
      assert.equal(action.action, 'recover-result');
      assert.equal(report.invokes.some((entry) => entry.channel === 'cogseed.task.action' && entry.action !== 'recover-result'), false, 'no retry/send was issued');
    });

    await check('native waiting entry reaches the original form and continues the same task', async () => {
      await openDetails(win);
      const text = await run(win, `${card('root-3')}.innerText`);
      assert.ok(text.includes('原始表单'), 'form-specific waiting text: ' + text);
      const createsBefore = report.invokes.filter((entry) => entry.channel === 'agents.create_personal_assistant' || entry.channel === 'personal_bot.open').length;
      await run(win, `document.querySelector('[data-personal-bot-reply="root-3"]').click()`);
      await wait(win, `document.querySelector('.chat-message[data-msg-id="message-1"] .chat-input-form')`, 'original form message reached');
      const focused = await run(win, `document.activeElement?.className || ''`);
      assert.ok(String(focused).includes('form-field'), 'the waiting entry focuses the original form field: ' + focused);
      await run(win, `(() => {
        const input = document.querySelector('.chat-message[data-msg-id="message-1"] .form-field-input');
        input.value = '补充备注';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.chat-message[data-msg-id="message-1"] .chat-input-form button.btn-primary').click();
        return true;
      })()`);
      for (let i = 0; i < 120 && !report.invokes.some((entry) => entry.channel === 'groupChat.markFormSubmitted'); i += 1) {
        await run(win, `new Promise((resolve) => setTimeout(resolve, 25))`);
      }
      const submitted = report.invokes.find((entry) => entry.channel === 'groupChat.markFormSubmitted');
      assert.ok(submitted, 'the real form submit ran');
      assert.equal(submitted.msgId, 'message-1');
      assert.equal(submitted.formId, 'form-1');
      for (let i = 0; i < 160 && !report.invokes.some((entry) => entry.channel === 'stream' && JSON.stringify(entry.payload || {}).includes('submit-1')); i += 1) {
        await run(win, `new Promise((resolve) => setTimeout(resolve, 25))`);
      }
      const streamed = report.invokes.find((entry) => entry.channel === 'stream' && JSON.stringify(entry.payload || {}).includes('submit-1'));
      assert.ok(streamed, 'the continuation used the original submit_request_id');
      assert.equal(report.invokes.filter((entry) => entry.channel === 'agents.create_personal_assistant' || entry.channel === 'personal_bot.open').length, createsBefore,
        'the form continuation did not create a second task');
    });

    // Rebinding is a genuine production lifecycle: it detaches the prior read
    // and starts a new generation for the same conversation. Open the actual
    // pane BEFORE replies, so no later successful refresh can hide corruption.
    await check('same conversation rebind keeps the newer whole group after an old reply', async () => {
      projectionExtraOutput = true;
      await openDetails(win);
      pending.length = 0;
      deferProjection = true;
      await run(win, `void refreshPersonalBotWorkbench()`);
      await waitPending(1);
      const older = pending.shift();
      await run(win, `void syncPersonalBotWorkbench(${JSON.stringify(CID)})`);
      await waitPending(1);
      const newer = pending.shift();
      await run(win, `document.querySelector('[data-personal-bot-show-details]').click()`);
      newer.resolve(newer.body);
      await wait(win, `!!document.querySelector('[data-personal-bot-output="receipt-extra"]')`, 'new group rendered before old reply');
      older.body.roots[0].outputs.push({ name: 'stale-only-output.md', receiptRef: 'receipt-stale', realPath: '/tmp/stale-only-output.md' });
      older.body.roots[0].resultDeliveryState = 'pending-recovery';
      older.resolve(older.body);
      await run(win, `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      assert.equal(await run(win, `document.body.innerText.includes('stale-only-output.md')`), false, 'the old real payload did not render');
      assert.equal(await run(win, `!!document.querySelector('[data-personal-bot-output="receipt-extra"]')`), true, 'new output survives before any additional read');
      assert.equal(await run(win, `!!document.querySelector('[data-personal-bot-task-action="recover-result"][data-personal-bot-task="root-1"]')`), false, 'old recovery action did not return');
      deferProjection = false;
      while (pending.length) { const next = pending.shift(); next.resolve(next.body); }
    });

    await check('account A→B→A invalidates a read without another rebind or refresh hiding it', async () => {
      await openDetails(win);
      pending.length = 0;
      deferProjection = true;
      await run(win, `void refreshPersonalBotWorkbench()`);
      await waitPending(1);
      const stale = pending.shift();
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds03-closure-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = ${JSON.stringify(UID)}`);
      stale.body.roots[0].outputs.push({ name: 'stale-account-output.md', receiptRef: 'receipt-stale-account', realPath: '/tmp/stale-account.md' });
      stale.resolve(stale.body);
      await run(win, `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      assert.equal(await run(win, `document.body.innerText.includes('stale-account-output.md')`), false, 'old account lifetime payload rejected');
      assert.equal(await run(win, `!!document.querySelector('[data-personal-bot-output="receipt-extra"]')`), true, 'current group retained before another refresh');
      deferProjection = false;
      while (pending.length) { const next = pending.shift(); next.resolve(next.body); }
    });

    await check('controlled resolver opens the original output path and narrow width keeps the card reachable', async () => {
      await wait(win, `document.querySelector('[data-personal-bot-output="receipt-extra"]')`, 'extra output rendered');
      await run(win, `document.querySelector('[data-personal-bot-output="receipt-extra"]').click()`);
      await wait(win, `true`, 'output click settles');
      assert.ok(report.invokes.some((entry) => entry.channel === 'workspace.statPath' && entry.path === '/tmp/closure-extra.md'), 'resolver used the original output path');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
      win.webContents.debugger.detach();
      await run(win, `new Promise(requestAnimationFrame)`);
      const fit = await run(win, `(() => { const rect = ${card('root-1')}.getBoundingClientRect(); return { left: rect.left, right: rect.right, viewport: innerWidth, scroll: document.documentElement.scrollWidth }; })()`);
      assert.ok(fit.left >= 0 && fit.right <= fit.viewport + 1 && fit.scroll <= fit.viewport + 1, `card fits 390px: ${JSON.stringify(fit)}`);
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      win.webContents.debugger.detach();
    });
    await check('original details rejects old account and space payloads across the full refresh path', async () => {
      await closeDetails(win);
      detailsOnlyRoot = true;
      projectionCid = ORDINARY_CID;
      await run(win, `setView('conversation', ${JSON.stringify(ORDINARY_CID)})`);
      await wait(win, `currentCid === ${JSON.stringify(ORDINARY_CID)}`, 'ordinary conversation active');
      await run(win, `window.ConversationInfo.bind(${JSON.stringify(ORDINARY_CID)}); window.ConversationInfo.openAndSetTab('runs')`);
      await wait(win, `document.querySelectorAll('#conversation-info-body .conversation-info-carried-run').length > 0`, 'original details populated');
      pending.length = 0;
      deferProjection = true;
      await run(win, `void window.ConversationInfo.refresh(${JSON.stringify(ORDINARY_CID)})`);
      await waitPending(1);
      const stale = pending.shift();
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds03-closure-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = ${JSON.stringify(UID)}`);
      stale.body.roots[0].title = 'STALE_ACCOUNT_DETAILS';
      stale.resolve(stale.body);
      await run(win, `new Promise((resolve) => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('conversation-info-body').innerText.includes('STALE_ACCOUNT_DETAILS')`), false, 'full refresh rejects previous account generation');
      deferProjection = false;
      while (pending.length) { const next = pending.shift(); next.resolve(next.body); }
      await wait(win, `document.getElementById('conversation-info-body').innerText.includes('DETAILS_CURRENT')`, 'details recover after account generation invalidation');
    });

    await check('waiting review opens the exact original task gate and its existing approval action', async () => {
      projectionCid = CID;
      detailsOnlyRoot = false;
      includeGate = true;
      deferProjection = false;
      await run(win, `setView('conversation', ${JSON.stringify(CID)})`);
      await wait(win, `document.querySelector('[data-personal-bot-show-details]')`, 'back to assistant conversation');
      await openDetails(win);
      await wait(win, `document.querySelector('[data-personal-bot-reply="root-gate"]')`, 'original gate waiting entry');
      await run(win, `document.querySelector('[data-personal-bot-reply="root-gate"]').click()`);
      await wait(win, `document.querySelector('[data-run-center-collaboration-action="approve-gate"][data-run-center-collaboration-target="gate-1"]')`, 'original approval gate reached');
      assert.equal(await run(win, `document.activeElement?.getAttribute('data-run-center-collaboration-target')`), 'gate-1', 'focus is on the exact original approval');
      await run(win, `document.activeElement.click()`);
      const end = Date.now() + 6000;
      while (!report.invokes.some(entry => entry.channel === 'cogseed.collaboration.action')) {
        if (Date.now() > end) throw new Error('original gate approval action not submitted');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const action = report.invokes.find(entry => entry.channel === 'cogseed.collaboration.action');
      assert.equal(action.taskId, 'root-gate');
      assert.equal(action.targetId, 'gate-1');
      assert.equal(action.action, 'approve-gate');
    });

    await check('Run Center actual detail commits reject previous account lifetime before rendering', async () => {
      deferGateDetails = true;
      await run(win, `window.renderRunCenter('tasks', { query: { conversationId: ${JSON.stringify(CID)} }, focusGate: { taskId: 'root-gate', gateId: 'gate-1', conversationId: ${JSON.stringify(CID)} } })`);
      const end = Date.now() + 6000;
      while (!pendingGateDetails.length) { if (Date.now() > end) throw new Error('deferred original gate detail'); await new Promise(resolve => setTimeout(resolve, 10)); }
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds03-closure-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = ${JSON.stringify(UID)}`);
      deferGateDetails = false;
      while (pendingGateDetails.length) {
        const reply = pendingGateDetails.shift();
        reply.body.collaboration.actors = [{ actorId: 'stale-actor', displayName: 'STALE_GATE_DETAILS', role: 'worker', status: 'running' }];
        reply.resolve(reply.body);
      }
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('run-center-root').innerText.includes('STALE_GATE_DETAILS')`), false, 'the actual select/refreshSelectedDetail commit rejects the old lifetime');
    });

    await check('Run Center actual board commits reject previous account lifetime', async () => {
      deferBoard = true;
      await wait(win, `document.querySelector('[data-run-center-scroll-key="shell"]')?.getAttribute('aria-busy') === 'false'`, 'Run Center prior read settled');
      await run(win, `document.querySelector('[data-run-center-refresh]').click()`);
      const end = Date.now() + 6000;
      while (!pendingBoards.length) { if (Date.now() > end) throw new Error('deferred original board'); await new Promise(resolve => setTimeout(resolve, 10)); }
      win.webContents.send('hub-account:login-result', { result: 'success' });
      await run(win, `currentUserId = 'ds03-closure-b'`);
      win.webContents.send('hub-account:state-changed', { reason: 'switch_back' });
      await run(win, `currentUserId = ${JSON.stringify(UID)}`);
      deferBoard = false;
      while (pendingBoards.length) {
        const reply = pendingBoards.shift();
        reply.body.tasks = [task({ taskId: 'stale-gate-board', rootTaskId: 'stale-gate-board', sessionId: 'session-closure', title: 'STALE_GATE_BOARD', status: 'running', column: 'running', createdAt: '2026-12-01T00:00:10Z', updatedAt: '2026-12-01T00:00:11Z', children: [] })];
        reply.resolve(reply.body);
      }
      await run(win, `new Promise(resolve => setTimeout(resolve, 100))`);
      assert.equal(await run(win, `document.getElementById('run-center-root').innerHTML.includes('stale-gate-board')`), false, 'the actual board commit rejects the old lifetime');
    });

    await check('a new account gate waits for its own board instead of the previous coalesced read', async () => {
      await wait(win, `document.querySelector('[data-run-center-scroll-key="shell"]')?.getAttribute('aria-busy') === 'false'`, 'previous board read settled');
      deferBoard = true;
      await run(win, `document.querySelector('[data-run-center-refresh]').click()`);
      const end = Date.now() + 6000;
      while (!pendingBoards.length) { if (Date.now() > end) throw new Error('old account board read'); await new Promise(resolve => setTimeout(resolve, 10)); }
      win.webContents.send('hub-account:state-changed', { reason: 'switch_to_b' });
      await run(win, `currentUserId = 'ds03-closure-b'`);
      gateTaskId = 'root-gate-b';
      gateApproved = false;
      await run(win, `window.openRunCenterForTask(${JSON.stringify(CID)}, { taskId: 'root-gate-b', gateId: 'gate-1' })`);
      deferBoard = false;
      while (pendingBoards.length) { const old = pendingBoards.shift(); old.body.tasks = []; old.resolve(old.body); }
      await wait(win, `document.activeElement?.getAttribute('data-run-center-collaboration-target') === 'gate-1' && document.querySelector('[data-run-center-collaboration-action="approve-gate"]')`, 'new account exact gate reached after its own board');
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
