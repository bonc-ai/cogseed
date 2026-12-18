const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-thread-ui-'));
app.setPath('userData', path.join(temporary, 'electron'));
process.env.COGSEED_WORKSPACE_ROOT = temporary;
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
require('tsx/cjs');
require('tsx/esm/api').register();
const table = require('../../../src/renderer/locales/zh.json');
const uid = 'thread-ui-fixture';
const load = file => require(path.join(root, 'src/main', file));
const bots = [
  { agent_id: 'expense', name: '报销助手', enabled: true },
  { agent_id: 'policy', name: '制度助手', enabled: true },
];
const calls = [];
const streams = [];
let finishFirst;
let completeBoot;
let persistedAssistantId;
let persistedThreadRead;
const boot = new Promise(resolve => { completeBoot = resolve; });

function message(owner, cid, sourceId, content, spaceId = null) {
  return {
    key: JSON.stringify([owner, cid, sourceId]), kind: 'message', timestamp: '2026-11-25T00:00:00Z',
    origin: {
      conversationId: cid, assistantId: owner, spaceId,
      spaceScope: spaceId ? 'explicit' : 'legacy-unscoped', sourceId: 'message:' + sourceId, messageId: sourceId,
    },
    message: { id: sourceId, from: 'user', text: content },
  };
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables: { zh: table } }; });
ipcMain.on('cogseed.streamStart', (event, request) => {
  if (request.channel !== 'conversations.sendStream') return;
  streams.push(request);
  event.sender.send(`stream:${request.requestId}`, {
    type: 'accepted', accepted: true, cid: request.payload.cid,
    submit_request_id: request.payload.submit_request_id,
  });
  event.sender.send(`stream:${request.requestId}`, { type: 'done' });
});
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  calls.push({ channel, payload });
  switch (channel) {
    case 'log.record':
      if (payload?.module === 'boot' && /^boot total/.test(payload.message)) completeBoot();
      return { ok: true };
    case 'prefs.getOnboarding': return { ok: true, completed: true };
    case 'user.init': return { ok: true, user_id: uid };
    case 'config.getLanguage': return { ok: true, language: 'zh' };
    case 'config.getUiLanguage': return { ok: true, uiLanguage: 'zh' };
    case 'config.getLocales': return { ok: true, tables: { zh: table } };
    case 'auth.hasConfiguredModel': return { ok: true, configured: true };
    case 'agents.list': return { ok: true, agents: bots };
    case 'personal_bot.list_bots': return { ok: true, bots };
    case 'spaces.list': return { ok: true, spaces: [{ space_id: 'finance', name: '财务空间' }] };
    case 'conversations.list': return { ok: true, conversations: [] };
    case 'personal_bot.thread_page':
      if (payload.assistantId === persistedAssistantId) {
        persistedThreadRead = await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid, sender: event.sender });
        return persistedThreadRead;
      }
      if (payload.assistantId === 'expense' && !finishFirst) {
        return new Promise(resolve => { finishFirst = () => resolve({
          items: [message('expense', 'old-expense', 'stale-msg', '过期响应')], nextCursor: null,
        }); });
      }
      if (payload.assistantId === 'expense') return { items: [], nextCursor: null };
      if (payload.cursor) return {
        items: [message('policy', 'old-default', 'older-msg', '原默认空间旧消息')], nextCursor: null,
      };
      return payload.filter.kind === 'all-readable-spaces' ? {
        items: [message('policy', 'old-finance', 'finance-msg', '原财务空间消息', 'finance')], nextCursor: 'fixed-cursor',
      } : { items: [], nextCursor: null };
    case 'personal_bot.thread_tasks':
      if (payload.assistantId !== 'policy' || payload.filter.kind !== 'all-readable-spaces') return { items: [] };
      return { items: [
        { id: 'waiting-task', cid: 'old-finance', runId: 'finance-run', spaceId: 'finance',
          title: '核对旧票据', status: 'waiting_user', presentedState: 'waiting_user', updatedAt: '2026-11-26T00:00:00Z',
          waitingFor: { who: 'user', what: 'form', entry: 'native-form', taskId: 'waiting-task',
            messageId: 'finance-msg', formId: 'exact-old-form' } },
        { id: 'routine-task', cid: 'old-finance', spaceId: 'finance', title: '每日报告',
          status: 'completed', presentedState: 'completed', resultDeliveryState: 'delivered',
          updatedAt: '2026-11-27T00:00:00Z', routineRun: { routineId: 'routine-1', runKey: 'original-run' } },
        { id: 'routine-copy', cid: 'old-finance', spaceId: 'finance', title: '重复回执',
          status: 'completed', presentedState: 'completed', resultDeliveryState: 'delivered',
          updatedAt: '2026-11-20T00:00:00Z', routineRun: { routineId: 'routine-1', runKey: 'original-run' } },
        { id: 'uncertain-task', cid: 'old-finance', spaceId: 'finance', title: '状态待核验',
          status: 'unrecognized', presentedState: 'unrecognized', updatedAt: '2026-11-25T00:00:00Z' },
        { id: 'group-root-task', cid: 'old-finance', runId: 'group-run-1', spaceId: 'finance', title: '协作票据核验',
          status: 'running', presentedState: 'running', updatedAt: '2026-11-26T01:00:00Z' },
        { id: 'group-child-form', parentTaskId: 'group-root-task', cid: 'old-finance', runId: 'group-run-1', spaceId: 'finance',
          title: '协作者待填表', status: 'waiting_user', presentedState: 'waiting_user', updatedAt: '2026-11-26T01:05:00Z',
          waitingFor: { who: 'user', what: 'form', entry: 'task-detail', taskId: 'group-child-form',
            messageId: 'group-form-msg', formId: 'child-form-1' } },
        { id: 'gate-task', cid: 'old-finance', runId: 'gate-run-1', spaceId: 'finance', title: '报销审批门禁',
          status: 'running', presentedState: 'running', blockedBy: 'gate', updatedAt: '2026-11-26T02:00:00Z',
          waitingFor: { who: 'user', what: 'approval', entry: 'review-gate', taskId: 'gate-task', gateId: 'gate-approve-1' } },
        { id: 'inline-native-task', cid: 'old-finance', runId: 'inline-run-1', spaceId: 'finance', title: '补充出差说明',
          executionKind: 'cogseed-native', status: 'waiting_user', presentedState: 'waiting_user', updatedAt: '2026-11-26T03:00:00Z',
          collaborators: [{ agentId: 'expense', status: 'done', artifacts: 1 }],
          steps: [
            { id: 'step-check', title: '票据核验', status: 'done', actorId: 'expense' },
            { id: 'step-actor-only', title: 'expense', status: 'completed', actorId: 'expense' },
          ],
          artifacts: ['audit.md'],
          delegation: { peerId: 'workbuddy', protocolTaskId: 'tsk-p3394-1', state: 'awaiting_reconciliation' } },
        { id: 'group-done-task', cid: 'old-finance', runId: 'group-done-1', spaceId: 'finance', title: '历史协作汇总',
          executionKind: 'group-chat', status: 'completed', presentedState: 'completed', resultDeliveryState: 'unknown',
          updatedAt: '2026-11-26T02:30:00Z' },
      ] };
    case 'personal_bot.thread_continue': return {
      accepted: true, replayed: false, action: 'native-resume', requestId: payload.requestId,
      taskId: payload.taskId, cid: payload.cid, assistantId: payload.assistantId,
      spaceId: payload.spaceId, projectId: payload.projectId, runId: payload.runId,
    };
    case 'personal_bot.thread_search': return {
      results: [{ kind: 'chat', cid: 'old-finance', msg_id: 'finance-msg', role: 'user',
        conv_title: '财务原记录', snippet: '检索条目', time: '2026-11-25T00:00:00Z', space_id: 'finance' }], total: 1,
    };
    case 'personal_bot.thread_draft_create': return { draftCid: 'personal-draft.finance-file', bindingToken: 'owner-bound' };
    case 'personal_bot.thread_draft_pick': return {
      items: [{ name: 'report.txt', kind: 'text', bytes: 5, mtime: 4, attachmentId: 'attach-1', revision: 'byte-sha' }],
    };
    case 'personal_bot.thread_pin': return {
      requestId: payload.requestId, cid: 'approved-finance', attachments: ['report-original.txt'], claim: null,
    };
    case 'hub-account.status': return { ok: true, status: { signed_in: false, hub_reachable: false } };
    default: return { ok: true };
  }
});

app.whenReady().then(async () => {
  let win;
  try {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
    load('features/users.ts').activateUser(uid);
    const assistant = await load('features/agents.ts').createPersonalAssistantForUser(uid, { name: '原数据助手', instructions: 'Synthetic history only.' });
    assert.ok(assistant);
    persistedAssistantId = assistant.agent_id;
    bots.push({ agent_id: persistedAssistantId, name: assistant.name, enabled: true });
    const conversation = await load('features/chats.ts').createConversation(uid, {
      agentId: persistedAssistantId, personalBotAgentId: persistedAssistantId,
    });
    const persistedMessage = { id: 'real-thread-message', ts: '2026-11-28T00:00:00Z', from: 'user', to: ['commander'], text: '原会话文件中的隔离消息' };
    const file = load('util/project-layout.ts').conversationMessageFile(uid, conversation.conversation_id, conversation.project_id ?? null);
    fs.writeFileSync(file, JSON.stringify(persistedMessage) + '\n');

    win = new BrowserWindow({ show: false, width: 930, height: 700,
      webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js') } });
    const run = code => win.webContents.executeJavaScript(code, true).catch(error => {
      throw new Error('renderer action failed: ' + code, { cause: error });
    });
    const afterPaint = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const waitFor = expression => run(`(async () => { for (let i = 0; i < 150; i++) {
      if (${expression}) return true; await new Promise(requestAnimationFrame);
    } throw new Error(${JSON.stringify(expression)}); })()`);
    await win.loadFile(path.join(root, 'src/renderer/index.html'));
    await Promise.race([boot, new Promise((_, reject) => setTimeout(() => reject(new Error('boot timeout')), 10000))]);
    await run('loadPersonalBotDirectory()');
    await run('document.querySelector("[data-assistant-shell-id=expense]").click()');
    await waitFor('document.querySelector("#personal-bot-thread:not([hidden])")');
    await run('document.querySelector("#new-chat-input").value = "甲的草稿 @制度"');
    await run('composerMembers.setMentionSidecar("new-chat", [{kind:"agent", id:"policy", name:"制度", start:5, text:"@制度"}])');
    win.webContents.send('hub-account:state-changed', { reason: 'profile_updated' });
    await afterPaint();
    assert.equal(await run('document.querySelector("#personal-bot-thread").hidden'), false);
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '甲的草稿 @制度');
    await run('document.querySelector("[data-assistant-shell-id=policy]").click()');
    await waitFor('document.querySelector("#personal-bot-thread [data-thread-filter=all-readable-spaces]")');
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '');
    assert.equal(await run('document.querySelector("#new-chat-btn").hidden'), true);
    assert.equal(await run('document.querySelector("#conversation-list").hidden'), true);
    assert.equal(await run('document.querySelector("#personal-bot-thread-sidebar").hidden'), false);
    assert.equal(await run('document.querySelectorAll("[data-assistant-shell-id=policy]").length'), 1);
    assert.ok(await run('document.querySelector("[data-assistant-shell-id=policy].is-active") !== null'));
    assert.ok(await run('document.querySelector("[data-assistant-shell-id=expense]") !== null'));
    assert.ok(await run('document.querySelector("[data-thread-filter=all-readable-spaces][aria-pressed=true]") !== null'));
    assert.ok(await run('document.querySelector("[data-thread-change-space]").textContent.includes('
      + JSON.stringify(table['personal_bot.thread_default_space_action']) + ')'));
    assert.equal(await run('document.querySelector("[data-thread-change-space]").hasAttribute("data-thread-scoped")'), false);
    await waitFor('document.querySelector("#personal-bot-thread").textContent.includes("原财务空间消息")');
    await waitFor('document.querySelector("[data-thread-task-id=inline-native-task] [data-thread-task-detail]")');
    await run('document.querySelector("[data-thread-task-id=inline-native-task] [data-thread-task-detail]").click()');
    await waitFor('document.querySelector(".ui-drawer") !== null');
    assert.ok(await run('document.querySelector(".ui-drawer").textContent.includes("补充出差说明")'));
    await run('document.querySelector("[data-ui-drawer-close]").click()');
    await waitFor('document.querySelector(".ui-drawer") === null');
    finishFirst();
    await afterPaint();
    assert.equal(await run('document.querySelector("#personal-bot-thread").textContent.includes("过期响应")'), false);
    assert.equal(await run('getNewChatSpaceId()'), '', 'history filter must leave the next-work target alone');

    await run('document.querySelector("[data-thread-load-older]").click()');
    await waitFor('document.querySelector("#personal-bot-thread").textContent.includes("原默认空间旧消息")');
    assert.ok(calls.some(entry => entry.payload?.cursor === 'fixed-cursor'
      && entry.payload?.filter?.kind === 'all-readable-spaces'));
    assert.equal(await run('document.querySelector("[data-thread-load-older]")'), null);
    await waitFor('document.querySelector("[data-thread-task-id=waiting-task][data-thread-run-id=finance-run]")');
    assert.equal(await run('document.querySelector("[data-thread-task-id=routine-task] details").open'), false);
    assert.equal(await run('document.querySelector("[data-thread-task-id=routine-copy]")'), null);
    assert.ok(await run('document.querySelector("[data-thread-task-id=uncertain-task]").textContent.includes('
      + JSON.stringify(table['personal_bot.thread_unknown_status']) + ')'));
    assert.equal(await run('document.querySelector("[data-thread-task-id=group-child-form]")'), null);
    assert.ok(await run('document.querySelector("[data-thread-task-id=group-root-task]").textContent.includes('
      + JSON.stringify(table['personal_bot.waiting_form']) + ')'));
    assert.ok(await run('document.querySelector("[data-thread-task-id=gate-task]").textContent.includes('
      + JSON.stringify(table['personal_bot.status_blocked_gate']) + ')'));
    assert.equal(await run('document.querySelector("[data-thread-task-id=waiting-task] [data-thread-inline-continue]")'), null);
    assert.ok(await run('document.querySelector("[data-thread-task-id=inline-native-task]").textContent.includes("P3394 · workbuddy")'));
    assert.ok(await run('document.querySelector("[data-thread-task-id=inline-native-task]").textContent.includes('
      + JSON.stringify(table['personal_bot.delegation.awaiting_reconciliation']) + ')'));
    assert.ok(await run('document.querySelector("[data-thread-task-id=inline-native-task]").textContent.includes("报销助手")'));
    assert.ok(await run('document.querySelector("[data-thread-task-id=inline-native-task] .personal-bot-thread-task-details details") !== null'));
    assert.equal(await run('document.querySelector("[data-thread-task-id=inline-native-task] .personal-bot-thread-step-list").textContent.includes("· expense")'), false);
    assert.equal(await run('document.querySelector("[data-thread-task-id=group-done-task]").textContent.includes('
      + JSON.stringify(table['personal_bot.delivery_unknown']) + ')'), false);
    await run('document.querySelector("[data-thread-task-id=inline-native-task] [data-thread-inline-continue]").click()');
    await waitFor('document.querySelector("#personal-bot-thread-composer-status").textContent.includes("补充出差说明")');
    await run('document.querySelector("#new-chat-input").value = "补充住宿原因"; document.querySelector("#new-chat-send-btn").click()');
    await waitFor('document.querySelector("#new-chat-input").value === "" && !document.querySelector("[data-thread-cancel-inline-continue]")');
    const contCall = calls.find(entry => entry.channel === 'personal_bot.thread_continue')?.payload;
    assert.equal(contCall?.taskId, 'inline-native-task');
    assert.equal(contCall?.cid, 'old-finance');
    assert.equal(contCall?.spaceId, 'finance');
    assert.equal(contCall?.content, '补充住宿原因');
    assert.equal(await run('getNewChatSpaceId()'), '', 'inline continuation must not change header space');
    await run('window.__openedGate = null; window.openRunCenterForTask = (cid, opts) => { window.__openedGate = { cid, opts }; }; undefined');
    await run('document.querySelector("[data-thread-task-id=gate-task] [data-thread-open-task]").click()');
    assert.deepEqual(await run('window.__openedGate'), { cid: 'old-finance', opts: { taskId: 'gate-task', gateId: 'gate-approve-1' } });
    await run('document.querySelector("[data-thread-task-id=group-root-task] [data-thread-open-task]").click()');
    await waitFor('currentView === "conversation" && currentCid === "old-finance" && document.querySelector("#personal-bot-origin-continuation").textContent.includes("协作票据核验")');
    await run('document.querySelector("[data-thread-return]").click()');
    await waitFor('document.querySelector("[data-thread-filter=all-readable-spaces][aria-pressed=true]")');
    // Returning restores the header before the separate task request resolves.
    await waitFor('document.querySelector("[data-thread-task-id=waiting-task] [data-thread-open-task]")');
    await run('document.querySelector("[data-thread-task-id=waiting-task] [data-thread-open-task]").click()');
    await waitFor('currentView === "conversation" && currentCid === "old-finance" && document.querySelector("#personal-bot-origin-continuation").textContent.includes("核对旧票据")');
    assert.ok(await run('document.querySelector("#personal-bot-origin-continuation").textContent.includes("财务空间")'));
    await run('document.querySelector("[data-thread-return]").click()');
    await waitFor('document.querySelector("[data-thread-filter=all-readable-spaces][aria-pressed=true]")');
    assert.equal(await run('getNewChatSpaceId()'), '', 'return restores new-work space, not the old task scope');
    await run('window.dispatchEvent(new Event("i18n-change"))');
    await afterPaint();
    assert.ok(await run('document.querySelector("#personal-bot-thread-header").textContent.includes("制度助手")'));
    win.setSize(420, 700);
    await afterPaint();
    assert.ok(await run('(() => { const rect = document.querySelector("#new-chat-send-btn").getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth; })()'));
    win.setSize(930, 700);
    await run('document.querySelector("#personal-bot-thread-header [data-search-tab=chat]").click(); document.querySelector("#search-input").value="检索"; document.querySelector("#search-input").dispatchEvent(new Event("input"))');
    await waitFor('document.querySelector("#search-body").textContent.includes("财务原记录")');
    assert.deepEqual(calls.find(entry => entry.channel === 'personal_bot.thread_search')?.payload, {
      assistantId: 'policy', query: '检索',
    });
    await run('document.querySelector("[data-assistant-shell-id=expense]").click()');
    await waitFor('document.querySelector("#search-overlay").getAttribute("aria-hidden") === "true"');
    assert.equal(await run('document.querySelector("#search-input").value'), '');
    assert.equal(await run('document.querySelector("#search-body").textContent.includes("财务原记录")'), false);
    assert.equal(await run('document.querySelector("#new-chat-input").value'), '甲的草稿 @制度');
    assert.equal(await run('composerMembers.mentionSidecarSnapshot("new-chat")[0]?.id'), 'policy');
    await run('document.querySelector("[data-assistant-shell-id=policy]").click()');
    await waitFor('document.querySelector("#personal-bot-thread").textContent.includes("原财务空间消息")');
    await run('document.querySelector("[data-thread-open-origin]").click()');
    await waitFor('currentView === "conversation" && currentCid === "old-finance"');
    await run('document.querySelector("[data-assistant-shell-id=policy]").click()');
    await run('document.querySelector("[data-thread-change-space]").click()');
    await waitFor('document.querySelector("[data-space-pick=finance]")');
    await run('document.querySelector("[data-space-pick=finance]").click()');
    await waitFor('getNewChatSpaceId() === "finance" && !document.querySelector("#new-chat-send-btn").disabled');
    assert.equal(await run('document.querySelector("[data-thread-change-space]").getAttribute("data-thread-scoped")'), 'true');
    await run('document.querySelector("#new-chat-attach-btn").click()');
    await waitFor('document.querySelector("#new-chat-attachments").textContent.includes("report.txt")');
    await run('document.querySelector("#new-chat-input").value="请检查文件"; document.querySelector("#new-chat-send-btn").click()');
    await waitFor('document.querySelector("#new-chat-input").value === ""');
    const pin = calls.find(entry => entry.channel === 'personal_bot.thread_pin')?.payload;
    assert.deepEqual(pin.target, { kind: 'new-work', assistantId: 'policy', spaceId: 'finance' });
    assert.deepEqual(pin.draftAttachments, {
      draftCid: 'personal-draft.finance-file', bindingToken: 'owner-bound',
      selected: [{ name: 'report.txt', attachmentId: 'attach-1', revision: 'byte-sha' }],
    });
    assert.equal(streams[0].payload.cid, 'approved-finance');
    assert.equal(streams[0].payload.personal_bot_thread_request_id, pin.requestId);
    assert.equal(streams[0].payload.submit_request_id, pin.requestId);
    assert.deepEqual(streams[0].payload.attachments, ['report-original.txt']);
    assert.ok(calls.every(entry => !['personal_bot.open', 'conversations.create', 'conversations.attachments.pickAndUpload'].includes(entry.channel)));

    const persistedSelector = `[data-assistant-shell-id="${persistedAssistantId}"]`;
    await run(`document.querySelector(${JSON.stringify(persistedSelector)}).click()`);
    await waitFor(`document.querySelector('#personal-bot-thread').textContent.includes(${JSON.stringify(persistedMessage.text)})`);
    assert.ok(persistedThreadRead.items.some(item => item.origin.conversationId === conversation.conversation_id
      && item.origin.messageId === persistedMessage.id && item.message?.text === persistedMessage.text));
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(1);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
