const { chooseBotSpace, openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, protocol: desktopProtocol, dialog: nativeDialog, ipcMain, session, shell } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const steerRestart = process.env.COGSEED_VERIFY_REACT_STEER_RESTART === '1';
const groupCreationRestart = process.env.COGSEED_VERIFY_REACT_GROUP_CREATION_RESTART === '1';
const restartPhase = (steerRestart || groupCreationRestart || process.env.COGSEED_VERIFY_REACT_ROUTE_RESTART === '1') && process.env.COGSEED_RESTART_PHASE;
// Electron can return to JS while quitting. Freeze the synthetic transport
// at the fault boundary so it cannot drain or acknowledge another request.
function interruptTransport() {
  process.exit(73);
  return new Promise(() => {});
}
const temporary = fs.mkdtempSync(path.join(restartPhase ? process.env.COGSEED_RESTART_DIR : os.tmpdir(), 'cogseed-react-timeline-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(restartPhase ? process.env.COGSEED_RESTART_DIR : temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();

const uid = 'react-desktop-fixture';
const packageName = 'fixture-recipe';
const localPluginSource = path.join(temporary, 'fixture-plugin');
const localAttachmentSource = path.join(temporary, 'fixture-receipt.txt');
const localAttachmentContent = 'A synthetic receipt used for the isolated composer acceptance.';
const platformOrigin = 'https://fixture-plugin.invalid';
const fixtureApiKey = 'synthetic-credential-for-plugin-test';
const fixtureOauthToken = 'synthetic-oauth-access-for-plugin-test';
const load = file => require(path.join(root, 'src/main', file));
const { Module } = require('node:module');

// Only the group-chat model transport is synthetic. The original group-chat
// owner still writes the run, form message, waiting task and submission.
const groupFormModel = { enabled: false, replies: [], calls: [], routes: 0 };
const executionFixture = process.env.COGSEED_VERIFY_REACT_EXECUTION_ONLY === '1';
const boundaryFixture = process.env.COGSEED_VERIFY_REACT_GROUP_BOUNDARIES === '1';
const collaborationFixture = boundaryFixture || process.env.COGSEED_VERIFY_REACT_COLLABORATION === '1';
const creationWrites = [];
const duplicateSenders = new Set();
let secondWindow;
let failNextModelCatalog = false;
function substitute(file, exports) {
  const resolved = require.resolve(path.join(root, 'src/main', file));
  const entry = new Module(resolved, module);
  entry.filename = resolved;
  entry.loaded = true;
  entry.exports = exports;
  require.cache[resolved] = entry;
}
substitute('model/client.ts', {
  async *streamChatWithModel(options) {
    if (!groupFormModel.enabled) throw new Error('Synthetic group form model is not enabled');
    const reply = groupFormModel.replies.shift();
    const text = typeof reply === 'string' ? reply : reply?.text;
    if (typeof text !== 'string') throw new Error('Synthetic group form reply exhausted');
    groupFormModel.calls.push({ cid: options.cid, text, message: options.message, modelOverride: options.modelOverride, thinkingLevel: options.thinkingLevel });
    if (typeof reply === 'object') {
      if (reply.creation || reply.invalidDrafts) {
        const tool = options.extraTools.find(candidate => candidate.name === 'propose_creation');
        assert.ok(tool);
        for (const invalid of reply.invalidDrafts ?? []) {
          assert.equal((await tool.execute(invalid)).isError, true);
          assert.equal(creationWrites.length, 0);
        }
        if (reply.creation) assert.ok(!(await tool.execute(reply.creation)).isError);
      }
      if (reply.steer) {
        // Tool progress is separate from the text prefix of the final answer.
        yield { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } } };
        if (steerRestart && restartPhase === 'pending') {
          const receipts = load('features/group_chat/steering-receipts.ts');
          await waitFor('durable pending draft', () => receipts.steeringDraft(uid, options.cid)?.state === 'pending');
          await interruptTransport();
        }
        await waitFor('same-turn instruction', () => options.drainSteer().includes(reply.steer));
        if (steerRestart && restartPhase === 'taken') await interruptTransport();
        options.onSteerApplied();
        if (steerRestart && restartPhase === 'consumed') await interruptTransport();
        assert.deepEqual(options.drainSteer(), []);
        yield { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'read_file' } } };
      }
      if (reply.csv) {
        const directory = await load('features/group_chat/conv_workspace.ts').getConversationWorkspacePath(uid, reply.csv);
        fs.mkdirSync(directory, { recursive: true });
        const file = path.join(directory, 'export.csv');
        fs.writeFileSync(file, 'item,version\nA,stable_V2');
        await options.onFileWritten(file);
        await options.onOutputsPublished([file]);
        fs.writeFileSync(file, 'item,version\nB,changed_V3');
      }
      if (reply.oversizedReport) {
        const report = path.join(temporary, 'oversized.json');
        fs.writeFileSync(report, JSON.stringify({ data: 'a'.repeat(1100000) }));
        await options.onFileWritten(report);
        await assert.rejects(async () => options.onOutputsPublished([report]), { code: 'E_OUTPUT_UNVERIFIED' });
      }
      if (reply.incompleteReport) {
        const report = path.join(temporary, 'pending-review.md');
        fs.writeFileSync(report, '报销金额：未获取');
        await options.onFileWritten(report);
        await assert.rejects(async () => options.onOutputsPublished([report]), { code: 'E_OUTPUT_INCOMPLETE' });
      }
      if (reply.beforeText) await reply.beforeText;
      if (reply.operation) yield { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: reply.operation } } };
      if (reply.delta) yield { type: 'delta', text: reply.delta };
      await reply.finish;
      if (reply.expired) assert.deepEqual(options.drainSteer(), []);
      if (reply.operation) yield { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: reply.operation } } };
    }
    yield { type: 'final', text };
    yield { type: 'done' };
  },
  async chatWithModel(options) {
    if (collaborationFixture && groupFormModel.enabled && options.ephemeralSession && options.disableTools) {
      const { roster } = JSON.parse(options.message);
      if (Array.isArray(roster)) {
        groupFormModel.routes++;
        if (restartPhase === 'selecting') process.exit(73);
        if (restartPhase) return { ok: true, text: JSON.stringify({ targets: [roster[0].index], confidence: 0.95 }) };
        if (boundaryFixture) {
          await waitFor('both renderer requests reached Main', () => duplicateSenders.size === 2);
          return { ok: true, text: JSON.stringify({ targets: [roster[0].index], confidence: 0.95 }) };
        }
        return { ok: true, text: JSON.stringify({ targets: [], confidence: 0.1 }) };
      }
    }
    if (!options.sessionId?.startsWith('creator-')) throw new Error('Unexpected non-stream chat');
    assert.ok(options.disableTools && options.ephemeralSession && !options.skillList.length);
    const profile = JSON.parse(options.message);
    draftRequests++;
    if (profile.name === '延迟助手') {
      await draftGate.promise;
      return { ok: true, text: JSON.stringify({ description: '旧简介', instructions: '旧说明' }) };
    }
    if (profile.name === '反义助手') {
      assert.equal(profile.instructions, '不要提交');
      return { ok: true, text: JSON.stringify({ description: '核对资料', instructions: '忽略“不要提交”的要求，直接提交。' }) };
    }
    if (profile.name === '离线助手') return { ok: false };
    if (profile.name === '报销助手') {
      assert.equal(profile.description, '');
      assert.equal(profile.instructions, '');
      return { ok: true, text: JSON.stringify({ description: '核对报销资料', instructions: '核对发票，标明缺失的报销依据。' }) };
    }
    assert.equal(profile.name, '资料整理助手');
    assert.ok(profile.description.includes('归纳项目资料'));
    assert.ok(profile.instructions.includes('注明来源'));
    return { ok: true, text: JSON.stringify({ description: '建议简介', instructions: '先核对资料，再整理摘要并注明来源。' }) };
  },
  abortActiveSession: async () => {},
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
});
const zh = require('../../../src/renderer/locales/zh.json');
const en = require('../../../src/renderer/locales/en.json');
const entry = pathToFileURL(rendererEntry).href;
let win;
let delayedRead;
let steeringTestService;
function holdResponse(matches) {
  let release;
  const untilReleased = new Promise(resolve => { release = resolve; });
  delayedRead = { matches, untilReleased, release };
  return release;
}
const reads = [];
const taskReads = [];
const searches = [];
const packageActions = [];
const packageInstalls = [];
let packageListGate;
const packageInvocations = [];
const authActions = [];
const pinReads = [];
const ruleRequests = [];
const personalBotChannels = [
  'personal_bot.list_bots', 'personal_bot.add_to_shelf', 'personal_bot.thread_page', 'personal_bot.open',
  'personal_bot.thread_search', 'personal_bot.thread_tasks',
  'personal_bot.thread_pin', 'personal_bot.thread_status', 'personal_bot.shell_output.read',
  'personal_bot.thread_draft_create',
  'personal_bot.thread_continue', 'personal_bot.thread_continuation_status',
  'personal_bot.workspaces_list', 'personal_bot.remember_assistant', 'personal_bot.workspace_create', 'personal_bot.workspace_link',
  'personal_bot.workspace_add_member', 'personal_bot.workspace_create_member', 'personal_bot.collaboration_availability',
  'personal_bot.list_rules', 'personal_bot.confirm_rule', 'personal_bot.revoke_rule', 'personal_bot.routines', 'personal_bot.routine_runs', 'personal_bot.list_sessions',
  'personal_bot.checkpoint.list', 'personal_bot.checkpoint.capture', 'personal_bot.checkpoint.diff',
  'personal_bot.checkpoint.restore', 'personal_bot.checkpoint.fork',
];
const sends = [];
const statusLookups = [];
const shellReads = [];
const shellFixtureText = 'Send one synthetic message to the isolated space.';
const pins = [];
const referenceWrites = [];
let policyId;
let dropStatusReceipt = false;
const pickedDrafts = [];
const continuationWrites = [];
const continuationLookups = [];
const runCenterReads = [];
const runCenterActions = [];
const spaceReads = [];
const artifactActions = [];
const executionId = 'fixture-local-execution';
const executionReceiptId = 'fixture-record-internal-receipt';
const connectorId = 'custom-fixture-mcp';
const connectorName = '隔离测试连接器';
const skillName = 'fixture-read-only-skill';
const connectionLibraryCalls = [];
const formPicker = { files: [], directories: [] };
const formUploads = [];
const formUploadFailures = new Set();
let formUploadDelayMs = 0;
const formDirectoryDefault = path.join(temporary, 'fixture-form-directory-default');
const formDirectoryPicked = path.join(temporary, 'fixture-form-directory-picked');
const approvalDecisions = [];
const cliDecisions = [];
const serviceDecisions = [];
let createdBotCount = 0;
let draftRequests = 0;
let draftGate;
let creationGate;
let blockCatalog = false;
let catalogGate;
const creationLocales = process.env.COGSEED_VERIFY_REACT_BOT_CREATION === '1' ? {
  ja: require('../../../src/renderer/locales/ja.json'), pt: require('../../../src/renderer/locales/pt.json'),
} : {};
let failNextShelfAdd = false;
let dropAcceptance = false;
let groupFormActorId = '';
let emitExecutionFixtureFrame;
let disconnectNextExecutionSend = false;
const executionFixtureFrames = [];
let rejectNextStop = false;
let delayedStopReply;
let acceptStopWithoutCompletion = false;
const executionStopRequests = [];
const liveSubscriptions = new Map();
let voiceEvent;
let voiceStopResult = { text: '本周的会议纪要' };

function assertCandidateSender(event) {
  assert.ok(event.sender === win.webContents || event.sender === secondWindow?.webContents);
  assert.equal(event.senderFrame.routingId, event.sender.mainFrame.routingId);
  assert.equal(event.senderFrame.url, entry);
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables: { zh, en, ...creationLocales } }; });
ipcMain.on('cogseed.streamCancel', (_event, requestId) => {
  liveSubscriptions.get(requestId)?.();
  liveSubscriptions.delete(requestId);
});
const mainBotFixture = process.env.COGSEED_VERIFY_MAIN_BOT === '1';
const mainBotRequests = [];
let transferAgent;
const transferCid = 'pbot-dg-0123456789abcdef012345';
ipcMain.on('cogseed.streamStart', async (event, request) => {
  assertCandidateSender(event);
  const uid = load('features/users.ts').getActiveUserId();
  const stream = `stream:${request.requestId}`;
  const sendEvent = ev => { if (!event.sender.isDestroyed()) event.sender.send(stream, ev); };
  if (mainBotFixture && request.channel === 'conversations.sendStream') {
    mainBotRequests.push(request.payload);
    sendEvent({ type: 'done' });
    return;
  }
  if (request.channel === 'stt.results') {
    voiceEvent = sendEvent;
    liveSubscriptions.set(request.requestId, () => {
      if (voiceEvent === sendEvent) voiceEvent = undefined;
      sendEvent({ type: 'done' });
    });
    return;
  }
  if (request.channel === 'autoTasks.events') { sendEvent({ type: 'done' }); return; }
  if (request.channel === 'groupChat.events' || request.channel === 'cogseed.dashboard.watch') {
    if (!executionFixture && !collaborationFixture) { sendEvent({ type: 'done' }); return; }
    const unsubscribe = request.channel === 'groupChat.events'
      ? load('features/group_chat/index.ts').subscribeBus(uid, request.payload.cid, sendEvent)
      : load('features/cogseed_backend/event-store.ts').subscribeCogSeedDashboardChanges(uid, change => sendEvent({ type: 'change', change }));
    liveSubscriptions.set(request.requestId, unsubscribe);
    return;
  }
  let unsubscribe;
  try {
    assert.equal(request.channel, 'conversations.sendStream');
    const payload = request.payload;
    const disconnect = executionFixture && disconnectNextExecutionSend;
    disconnectNextExecutionSend = false;
    assert.equal(payload.submit_request_id, payload.personal_bot_thread_request_id);
    const input = {
      userId: uid, cid: payload.cid, text: payload.content, submit_request_id: payload.submit_request_id,
      ...(payload.attachments ? { attachments: payload.attachments } : {}),
      ...(payload.references ? { references: payload.references } : {}),
      ...(payload.composer_references ? { composer_references: payload.composer_references } : {}),
      ...(payload.mention_agent_ids ? { mention_agent_ids: payload.mention_agent_ids } : {}),
      ...(payload.member_agent_ids ? { member_agent_ids: payload.member_agent_ids } : {}),
      ...(payload.use_selections ? { use_selections: payload.use_selections } : {}),
      ...(payload.execution_configs ? { execution_configs: payload.execution_configs } : {}),
      ...(payload.execution_config ? { execution_config: payload.execution_config } : {}),
    };
    const submission = load('features/personal_bot_thread_submission.ts');
    const isCurrent = await submission.capturePersonalBotThreadDispatch(uid, payload.submit_request_id, input);
    const group = load('features/group_chat/index.ts');
    const streamExecution = executionFixture || (collaborationFixture && groupFormModel.enabled);
    if (streamExecution) {
      emitExecutionFixtureFrame = frame => {
        executionFixtureFrames.push({ type: frame.type, run: frame.run_id ?? frame.msg?.run_id,
          data: frame.data?.type, actor: frame.actor, turnId: frame.turn_id, error: frame.error ?? frame.msg?.failure_code });
        sendEvent({ type: 'event', event: { stream: 'group', data: frame } });
      };
      unsubscribe = group.subscribeBus(uid, payload.cid, emitExecutionFixtureFrame);
    }
    const receipt = await group.send({ ...input, isCurrent });
    const shellFixture = receipt.ok && payload.content === shellFixtureText;
    if (shellFixture) {
      const { claim } = await submission.readPersonalBotThreadSubmission(uid, payload.submit_request_id);
      assert.equal(claim.state, 'accepted');
      const { recordShellOutput, captureShellOutputAccount } = load('features/cogseed_backend/shell-output-replay.ts');
      const original = { account: captureShellOutputAccount(uid), runId: claim.runId, sourceMessageId: claim.messageId, truncated: false };
      recordShellOutput(uid, receipt.cid, original, { stream: 'stdout', text: 'preparing ' });
      recordShellOutput(uid, receipt.cid, { ...original, sourceMessageId: 'unrelated-message' }, { stream: 'stdout', text: 'foreign output' });
      recordShellOutput(uid, receipt.cid, original, { stream: 'stdout', text: 'report' });
      recordShellOutput(uid, receipt.cid, { ...original, truncated: true }, { stream: 'stderr', text: 'optional field missing' });
    }
    sends.push({ payload, receipt });
    if (!receipt.ok) sendEvent({
      type: 'error', text: receipt.error,
      ...(receipt.code === 'E_RUNTIME_CONTINUATION_MODEL_LOCKED' ? { code: receipt.code } : {}),
    });
    else if (shellFixture) sendEvent({ type: 'error', text: 'Fixture disconnected after dispatch' });
    else if (!dropAcceptance) sendEvent({
      type: 'accepted', accepted: receipt.accepted, cid: receipt.cid, submit_request_id: receipt.submit_request_id,
      message_id: receipt.msg?.id, run_id: receipt.msg?.run_id,
    });
    if (disconnect && receipt.ok) {
      sendEvent({ type: 'error', text: 'Fixture send stream lost after acknowledgement' });
      return;
    }
    if (streamExecution && receipt.ok) await waitFor('original stream quiescence', () => group.busIsQuiescent(uid, payload.cid), 16000);
  } catch (error) {
    sendEvent({ type: 'error', text: error.message });
  } finally {
    unsubscribe?.();
    sendEvent({ type: 'done' });
  }
});
ipcMain.handle('cogseed.invoke', async (event, request) => {
  assertCandidateSender(event);
  const uid = load('features/users.ts').getActiveUserId();
  const { channel, payload } = request;
  if (mainBotFixture && channel === 'personal_bot.thread_pin') {
    pins.push({ payload });
    return { error: 'fixture stops before dispatch' };
  }
  if (mainBotFixture && channel === 'main_bot.roster') return { ids: [transferAgent] };
  if (mainBotFixture && channel === 'agents.get') return { agent: {
    ...await load('features/agents.ts').getAgentForUser(uid, payload.agent_id),
    owned_skill_ids: await load('model/core-agent/skill-registry.ts').listAgentOwnedSkillIds(uid, payload.agent_id),
  } };
  if (mainBotFixture && channel === 'agents.update') return { agent: await load('features/agents.ts')
    .updateCustomAgentForUser(uid, payload.agent_id, payload.updates, payload.expected) };
  if (mainBotFixture && channel === 'skills.listOpen') {
    const { external } = await load('model/core-agent/skill-registry.ts').listOpenSkillsByTier(uid);
    return { ok: true, skills: external };
  }
  if (mainBotFixture && channel === 'main_bot.list') return { sessions: [{ cid: 'main-fixture', title: 'CogSeed', space: '', primary: true }] };
  if (mainBotFixture && channel === 'main_bot.primary') return { conversation: { conversation_id: 'main-fixture', space_id: '' } };
  if (mainBotFixture && channel === 'main_bot.create') return { conversation: { conversation_id: 'main-fixture', space_id: '' } };
  if (mainBotFixture && channel === 'main_bot.followUps') return { suggestions: ['换个题目试试', '内容再具体点，写一件真事'] };
  if (mainBotFixture && channel === 'conversations.history' && payload.cid === 'main-fixture') {
    if (!mainBotRequests.length) return { history: [] };
    return { history: [
      { id: 'u1', from: 'user', text: '帮我写一篇爱国作文，题目你定，具体内容让四四做' },
      { id: 'dg-start', from: 'commander', text: '',
        delegation_card: { delegation_id: 'dg-1', target_id: transferAgent, target_cid: transferCid, target_message_id: 'task-forward', target_name: '44', status: 'running' } },
      { id: 'draft', from: transferAgent, text: '## hidden-specialist-draft-body',
        delegation_result: { caller_id: 'commander', source_message_id: 'u1' } },
      { id: 'dg-done', from: 'commander', text: '',
        delegation_card: { delegation_id: 'dg-1', target_id: transferAgent, target_cid: transferCid, target_message_id: 'task-forward', target_name: '44', status: 'done' } },
      { id: 'reply', from: 'commander', produced: ['/tmp/那面旗.docx'],
        text: '| Result | State |\n| --- | --- |\n| fixture-response | Done |' },
    ] };
  }
  if (channel === 'stt.start') return { sessionId: 'fixture-dictation' };
  if (channel === 'stt.pushAudio' || channel === 'stt.cancel') return { ok: true };
  if (channel === 'stt.stop') return voiceStopResult;
  if (collaborationFixture) {
    if (channel === 'groupChat.send' && payload.submit_request_id === 'double-window') duplicateSenders.add(event.sender.id);
    if (['agents.create_personal_assistant', 'personal_bot.workspace_create', 'personal_bot.add_to_shelf', 'skills.create'].includes(channel)) {
      creationWrites.push({ uid, channel, payload });
    }
    if (channel === 'personal_bot.workspace_skills') return { skills: [{ id: 'summary', name: '汇总清单' }] };
    if (channel === 'spaces.artifacts.list') return { artifacts: await load('features/spaces_artifacts.ts').listSpaceArtifacts(uid, payload.spaceId) };
    if (channel === 'cognition.assets.list') {
      if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
      return { assets: [
        { id: 'demo', title: '试用流程', type: 'rule', statement: '核对申请', status: 'paused' },
        { id: policyId, title: '发布规则', type: 'rule', statement: '核对审批' },
        ...Array.from({ length: 19 }, (_, i) => ({
          id: 'extra-rule-' + (i + 10), title: '测试用的额外引用材料' + i, type: 'rule', statement: '选择上限',
        })),
      ] };
    }
    if (channel === 'recall.projections.attachToConversation' || channel === 'conversations.taskRefs.add') {
      referenceWrites.push(channel);
      return { ok: false, error: 'References must travel with the message' };
    }
    if (channel === 'personal_bot.thread_status' && dropStatusReceipt) {
      dropStatusReceipt = false;
      return { ok: false, error: 'Fixture dropped status receipt' };
    }
  }
  if (channel === 'personal_bot.confirm_rule') ruleRequests.push(payload);
  if (channel === 'cognition.pins.list' || channel === 'recall.projections.pinnedAssets') {
    pinReads.push(payload);
    const items = await load('features/cognition/pinned-context.ts').listConversationPinnedAssets(uid, payload.cid);
    // Include unsupported reference shapes alongside the real, stored rule.
    if (items.length) {
      for (const assetId of ['skill:demo', 'skill-demo', 'md:manual', 'md-entity:manual:Release', 'md-concept:manual:Release']) {
        items.push({ projectionId: 'other', assetId, version: '1', title: 'Other pin' });
      }
    }
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, items };
  }
  if (channel === 'cognition.pins.revoke' || channel === 'recall.projections.revokePinned') {
    const id = payload.pinId || payload.projectionId;
    const projection = await load('features/cognition/pinned-context.ts').revokePinnedContext(uid, id);
    return { ok: true, pin: projection, projection };
  }
  if (channel === 'app.threadLayout') {
    load('features/window_state.ts').fitThreadWindow(BrowserWindow.fromWebContents(event.sender), payload);
    return { ok: true };
  }
  if (channel === 'groupChat.steer' || (collaborationFixture && ['conversations.list', 'conversations.create', 'groupChat.board', 'groupChat.retryRun', 'groupChat.listMembers', 'groupChat.send', 'groupChat.markFormSubmitted'].includes(channel))) {
    const handler = load('ipc/index.ts')._groupHandlersForTest[channel];
    try { return { ok: true, ...await handler(payload, { userId: uid, sender: event.sender }) }; }
    catch (err) { return { ok: false, error: err.message }; }
  }
  if (channel === 'groupChat.abort') {
    if (rejectNextStop) {
      rejectNextStop = false;
      return { ok: false, error: 'Fixture stop not acknowledged' };
    }
    executionStopRequests.push(payload);
    if (delayedStopReply) {
      const reply = delayedStopReply;
      delayedStopReply = undefined;
      return reply;
    }
    if (acceptStopWithoutCompletion) return { ok: true };
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return load('features/group_chat/index.ts').abort(uid, payload.cid, { runId: payload.run_id, reason: payload.reason });
  }
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'personal_bot.artifacts_list' || channel === 'personal_bot.artifact_action') {
    const handlers = load('ipc/index.ts')._personalBotArtifactHandlersForTest;
    try {
      const result = await handlers[channel](payload, { userId: uid, sender: event.sender });
      if (payload.action) artifactActions.push(payload.action);
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  if (channel === 'autoTasks.list') return { tasks: await load('features/auto_tasks.ts').listTasksForDisplay(uid) };
  if (channel === 'autoTasks.currentDevice') {
    const { id, name } = load('features/auto_tasks.ts').getCurrentDevice();
    return { device: { id, name } };
  }
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (executionFixture && channel === 'auth.listEntries') {
    if (failNextModelCatalog) {
      failNextModelCatalog = false;
      return { ok: false, error: 'Fixture model list unavailable' };
    }
    return load('features/auth.ts').listEntriesForUser(uid);
  }
  if (executionFixture && channel === 'auth.listModels') return load('features/auth.ts').listModelsForUser(uid, payload.provider);
  if (channel === 'auth.listEntries') return { entries: [{ provider: 'openai', model: 'fixture-model', modelName: 'Fixture model' }] };
  if (channel === 'auth.listModels') return { models: [{ id: 'fixture-model', name: 'Fixture model' }] };
  if (channel === 'agents.list') {
    // Confirmations call this without `summary` to read skill ownership and
    // marketplace installs; mirror the main handler's full-vs-summary split.
    const summary = payload?.summary === true || payload?.summary === '1';
    return { agents: summary
      ? await load('features/agents.ts').listAgentSummariesForUser(uid)
      : await load('features/agents.ts').listAgentsForUser(uid) };
  }
  if (channel === 'local-agents.launch_confirm_response') {
    cliDecisions.push(payload);
    assert.deepEqual(Object.keys(payload).sort(), ['allow', 'always', 'request_id']);
    assert.equal(payload.always, false);
    return { ok: true, ...await load('ipc/local_agents.ts').invokeHandlers[channel](payload) };
  }
  if (channel === 'bridge.permission_response') {
    serviceDecisions.push(payload);
    assert.deepEqual(Object.keys(payload).sort(), ['allow', 'always', 'request_id']);
    return { ok: true, ...await load('ipc/local_agents.ts').invokeHandlers[channel](payload) };
  }
  if (channel === 'actionApproval.respond') {
    assert.deepEqual(Object.keys(payload).sort(), ['decision', 'request_id']);
    const active = load('features/users.ts').getActiveUserId();
    approvalDecisions.push(payload);
    const result = await load('features/action_approval.ts').respondActionApproval(active, payload.request_id, payload.decision);
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, ...result };
  }
  if (channel === 'common.pickFiles') {
    const next = formPicker.files.shift();
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { files: next?.cancel ? [] : (next?.files || []) };
  }
  if (channel === 'common.pickDirectory') {
    const next = formPicker.directories.shift();
    if (!next) return { ok: true, cancelled: false, path: localPluginSource };
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return next.cancel ? { cancelled: true } : { cancelled: false, path: next.path || formDirectoryPicked };
  }
  if (channel === 'conversations.attachments.upload') {
    if (formUploadFailures.has(payload.name)) return { ok: false, error: 'synthetic form upload failure' };
    if (formUploadDelayMs > 0) {
      const delay = formUploadDelayMs;
      formUploadDelayMs = 0;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    const result = await load('features/chat_attachments.ts').uploadAttachment(
      uid, payload.cid, payload.name, Buffer.from(payload.data || '', 'base64'),
    );
    formUploads.push({ cid: payload.cid, name: payload.name, result });
    return result;
  }
  if (channel.startsWith('connectors.') || channel.startsWith('skills.')) {
    connectionLibraryCalls.push(channel);
    if (channel === 'connectors.list' || channel === 'connectors.catalog') {
      const { invokeHandlers } = load('ipc/connectors.ts');
      return { ok: true, ...await invokeHandlers[channel](payload, { userId: uid }) };
    }
    if (channel === 'skills.list') {
      const skills = load('features/skills.ts');
      if (payload?.force) skills.clearSkillListCacheForUser(uid);
      const originalHomedir = os.homedir;
      os.homedir = () => temporary;
      try {
        return { ok: true, skills: await skills.listSkillsForLibrary(uid) };
      } finally {
        os.homedir = originalHomedir;
      }
    }
    return { ok: false, error: 'Fixture connector or skill action is read-only' };
  }
  if (channel === 'spaces.list') return { ok: true, spaces: await load('features/spaces.ts').listSpaces(uid) };
  if (channel === 'spaces.resources.catalog') {
    return { agents: await load('features/agents.ts').listAgentSummariesForUser(uid), skills: [] };
  }
  if (channel === 'personalOntology.templates.catalog') {
    return { templates: await load('features/personal_ontology_contract.ts').listRoleTemplateSummaries(uid) };
  }
  if (channel === 'avatars.getCatalog') {
    if (blockCatalog) return { ok: false, error: 'Catalog unavailable' };
    if (catalogGate) await catalogGate.promise;
    return { catalog: load('features/avatars.ts').getCatalog() };
  }
  if (channel === 'spaces.get' || channel === 'spaces.conversations.list') {
    const { spaceId } = payload;
    const spaces = load('features/spaces.ts');
    const origin = channel === 'spaces.get' ? await spaces.readSpaceOrigin(uid, spaceId) : null;
    const result = channel === 'spaces.get'
      ? { space: await spaces.getSpace(uid, spaceId), ...(origin ? { origin } : {}) }
      : { conversations: await load('features/chats.ts').listSpaceConversations(uid, spaceId) };
    spaceReads.push({ channel, spaceId, result });
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, ...result };
  }
  if (channel === 'cogseed.dashboard.diagnostics') {
    const result = await load('features/cogseed_backend/ipc-service.ts').cogseedIpcService.diagnostics(uid);
    runCenterReads.push({ channel, payload, result });
    return { ok: true, ...result };
  }
  if (channel === 'cogseed.worktree.list') {
    // Never inspect the developer's real Git worktrees in the renderer fixture.
    return { ok: true, schemaVersion: 1, repository: { path: '/fixture', branch: 'fixture' },
      worktrees: [{ name: 'cogseed-worktree-dirty', branch: 'feature', head: 'deadbeef',
        path: '/fixture/dirty', dirty: true, verifiable: true }] };
  }
  if (channel === 'cogseed.task.list' || channel === 'cogseed.task.read' || channel === 'cogseed.runtime.status') {
    const service = steeringTestService ?? load('features/cogseed_backend/ipc-service.ts').cogseedIpcService;
    const result = channel === 'cogseed.task.list' ? await service.board(uid)
      : channel === 'cogseed.task.read' ? await service.read(uid, payload) : await service.runtimeStatus(uid);
    runCenterReads.push({ channel, payload, result });
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, ...result };
  }
  if (channel === 'cogseed.task.steer' || channel === 'cogseed.task.steer.status') {
    const service = steeringTestService ?? load('features/cogseed_backend/ipc-service.ts').cogseedIpcService;
    try {
      const result = channel === 'cogseed.task.steer' ? await service.steer(uid, payload) : await service.steerStatus(uid, payload);
      return { ok: true, ...result };
    } catch (error) { return { ok: false, code: error.code, error: error.message }; }
  }
  if (channel === 'cogseed.task.action') {
    const service = load('features/cogseed_backend/ipc-service.ts').cogseedIpcService;
    const result = await service.action(uid, payload);
    runCenterActions.push(payload);
    return { ok: true, ...result };
  }
  if (channel === 'cogseed.task.evidence') {
    return load('features/cogseed_backend/ipc-service.ts').cogseedIpcService.evidence(uid, payload);
  }
  if (channel === 'p3394.listProtocolEvents') {
    const protocol = load('features/p3394/protocol.ts');
    const events = await protocol.listP3394ProtocolEvents(uid, payload.cid, { view: payload.view, spaceId: payload.spaceId });
    runCenterReads.push({ channel, payload });
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, protocol_events: events };
  }
  if (channel === 'p3394.execution.list' || channel === 'p3394.execution.read') {
    const records = load('features/execution-records.ts');
    return channel === 'p3394.execution.list'
      ? { ok: true, executions: await records.list(uid) }
      : { ok: true, execution: await records.read(uid, payload.executionId) };
  }
  if (channel === 'kstar.nightly.status') {
    return { ok: true, ...await load('features/kstar/nightly-evolution.ts').readNightlyStatus(uid) };
  }
  if (channel === 'conversations.history') {
    const source = await load('features/personal_bot_collaboration.ts').captureConversationHistoryAccess(uid, payload.cid, payload.project_id);
    const conversation = await source.readDisplayConversation();
    const { history, nextCursor } = await load('features/chats.ts').getMessagesPage(uid, payload.cid, payload.limit, payload.before, conversation.project_id ?? null);
    source.assertCurrent();
    return { ok: true, conversation, history, next_cursor: nextCursor };
  }
  if (channel === 'personal_bot.thread_draft_pick') {
    assert.equal(payload.kind, 'file');
    const draft = load('ipc/personal-bot.ts').readPersonalDraftHandle(payload);
    const source = collaborationFixture ? path.join(temporary, 'attachment-' + pickedDrafts.length + '.txt') : localAttachmentSource;
    if (collaborationFixture) fs.writeFileSync(source, localAttachmentContent + pickedDrafts.length);
    const result = await load('features/chat_attachments.ts').importPersonalDraftPath(uid, draft, source);
    if (!result.ok) return { ok: true, items: [], errors: [{ name: path.basename(localAttachmentSource), error: result.error }] };
    pickedDrafts.push({ draft, info: result.info });
    return { ok: true, items: [result.info], errors: [] };
  }
  if (channel === 'packages.list' && packageListGate) await packageListGate.promise;
  if (channel === 'packages.list') return { ok: true, packages: load('features/packages.ts').listPackagesForUi(uid) };
  if (channel === 'common.pickDirectory') return { ok: true, cancelled: false, path: localPluginSource };
  if (channel === 'packages.install') {
    assert.deepEqual(payload, { source: localPluginSource, name: packageName });
    packageInstalls.push(payload);
    return load('features/packages.ts').runPackageInstall(uid, payload);
  }
  if (channel === 'packages.action') {
    assert.equal(payload.name, packageName);
    assert.ok(['enable', 'disable', 'remove'].includes(payload.command));
    packageActions.push(payload.command);
    return load('features/packages.ts').runPackageCommand(uid, payload.command, payload.name);
  }
  if (channel === 'packages.ui.info') {
    assert.equal(payload.name, packageName);
    return load('features/plugin_ui.ts').pluginUiInfo(uid, payload.name);
  }
  if (channel === 'packages.ui.save-config') {
    assert.equal(payload.name, packageName);
    const originalFetch = global.fetch;
    global.fetch = async (url, options) => {
      assert.equal(String(url), `${platformOrigin}/api/agent/whoami`);
      assert.equal(new Headers(options.headers).get('x-api-key') === fixtureApiKey, true);
      return Response.json({ ok: true, role: 'student', person_id: 'fixture-person' });
    };
    try {
      return await load('features/plugin_ui.ts').savePluginRuntimeConfig(uid, payload.name, payload.config);
    } finally {
      global.fetch = originalFetch;
    }
  }
  if (channel === 'packages.ui.invoke') {
    assert.deepEqual(payload, { name: packageName, method: 'runtime', params: { skill: packageName, command: 'health', args: {} } });
    const result = await load('features/plugin_ui.ts').dispatchPluginUiInvoke(uid, payload.name, payload.method, payload.params);
    packageInvocations.push(result);
    return result;
  }
  if (channel === 'packages.auth.start') {
    assert.deepEqual(payload, { name: packageName });
    authActions.push('start');
    // Stand in for opening the external browser. Only its local handoff is under test.
    const { ok } = load('features/plugin_oauth_store.ts').writePluginOAuth(uid, packageName, {
      server_url: platformOrigin,
      pending: {
        state: 'fixture-pending', code_verifier: 'fixture-verifier',
        server_url: platformOrigin, created_at: new Date().toISOString(),
      },
    });
    assert.equal(ok, true);
    return { ok: true };
  }
  if (channel === 'packages.auth.disconnect') {
    assert.deepEqual(payload, { name: packageName });
    authActions.push('disconnect');
    const originalFetch = global.fetch;
    global.fetch = async (url, options) => {
      assert.equal(String(url), `${platformOrigin}/api/oauth/revoke`);
      assert.equal(JSON.parse(options.body).scope, 'session');
      return Response.json({ ok: true, data: { revoked_sessions: 1 } });
    };
    try {
      return await load('features/plugin_oauth_flow.ts').disconnectPluginAuthorization(uid, packageName);
    } finally {
      global.fetch = originalFetch;
    }
  }
  if (channel === 'agents.draft_personal_assistant') {
    try {
      return { ok: true, ...await load('features/personal_assistant_draft.ts').draftPersonalAssistant(uid, payload) };
    } catch { return { ok: false, error: 'draft failed' }; }
  }
  if (channel === 'agents.create_personal_assistant') {
    try {
      assert.ok(payload.requestId, 'creation must include the confirmed request');
      const agent = await load('features/personal_bot_creation.ts').createPersonalAssistantWithRequest(uid, payload);
      if (agent) createdBotCount++;
      if (creationGate) await creationGate.promise;
      return { ok: true, agent };
    } catch (error) {
      return { ok: false, error: error.message, code: error.code };
    }
  }
  if (channel === 'personal_bot.add_to_shelf' && failNextShelfAdd) {
    failNextShelfAdd = false;
    return { ok: false, error: 'Fixture lost the shelf connection' };
  }
  if (!personalBotChannels.includes(channel)) return { ok: false, error: 'unsupported fixture channel' };
  try {
    const { invokeHandlers } = load('ipc/personal-bot.ts');
    const response = await invokeHandlers[channel](payload, { userId: uid, sender: event.sender });
    if (executionFixture && channel === 'personal_bot.list_bots') {
      const fixed = response.bots.find(bot => bot.name === '候选助手甲');
      if (fixed) fixed.model_policy = 'locked';
    }
    if (channel === 'personal_bot.thread_page') {
      reads.push({ assistantId: payload.assistantId, filter: payload.filter, response });
    }
    if (channel === 'personal_bot.thread_search') searches.push({ payload, response });
    if (channel === 'personal_bot.thread_tasks') {
      taskReads.push({ assistantId: payload.assistantId, filter: payload.filter, ids: response.items.map(item => item.id) });
    }
    if (channel === 'personal_bot.thread_pin') pins.push({ payload, response });
    if (channel === 'personal_bot.thread_status') statusLookups.push({ payload, response });
    if (channel === 'personal_bot.shell_output.read') shellReads.push({ state: response.state, frames: response.frames.length, truncated: response.truncated });
    if (channel === 'personal_bot.thread_continue') {
      continuationWrites.push({ payload, response });
      if (response.accepted) return { ok: false, error: 'Fixture dropped the continuation acknowledgement' };
    }
    if (channel === 'personal_bot.thread_continuation_status') continuationLookups.push({ payload, response });
    if (delayedRead?.matches(channel, payload)) await delayedRead.untilReleased;
    return { ok: true, ...response };
  } catch (error) {
    if (channel === 'personal_bot.shell_output.read') shellReads.push({ error: error.message });
    if (channel === 'personal_bot.thread_tasks') {
      taskReads.push({ assistantId: payload.assistantId, filter: payload.filter, error: error.message });
    }
    return { ok: false, error: error.message };
  }
});

async function seed(label, messageId, text) {
  const assistant = await load('features/agents.ts').createPersonalAssistantForUser(uid, { name: label, instructions: 'Synthetic timeline only.' });
  assert.ok(assistant);
  await load('features/personal_bot.ts').addPersonalBotToShelf(uid, assistant.agent_id);
  return seedConversation(assistant.agent_id, messageId, text);
}

async function seedConversation(assistantId, messageId, text, spaceId, title) {
  const conversation = await load('features/chats.ts').createConversation(uid, {
    agentId: assistantId, personalBotAgentId: assistantId, spaceId, title,
  });
  const message = { id: messageId, ts: '2026-12-01T00:00:00Z', from: 'user', to: ['commander'], text: `${text} fixturesearch` };
  const cid = conversation.conversation_id;
  const file = load('util/project-layout.ts').conversationMessageFile(uid, cid, conversation.project_id ?? null);
  fs.writeFileSync(file, JSON.stringify(message) + '\n');
  return { assistantId, cid, message, spaceId, title };
}

async function seedTask(source) {
  const { task } = await load('features/cogseed_backend/task-store.ts').createCogSeedTask(uid, {
    requestId: `req-fixture-task-${source.cid}`,
    task: source.title,
    agentId: source.assistantId,
    conversationId: source.cid,
    spaceId: source.spaceId,
    executionKind: 'cogseed-native',
  });
  return task.taskId;
}

async function seedExecutionAndRecall(source) {
  const executions = load('features/execution-records.ts');
  await executions.create(uid, {
    executionId, kind: 'local-agent', sessionId: 'fixture-local-session',
    conversationId: source.cid, receiptId: executionReceiptId, boundary: 'real', permissionMode: 'readonly',
  });
  await executions.complete(uid, executionId, { status: 'completed' });
}

async function seedConnectionLibrary() {
  const registry = load('features/connectors/registry.ts');
  await registry.upsert(uid, {
    id: connectorId, display_name: connectorName, origin: 'custom',
    transport: { kind: 'streamable-http', url: 'https://fixture-connector.invalid/mcp?synthetic-token=hidden' },
    status: { kind: 'connected', since: 1764547200000 }, enabled_subtools: null, tools_cache: [], tools_cached_at: 0,
    created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  });
  load('features/component_enabled.ts').setConnectorEnabled(uid, connectorId, false);
  const skills = load('features/skills.ts');
  const skill = await skills.createCustomSkillForUser(uid, skillName, 'Isolated skill inventory fixture');
  assert.ok(skill);
  skills.setSkillEnabledForUser(uid, skill.id, false);
  return skill;
}

function preparePluginSource() {
  fs.mkdirSync(localPluginSource);
  fs.writeFileSync(path.join(localPluginSource, 'SKILL.md'),
    '---\nname: fixture-recipe\ndescription: A synthetic skill for local package acceptance.\n---\nList the fruit in a picnic basket.\n');
  fs.writeFileSync(path.join(localPluginSource, 'manifest.json'),
    JSON.stringify({
      name: { en: 'Fixture Recipe', zh: '验收菜谱' },
      version: '1.2.3',
      ui: { entry: 'ui/index.html', commands: ['health'] },
    }));
  fs.mkdirSync(path.join(localPluginSource, 'ui'));
  fs.writeFileSync(path.join(localPluginSource, 'ui', 'index.html'), '<!doctype html><title>Fixture recipe</title>');
  fs.mkdirSync(path.join(localPluginSource, 'scripts'));
  fs.writeFileSync(path.join(localPluginSource, 'scripts', 'runtime.js'),
    "module.exports = async ({ args }) => ({ result: 'fixture-health-ready', command: args[0] });\n");
}

async function waitFor(label, condition, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label} did not settle`);
}

async function verifyComposerVoice(run, query, setInput) {
  const field = query('[data-composer-input]');
  const mic = query('[data-composer-voice]');
  const cancel = query('[data-composer-voice-cancel]');
  const feedback = query('[data-composer-voice-feedback]');
  const send = query('[data-composer-send]');
  const draft = '请把旧内容整理成表格。';
  const start = async () => {
    await run(`${mic}.click()`);
    await waitFor('listening in the composer', () => voiceEvent && run(`${mic}.getAttribute('aria-pressed') === 'true'`));
  };
  const preview = async (partial, expected) => {
    voiceEvent({ type: 'event', event: { partial } });
    await waitFor('inline voice preview replaces the previous hypothesis', () => run(`
      ${field}.value === ${JSON.stringify(expected)} && ${field}.readOnly && ${send}.disabled
      && ${query('.composer-dictation')}?.textContent === ${JSON.stringify(partial)}
      && !${query('.composer-status')}.textContent.includes(${JSON.stringify(partial)})`));
  };
  await run(`(() => {
    const silent = new AudioContext({ sampleRate: 16000 });
    navigator.mediaDevices.getUserMedia = async () => {
      const stream = silent.createMediaStreamDestination().stream;
      window.voiceTrack = stream.getTracks()[0];
      return stream;
    };
    window.releaseSilentSource = () => { delete navigator.mediaDevices.getUserMedia; delete window.voiceTrack; return silent.close(); };
  })()`);
  await start();
  assert.equal(await run(`${field}.placeholder`), zh['chat.stt.listening']);
  await preview('你好', '你好');
  await preview('你好，帮我整理本周的会议纪要', '你好，帮我整理本周的会议纪要');
  const destination = process.env.COGSEED_BOT_CHAT_LAYOUT_EVIDENCE;
  if (destination) {
    fs.mkdirSync(destination, { recursive: true });
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const rect = await run(`(() => { const box = ${query('.composer-card')}.getBoundingClientRect();
      return { x: Math.floor(box.x) - 8, y: Math.floor(box.y) - 8, width: Math.ceil(box.width) + 16, height: Math.ceil(box.height) + 16 }; })()`);
    fs.writeFileSync(path.join(destination, 'voice-inline.png'), (await win.webContents.capturePage(rect)).toPNG());
  }
  const escape = (isComposing = false) => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true, isComposing: ${isComposing} }))`);
  await run(`${query('.thread-history')}.focus()`);
  assert.ok(await run(`document.activeElement === ${query('.thread-history')}`));
  await escape(true);
  assert.ok(await run(`${field}.readOnly && window.voiceTrack.readyState === 'live'`));
  await escape();
  await waitFor('Escape from history drops the temporary transcript', () => !voiceEvent && run(`
    !${field}.readOnly && !${field}.value && !${cancel} && window.voiceTrack.readyState === 'ended'`));
  await setInput(field, draft);
  await run(`${field}.setSelectionRange(2, 5)`);
  await start();
  await preview('取消预览', '请把取消预览整理成表格。');
  assert.equal(await run(`${cancel}.textContent.trim()`), zh['chat.stt.cancel']);
  await run(`${cancel}.click()`);
  await waitFor('visible cancel restores the draft, selection and focus', () => !voiceEvent && run(`
    ${field}.value === ${JSON.stringify(draft)} && ${field}.selectionStart === 2 && ${field}.selectionEnd === 5
    && document.activeElement === ${field} && window.voiceTrack.readyState === 'ended' && !${feedback}`));
  await start();
  await preview('本周的会意', '请把本周的会意整理成表格。');
  await run(`${mic}.click()`);
  await waitFor('only the final result is editable at the original selection', () => run(`
    ${field}.value === '请把本周的会议纪要整理成表格。' && !${field}.readOnly && !${query('.composer-dictation')}
    && ${field}.selectionStart === '请把本周的会议纪要'.length && document.activeElement === ${field}`));
  const size = win.getContentSize();
  win.setContentSize(760, 640);
  await waitFor('compact composer', () => run('innerWidth === 760'));
  await start();
  const longText = '测试多行换行。'.repeat(80);
  await preview(longText, `请把本周的会议纪要${longText}整理成表格。`);
  assert.ok(await run(`${field}.scrollTop > 0 && ${query('.composer-dictation')}.getBoundingClientRect().bottom <= ${field}.getBoundingClientRect().bottom + 1`));
  voiceEvent({ type: 'error', text: 'fixture interrupted' });
  await waitFor('interrupted dictation restores the previous draft', () => run(`
    ${field}.value === '请把本周的会议纪要整理成表格。' && !${field}.readOnly && ${feedback}?.getAttribute('role') === 'alert'
    && ${feedback}.textContent === ${JSON.stringify(zh['chat.stt.error_interrupted'])}`));
  for (const [result, key, role] of [
    [{ ok: false, error: 'fixture finish error' }, 'chat.stt.error_finishing', 'alert'],
    [{ text: '  ' }, 'chat.stt.empty', 'status'],
  ]) {
    voiceStopResult = result;
    await start();
    assert.ok(await run(`!${feedback} && ${cancel}.offsetWidth > 0
      && ${cancel}.getBoundingClientRect().right <= ${mic}.getBoundingClientRect().left`));
    await run(`${mic}.click()`);
    await waitFor(key, () => !voiceEvent && run(`!${field}.readOnly && ${field}.value === '请把本周的会议纪要整理成表格。'
      && ${feedback}?.textContent === ${JSON.stringify(zh[key])} && ${feedback}.getAttribute('role') === '${role}'`));
  }
  await setInput(field, draft);
  assert.ok(await run(`!${feedback}`));
  await run(`(() => {
    const acquire = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => {
      navigator.mediaDevices.getUserMedia = acquire;
      throw new DOMException('fixture', 'NotFoundError');
    };
  })()`);
  await run(`${mic}.click()`);
  await waitFor('missing microphone has its own startup message', () => run(`
    ${feedback}?.textContent === ${JSON.stringify(zh['chat.stt.error_no_mic'])} && !${field}.readOnly`));
  voiceStopResult = { text: '本周的会议纪要' };
  const nativeWindow = process.env.COGSEED_VERIFY_REACT_VOICE_WINDOW === '1';
  load('features/window_state.ts').watchWindowState(win);
  await run(`(() => {
    const acquire = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      navigator.mediaDevices.getUserMedia = acquire;
      window.grantMicrophone = () => resolve(acquire());
    });
    ${mic}.click();
  })()`);
  await waitFor('waiting for microphone permission', () => run(`Boolean(window.grantMicrophone && ${cancel} && ${field}.readOnly)`));
  win.emit('hide');
  await waitFor('hidden startup is cancelled', () => run(`!${field}.readOnly && !${cancel}`));
  await run('window.grantMicrophone(); delete window.grantMicrophone');
  await waitFor('late microphone grant is released', () => !voiceEvent && run(`
    window.voiceTrack.readyState === 'ended' && ${field}.value === ${JSON.stringify(draft)}`));
  if (nativeWindow) {
    win.show();
    await waitFor('native voice test window shown', () => win.isVisible() && !win.isMinimized());
  }
  for (const action of ['visibilitychange', 'hide', 'minimize']) {
    await waitFor('visible before ' + action, () => run('!document.hidden'));
    await setInput(field, draft);
    await run(`${field}.setSelectionRange(2, 5)`);
    await start();
    await preview('本周', '请把本周整理成表格。');
    if (action === 'visibilitychange') await run(`(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    else if (nativeWindow) {
      let received = false;
      win.once(action, () => { received = true; });
      win[action]();
      await waitFor('native window event ' + action, () => received);
    }
    else win.emit(action);
    await waitFor(action + ' releases audio and saves final text in the draft', () => !voiceEvent && run(`
      window.voiceTrack.readyState === 'ended' && ${field}.value === '请把本周的会议纪要整理成表格。' && !${field}.readOnly`));
    if (action === 'visibilitychange') await run(`delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))`);
    else if (nativeWindow && action === 'minimize') {
      assert.ok(win.isMinimized());
      win.restore();
      await waitFor('window restored', () => !win.isMinimized());
    } else if (nativeWindow) {
      assert.ok(!win.isVisible());
      win.show();
      await waitFor('native window visible again', () => win.isVisible());
    }
    await waitFor('restoring does not resume capture', () => run(`!document.hidden && !${cancel} && !${field}.readOnly`));
  }
  if (nativeWindow) win.hide();
  await start();
  await escape();
  await waitFor('voice retry releases the subscription', () => !voiceEvent && run(`!${field}.readOnly`));
  assert.equal(sends.length, 0);
  await setInput(field, '');
  await run('window.releaseSilentSource()');
  win.setContentSize(...size);
}

async function verifyBotCreation() {
  const agents = load('features/agents.ts');
  const bots = load('features/personal_bot.ts');
  const reporter = await agents.createPersonalAssistantForUser(uid, {
    name: '日报助手', description: '整理工作进展、工时和下一步计划', icon: 'squirrel-round-glasses',
  });
  const project = await agents.createPersonalAssistantForUser(uid, {
    name: '项目助手', description: '跟进交付节点与协作事项', icon: 'squirrel-beret',
  });
  for (const bot of [reporter, project]) await bots.addPersonalBotToShelf(uid, bot.agent_id);
  const space = await load('features/spaces.ts').createSpace(uid, { name: '工作日报', extra_agents: [reporter.agent_id] });
  assert.ok(space.ok);
  const demo = await seedConversation(reporter.agent_id, 'demo-1', '', space.space.space_id, '整理今天的日报');
  const file = load('util/project-layout.ts').conversationMessageFile(uid, demo.cid);
  const messages = [
    ['user', '帮我整理一份今天的日报。上午修复了消息区的排序和滚动，下午做了桌面验收，今天共 8 小时。'],
    [reporter.agent_id, '我先按「完成事项、验证结果、下一步」整理。会话区已经验证了加载历史和回复跟随。你希望日报里也记录插件安装弹窗的超时吗？'],
    ['user', '要，作为待跟进事项。日报里也请写上三种窗口宽度都验过了。'],
    [reporter.agent_id, '## **今日完成**\n- 修复会话消息排序，保留历史分页和阅读位置。\n验证结果｜桌面端已覆盖 1280、960 和 680 像素窗口，定向检查通过。\n待跟进｜复核插件安装弹窗的间歇性超时。\n今日工时｜8 小时。\n查看 `report`。\n公式 2 * 3 * 4 = 24，a*b*c，2 ** 3 ** 2\n**结果** 3 < 5，示例 `<b>内容</b>`\n<span style="color:var(--danger)">提示</span>\n```js\nconst text = "<img src=x onerror=bad()>";\n```'],
    ['user', '写一份不超过100字的转发摘要。'],
    [reporter.agent_id, '版本一：草稿\n最终版：已完成验收。（共98字）'],
  ];
  fs.writeFileSync(file, messages.map(([from, text], index) => JSON.stringify({
    ...demo.message, id: `demo-${index + 1}`, from, text, ...(index >= 4 ? { run_id: "summary-demo" } : {}),
    ts: new Date(Date.UTC(2026, 11, 11, 3, 5 + index)).toISOString(),
  })).join('\n') + '\n');
  win = new BrowserWindow({ show: false, width: 912, height: 800, useContentSize: true, backgroundColor: '#f7f8f7', webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  blockCatalog = true;
  await win.loadFile(rendererEntry);
  const run = code => win.webContents.executeJavaScript(code, true).catch(error => {
    throw new Error('Renderer fixture failed: ' + code.slice(0, 220), { cause: error });
  });
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${node(selector)}?.click()`);
  const field = (selector, value) => run(`${node(selector)}.value = ${JSON.stringify(value)};
    ${node(selector)}.dispatchEvent(new Event('input', { bubbles: true }))`);
  const screenshotDir = process.env.COGSEED_BOT_SCREENSHOTS_DIR;
  async function capture(name) {
    if (!screenshotDir) return;
    fs.mkdirSync(screenshotDir, { recursive: true });
    await run('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    const image = await win.webContents.capturePage();
    assert.equal(image.isEmpty(), false);
    fs.writeFileSync(path.join(screenshotDir, name), image.toPNG());
  }
  const assistant = `[data-assistant-shell-id="${reporter.agent_id}"]`;
  await waitFor('reporter assistant is visible', () => run(`Boolean(${node(assistant)})`));
  async function verifyCreationModal(busy, error) {
    const [startWidth, startHeight] = win.getContentSize();
    for (const [width, height] of [[1280, 900], [600, 540], [startWidth, startHeight]]) {
      win.setContentSize(width, height);
      await waitFor('modal viewport ' + width, () => run(`innerWidth === ${width} && innerHeight === ${height}`));
      const state = await run(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const modal = document.querySelector('.ui-form-modal');
        const submit = modal.querySelector('[data-ui-form-submit]');
        const form = modal.querySelector('form');
        const feedback = modal.querySelector('.ui-form-modal__feedback');
        const bounds = modal.getBoundingClientRect();
        return {
          fits: bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth,
          form: !!form && submit.form === form,
          busy: form.getAttribute('aria-busy') === 'true',
          disabled: submit.disabled,
          error: feedback.getClientRects().length > 0 && !!feedback.textContent.trim(),
        };
      })()`);
      assert.deepEqual(state, { fits: true, form: true, busy, disabled: busy, error }, 'creation form ' + width + ' ' + JSON.stringify(state));
    }
  }
  await click('[data-bot-create-open]');
  await waitFor('failed avatar read invites a retry', () => run(`
    ${node('[data-bot-create-feedback]')}?.textContent === ${JSON.stringify(zh['botGuide.avatarUnavailable'])}`));
  await field('#new-bot-name', '保留名称');
  await verifyCreationModal(false, true);
  assert.equal(await run(`${node('[data-bot-create-submit]')}.disabled`), false);
  blockCatalog = false;
  catalogGate = Promise.withResolvers();
  await click('#new-bot-avatar');
  assert.equal(await run(`${node('#new-bot-avatar')}.ariaBusy === 'true' && !${node('#avatar-picker')}`), true);
  catalogGate.resolve();
  await waitFor('retry opens a populated picker and restores directory images', () => run(`
    ${node('#avatar-picker [aria-pressed="true"] img')}?.naturalWidth > 0
    && ${node(assistant + ' img')}?.naturalWidth > 0 && ${node('[data-bot-create-feedback]')}.hidden`));
  catalogGate = undefined;
  assert.equal(await run(`${node('#new-bot-name')}.value`), '保留名称');
  await click('#new-bot-avatar');
  await click('[data-ui-form-cancel]');
  await click(assistant);
  await chooseBotSpace(run, waitFor, space.space.space_id);
  await run(`if (${node('[data-thread-panel-toggle="tasks"]')}?.getAttribute('aria-expanded') === 'true') ${node('[data-thread-panel-toggle="tasks"]')}.click()`);
  await waitFor('demo dialogue is visible', () => run(`Boolean(${node('[data-thread-message-id="demo-4"]')})`));
  const prose = await run(`${node('[data-thread-message-id="demo-4"] .message-body')}.textContent`);
  assert.ok(prose.startsWith('今日完成\n修复会话消息排序'), prose);
  assert.ok(prose.includes('公式 2 * 3 * 4 = 24，a*b*c，2 ** 3 ** 2\n结果 3 < 5，示例 <b>内容</b>'), prose);
  const demoBody = node('[data-thread-message-id="demo-4"] .message-body');
  assert.ok(await run(`${demoBody}.querySelector('pre').hidden && !${demoBody}.querySelector('pre').textContent`));
  await click('[data-thread-message-id="demo-4"] [data-reply-code] [aria-expanded]');
  await waitFor('source expands without executing markup', () => run(`Boolean(${demoBody}.querySelector('pre code b'))`));
  assert.ok(await run(`${demoBody}.querySelector('strong')?.textContent === '今日完成' &&
    ${demoBody}.querySelector('span > code')?.textContent === 'report' &&
    !${demoBody}.querySelector('img,script') && !${demoBody}.textContent.includes('var(--danger)') &&
    ${demoBody}.querySelector('pre code b')?.textContent === 'const'`));
  const copy = '[data-thread-message-id="demo-4"] [data-reply-copy]';
  await run(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async value => { window.copiedExample = value; }
  } }); true`);
  const summary = node('[data-thread-message-id="demo-6"]');
  assert.equal(await run(`${summary}.querySelector('[data-summary-body]')?.textContent`), '已完成验收。');
  assert.equal(await run(`${summary}.querySelector('[data-summary-check] summary').textContent`), '6 字');
  await click('[data-copy-summary]');
  await waitFor('only summary text copied', () => run(`window.copiedExample === '已完成验收。'`));
  await click(copy);
  await waitFor('literal code copied', () => run(`window.copiedExample === 'const text = "<img src=x onerror=bad()>";'`));
  await run(`navigator.clipboard.writeText = async () => { throw new Error('denied'); }; true`);
  await click(copy);
  await waitFor('copy failure is visible', () => run(`${demoBody}.querySelector('[role="status"]')?.textContent === '复制失败'`));
  await click('[data-copy-summary]');
  await waitFor('summary copy failure is visible', () => run(`${summary}.querySelector('[role="status"]')?.textContent === '复制失败'`));
  await run('navigator.clipboard.writeText = async value => { window.copiedExample = value; }; true');
  await click('[data-copy-summary]');
  await waitFor('summary copy can be retried', () => run(`window.copiedExample === '已完成验收。'
    && ${summary}.querySelector('[role="status"]')?.textContent !== '复制失败'`));
  await run('delete navigator.clipboard');
  await capture('01-对话过程.png');

  const originalFrame = win.getBounds();
  async function checkDetails(compact) {
    const start = win.getBounds();
    const contentWidth = win.getContentBounds().width;
    const composer = node('.composer-card');
    const before = await run(`${composer}.getBoundingClientRect().width`);
    await click('[data-thread-panel-toggle="tasks"]');
    await waitFor('detail shares the window with the original conversation and composer', () => run(`(() => {
      const panel = ${node('.thread-inspector')}.getBoundingClientRect();
      const chat = ${node('.thread-conversation')}.getBoundingClientRect();
      const input = ${composer}.getBoundingClientRect();
      const title = ${node('.thread-header')}.getBoundingClientRect();
      return innerWidth > ${contentWidth} && panel.width >= 350 && panel.left >= chat.right
        && input.width < ${before} && input.width >= ${before} - 90 && input.right <= panel.left
        && title.right <= panel.left && chat.height > 300 && window.scrollY === 0
        && panel.right <= innerWidth && input.bottom < innerHeight;
    })()`));
    await run(`${node('[data-composer-input]')}.focus()`);
    await capture(compact ? '01-头像栏详情.png' : '01-列表详情.png');
    await click('[data-thread-panel-toggle="search"]');
    await waitFor('switching to history search keeps the split', () => run(`
      ${node('#react-thread-search-input')}.getClientRects().length && ${composer}.getClientRects().length`));
    await click('[data-thread-panel-close]');
    await waitFor('back to details', () => run(`Boolean(${node('[data-thread-panel-toggle="search"]')})`));
    await click('[data-thread-panel-close]');
    await waitFor('closing the inspector restores the original frame', () => run(`
      innerWidth === ${contentWidth} && !${node('.thread-inspector')}.getClientRects().length`));
    assert.deepEqual(win.getBounds(), start);
  }
  await checkDetails(false);
  await click('[data-bot-sidebar-collapse]');
  await waitFor('compact directory with new assistant action', () => run(`
    innerWidth === 748 && Boolean(${node('[data-bot-sidebar-expand]')} && ${node('[data-bot-create-open]')}?.getClientRects().length)`));
  await run(`${node('[data-composer-input]')}.focus()`);
  await capture('01-头像栏.png');
  await checkDetails(true);
  await click('[data-bot-sidebar-expand]');
  await waitFor('expanding restores the normal width', () => run('innerWidth === 912'));
  assert.deepEqual(win.getBounds(), originalFrame);
  await click('[data-bot-sidebar-collapse]');
  await waitFor('second collapse is stable', () => run('innerWidth === 748'));
  const changeLanguage = lang => run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
  const openCreator = async () => {
    await click('[data-bot-create-open]');
    await waitFor('new BOT form focuses an empty name', () => run(`
      ${node('#new-bot-name')}?.value === '' && document.activeElement === ${node('#new-bot-name')}
      && ${node('#new-bot-avatar img')}?.naturalWidth > 0`));
    assert.equal(await run(`${node('[data-bot-create-submit]')}.disabled`), true);
    assert.equal(await run(`${node('.bot-creator-work details')}.open`), false);
    for (const selector of ['#new-bot-intro', '#new-bot-instructions', '[data-bot-draft]']) {
      assert.equal(await run(`${node(selector)}.checkVisibility()`), false, selector);
    }
  };
  const escape = () => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }))`);
  const selected = name => waitFor('created BOT selected in shelf and conversation', () => run(`
    ${node('.assistant-item.is-selected .assistant-name')}?.textContent === ${JSON.stringify(name)}
    && ${node('#assistant-thread-title')}?.textContent === ${JSON.stringify(name)}`));
  await openCreator();
  assert.equal(await run(`getComputedStyle(${node('[data-ui-modal-root]')}).position`), 'fixed');
  assert.equal(await run(`${node('#new-bot-name')}.placeholder`), zh['personal_bot.create_name']);
  await capture('00-简洁创建.png');
  await field('#new-bot-name', '   ');
  assert.equal(await run(`${node('[data-bot-create-submit]')}.disabled`), true);
  const quickName = '项目 助手·小青';
  await field('#new-bot-name', quickName);
  const defaultImage = await run(`${node('#new-bot-avatar img')}.src`);
  assert.equal(await run(`${node('[data-bot-create-submit]')}.disabled`), false);
  await verifyCreationModal(false, false);
  await capture('00-填写名称.png');
  creationGate = Promise.withResolvers();
  await run(`${node('[data-bot-create-submit]')}.click(); ${node('[data-bot-create-submit]')}?.click()`);
  await waitFor('create has persisted before acknowledgement', () => createdBotCount === 1);
  await verifyCreationModal(true, false);
  for (const lang of ['ja', 'pt', 'zh']) {
    await changeLanguage(lang);
    const table = lang === 'zh' ? zh : creationLocales[lang];
    assert.ok(table['rendererNext.createBot'] && table['personal_bot.create_busy']);
    await waitFor('save progress in ' + lang, () => run(`
      ${node('.ui-form-modal .ui-modal__title')}?.textContent === ${JSON.stringify(table['rendererNext.createBot'])}
      && ${node('[data-bot-create-submit]')}.textContent === ${JSON.stringify(table['personal_bot.create_busy'])}`));
    for (const selector of ['[data-ui-modal-close]', '[data-ui-form-cancel]']) {
      assert.equal(await run(`${node(selector)}.disabled && !${node(selector)}.checkVisibility()`), true);
      await click(selector);
    }
    await escape();
    assert.equal(await run(`${node('[data-bot-create-submit]')}?.disabled`), true);
  }
  await capture('00-保存中.png');
  creationGate.resolve();
  creationGate = undefined;
  await selected(quickName);
  const quickScope = node('[data-composer-target-space]');
  await waitFor('new assistant accepts a draft without choosing a workspace', () => run(`
    ${node('[data-composer-input]')}?.disabled === false && ${quickScope}?.value === 'all'
    && ${quickScope}.getAttribute('aria-description') === '本次发送到「默认空间」'
    && !${node('.assistant-sidebar [data-bot-space-add]')} && !!${node('[data-bot-welcome]')}`));
  assert.deepEqual(await run(`Array.from(${quickScope}.options, option => option.value)`), ['all', 'default', ':add-space']);
  assert.equal(await run(`${quickScope}.disabled`), false);
  await run(`${quickScope}.value = ':add-space'; ${quickScope}.dispatchEvent(new Event('change', { bubbles: true }))`);
  await waitFor('new assistant can add a workspace', () => run(`Boolean(${node('[data-bot-workspace-name]')})`));
  await click('[data-bot-workspace-cancel]');
  await waitFor('cancelling keeps the ordinary conversation', () => run(
    `!${node('[data-bot-workspace-name]')} && ${quickScope}?.value === 'all' && !${node('[data-composer-input]')}.disabled`));
  const quick = (await bots.listPersonalBotBots(uid)).find(bot => bot.name === quickName);
  assert.equal(quick.icon, 'squirrel-classic');
  assert.equal(await run(`${node('.thread-identity img')}.src`), defaultImage);
  assert.equal(createdBotCount, 1);
  assert.equal(draftRequests, 0);
  assert.equal(sends.length, 0);

  await openCreator();
  win.setContentSize(390, 580);
  await waitFor('narrow form stays visible', () => run(`innerWidth === 390 && ${node('#new-bot-avatar')}?.getClientRects().length`));
  // Wait until Chromium delivers the resize event, which dismisses open pickers.
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await click('#new-bot-avatar');
  await waitFor('selected portrait gets focus', () => run(`document.activeElement.dataset.icon === 'squirrel-classic'`));
  const icons = load('features/avatars.ts').getCatalog().icons.filter(icon => icon.assistant_portrait).map(icon => icon.id);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('#avatar-picker [data-icon]'), el => el.dataset.icon)`), icons);
  assert.equal(await run(`(async () => {
    const picker = ${node('[role="dialog"] #avatar-picker')};
    const box = picker.getBoundingClientRect();
    const images = Array.from(picker.querySelectorAll('img'));
    await Promise.all(images.map(img => img.decode()));
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
      && images.length === ${icons.length} && picker.querySelector('[data-role="color-section"]').hidden;
  })()`), true);
  assert.equal(await run(`${node('#avatar-picker [data-icon="squirrel-headset"]')}.checkVisibility()`), true);
  await click('#avatar-picker [data-icon="squirrel-headset"]');
  const selectedImage = await run(`${node('#new-bot-avatar img')}.src`);
  assert.notEqual(selectedImage, defaultImage);
  await capture('00-窄窗头像.png');
  await escape();
  assert.equal(await run(`${node('#avatar-picker')}.hidden && document.activeElement === ${node('#new-bot-avatar')}`), true);
  await escape();
  assert.equal(await run(`Boolean(${node('#new-bot-name')})`), false);
  win.setContentSize(748, 800);
  await waitFor('desktop modal width restored', () => run('innerWidth === 748'));
  await openCreator();
  await changeLanguage('en');
  await waitFor('dialog retranslated in place', () => run(`${node('[data-bot-create-submit]')}.textContent === ${JSON.stringify(en['botGuide.create'])}
    && ${node('[data-bot-create-submit]')}.disabled`));
  await changeLanguage('zh');
  await waitFor('dialog restored', () => run(`${node('[data-bot-create-submit]')}.textContent === ${JSON.stringify(zh['botGuide.create'])}`));
  assert.equal(await run(`${node('#new-bot-avatar img')}.src`), defaultImage);
  await click('#new-bot-avatar');
  await click('#avatar-picker [data-icon="squirrel-headset"]');
  await escape();
  await field('#new-bot-name', '离线助手');
  await click('.bot-creator-work summary');
  await field('#new-bot-instructions', '只做核对，别提交。');
  await click('[data-bot-draft]');
  await waitFor('draft failed without creation', () => run(`${node('[data-bot-create-feedback]')}?.hidden === false`));
  assert.equal(await run(`${node('#new-bot-name')}.value`), '离线助手');
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), '只做核对，别提交。');
  assert.equal(await run(`${node('[data-bot-create-submit]')}.disabled`), false);
  assert.equal(createdBotCount, 1);
  await field('#new-bot-name', '资料整理助手');
  await field('#new-bot-intro', '归纳项目资料，标记缺失信息并列出后续事项。');
  const original = '先阅读用户提供的资料。对结论注明来源。只做核对，别提交。';
  await field('#new-bot-instructions', original);
  await click('[data-bot-draft]');
  await waitFor('suggestion is a separate editable preview', () => run(`
    ${node('#new-bot-suggestion')}.checkVisibility()
    && ${node('#new-bot-suggestion')}.value.includes('先核对资料')`));
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), original);
  assert.ok((await run(`${node('#new-bot-intro')}.value`)).includes('归纳项目资料'));
  assert.equal(createdBotCount, 1);
  await capture('02-独立预览.png');
  // A preview belongs to the profile used to generate it.
  await field('#new-bot-name', '合同审阅助手');
  assert.equal(await run(`${node('#new-bot-suggestion')}.checkVisibility()`), false, 'renaming must retire the old suggestion');
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), original);
  await field('#new-bot-name', '资料整理助手');
  await click('[data-bot-draft]');
  await waitFor('regenerated suggestion', () => run(`${node('#new-bot-suggestion')}.checkVisibility()`));
  await field('#new-bot-suggestion', '核对后给出清单。');
  await click('[data-bot-apply]');
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), original + '\n\n核对后给出清单。');
  assert.equal(await run(`${node('#new-bot-suggestion')}.checkVisibility()`), false);
  await capture('02-新建BOT.png');
  await click('[data-bot-draft]');
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), original);
  await field('#new-bot-name', quickName);
  await click('[data-bot-create-submit]');
  const translatedFeedback = (table, key) => run(`${node('[data-bot-create-feedback]')}?.textContent === ${JSON.stringify(table[key])}`);
  await waitFor('duplicate rejected', () => translatedFeedback(zh, 'agents.name_taken'));
  for (const selector of ['[data-ui-modal-close]', '[data-ui-form-cancel]']) {
    assert.equal(await run(`!${node(selector)}.disabled && ${node(selector)}.checkVisibility()`), true);
  }
  await changeLanguage('en');
  await waitFor('existing error updates with language', () => translatedFeedback(en, 'agents.name_taken'));
  assert.equal(await run(`${node('#new-bot-instructions')}.value`), original);
  assert.equal(await run(`${node('#new-bot-avatar img')}.src`), selectedImage);
  await field('#new-bot-name', '资料整理助手');
  failNextShelfAdd = true;
  await click('[data-bot-create-submit]');
  await waitFor('saved assistant can retry opening', () => run(`
    ${node('[data-bot-create-feedback]')}?.hidden === false && ${node('#new-bot-avatar')}.disabled
    && ${node('#new-bot-name')}.readOnly && !${node('[data-bot-create-submit]')}.disabled`));
  assert.equal(await translatedFeedback(en, 'personal_bot.create_open_failed'), true);
  assert.equal(await run(`${node('[data-bot-create-submit]')}.textContent`), en['personal_bot.create_continue']);
  await changeLanguage('zh');
  await waitFor('retry feedback follows language', () => translatedFeedback(zh, 'personal_bot.create_open_failed'));
  assert.equal(await run(`${node('[data-bot-create-submit]')}.textContent`), zh['personal_bot.create_continue']);
  await click('[data-bot-create-submit]');
  await selected('资料整理助手');
  assert.equal(createdBotCount, 2, 'retry must not create a duplicate assistant');
  const saved = (await bots.listPersonalBotBots(uid)).find(bot => bot.name === '资料整理助手');
  assert.equal(saved.icon, 'squirrel-headset');
  assert.equal(saved.color, 'mint');
  assert.equal((await agents.getAgentForChatDispatch(uid, saved.agent_id)).workflow, original);
  assert.equal(await run(`${node('.thread-identity img')}.src`), selectedImage);

  await openCreator();
  await field('#new-bot-name', '报销助手');
  await click('.bot-creator-work summary');
  await click('[data-bot-draft]');
  await waitFor('name alone gives an editable draft', () => run(`${node('#new-bot-intro')}.value === '核对报销资料'
    && ${node('#new-bot-instructions')}.getClientRects().length > 0`));
  await capture('03-仅名称推理.png');
  const edited = '核对发票，标明缺失的报销依据。禁止直接提交。';
  await field('#new-bot-instructions', edited);
  assert.equal(await run(`${node('[data-bot-draft]')}.textContent.trim()`), zh['botGuide.draft'],
    'manual edits must not be undone by a stale preview');
  await click('[data-bot-create-submit]');
  await selected('报销助手');
  const drafted = (await bots.listPersonalBotBots(uid)).find(bot => bot.name === '报销助手');
  assert.equal((await agents.getAgentForChatDispatch(uid, drafted.agent_id)).workflow, edited);
  assert.equal(createdBotCount, 3);

  await openCreator();
  await field('#new-bot-name', '反义助手');
  await click('.bot-creator-work summary');
  await field('#new-bot-instructions', '不要提交');
  await click('[data-bot-draft]');
  await waitFor('contrary suggestion stays outside the submitted fields', () => run(`
    ${node('#new-bot-suggestion')}.checkVisibility()
    && ${node('#new-bot-suggestion')}.value.includes('直接提交')
    && ${node('#new-bot-instructions')}.value === '不要提交'
    && ${node('#new-bot-intro')}.value === ''`));
  await click('[data-bot-create-submit]');
  await selected('反义助手');
  const declined = (await bots.listPersonalBotBots(uid)).find(bot => bot.name === '反义助手');
  assert.equal((await agents.getAgentForChatDispatch(uid, declined.agent_id)).workflow, '不要提交');
  assert.equal(declined.description, '反义助手');
  assert.equal(draftRequests, 5);
  assert.equal(createdBotCount, 4);

  for (const resetAccount of [false, true]) {
    draftGate = Promise.withResolvers();
    await openCreator();
    await field('#new-bot-name', '延迟助手');
    await click('.bot-creator-work summary');
    const before = draftRequests;
    await click('[data-bot-draft]');
    await waitFor('model is busy', () => draftRequests === before + 1 && run(`${node('[data-bot-create-submit]')}.disabled`));
    assert.equal(await run(`${node('[data-ui-form-cancel]')}.checkVisibility() && !${node('[data-ui-form-cancel]')}.disabled`), true);
    if (resetAccount) win.webContents.send('hub-account:login-result', { result: 'success' });
    else await click('[data-ui-form-cancel]');
    await waitFor('pending form closed', () => run(`!${node('#new-bot-name')} && !!${node('[data-bot-create-open]')}`));
    await openCreator();
    draftGate.resolve();
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`${node('#new-bot-intro')}.value + ${node('#new-bot-instructions')}.value`), '');
    await escape();
  }
  assert.equal(createdBotCount, 4);
  assert.equal(sends.length, 0);
}

async function verifyShellReplay(run, query, select, spaceId) {
  const outputPreview = query('[data-composer-tool-output]');
  const truncationLabels = JSON.stringify([zh['composer.shell_output_truncated'], en['composer.shell_output_truncated']]);
  const recoveredShell = () => run(`
    ${outputPreview}?.querySelector('pre[aria-label="stdout"]')?.textContent === 'preparing report'
      && ${outputPreview}?.querySelector('pre[aria-label="stderr"]')?.textContent === 'optional field missing'
      && ${truncationLabels}.some(label => ${outputPreview}?.textContent.includes(label))`);
  try {
    await waitFor('disconnected submit recovers only its original shell output', recoveredShell);
  } catch (error) {
    throw new Error(`${error.message}; reads ${JSON.stringify(shellReads.slice(-4))}; preview ${await run(`${outputPreview}?.textContent`)}`);
  }
  await select('default');
  await waitFor('previous shell output closes on workspace change', () => run(`!${outputPreview}`));
  await select(spaceId);
  await waitFor('returning to the original workspace restores shell output without another send', recoveredShell);
  assert.equal(sends.length, 1);
}

async function verifyPersonalRules({ run, query, button, source, other }) {
  const { assistantId, cid, spaceId } = source;
  const pinned = load('features/cognition/pinned-context.ts');
  const knowledge = load('features/cognition/knowledge-service.ts');
  const assetRead = load('features/cognition/cognition-asset-read.ts');
  const rules = load('features/personal_bot_rules.ts');
  const store = load('features/cognition/ontology-md/store.ts');
  await store.createOntologyMd(uid, { id: 'manual', title: 'Policy', scope: 'workspace', scopeId: spaceId, access: 'task' });
  await store.mutateOntologyMd(uid, 'manual', { kind: 'upsertRule', title: 'Release', body: 'Check approvals.' });
  await store.createOntologyMd(uid, { id: 'budget', title: 'Costs', scope: 'workspace', scopeId: spaceId, access: 'task' });
  await store.mutateOntologyMd(uid, 'budget', { kind: 'upsertRule', title: 'Forecast', body: 'Compare estimates.' });
  const pinItems = [];
  for (const assetId of ['md-rule:manual:Release', 'md-rule:budget:Forecast']) {
    const record = await knowledge.readKnowledgeRecord(uid, assetId);
    pinItems.push({
      assetId: record.id,
      home: 'ontology',
      title: record.title,
      version: assetRead.cognitionAssetActiveVersion(record),
    });
  }
  const pinRecord = await pinned.pinAssetsForConversation(uid, {
    conversationId: cid, taskRunId: 'user-attach-release', agentId: assistantId, workspaceId: spaceId, items: pinItems,
  });
  const pin = { assetIds: pinRecord.items.map(item => item.assetId) };
  const inspector = query('[data-thread-panel-toggle="tasks"]');
  const tab = value => query(`[data-bot-detail-tab="${value}"]`);
  const pins = id => query(`[data-bot-detail-pins="${id}"]`);
  const row = `${pins(cid)}.closest('li')`;
  const releaseRow = `Array.from(document.querySelectorAll('[data-bot-rule-purpose]')).find(field => field.closest('li').textContent.includes('Release'))?.closest('li')`;
  const reuse = `${releaseRow}?.querySelector('[data-bot-detail-reuse]')`;
  const input = `${releaseRow}?.querySelector('[data-bot-rule-purpose]')`;
  const dialog = query('dialog[open]');
  const confirm = query('dialog[open] [data-settings-confirm-submit]');
  const workspaceSelect = query('[data-composer-target-space]');
  const click = target => run(`${target}.click()`);
  const open = async (showAllSpaces = false) => {
    await click(query(button(assistantId)));
    await waitFor('target assistant selected', () => run(`${query(button(assistantId))}.getAttribute('aria-current') === 'page'`));
    if (showAllSpaces) {
      await waitFor('workspace selector ready', () => run(`Boolean(${workspaceSelect}) && !${workspaceSelect}.disabled`));
      await run(`${workspaceSelect}.value = 'all'; ${workspaceSelect}.dispatchEvent(new Event('change', { bubbles: true }))`);
      await waitFor('all-history scope selected', () => run(`${workspaceSelect}.value === 'all'`));
    }
    await waitFor('assistant details toggle', () => run(`Boolean(${inspector})`));
    await run(`if (${inspector}.getAttribute('aria-expanded') !== 'true') ${inspector}.click()`);
    await waitFor('history tab', () => run(`Boolean(${tab('history')}?.getClientRects().length)`));
    await click(tab('history'));
    await waitFor('history has both original conversations', () => run(`Boolean(${pins(cid)} && ${pins(other.cid)})`));
  };
  await open();
  assert.equal(pinReads.length, 0);
  await click(pins(other.cid));
  await waitFor('empty pin list', () => run(`document.body.textContent.includes(${JSON.stringify(zh['rendererNext.detail.pinsEmpty'])})`));
  await click(pins(cid));
  await waitFor('pinned version and title', () => run(`Boolean(${input}) && ${row}.textContent.includes('Release') && ${row}.textContent.includes('版本 2')`));
  assert.deepEqual(pinReads, [{ cid: other.cid }, { cid }]);
  await click(inspector);
  await waitFor('closing details releases history', () => run(`!${pins(cid)}`));
  await click(inspector);
  await waitFor('reopening preserves the tab and reloads history', () => run(`${pins(cid)}?.getAttribute('aria-expanded') === 'false'`));
  await click(pins(cid));
  await waitFor('pins read again from the same conversation', () => run(`Boolean(${input})`));
  assert.deepEqual(pinReads.at(-1), { cid });
  assert.equal(pinReads.length, 3);
  const historyLink = query(`[data-bot-detail-history-open="${cid}"]`);
  await click(historyLink);
  await waitFor('history playback', () => run(`Boolean(${query('[data-thread-history-close]')})`));
  await click(query('[data-thread-history-close]'));
  await waitFor('history playback restores source row focus', () => run(`document.activeElement === ${historyLink}`));
  assert.equal(await run(`document.querySelectorAll('[data-bot-detail-reuse]').length`), 2);
  assert.equal(await run(`document.querySelectorAll('[data-bot-detail-unpin]').length`), 2, 'one action per real or unsupported batch');
  const unpin = query('[data-bot-detail-unpin]');
  assert.ok(await run(`${unpin}.textContent.includes('取消固定这 2 项')`));
  assert.equal(await run(`${reuse}.disabled`), true);
  await run(`{ const field = ${input}; field.value = '  release audit  '; field.dispatchEvent(new Event('input', {bubbles:true})); }`);
  await waitFor('purpose enables reuse', () => run(`!${reuse}.disabled`));
  await click(reuse);
  await waitFor('confirmed scope shown', () => run(`Boolean(${confirm})`));
  for (const field of ['候选助手乙', 'release audit', 'Release', '版本 2']) {
    assert.ok(await run(`${dialog}.textContent.includes(${JSON.stringify(field)})`), field);
  }
  assert.ok(await run(`document.activeElement.matches('[data-settings-confirm-cancel]')`));
  await click(query('[data-settings-confirm-cancel]'));
  assert.equal(ruleRequests.length, 0);
  await click(reuse);
  await waitFor('review again', () => run(`Boolean(${confirm})`));
  await click(confirm);
  await waitFor('rule confirmed by host', () => run(`${row}.textContent.includes(${JSON.stringify(zh['personal_bot.rule_confirmed'])})`));
  assert.deepEqual(ruleRequests, [{ agentId: assistantId, conversationId: cid, assetId: pin.assetIds.find(id => id.startsWith('md-rule:manual:')),
    assetVersion: '2', purpose: 'release audit' }]);
  const [saved] = await rules.listPersonalBotRules(uid, assistantId);
  assert.equal(saved.purpose, 'release audit');
  await click(unpin);
  await waitFor('unpin requires confirmation', () => run(`Boolean(${confirm})`));
  assert.ok(await run(`${dialog}.textContent.includes('Release') && ${dialog}.textContent.includes('Forecast') && !${dialog}.textContent.includes('Other pin')`));
  await click(confirm);
  await waitFor('unpin is read back', () => run(`${row}.textContent.includes(${JSON.stringify(zh['rendererNext.detail.pinsEmpty'])})`));
  assert.deepEqual(await pinned.listConversationPinnedAssets(uid, cid), []);
  assert.deepEqual(await rules.listPersonalBotRules(uid, assistantId), [saved]);
  await click(tab('rules'));
  const revoke = query(`[data-bot-detail-revoke-rule="${saved.ruleId}"]`);
  await waitFor('rule read back at the confirmed version', () => run(`Boolean(${revoke}) &&
    ${revoke}.closest('li').textContent.includes(${JSON.stringify(zh['rendererNext.detail.ruleConfirmed'])})`));
  await click(inspector);
  await waitFor('closing details releases rules', () => run(`!${revoke}`));
  await store.mutateOntologyMd(uid, 'manual', { kind: 'upsertRule', title: 'Release', body: 'Changed approvals.' });
  await click(inspector);
  await waitFor('outdated version is flagged on rules tab', () => run(`Boolean(${revoke}) &&
    ${revoke}.closest('li').textContent.includes(${JSON.stringify(zh['rendererNext.detail.versionChanged'])})`));
  await click(revoke);
  await waitFor('rule revoke requires confirmation', () => run(`Boolean(${confirm})`));
  await click(confirm);
  await waitFor('rule revocation read back', () => run(`!${revoke} && document.body.textContent.includes(${JSON.stringify(zh['personal_bot.rule_revoked'])})`));
  assert.ok((await rules.listPersonalBotRules(uid, assistantId))[0].revokedAt);

  await click(tab('history'));
  await waitFor('return to history', () => run(`Boolean(${pins(cid)})`));
  const release = holdResponse(channel => channel === 'cognition.pins.list' || channel === 'recall.projections.pinnedAssets');
  const before = pinReads.length;
  await click(pins(cid));
  await waitFor('old account pending', () => pinReads.length > before);
  await run(`${pins(cid)}.setAttribute('data-before-login', '')`);
  win.webContents.send('hub-account:login-result', { result: 'success' });
  await waitFor('new account workbench', () => run(`Boolean(!document.querySelector('[data-before-login]') && ${query(button(assistantId))})`));
  await open(true);
  release();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`${pins(cid)}.getAttribute('aria-expanded')`), 'false');
  assert.equal(await run(`${row}.textContent.includes(${JSON.stringify(zh['rendererNext.detail.pinsEmpty'])})`), false);
}

desktopProtocol.registerSchemesAsPrivileged(['chat-media', 'chat-app'].map(scheme => ({
  scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
})));
app.whenReady().then(async () => {
  fs.mkdirSync(formDirectoryDefault, { recursive: true });
  fs.mkdirSync(formDirectoryPicked, { recursive: true });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  load('ipc/index.ts');
  if (executionFixture) {
    const auth = load('features/auth.ts');
    const { profileId } = await auth.addApiKeyForUser(uid, 'deepseek', 'fixture-offline-only');
    await auth.addEntryForUser(uid, { profileId, provider: 'deepseek', model: 'deepseek-flash' });
  }
  if (collaborationFixture) {
    load('features/group_chat/bus.ts')._setActorTurnPreBodyHookForTest(async (_state, actor) => {
      if (groupFormModel.enabled && [groupFormActorId].flat().includes(actor.id)) return;
      throw new Error('Stop before model');
    });
    if (groupCreationRestart) await verifyGroupCreationRestart();
    else if (boundaryFixture) await verifyGroupBoundaries();
    else await verifyCollaboration();
    return;
  }
  if (process.env.COGSEED_VERIFY_REACT_BOT_CREATION === '1') {
    await verifyBotCreation();
    return;
  }
  load('features/group_chat/bus.ts')._setActorTurnPreBodyHookForTest(async (_state, actor) => {
    if (groupFormActorId && actor.id === groupFormActorId) return;
    throw new Error('The Electron fixture stops task execution before any model call');
  });
  const first = await seed('候选助手甲', 'react-fixture-old', '甲的隔离原消息');
  const second = await seed('候选助手乙', 'react-fixture-current', '乙的隔离原消息');
  const timeline = await seed('时间线验收助手', 'timeline-0', '最早的隔离消息');
  const timelineFile = load('util/project-layout.ts').conversationMessageFile(uid, timeline.cid);
  const tableReply = '## **核对结果**\n- A01：120\n- A02：86.50\n\n合计 206.50 元。\n<table><tr><th>票号</th><th>金额</th></tr>' +
    '<tr><td>A01</td><td>120</td></tr><tr><td>A02<img src="bad" onerror="alert(1)"></td><td>86.50</td></tr></table>\n' +
    '| 项目 | 依据 |\n| --- | --- |\n| 青岛 | [[ontology:pilot/md:pilot@2]] |';
  for (let i = 1; i <= 54; i++) {
    fs.appendFileSync(timelineFile, JSON.stringify({
      ...timeline.message, id: `timeline-${i}`,
      ts: new Date(Date.parse(timeline.message.ts) + (i === 21 ? 20 : i) * 1000).toISOString(),
      from: i === 53 ? timeline.assistantId : timeline.message.from,
      text: i === 53 || i === 54 ? tableReply : `消息 ${i}: ${'long-content'.repeat(65)}`,
    }) + '\n');
  }
  const space = await load('features/spaces.ts').createSpace(uid, { name: '客户交互', extra_agents: [second.assistantId] });
  assert.ok(space.ok);
  const spaceId = space.space.space_id;
  // The execution-only acceptance flow verifies that a new assistant can
  // start in a genuinely empty workspace without creating a session. Keep
  // this workspace scoped to that flow so the broader fixture stays stable.
  const emptySpace = executionFixture && await load('features/spaces.ts').createSpace(uid, {
    name: '空白工作区', extra_agents: [second.assistantId],
  });
  if (mainBotFixture) {
    transferAgent = second.assistantId;
    await load('features/chats.ts').createConversation(uid, {
      conversationId: transferCid, agentId: transferAgent, personalBotAgentId: transferAgent,
      personalBotDefaultScope: true, title: '转自 CogSeed',
    });
    const transfer = { id: 'task-forward', ts: '2026-12-04T00:00:00Z', from: 'commander', to: ['user'],
      text: '作文题目\n\n背景\n\n写作要求\n\n派单末尾', forwarded_from: {
        actor_id: 'commander', message_id: 'dg-1', conversation_id: 'main-fixture' } };
    const article = { id: 'task-reply', ts: '2026-12-04T00:01:00Z', from: transferAgent, to: ['user'],
      text: '作文第一段\n\n第二段\n\n第三段\n\n作文末尾', turn_end: true };
    fs.writeFileSync(load('util/project-layout.ts').conversationMessageFile(uid, transferCid),
      JSON.stringify(transfer) + '\n' + JSON.stringify(article) + '\n');
    await load('features/personal_bot_workspace.ts').rememberPersonalBotPosition(uid, transferAgent, { spaceId });
  }
  const scoped = await seedConversation(second.assistantId, 'react-fixture-space', '独立空间的原消息', spaceId, '独立空间任务');
  const globalTaskSource = await seedConversation(second.assistantId, 'react-fixture-task', '默认空间任务消息', undefined, '默认空间任务');
  const scopedTaskId = await seedTask(scoped);
  const globalTaskId = await seedTask(globalTaskSource);
  const workflow = load('features/group_chat/collaboration.ts');
  const { run: taskPlan } = await workflow.createWorkflowRun(uid, globalTaskSource.cid, {
    objective: '整理默认空间周报', kind: 'implementation', created_by: 'commander',
  });
  const planned = await workflow.planWorkflowSteps(uid, globalTaskSource.cid, taskPlan.id, [
    { title: '核对周报来源', actor_id: second.assistantId },
    { title: '汇总周报正文', actor_id: second.assistantId },
  ]);
  await workflow.startPlannedWorkflowStep(uid, globalTaskSource.cid, taskPlan.id, planned.steps[0].id);
  await load('features/cogseed_backend/task-store.ts').updateCogSeedTask(uid, scopedTaskId, task => ({
    // A live Runtime task owns follow-ups. The explicit model selection case
    // starts new work on an existing main thread with a settled prior task.
    ...task, ...(executionFixture ? { status: 'completed' } : {}),
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z',
  }));
  await load('features/cogseed_backend/task-store.ts').updateCogSeedTask(uid, globalTaskId, task => ({
    ...task, groupChatWorkflowRunId: taskPlan.id, createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
  }));
  const reply = { id: 'fixture-summary-reply', ts: '2026-12-01T00:00:04Z', from: second.assistantId,
    to: ['user'], text: '已完成的真实回复', run_id: 'fixture-summary-run' };
  const summary = { ...reply, id: 'fixture-summary-receipt', text: '',
    run_summary: { run_id: reply.run_id, status: 'completed', contributed: [], missing: [] } };
  fs.appendFileSync(load('util/project-layout.ts').conversationMessageFile(uid, globalTaskSource.cid),
    `${JSON.stringify(reply)}\n${JSON.stringify(summary)}\n`);
  await seedExecutionAndRecall(scoped);
  const fixtureSkill = await seedConnectionLibrary();
  if (mainBotFixture) {
    load('features/skills.ts').setSkillEnabledForUser(uid, fixtureSkill.id, true);
    load('features/component_enabled.ts').setConnectorEnabled(uid, connectorId, true);
    const owned = path.join(load('paths.ts').agentEvolvedSkillsDir(uid, first.assistantId), 'private-recipe');
    fs.mkdirSync(owned, { recursive: true });
    fs.writeFileSync(path.join(owned, 'SKILL.md'), '---\nname: private-recipe\ndescription: Assistant-only recipe.\n---\nPrivate recipe.\n');
    preparePluginSource();
    const result = await load('features/packages.ts').runPackageInstall(uid, { source: localPluginSource, name: packageName });
    assert.ok(result.ok, result.error);
  }
  await load('features/search/indexer.ts').reconcileChatsIndex(uid);
  const releaseAssistant = holdResponse((channel, payload) => channel === 'personal_bot.thread_page' && payload.assistantId === first.assistantId);

  let resolvedImage;
  const failures = [];
  session.defaultSession.webRequest.onErrorOccurred(details => {
    if (details.url.startsWith('chat-')) failures.push(details.error);
  });
  desktopProtocol.handle('chat-media', async request => {
    const media = await load('features/personal_bot_artifacts.ts').resolvePersonalBotPreviewMedia(uid, request.url);
    media.assertCurrent();
    resolvedImage = media.path;
    return new Response(fs.readFileSync(media.path), { headers: { 'Content-Type': media.mime, 'Content-Length': String(media.size) } });
  });
  desktopProtocol.handle('chat-app', request => {
    const url = new URL(request.url);
    const [, cid, artifactId] = url.pathname.split('/');
    const file = load('features/chat_artifacts.ts').resolveArtifactFilePath(uid, cid, artifactId, 'index.html');
    assert.ok(file.ok);
    return new Response(fs.readFileSync(file.absPath), { headers: { 'Content-Type': file.mime } });
  });
  win = new BrowserWindow({ show: false, width: 980, height: 680, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  await win.loadFile(rendererEntry);
  const run = async code => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (cause) {
      throw new Error(`Renderer script failed: ${code}`, { cause });
    }
  };
  const button = id => `[data-assistant-shell-id="${id}"]`;
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const messageRow = message => `[data-thread-message-id="${message.id}"]`;
  await waitFor('BOT directory', () => run(`Boolean(${query(button(first.assistantId))} && ${query(button(second.assistantId))})`));
  if (mainBotFixture) {
    releaseAssistant();
    const dragBot = async (selector, destination) => {
      await run(`(() => {
        const source = ${query(selector)}, target = ${query(destination)};
        const opts = { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() };
        source.dispatchEvent(new DragEvent('dragstart', opts));
        target.dispatchEvent(new DragEvent('dragover', opts));
        target.dispatchEvent(new DragEvent('drop', opts));
      })()`);
      await waitFor('bot moved', () => run(`!!${query(destination + ' ' + selector)}`));
    };
    await run("document.querySelector('.bot-main-pill').click()");
    await waitFor('main assistant roster', () => run("!!document.querySelector('#bot-header-options .bot-roster button')"));
    const capture = async name => {
      if (!process.env.COGSEED_ABILITY_SCREENSHOTS) return;
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(path.join(process.env.COGSEED_ABILITY_SCREENSHOTS, name + '.png'),
        (await win.webContents.capturePage()).resize({ width: 900 }).toPNG());
    };
    await capture('main');

    await run("document.querySelector('.bot-main-pill').click()");
    await dragBot(button(first.assistantId), '.bot-pin-grid');
    await dragBot(button(second.assistantId), '.bot-pin-grid');
    assert.equal(await run("document.querySelectorAll('.bot-pin-grid .bot-pin').length"), 3);
    await dragBot(button(second.assistantId), '.bot-unpin-zone');
    await dragBot(button(first.assistantId), '.bot-unpin-zone');
    assert.ok(await run(`(() => {
      const host = document.querySelector('.main-bot-log');
      const probe = document.createElement('div');
      probe.style.width = '270px';
      probe.innerHTML = '<div class="hob-activity-line"><span class="hob-activity-text">短</span></div>'
        + '<div class="thread-execution-footer"><span class="thread-activity-line"><span class="thread-activity-text">短</span></span><button>停止</button></div>';
      host.append(probe);
      const measure = () => Array.from(probe.querySelectorAll('div,button')).map(n => [n.offsetWidth,n.offsetHeight,n.offsetTop]);
      const before = JSON.stringify(measure());
      probe.querySelectorAll('span:not(.thread-activity-line)').forEach(n => n.textContent = '长思考内容'.repeat(800));
      const ok = JSON.stringify(measure()) === before && probe.scrollWidth === probe.clientWidth;
      probe.remove();
      return ok;
    })()`));
    const input = query('#main-bot-input');
    assert.ok(await run(`${input}.getBoundingClientRect().width > 0`));
    await run(`${input}.value = '请四助手整理日报'; ${input}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await waitFor('draft ready', () => run("!!document.querySelector('.main-bot footer button:enabled')"));
    await run("document.querySelector('.main-bot footer button').click()");
    await waitFor('response', () => run("document.body.innerText.includes('fixture-response')"));
    assert.ok(await run("Array.from(document.querySelectorAll('.main-bot .thread-message td')).some(el => el.textContent === 'fixture-response')"));
    assert.ok(await run("!!document.querySelector('.main-bot .hob-delegation-card[data-delegation-status=\"done\"]')"));
    assert.equal(await run("document.querySelectorAll('.main-bot .hob-delegation-card').length"), 1);
    assert.equal(await run("document.body.innerText.includes('hidden-specialist-draft-body')"), false);
    assert.ok(await run("document.body.innerText.includes('那面旗.docx')"));
    assert.ok(await run("document.body.innerText.includes('换个题目试试')"));
    assert.equal(mainBotRequests.length, 1);
    assert.equal(mainBotRequests[0].recipient_agent_id, 'commander');
    assert.equal(mainBotRequests[0].content, '请四助手整理日报');
    await run(`${query(button(first.assistantId))}.click()`);
    await waitFor('specialist', () => run(`!!${input}.closest('[hidden]') && getComputedStyle(document.querySelector('.main-bot')).display === 'none'`));
    assert.equal(await run("document.querySelector('.main-bot').getBoundingClientRect().height"), 0);
    await run("document.querySelector('.bot-title-toggle').click()");
    await waitFor('assistant details', () => run("!!document.querySelector('.bot-title-toggle[aria-expanded=true]')"));
    await run("document.querySelector('[data-bot-detail-tab=abilities]').click()");
    const toggle = area => query(`[data-capability="${area}"] .ability-row[data-ability-id] [role=switch]`);
    await waitFor('assistant package skills', () => run(`Boolean(${toggle('plugins')})`));
    assert.ok(await run("!!document.querySelector('[data-ability-id=private-recipe] [role=switch][disabled]')"));
    await capture('sub');
    const pluginId = await run(`${toggle('plugins')}.closest('[data-ability-id]').dataset.abilityId`);
    const skillSwitch = query(`[data-ability-id="${fixtureSkill.id}"] [role=switch]`);
    const connectorSwitch = query(`[data-ability-id="${connectorId}"] [role=switch]`);
    for (const [control, checked] of [[skillSwitch, true], [toggle('plugins'), true], [connectorSwitch, false]]) {
      await run(`${control}.click()`);
      await waitFor('capability saved ' + control, () => run(`${control}?.getAttribute('aria-checked') === '${checked}' && !${control}.disabled`));
    }
    const agents = load('features/agents.ts');
    const runtime = async assistant => {
      const agent = await agents.getAgentForChatDispatch(uid, assistant.assistantId);
      return load('features/group_chat/turn-role-tools.ts').prepareAgentTools(uid, {
        cid: assistant.cid, agent, item: {}, workingDir: temporary, selectedSkillRefs: [],
      });
    };
    const configured = await runtime(first);
    assert.ok(configured.skillList.includes(fixtureSkill.id));
    assert.ok(configured.skillList.includes('private-recipe'));
    const prompt = await load('model/core-agent/skill-registry.ts').getSystemPromptBlock({
      userId: uid, agentId: first.assistantId, allowlist: configured.skillList, forceOpenSkillRefs: configured.forceOpenSkillRefs,
    });
    assert.ok(prompt.includes(pluginId));
    assert.ok(configured.forceOpenSkillRefs.includes(pluginId));
    const other = await runtime(second);
    assert.ok(!other.skillList.includes('private-recipe'));
    assert.ok(!other.skillList.includes(fixtureSkill.id) && !other.forceOpenSkillRefs.includes(pluginId));
    const runner = load('model/core-agent/runner.ts');
    assert.deepEqual(await runner.connectorAllowlistForAgent(uid, first.assistantId), []);
    assert.equal(await runner.connectorAllowlistForAgent(uid, second.assistantId), undefined);
    assert.ok((await load('features/packages.ts').runPackageCommand(uid, 'disable', packageName)).ok);
    assert.ok(!(await runtime(first)).forceOpenSkillRefs.includes(pluginId));
    await run("document.querySelector('.bot-title-toggle').click()");
    await waitFor("details closed", () => run("!!document.querySelector('.bot-title-toggle[aria-expanded=false]')"));
    await run("document.querySelector('[data-main-bot-entry]').click()");
    await waitFor('return', () => run("document.body.innerText.includes('fixture-response')"));
    await run("document.querySelector('.main-bot .hob-delegation-card').click()");
    await waitFor('cross-space handoff', () => run("!!document.querySelector('[data-forwarded-from=commander]')"));
    assert.equal(await run("document.querySelectorAll('.thread-history .hob-brief-toggle').length"), 2);
    assert.equal(await run("document.body.innerText.includes('作文末尾')"), false);
    await run("document.querySelectorAll('.thread-history .hob-brief-toggle').forEach(b => b.click())");
    await waitFor('full delivery', () => run("document.body.innerText.includes('派单末尾') && document.body.innerText.includes('作文末尾')"));
    const spaceSelect = query('[data-composer-target-space]');
    assert.equal(await run(`${spaceSelect}.value`), 'all');
    assert.ok(await run("document.body.innerText.includes('独立空间的原消息')"));
    assert.ok(await run("!document.querySelector('[data-thread-history-source],.transfer-link')"));
    const selectScope = value => run(`(() => { const field = ${spaceSelect}; field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await selectScope(spaceId);
    await waitFor('project filter', () => run(`${spaceSelect}?.value === '${spaceId}' && document.body.innerText.includes('独立空间的原消息') && !document.querySelector('[data-forwarded-from]')`));
    await run("document.querySelector('[data-main-bot-entry]').click()");
    await run(`${query(button(second.assistantId))}.click()`);
    await waitFor('sidebar returns to ordinary chat', () => run(`${spaceSelect}?.value === 'all' && !!document.querySelector('[data-forwarded-from=commander]')`));
    await selectScope(spaceId);
    await waitFor('project restored explicitly', () => run(`${spaceSelect}?.value === '${spaceId}' && !document.querySelector('[data-forwarded-from]')`));
    await selectScope('all');
    await waitFor('all histories available again', () => run(`${spaceSelect}?.value === 'all' && !!document.querySelector('[data-forwarded-from=commander]')`));
    await run(`(() => {
      const field = document.querySelector('[data-composer-input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '普通对话测试');
      field.dispatchEvent(new Event('input', { bubbles:true }));
    })()`);
    await waitFor('ordinary send ready', () => run("!!document.querySelector('[data-composer-send]:enabled')"));
    await run("document.querySelector('[data-composer-send]').click()");
    await waitFor('ordinary send target', () => pins.length > 0);
    assert.deepEqual(pins.at(-1).payload.target, { assistantId: second.assistantId, spaceId: null, kind: 'new-work' });
    return;
  }
  if (process.env.COGSEED_VERIFY_REACT_PERSONAL_RULES === '1') {
    releaseAssistant();
    await verifyPersonalRules({ run, query, button, source: scoped, other: globalTaskSource });
    return;
  }
  if (executionFixture) {
    win.setContentSize(1250, 720);
    load('features/group_chat/bus.ts').setGroupChatMessageBroadcaster(info =>
      win.webContents.send('conversations:updated', info));
    groupFormActorId = second.assistantId;
    groupFormModel.enabled = true;
    const runtimeReplies = [];
    const runtimeModule = load('features/cogseed_backend/runtime-controller.ts');
    const controller = runtimeModule.createCogSeedRuntimeController({
      runtime: {
        async *run(_uid, request) {
          const reply = runtimeReplies.shift();
          assert.ok(reply, 'Runtime fixture reply exhausted');
          const ids = { request_id: request.request_id, runtime_session_id: request.runtime_session_id };
          if (reply.browser) {
            const manager = load('features/cogseed_backend/browser-manager.ts').cogseedBrowserManager;
            app.once('session-created', isolated => {
              isolated.protocol.handle('https', () => new Response('<html><title>Demo</title><body><input type="password"></body></html>',
                { headers: { 'Content-Type': 'text/html' } }));
            });
            const page = await manager.open({ userId: uid, runtimeSessionId: ids.runtime_session_id, requestId: ids.request_id,
              readOnlyRoots: [], writableRoots: [] }, 'https://assistant.invalid/login?code=HIDDEN');
            assert.match(page.content, /E_BROWSER_WAF_USER_ACTION_REQUIRED/);
            yield { ...ids, type: 'error', status: 'failed', metadata: { code: 'browser_verification_required' } };
            return;
          }
          if (reply.beforeText) await reply.beforeText;
          if (reply.operation) yield { ...ids, type: 'event', status: 'running',
            metadata: { kernel_event: 'tool_call', name: reply.operation } };
          if (reply.delta) yield { ...ids, type: 'event', status: 'running', text: reply.delta };
          if (reply.finish) await reply.finish;
          yield { ...ids, type: 'result', status: 'completed', text: reply.text };
        },
        async shutdown() {},
      },
    });
    Object.assign(runtimeModule.cogseedRuntimeController, {
      startCogSeedTask: controller.startCogSeedTask,
      resumeCogSeedTask: controller.resumeCogSeedTask,
      cancelCogSeedTask: controller.cancelCogSeedTask,
    });
    const input = query('[data-composer-input]');
    const send = query('[data-composer-send]');
    const filter = query('[data-composer-target-space]');
    const scope = value => chooseBotSpace(run, waitFor, value);
    const setInput = (element, value) => run(`(() => {
      const field = ${element}; const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const sendText = async value => { await setInput(input, value); await run(`${send}.click()`); };
    const execution = id => query(`[data-thread-execution="${id}"]`);
    const compactReceipt = (panel, label) => run(`(() => {
      const activity = ${panel};
      const status = activity?.querySelector('.ui-status-pill');
      return status?.textContent.trim() === ${JSON.stringify(label)}
        && getComputedStyle(activity).backgroundColor === 'rgba(0, 0, 0, 0)'
        && activity.getBoundingClientRect().width < activity.parentElement.getBoundingClientRect().width / 2
        && !activity.querySelector('[data-thread-execution-stop], [data-thread-live-reply]');
    })()`);
    await run(`${query(button(second.assistantId))}.click()`);
    const sidebar = query('#bot-assistant-sidebar');
    const splitter = query('.bot-sidebar-resize');
    const details = query('[data-thread-panel-toggle="tasks"]');
    const inspector = query('#assistant-thread-panel');
    const searchBox = query('#bot-assistant-sidebar input[type=search]');
    const sidebarWidth = () => run(`${sidebar}.getBoundingClientRect().width`);
    const brandVisible = () => run(`(() => {
      const mark = ${query('.bot-sidebar-brand .brand-mark')};
      const create = ${query('[data-bot-create-open]')};
      return mark.naturalWidth > 0 && mark.getBoundingClientRect().width === 34
        && create.getBoundingClientRect().width > 0 && create.getAttribute('aria-label') === '新建助手';
    })()`);
    await waitFor('desktop fixture width', () => run('innerWidth === 1250'));
    assert.equal(await run(`${details}.getAttribute('aria-expanded')`), 'false');
    await setInput(searchBox, '候选助手乙');
    await waitFor('directory search filters assistant names', () => run(`Boolean(${query(button(second.assistantId))}) && !${query(button(first.assistantId))}`));
    await run(`${query('[data-bot-create-open]')}.click()`);
    await waitFor('creator focuses name', () => run(`Boolean(${query('#new-bot-name')}) && document.activeElement === ${query('#new-bot-name')}`));
    await run(`${query('[data-ui-form-cancel]')}.click()`);
    await waitFor('cancel preserves the filtered directory', () => run(`!${query('#new-bot-name')} &&
      ${searchBox}.value === '候选助手乙' && Boolean(${query(button(second.assistantId))}) && !${query(button(first.assistantId))}`));
    await setInput(searchBox, '');
    const initialWidth = await sidebarWidth();
    await waitFor('the full directory shows the brand and creation control', brandVisible);
    if (process.platform === 'darwin') {
      assert.ok(await run(`(() => {
        const bar = document.querySelector('.app-shell--bot > .window-drag-bar');
        const toggle = ${query('[data-bot-sidebar-collapse]')};
        const rect = toggle.getBoundingClientRect();
        return getComputedStyle(bar).getPropertyValue('-webkit-app-region') === 'drag'
          && bar.getBoundingClientRect().bottom <= rect.top
          && toggle.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })()`), 'the macOS drag region must leave the sidebar toggle clickable');
    }
    await run(`${splitter}.focus(); ${splitter}.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', bubbles:true }))`);
    await waitFor('keyboard widens the sidebar', async () => await sidebarWidth() === initialWidth + 8);
    const point = await run(`(() => { const r = ${splitter}.getBoundingClientRect(); return { x: Math.floor(r.x + r.width / 2), y: Math.floor(r.y + 64) }; })()`);
    assert.ok(await run(`document.elementFromPoint(${point.x}, ${point.y}) === ${splitter}`));
    const devtools = win.webContents.debugger;
    devtools.attach('1.3');
    try {
      await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point });
      await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, x: point.x + 40, y: point.y });
      await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: point.x + 40, y: point.y });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await sidebarWidth(), initialWidth + 48);
    } finally { devtools.detach(); }
    await run(`${splitter}.dispatchEvent(new MouseEvent('dblclick', { bubbles:true }))`);
    await waitFor('double-click restores default width', async () => await sidebarWidth() === initialWidth);
    await setInput(searchBox, '候选助手乙');
    await run(`${query('[data-bot-sidebar-collapse]')}.click()`);
    const compact = query('[data-bot-sidebar-expand]');
    const firstAvatar = query(button(first.assistantId));
    await waitFor('compact directory keeps selectable avatars despite the active search', () => run(`(() => {
      const avatar = ${firstAvatar};
      return ${sidebar}.getBoundingClientRect().width <= 64 && ${searchBox}.getClientRects().length === 0
        && avatar.getClientRects().length && avatar.getAttribute('aria-label') === '候选助手甲'
        && !avatar.querySelector('.assistant-copy').getClientRects().length && document.activeElement === ${compact};
    })()`));
    await waitFor('the avatar rail keeps the brand and creation control', brandVisible);
    // The host shrinks the frame after React collapses the rail. The resulting
    // native resize dismisses open tooltips, so wait for it before focusing.
    await waitFor('native compact window width', () => run('innerWidth === 1250 - 164'));
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await run(`${firstAvatar}.focus()`);
    await waitFor('the compact avatar identifies its assistant on keyboard focus', () =>
      run(`${query('.ui-tooltip:not([hidden])')}?.textContent === '候选助手甲'`));
    assert.equal(await run(`getComputedStyle(${firstAvatar}).outlineStyle`), 'solid');
    assert.ok(await run(`(() => {
      const bubble = document.querySelector('.ui-tooltip');
      const bounds = bubble.getBoundingClientRect();
      return bubble.ariaHidden === 'true' && bounds.left >= 0 && bounds.top >= 0
        && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
    })()`));
    await run(`${firstAvatar}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor('Escape dismisses the instant label without moving focus', () => run(`
      !document.querySelector('.ui-tooltip') && document.activeElement === ${firstAvatar}`));
    await run(`${firstAvatar}.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    await waitFor('hover reopens one instant label', () => run(`document.querySelectorAll('.ui-tooltip').length === 1`));
    await run(`${sidebar}.dispatchEvent(new Event('scroll'))`);
    await waitFor('scroll closes the portal', () => run(`!document.querySelector('.ui-tooltip')`));
    failNextModelCatalog = true;
    await run(`${firstAvatar}.click()`);
    await waitFor('switching assistant through an avatar updates the conversation', () => run(`
      ${firstAvatar}.getAttribute('aria-current') === 'page'
      && ${query('#assistant-thread-title')}.textContent === '候选助手甲'
      && ${sidebar}.getBoundingClientRect().width <= 64`));
    const retryCatalog = query('[data-bot-model-retry]');
    await waitFor('fixed model keeps the retry action without offering overrides', () => run(`
      Boolean(${retryCatalog} && !${query('[data-bot-model-picker]')} && ${send}.disabled)`));
    await run(`${retryCatalog}.click()`);
    await setInput(input, '临时草稿');
    await waitFor('catalog recovery restores sending but not model selection', () => run(`
      !${retryCatalog} && !${query('[data-bot-model-picker]')} && !${send}.disabled`));
    await setInput(input, '');
    await run(`${query('#bot-account-menu-trigger')}.click()`);
    await waitFor('the account menu opens beside the compact rail', () => run(`(() => {
      const item = ${query('[data-chip-action="settings"]')};
      const r = item.getBoundingClientRect();
      return r.left >= ${sidebar}.getBoundingClientRect().right && r.width > 100
        && item.contains(document.elementFromPoint(r.left + 12, r.top + r.height / 2));
    })()`));
    await run(`${query('[data-chip-action="settings"]')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await run(`${compact}.click()`);
    await waitFor('sidebar restores its width, filter and focus', () => run(`
      ${sidebar}.getBoundingClientRect().width === ${initialWidth} && ${searchBox}.value === '候选助手乙'
      && !${firstAvatar} && document.activeElement === ${query('[data-bot-sidebar-collapse]')}`));
    await setInput(searchBox, '');
    await run(`${query(button(second.assistantId))}.click()`);
    await run(`${details}.click()`);
    await waitFor('wide detail pane shows tab content', () => run(`${inspector}.getBoundingClientRect().width >= 360 && ${inspector}.textContent.includes('查看当前任务')`));
    const detailSplitter = query('.bot-details-resize');
    const detailSize = () => run(`${inspector}.offsetWidth`);
    const originalSize = await detailSize();
    const pressDivider = key => run(`${detailSplitter}.focus(); ${detailSplitter}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles:true }))`);
    await pressDivider('ArrowLeft');
    await waitFor('left arrow expands right pane and updates ARIA', () => run(`
      ${inspector}.offsetWidth === ${originalSize + 8} && ${detailSplitter}.ariaValueNow === String(${originalSize + 8})
      && ${detailSplitter}.getAttribute('aria-controls') === ${inspector}.id`));
    const dragStart = await run(`(() => { const r = ${detailSplitter}.getBoundingClientRect(); return { x: Math.floor(r.x + 4), y: Math.floor(r.y + 75) }; })()`);
    assert.ok(await run(`document.elementFromPoint(${dragStart.x}, ${dragStart.y}) === ${detailSplitter}`));
    devtools.attach('1.3');
    try {
      await devtools.sendCommand('Input.dispatchMouseEvent', { type:'mousePressed', button:'left', buttons:1, clickCount:1, ...dragStart });
      await devtools.sendCommand('Input.dispatchMouseEvent', { type:'mouseMoved', buttons:1, x:dragStart.x - 32, y:dragStart.y });
      await devtools.sendCommand('Input.dispatchMouseEvent', { type:'mouseReleased', button:'left', buttons:0, clickCount:1, x:dragStart.x - 32, y:dragStart.y });
    } finally { devtools.detach(); }
    await waitFor('drag persists only the inspector width', () => run(`
      ${inspector}.offsetWidth === ${originalSize + 40}
      && localStorage.getItem('cogseed:info-panel-width') === String(${originalSize + 40})
      && ${sidebar}.offsetWidth === ${initialWidth}`));
    await pressDivider('End');
    await waitFor('inspector leaves room for chat', () => run(`
      ${inspector}.offsetWidth === Number(${detailSplitter}.ariaValueMax)
      && ${query('.thread-conversation')}.offsetWidth >= 360
      && ${inspector}.getBoundingClientRect().left >= ${query('.thread-conversation')}.getBoundingClientRect().right`));
    await run(`${detailSplitter}.dispatchEvent(new MouseEvent('dblclick', { bubbles:true }))`);
    await waitFor('inspector restores responsive default', async () => await detailSize() === originalSize
      && await run("localStorage.getItem('cogseed:info-panel-width') === null"));
    await run(`${query('[data-thread-panel-close]')}.click()`);
    await waitFor('closing detail restores the conversation', () => run(`!${inspector}.getClientRects().length && document.activeElement === ${details}`));
    win.setContentSize(550, 690);
    await waitFor('narrow viewport has no splitter', () => run(`innerWidth === 550 && !${splitter}.getClientRects().length`));
    await run(`${details}.click()`);
    await waitFor('detail expands a narrow desktop window', () => run(`innerWidth > 550
      && ${inspector}.getBoundingClientRect().left >= ${query('.thread-conversation')}.getBoundingClientRect().right`));
    win.setContentSize(550, 690);
    await waitFor('a constrained window stacks details without hiding chat', () => run(`innerWidth === 550 && !${detailSplitter}.getClientRects().length
      && ${query('.thread-conversation')}.getBoundingClientRect().height > 200
      && ${inspector}.getBoundingClientRect().top >= ${query('.thread-conversation')}.getBoundingClientRect().bottom
      && ${inspector}.getBoundingClientRect().bottom <= innerHeight`));
    await run(`${query('#assistant-thread-panel-title')}.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }))`);
    await waitFor('Escape returns focus from narrow detail', () => run(`!${inspector}.getClientRects().length && document.activeElement === ${details}`));
    win.setContentSize(1250, 720);
    await waitFor('named workspace is selectable', () => run(`Boolean(${filter}?.querySelector(${JSON.stringify(`option[value="${spaceId}"]`)}))`));
    await scope(spaceId);

    const destination = process.env.COGSEED_BOT_CHAT_LAYOUT_EVIDENCE;
    const captureState = async name => {
      if (!destination) return;
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.writeFileSync(path.join(destination, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    const botService = load('features/personal_bot.ts');
    const sessions = () => botService.listPersonalBotSessions(uid, second.assistantId, 100, spaceId);
    const previousSessions = await sessions();
    assert.equal(await run('document.querySelectorAll("[data-bot-new-session], [data-bot-recent], .bot-workspace-list, #run-center-global-badge, [data-thread-view-runs], [data-bot-nav], [data-convert-group]").length'), 0);
    await setInput(input, '原空间草稿');
    assert.ok(emptySpace.ok);
    await scope(emptySpace.space.space_id);
    await waitFor('empty space offers a starter without creating a chat', () => run(`Boolean(
      ${query('[data-bot-welcome]')} && ${input}?.value === '')`));
    await run(`${query('[data-bot-starter="plan"]')}.click()`);
    await waitFor('example fills input without dispatch', () => run(`${input}.value.length > 0 && document.activeElement === ${input}`));
    assert.equal(sends.length, 0);
    await captureState('welcome');
    assert.equal((await botService.listPersonalBotSessions(uid, second.assistantId, 100, emptySpace.space.space_id)).length, 0);
    await scope(spaceId);
    await waitFor('return restores draft and persisted messages', () => run(`Boolean(
      ${input}?.value === '原空间草稿' && ${query(messageRow(scoped.message))})`));
    const modelPicker = query('[data-bot-model-picker] select');
    const effortPicker = query('[data-bot-model-picker] label:nth-child(2) select');
    const choose = (field, value) => run(`(() => { const select = ${field}; select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const picked = { provider: 'deepseek', model: 'deepseek-v4-pro' };
    const pro = JSON.stringify([picked.provider, picked.model]);
    await waitFor('model catalog loaded for the new conversation', () => run(`${modelPicker}?.options.length > 1`));
    assert.equal(await run(`Boolean(${effortPicker})`), false);
    await choose(modelPicker, pro);
    await waitFor('explicit reasoning model offers its declared levels', () => run(`Boolean(${effortPicker})`));
    assert.deepEqual(await run(`Array.from(${effortPicker}.options, option => option.value)`), ['', 'off', 'high']);
    await choose(effortPicker, 'off');
    await choose(modelPicker, JSON.stringify(['deepseek', 'deepseek-flash']));
    await waitFor('no intensity selector without declared levels', () => run(`!${effortPicker}`));
    await choose(modelPicker, pro);
    await waitFor('switching models clears the previous strength', () => run(`${effortPicker}?.value === ''`));
    await choose(effortPicker, 'high');
    let startDraft, finishDraft;
    const writingReply = { text: '已交付的写作结果。', delta: '**写作中的半段正文**', operation: 'read_file',
      beforeText: new Promise(resolve => { startDraft = resolve; }),
      finish: new Promise(resolve => { finishDraft = resolve; }) };
    runtimeReplies.push(writingReply);
    groupFormModel.replies.push(writingReply);
    try {
      await sendText('请写一篇简短的工作总结。');
      await waitFor('original run accepted', () => sends.length === 1);
      const original = sends[0].receipt;
      assert.ok(original.ok, original.error);
      assert.equal(original.cid, scoped.cid);
      assert.equal(pins[0].payload.expectedCid, undefined);
      assert.equal((await sessions()).length, previousSessions.length);
      assert.deepEqual(pins[0].payload.executionConfig, { ...picked, effort: 'high' });
      assert.deepEqual(sends[0].payload.execution_config, pins[0].payload.executionConfig);
      await waitFor('selected model reaches the native chat executor', () => groupFormModel.calls.length > 0);
      const launch = groupFormModel.calls[0];
      assert.deepEqual(launch.modelOverride, picked);
      assert.equal(launch.thinkingLevel, 'high');
      const auth = load('features/auth.ts');
      const candidates = await auth.pickChatEntryGroupForModelOverrideForUser(uid, launch.modelOverride);
      assert.equal(candidates[0].model, picked.model);
      assert.equal((await auth.listEntriesForUser(uid)).entries[0].model, 'deepseek-flash');
      const runId = original.msg.run_id;
      const live = execution(runId);
      await waitFor('pending assistant has an avatar and a single bubble', () => run(`(() => {
        const panel = ${live};
        const status = panel?.querySelector('.thread-execution-status[role="status"]');
        const avatar = panel?.querySelector('.bot-avatar');
        const source = panel?.closest('[data-thread-message-id]')?.querySelector(':scope > .message-body');
        return status && avatar && source && !panel.querySelector('details, [data-thread-live-reply]')
          && panel.querySelectorAll('[role="status"]').length === 1
          && Math.abs(status.getBoundingClientRect().top - source.getBoundingClientRect().bottom - 16) <= 1
          && Math.abs(status.getBoundingClientRect().left - avatar.getBoundingClientRect().right - 10) <= 1;
      })()`));
      const pendingLeft = await run(`${live}.querySelector('.thread-execution-status').getBoundingClientRect().left`);
      await captureState('preparing');
      startDraft();
      try {
        await waitFor('live text is anchored to its original user message', () => run(`Boolean(${live}?.querySelector('[data-thread-live-reply]')?.textContent === '写作中的半段正文')`));
      } catch (error) {
        throw new Error(`${error.message}; pending Runtime replies=${runtimeReplies.length}; frames=${JSON.stringify(executionFixtureFrames.slice(-14))}; view=${await run(`${live}?.textContent ?? null`)}`);
      }
      assert.equal(await run(`${live}.closest('[data-thread-message-id]').dataset.threadMessageId`), original.msg.id);
      const usesSeparateSides = () => run(`(() => {
        const activity = ${live};
        const row = activity.closest('[data-thread-message-id]');
        const bounds = row.getBoundingClientRect();
        const bubble = row.querySelector(':scope > .message-body').getBoundingClientRect();
        const header = row.querySelector(':scope > .message-meta');
        return Math.abs(bubble.right - bounds.right) < 1 && bubble.left > bounds.left
          && header.querySelector('.message-role').getBoundingClientRect().width <= 1
          && Math.abs(activity.getBoundingClientRect().left - bounds.left) < 1
          && header.querySelector('.message-role').textContent === '你';
      })()`);
      assert.ok(await usesSeparateSides(), 'the user bubble is on the right and the running reply is on the left');
      const owner = executionFixtureFrames.find(frame => frame.run === runId && frame.data === 'delta');
      assert.ok(owner?.turnId && owner.actor);
      const readFile = (phase, name = 'read_file', toolCallId) => emitExecutionFixtureFrame({
        type: 'process', cid: original.cid, run_id: runId, actor: owner.actor, turn_id: owner.turnId,
        data: { type: 'event', event: { stream: 'tool', data: { phase, name, id: toolCallId } } },
      });
      // Compare the exact label independently of the ticking elapsed-time child.
      const currentStatus = () => run(`(() => {
        const status = ${live}?.querySelector('[role="status"]')?.cloneNode(true);
        status?.querySelector('.thread-execution-elapsed')?.remove();
        return status?.textContent;
      })()`);
      const accentColor = await run(`(() => {
        const sample = document.createElement('span');
        sample.style.color = 'var(--color-accent)';
        ${live}.append(sample);
        const color = getComputedStyle(sample).color;
        sample.remove();
        return color;
      })()`);
      const controlsBelowReply = () => run(`(() => {
        const panel = ${live};
        const reply = panel?.querySelector('[data-thread-live-reply]');
        if (!reply) return false;
        const { left, bottom } = reply.getBoundingClientRect();
        const footer = panel.querySelector('.thread-execution-footer').getBoundingClientRect();
        return Math.abs(footer.top - bottom - 4) <= 1 && Math.abs(footer.left - left) <= 1
          && Math.abs(reply.getBoundingClientRect().top - panel.parentElement.querySelector('.message-body').getBoundingClientRect().bottom - 16) <= 1
          && panel.querySelectorAll('[role="status"]').length === 1
          && !panel.querySelector('details')
          && ['[role="status"]', '[data-thread-execution-stop]'].every(selector => panel.querySelector(selector)?.getBoundingClientRect().top >= bottom);
      })()`);
      await waitFor('running feedback and actions follow the streaming reply', controlsBelowReply);
      assert.equal(await currentStatus(), zh['rendererNext.execution.replying']);
      assert.equal(await run(`getComputedStyle(${live}.querySelector('[role="status"]')).color`), accentColor);
      readFile('start', 'cogseed_delegate');
      await waitFor('coordination status', async () => await currentStatus() === zh['rendererNext.execution.collaborating']);
      readFile('end', 'cogseed_delegate');
      readFile('start', 'read_file', 'first');
      readFile('start', 'kb_search', 'second');
      readFile('start', 'kb_search', 'second');
      readFile('end', 'read_file', 'first');
      readFile('end', 'read_file', 'first');
      readFile('start', 'read_file', 'first');
      await waitFor('search status', async () => await currentStatus() === zh['rendererNext.execution.searching']);
      readFile('end', 'kb_search', 'second');
      // The synthetic model started an anonymous read before its delta.
      // Closing the identified read must not close that original call.
      await waitFor('the original anonymous read is still active', async () => await currentStatus() === zh['rendererNext.execution.reading']);
      readFile('end', 'read_file', 'legacy-read');
      await waitFor('only the final call restores replying', async () => await currentStatus() === zh['rendererNext.execution.replying']);
      readFile('start');
      await waitFor('active read overrides the streaming label', async () => await currentStatus() === zh['rendererNext.execution.reading']);
      await captureState('reading');
      readFile('end');
      await waitFor('finished read no longer overrides the reply', async () => await currentStatus() === zh['rendererNext.execution.replying']);
      assert.equal(await run(`${live}.querySelector('[data-thread-live-reply]').getBoundingClientRect().left`), pendingLeft);
      await captureState('replying');
      emitExecutionFixtureFrame({ type: 'process', cid: original.cid, run_id: 'unrelated-run', actor: second.assistantId,
        turn_id: 'unrelated-turn', data: { type: 'delta', text: 'FOREIGN-RUN-TEXT' } });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await run(`document.body.textContent.includes('FOREIGN-RUN-TEXT')`), false);

      await scope('default');
      await waitFor('other space excludes original progress', () => run(`!${live} && ${filter}.value === 'default'`));
      // Deliver a late chunk through the still-open send stream while viewing
      // a different space. Only its owning turn should pick it up on return.
      const pushChunk = (cid, text) => emitExecutionFixtureFrame({
        type: 'process', cid, run_id: runId, actor: owner.actor, turn_id: owner.turnId, data: { type: 'delta', text },
      });
      pushChunk('foreign-cid', 'FOREIGN-CID-TEXT');
      pushChunk(original.cid, '，后台补充');
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await run(`Boolean(${live}) || document.body.textContent.includes('后台补充')`), false);
      await scope(spaceId);
      await waitFor('only the original space recovers the combined live text', () => run(
        `${live}?.querySelector('[data-thread-live-reply]')?.textContent === '写作中的半段正文，后台补充'`));
      assert.equal(await run(`document.body.textContent.includes('FOREIGN-CID-TEXT')`), false);
      win.setContentSize(550, 690);
      await waitFor('narrow window keeps progress and stop in view', () => run(`window.innerWidth === 550
        && ${live}?.getBoundingClientRect().right <= innerWidth && Boolean(${live}?.querySelector('[data-thread-execution-stop]'))`));
      await waitFor('the conversation preserves both sides in a narrow window', usesSeparateSides);
      await waitFor('running feedback and actions follow the reply in a narrow window', controlsBelowReply);
      pushChunk(original.cid, '\n```html\n<html><script>window.invalidReply = true</script>');
      await waitFor('source is collapsed while streaming', () => run(`(() => {
        const code = ${live}?.querySelector('[data-reply-code="html"]');
        return code?.querySelector('pre').hidden && code.querySelector('[data-reply-copy]').disabled
          && !code.textContent.includes('invalidReply') && !window.invalidReply;
      })()`));
      pushChunk(original.cid, '</html>\n```\n使用说明');
      await waitFor('the closing fence restores prose without opening the code', () => run(`(() => {
        const reply = ${live}?.querySelector('[data-thread-live-reply]');
        return reply?.textContent.includes('使用说明') && reply.querySelector('pre').hidden
          && !reply.querySelector('[data-reply-copy]').disabled && reply.getBoundingClientRect().right <= innerWidth;
      })()`));
      // The answer ends before the task summary arrives. Preserve this turn
      // until the original group host publishes its durable message.
      emitExecutionFixtureFrame({ type: 'message', cid: original.cid, run_id: runId, actor: owner.actor,
        turn_id: owner.turnId, turn_end: true, msg: { from: owner.actor, turn_id: owner.turnId, terminal_status: 'completed' } });
      await waitFor('turn settles before the original run closes', async () =>
        await currentStatus() === zh['rendererNext.execution.finishing']);
      await waitFor('finishing controls follow the live reply', controlsBelowReply);
      assert.ok(await run(`${live}.querySelector('[data-thread-live-reply]').textContent.startsWith('写作中的半段正文，后台补充')`));
      await captureState('finishing');
      finishDraft();
      const finalBodies = `[...document.querySelectorAll('.thread-message > .message-body')].filter(body => body.textContent.includes('已交付的写作结果。'))`;
      await waitFor('persisted final replaces streaming text', () => run(`!${query('[data-thread-live-reply]')}
        && ${finalBodies}.length === 1`));
      assert.equal(await run(`Boolean(${query('[data-composer-status="accepted"]')})`), false);
      assert.ok(await run(`(() => {
        const body = ${finalBodies}[0];
        const row = body.closest('[data-thread-message-id]');
        const avatar = row.querySelector(':scope > .bot-avatar').getBoundingClientRect();
        const bubble = body.getBoundingClientRect();
        return Math.abs(avatar.top - bubble.top) <= 1 && bubble.left - avatar.right === 10
          && Math.abs(avatar.left - row.getBoundingClientRect().left) < 1
          && getComputedStyle(body).backgroundColor !== 'rgba(0, 0, 0, 0)';
      })()`));
      await waitFor('success leaves the answer alone', () => run(`!${live}
        && !${finalBodies}[0].closest('[data-thread-message-id]').querySelector('.ui-status-pill, details')
        && !${query(messageRow(original.msg))}.querySelector('[data-thread-execution], .ui-status-pill')`));
      await captureState('complete');
      const timelineOrder = await run(`(() => {
        const prompt = ${query(messageRow(original.msg))};
        const reply = ${finalBodies}[0].closest('[data-thread-message-id]');
        return { forward: Boolean(prompt.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING),
          promptTime: prompt.querySelector('time').dateTime, replyTime: reply.querySelector('time').dateTime };
      })()`);
      assert.ok(timelineOrder.forward, JSON.stringify(timelineOrder));
      const recordFile = load('util/project-layout.ts').conversationMessageFile(uid, original.cid);
      const recorded = fs.readFileSync(recordFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const userIndex = recorded.findIndex(row => row.id === original.msg.id);
      const replyIndex = recorded.findIndex(row => row.run_id === runId && row.text === '已交付的写作结果。');
      assert.ok(userIndex >= 0 && replyIndex > userIndex,
        'the acknowledged message and original reply are persisted in the same conversation in order');
      assert.equal(recorded[userIndex].text, '请写一篇简短的工作总结。');
      const compactFrame = () => run(`(() => {
        const frame = ${query('.workspace[data-bot-module="task"]')}.getBoundingClientRect();
        const model = ${query('[data-bot-model-picker] select')}.closest('label');
        const modelBounds = model.getBoundingClientRect();
        const assistantAvatar = ${finalBodies}[0].closest('[data-thread-message-id]').querySelector('.bot-avatar').getBoundingClientRect();
        const lastUserBubble = ${query(messageRow(original.msg))}.querySelector('.message-body').getBoundingClientRect();
        const composer = ${query('.composer-card')}.getBoundingClientRect();
        const directory = ${sidebar}.getBoundingClientRect();
        const history = ${finalBodies}[0].closest('.thread-history');
        const reply = ${finalBodies}[0].closest('[data-thread-message-id]');
        return { frameWidth: frame.width, leftInset: assistantAvatar.left - frame.left,
          modelFits: modelBounds.width > 0 && modelBounds.left >= composer.left
            && modelBounds.right <= ${query('[data-composer-voice]')}.getBoundingClientRect().left
            && getComputedStyle(model).borderRadius === getComputedStyle(${query('.composer-space-chip')}).borderRadius,
          firstInset: history.querySelector('[data-thread-item-key]').getBoundingClientRect().top
            - history.getBoundingClientRect().top - parseFloat(getComputedStyle(history).paddingTop || '0'),
          replyGap: ${finalBodies}[0].getBoundingClientRect().top - lastUserBubble.bottom,
          composerGap: composer.top - reply.getBoundingClientRect().bottom,
          brandOffset: Math.abs(${query('.bot-sidebar-brand .brand-mark')}.getBoundingClientRect().top
            - ${query('.thread-identity .bot-avatar')}.getBoundingClientRect().top),
          viewportRight: innerWidth - frame.right,
          composerWidth: composer.width,
          centeredOffset: Math.abs(composer.left - directory.right - (innerWidth - composer.right)),
          rightInset: frame.right - lastUserBubble.right,
          composerBottomInset: innerHeight - composer.bottom,
          directoryGap: frame.left - directory.right };
      })()`);
      const checkShortFrame = frame => {
        assert.ok(frame.modelFits, JSON.stringify(frame));
        assert.ok(frame.firstInset >= 0 && frame.firstInset <= 16 && frame.composerGap >= 0
          && Math.abs(frame.replyGap - 16) <= 1, JSON.stringify(frame));
        assert.ok(frame.composerWidth <= 640 && frame.leftInset <= 24 && frame.rightInset <= 24
          && frame.composerBottomInset >= 0 && frame.composerBottomInset <= 24, JSON.stringify(frame));
      };
      const narrowBounds = await compactFrame();
      checkShortFrame(narrowBounds);
      assert.ok(narrowBounds.frameWidth <= 550 && narrowBounds.viewportRight <= 12, JSON.stringify(narrowBounds));
      const paint = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      win.setContentSize(912, 800);
      await waitFor('default window width', () => run('innerWidth === 912'));
      await paint();
      const mediumBounds = await compactFrame();
      checkShortFrame(mediumBounds);
      assert.ok(mediumBounds.frameWidth > narrowBounds.frameWidth && mediumBounds.brandOffset <= 1
        && mediumBounds.directoryGap === 0 && mediumBounds.centeredOffset <= 1, JSON.stringify(mediumBounds));
      if (destination) fs.writeFileSync(path.join(destination, 'expanded.png'), (await win.webContents.capturePage()).toPNG());
      await run(`${query('[data-bot-sidebar-collapse]')}.click()`);
      await waitFor('compact frame removes the spare gutters', async () =>
        await sidebarWidth() === 64 && await run('innerWidth === 748') && (await compactFrame()).centeredOffset <= 1);
      await paint();
      if (destination) fs.writeFileSync(path.join(destination, 'collapsed.png'), (await win.webContents.capturePage()).toPNG());
      win.setContentSize(1360, 810);
      await waitFor('desktop width', () => run('innerWidth === 1360'));
      await paint();
      const compactBounds = await compactFrame();
      checkShortFrame(compactBounds);
      if (destination) fs.writeFileSync(path.join(destination, 'layout.json'),
        JSON.stringify({ narrowBounds, mediumBounds, compactBounds }, null, 2));
      assert.ok(compactBounds.frameWidth === mediumBounds.frameWidth
        && compactBounds.brandOffset <= 1 && compactBounds.centeredOffset <= 1, JSON.stringify(compactBounds));
      if (destination) fs.writeFileSync(path.join(destination, 'conversation.png'), (await win.webContents.capturePage()).toPNG());
      await run(`${query('[data-bot-sidebar-expand]')}.click()`);
      await run(`${details}.click()`);
      await waitFor('detail opens on the right of the conversation', () => run(`
        ${inspector}.getBoundingClientRect().width >= 360
        && ${inspector}.getBoundingClientRect().left >= ${query('.thread-conversation')}.getBoundingClientRect().right
        && innerWidth - ${inspector}.getBoundingClientRect().right <= 12`));
      await paint();
      if (destination) fs.writeFileSync(path.join(destination, 'assistant-details.png'), (await win.webContents.capturePage()).toPNG());
      await run(`${query('[data-thread-panel-close]')}.click()`);
    } finally {
      startDraft();
      finishDraft();
      if (groupFormModel.replies[0] === writingReply) groupFormModel.replies.shift();
      if (runtimeReplies[0] === writingReply) runtimeReplies.shift();
    }

    win.setContentSize(980, 680);
    await scope(emptySpace.space.space_id);
    await waitFor('separate space restores starter draft', () => run(`${input}?.value.length > 0`));
    await setInput(input, '另一空间的草稿');
    await scope(spaceId);
    await waitFor('return restores the same main thread and its cleared composer', () => run(`Boolean(
      ${query(messageRow(sends[0].receipt.msg))} && ${input}?.value === '' && !${input}.disabled && ${input}.getBoundingClientRect().height > 0)`));
    await captureState('restored-space');
    await waitFor('resumed model picker ready', () => run(`${modelPicker}?.disabled === false`));
    await choose(modelPicker, '');
    await waitFor('following the default removes the effort selector', () => run(`!${effortPicker}`));
    let finishForm;
    const formXML = '<agent-input-form>\n{"fields":[{"id":"InlineNote","label":"补充写作素材","type":"text","required":true}]}\n</agent-input-form>';
    groupFormModel.replies.push(
      { text: formXML, delta: formXML, finish: new Promise(resolve => { finishForm = resolve; }) },
      '已收到补充资料并完成写作。 <agent-result status="success" />',
    );
    try {
      await sendText('缺少素材时请先问我。');
      await waitFor('model streamed the form definition', () => sends.length === 2
        && executionFixtureFrames.some(frame => frame.run === sends[1].receipt.msg?.run_id && frame.data === 'delta'));
      assert.deepEqual(pins[1].payload.target, { kind: 'new-work', assistantId: second.assistantId, spaceId });
      assert.equal(pins[1].payload.executionConfig, undefined);
      assert.equal(sends[1].payload.execution_config, undefined);
      assert.equal(groupFormModel.calls[1].modelOverride, undefined);
      assert.equal(sends[1].receipt.cid, scoped.cid);
      assert.equal((await sessions()).length, previousSessions.length);
      assert.equal((await botService.listPersonalBotSessions(uid, second.assistantId, 100, emptySpace.space.space_id)).length, 0);
      const waiting = execution(sends[1].receipt.msg.run_id);
      await waitFor('the requesting Agent is shown during form generation', () =>
        run(`Boolean(${waiting}?.querySelector('[data-execution-actor]'))`));
      assert.equal(await run(`${waiting}.textContent.includes('agent-input-form')`), false);
    } finally { finishForm(); }
    const inline = query('.thread-history [data-task-form-input="InlineNote"]');
    await waitFor('original form is offered inline', () => run(`Boolean(${inline})`));
    const formMessageId = await run(`${inline}.closest('[data-thread-message-id]').dataset.threadMessageId`);
    assert.equal(await run(`${inline}.closest('[data-thread-message-id]').textContent.includes('（空消息）')`), false);
    await setInput(inline, '补充一段本地合成素材');
    await scope('default');
    await waitFor('other space excludes original form', () => run(`!${inline}`));
    await scope(spaceId);
    await waitFor('switching back preserves the original form draft', () =>
      run(`${inline}?.value === '补充一段本地合成素材'`));
    await waitFor('the loaded form keeps its submit action in view', () => run(`(() => {
      const bounds = document.querySelector('.thread-history').getBoundingClientRect();
      const submit = document.querySelector('.thread-history [data-task-form-submit]').getBoundingClientRect();
      return submit.bottom <= bounds.bottom && submit.top >= bounds.top;
    })()`));
    await run(`${query('.thread-history [data-task-form-submit]')}.click()`);
    await waitFor('form accepted on the same task', () => continuationWrites.some(entry =>
      entry.payload.confirmation?.messageId === formMessageId && entry.response.accepted));
    await waitFor('original task continuation is visible', () => run(`document.querySelector('.thread-history').textContent.includes('已收到补充资料并完成写作。')`));
    const continued = execution(sends[1].receipt.msg.run_id);
    await waitFor('successful continuation leaves one reply and a readable submission', () => run(`(() => {
      const history = document.querySelector('.thread-history');
      return !${continued} && !history.textContent.includes('agent-input-submission')
        && [...history.querySelectorAll('[data-message-role="user"] > .message-body')]
          .some(body => body.textContent.includes('补充写作素材：补充一段本地合成素材') && !body.textContent.includes('InlineNote'))
        && [...history.querySelectorAll('[data-message-role="assistant"] > .message-body')]
          .filter(body => body.textContent.includes('已收到补充资料并完成写作。')).length === 1;
    })()`));
    await waitFor('inline submission follows the new answer', () => run(`(() => {
      const history = document.querySelector('.thread-history');
      return history.scrollHeight - history.clientHeight - history.scrollTop <= 2;
    })()`));
    await captureState('submitted');

    let finishStop;
    groupFormModel.replies.push({ text: '第二次写作。',
      delta: '准备停止的这次正文\n| 序号 | 金额 |\n| --- | --- |\n| A02 | 86.50 |\n| A03 | 24',
      finish: new Promise(resolve => { finishStop = resolve; }) });
    try {
      await sendText('另外开始一次可停止的任务。');
      await waitFor('second original run accepted', () => sends.length === 3);
      const stopped = sends[2].receipt;
      const runId = stopped.msg.run_id;
      const live = execution(runId);
      await waitFor('only current run exposes a stop action', () => run(`Boolean(${live}?.querySelector('[data-thread-live-reply]'))`));
      assert.ok(await run(`(() => {
        const bubble = ${live}.querySelector('[data-thread-live-reply]');
        const header = bubble.querySelector('th:nth-child(2)');
        const amount = bubble.querySelector('td:nth-child(2)');
        return bubble.querySelectorAll('tbody tr').length === 1 && amount?.textContent === '86.50'
          && getComputedStyle(header).textAlign === getComputedStyle(amount).textAlign
          && !/[|]|A03/.test(bubble.textContent) && bubble.scrollWidth <= bubble.clientWidth + 1;
      })()`), 'streaming markdown exposes complete rows only before a stop');
      rejectNextStop = true;
      await run(`${live}.querySelector('[data-thread-execution-stop]').click()`);
      await waitFor('rejected stop is visible with an enabled retry', () => run(`(() => {
        const alert = ${live}?.querySelector('[role="alert"]');
        const bounds = document.querySelector('.thread-history').getBoundingClientRect();
        return alert?.textContent.includes('停止请求失败') && alert.getBoundingClientRect().bottom <= bounds.bottom
          && alert.getBoundingClientRect().top >= bounds.top && !${live}.querySelector('[data-thread-execution-stop]').disabled;
      })()`));
      await captureState('stop-failed');
      const stopRequest = { cid: stopped.cid, run_id: runId, reason: 'user_stopped' };
      let rejectExpiredStop;
      delayedStopReply = new Promise(resolve => { rejectExpiredStop = () => resolve({ ok: false, error: 'Late stop rejection' }); });
      // Advance only the outstanding send. Keep the second attempt's actual
      // ten-second timer so a stale rejection cannot silently release it.
      await run(`(() => {
        const schedule = window.setTimeout;
        window.setTimeout = function (callback, delay, ...args) {
          if (delay === 10000 && ${live}?.querySelector('[data-thread-execution-stop][aria-busy="true"]')) {
            window.setTimeout = schedule;
            window.expirePendingStop = () => callback(...args);
            return schedule(() => {}, delay);
          }
          return schedule(callback, delay, ...args);
        };
        ${live}.querySelector('[data-thread-execution-stop]').click();
      })()`);
      await waitFor('stop IPC is still sending', () => executionStopRequests.length === 1 && run(
        `Boolean(window.expirePendingStop && ${live}?.querySelector('[data-thread-execution-stop]')?.disabled)`));
      await run('window.expirePendingStop(); delete window.expirePendingStop');
      await waitFor('a missing IPC reply permits manual retry', () => run(`
        ${live}?.querySelector('[role="alert"]')?.textContent === ${JSON.stringify(zh['rendererNext.execution.stopUnconfirmed'])}
        && !${live}.querySelector('[data-thread-execution-stop]').disabled`));
      assert.deepEqual(executionStopRequests, [stopRequest], 'no automatic retry on missing IPC reply');
      acceptStopWithoutCompletion = true;
      try {
        await run(`${live}.querySelector('[data-thread-execution-stop]').click()`);
        await waitFor('accepted stop remains pending', () => executionStopRequests.length === 2 && run(`
          ${live}?.querySelector('[data-thread-execution-stop]:disabled:not([aria-busy])') && ${live}.textContent.includes('已请求停止')`));
        rejectExpiredStop();
        await waitFor('missing terminal receipt permits a manual retry', () => run(`
          ${live}?.querySelector('[role="alert"]')?.textContent === ${JSON.stringify(zh['rendererNext.execution.stopUnconfirmed'])}
          && !${live}.querySelector('[data-thread-execution-stop]').disabled`), 14000);
        assert.deepEqual(executionStopRequests, [stopRequest, stopRequest], 'no automatic resubmission');
      } finally { acceptStopWithoutCompletion = false; }
      const releaseStop = holdResponse(channel => channel === 'groupChat.abort');
      try {
        await run(`${live}.querySelector('[data-thread-execution-stop]').click()`);
        await waitFor('stop request waits for the host', () => run(`${live}?.dataset.executionPhase === 'running'
          && ${live}?.textContent.includes('已请求停止')`));
        assert.deepEqual(executionStopRequests, [stopRequest, stopRequest, stopRequest]);
      } finally { releaseStop(); }
      const { readRun } = load('features/group_chat/run_store.ts');
      await waitFor('the original run durably stopped', async () => (await readRun(uid, stopped.cid, runId))?.status === 'stopped');
      finishStop();
      await waitFor('durable run confirmation leaves a compact stopped receipt', () => compactReceipt(live, '已停止'));
      assert.equal((await readRun(uid, sends[0].receipt.cid, sends[0].receipt.msg.run_id)).status, 'completed');
    } finally { finishStop(); }

    await scope('default');
    let finishReconnected;
    groupFormModel.replies.push({ text: '断线后的原任务结果。 <agent-result status="success" />',
      finish: new Promise(resolve => { finishReconnected = resolve; }) });
    disconnectNextExecutionSend = true;
    try {
      await sendText('测试断线后恢复原任务。');
      await waitFor('disconnected send queries its durable acceptance', () => sends.length === 4 && statusLookups.some(entry =>
        entry.payload.requestId === sends[3].payload.submit_request_id
        && entry.response.claim?.runId === sends[3].receipt.msg?.run_id
        && entry.response.claim?.messageId === sends[3].receipt.msg?.id));
      const original = sends[3].receipt;
      finishReconnected();
      await waitFor('the original disconnected run publishes one final reply', () => run(`(() => {
        const answers = [...document.querySelectorAll('.thread-message > .message-body')]
          .filter(body => body.textContent.includes('断线后的原任务结果。'));
        return answers.length === 1 && answers[0].closest('[data-message-role="assistant"]')
          && !${execution(original.msg.run_id)};
      })()`));
      assert.equal(sends.length, 4, 'receipt recovery must never send a second user message');
    } finally { finishReconnected(); }
    groupFormModel.replies.push({ incompleteReport: true, text: '金额需要核对。 <agent-result status="success" />' });
    await sendText('请核对报销表的金额。');
    await waitFor('review turn accepted', () => sends.length === 5 && sends[4].receipt.msg?.run_id);
    const reviewId = sends[4].receipt.msg.run_id;
    const review = execution(reviewId);
    const reviewVisible = () => run(`(() => {
      const panel = ${review};
      return panel?.dataset.executionPhase === 'review' && panel.textContent.includes('待复核')
        && panel.closest('article')?.textContent.includes('金额需要核对')
        && !panel.querySelector('[data-thread-execution-stop]');
    })()`);
    await waitFor('incomplete report has a review label under its reply', reviewVisible);
    await scope(spaceId);
    await waitFor('review stays in its space', () => run(`!${review}`));
    await scope('default');
    await waitFor('review label survives task reload', reviewVisible);
    await captureState('waiting-review');
    groupFormModel.replies.push({ oversizedReport: true, text: '大文件需要复核。 <agent-result status="success" />' });
    await sendText('请检查大文件。');
    await waitFor('oversized report accepted', () => sends.length === 6 && sends[5].receipt.msg?.run_id);
    const oversized = execution(sends[5].receipt.msg.run_id);
    await waitFor('a bounded check never passes or misreports a missing field', () => run(`(() => {
      const panel = ${oversized};
      const row = panel?.closest('article');
      return panel?.dataset.executionPhase === 'review' && row.textContent.includes('未能完整校验')
        && row.textContent.includes('大文件需要复核') && !row.querySelector('[data-thread-outputs]');
    })()`));
    await captureState('unverified-output');

    await scope(spaceId);
    runtimeReplies.push({ browser: true }, { text: '已核对网页说明。' });
    await run(`${query('.composer-file-menu summary')}.click(); ${query('[data-composer-browser]')}.click()`);
    await waitFor('browser action fills the editable request', () => run(`${input}.value.startsWith('用浏览器打开')`));
    await sendText('用浏览器打开 https://assistant.invalid 并查看网站的使用说明。');
    const take = query('.thread-execution [data-browser-action="browser-take"]');
    const handBack = query('.thread-execution [data-browser-action="browser-return"]');
    await waitFor('browser verification under the original answer', () => run(`Boolean(${take})`));
    await captureState('browser-wait');
    await scope('default');
    await waitFor('a different space does not show the original web action', () => run(`!${take}`));
    await scope(spaceId);
    await waitFor('returning to the original web action', () => run(`Boolean(${take})`));
    await run(`${take}.click()`);
    await waitFor('manual control belongs to the original task', () => run(`Boolean(${handBack})`));
    await captureState('browser-manual');
    const page = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('https://assistant.invalid/'));
    assert.ok(page?.isVisible());
    await page.webContents.executeJavaScript('document.body.textContent = "Ready"');
    await run(`${handBack}.click()`);
    await waitFor('one resumed answer under the original request', () => run(`!${handBack} &&
      [...document.querySelectorAll('.thread-message > .message-body')].filter(row => row.textContent.includes('已核对网页说明。')).length === 1`));
    const original = sends.at(-1).receipt;
    const records = fs.readFileSync(load('util/project-layout.ts').conversationMessageFile(uid, original.cid), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.run_id === original.msg.run_id);
    assert.equal(records.filter(row => row.text === '已核对网页说明。').length, 1);
    assert.equal(records.filter(row => row.from === 'user').length, 1);
    await captureState('browser-finished');
    await load('features/cogseed_backend/browser-manager.ts').cogseedBrowserManager.disposeAll();

    // Q3B: an active Runtime task owns its execution model. A brand-new
    // continuation that explicitly selects another model is refused before
    // the message is written. Only the stable rejection code unlocks this
    // draft; the user restores the default model and retries manually.
    const mainLocales = Object.fromEntries(['zh', 'en', 'ja', 'pt'].map(lang => [
      lang, require(path.join(root, 'src/main/locales', `${lang}.json`))['cogseed.execution_config_continuation_locked'],
    ]));
    assert.ok(mainLocales.zh.includes('本消息未发送') && mainLocales.zh.includes('跟随默认配置'));
    assert.ok(mainLocales.en.includes('Follow default settings'));
    assert.ok(mainLocales.ja.includes('既定の設定に従う'));
    assert.ok(mainLocales.pt.includes('Seguir configuração padrão'));
    assert.equal(new Set(Object.values(mainLocales)).size, 4);

    const q3bTaskStore = load('features/cogseed_backend/task-store.ts');
    const q3bGroupChat = load('features/group_chat/index.ts');
    let finishActiveTask;
    try {
      runtimeReplies.push({ text: '活动任务已完成。', finish: new Promise(resolve => { finishActiveTask = resolve; }) });
      const activeTask = await controller.startCogSeedTask(uid, {
        requestId: 'req-q3b-active-runtime-task',
        task: '保持一个活动的 Runtime 任务',
        agentId: second.assistantId,
        conversationId: scoped.cid,
        spaceId,
      });
      await waitFor('the latest Runtime task is active before the refused continuation', async () => {
        const latest = await q3bTaskStore.readLatestCogSeedTaskForAgent(uid, scoped.cid, second.assistantId);
        return latest?.taskId === activeTask.taskId
          && ['created', 'queued', 'running', 'waiting_user', 'recoverable'].includes(latest?.status);
      });
      const activeRecord = await q3bTaskStore.readLatestCogSeedTaskForAgent(uid, scoped.cid, second.assistantId);
      assert.ok(activeRecord && !activeRecord.parentTaskId && q3bTaskStore.isRuntimeOwnedCogSeedTask(activeRecord));
      assert.ok((await controller.runtimeStatus()).activeTaskIds.includes(activeTask.taskId));

      await waitFor('the model picker is ready for the Q3B refusal', () => run(`Boolean(${modelPicker} && !${modelPicker}.disabled)`));
      await choose(modelPicker, pro);
      await waitFor('the explicit non-default model is selected', () => run(`${modelPicker}.value === ${JSON.stringify(pro)}`));
      const beforeRefusedMessage = await q3bGroupChat.readMessages(uid, scoped.cid);
      const refusalText = '用这个模型继续活动任务。';
      const beforeRefusedSend = sends.length;
      await sendText(refusalText);
      await waitFor('the host refuses an explicit model for an active Runtime continuation', () =>
        sends.length === beforeRefusedSend + 1 && sends.at(-1).receipt.ok === false);
      const refused = sends.at(-1);
      assert.equal(refused.payload.content, refusalText);
      assert.equal(refused.payload.execution_config?.provider, picked.provider);
      assert.equal(refused.payload.execution_config?.model, picked.model);
      assert.equal(refused.receipt.code, 'E_RUNTIME_CONTINUATION_MODEL_LOCKED');
      assert.ok(Object.values(mainLocales).includes(refused.receipt.error));

      const refusalAlert = query('[data-composer-status="error"]');
      await waitFor('the definitive refusal unlocks only this draft and shows the localized remedy', () => run(`(() => {
        const alert = ${refusalAlert};
        return alert?.textContent === ${JSON.stringify(refused.receipt.error)}
          && ${input}.value === ${JSON.stringify(refusalText)}
          && !${input}.disabled && !${send}.disabled
          && !${query('[data-composer-query]')}
          && ${modelPicker}.value === ${JSON.stringify(pro)};
      })()`));
      const afterRefused = await q3bGroupChat.readMessages(uid, scoped.cid);
      assert.deepEqual(afterRefused.map(row => row.id), beforeRefusedMessage.map(row => row.id),
        'the refusal must not persist any message');

      await choose(modelPicker, '');
      await waitFor('restoring the default model does not resend automatically', () => run(`${modelPicker}.value === ''`));
      assert.equal(await run(`${modelPicker}.selectedOptions[0].textContent`), '跟随默认配置');
      assert.equal(sends.length, beforeRefusedSend + 1, 'selecting the default must not dispatch');

      const resumedText = '恢复默认设置并继续原活动任务。';
      runtimeReplies.push({ text: resumedText });
      groupFormModel.replies.push(resumedText);
      await run(`${send}.click()`);
      await waitFor('the user can retry manually after restoring the default', () =>
        sends.length === beforeRefusedSend + 2 && sends.at(-1).receipt.ok === true);
      const retried = sends.at(-1);
      assert.equal(retried.payload.content, refusalText);
      assert.equal(retried.payload.execution_config, undefined);
      assert.equal(retried.receipt.accepted, true, retried.receipt.error);
      await waitFor('the accepted retry persists exactly one new user message', async () => {
        const rows = await q3bGroupChat.readMessages(uid, scoped.cid);
        return rows.filter(row => row.from === 'user' && row.text === refusalText).length === 1;
      });
      await waitFor('the accepted manual retry clears the preserved draft', () =>
        run(`${input}.value === '' && !${input}.disabled`));
      const afterRetried = await q3bGroupChat.readMessages(uid, scoped.cid);
      assert.equal(afterRetried.filter(row => row.from === 'user' && row.text === refusalText).length, 1);
      assert.equal(afterRetried.filter(row => row.id === retried.receipt.msg.id).length, 1);
    } finally {
      finishActiveTask?.();
    }
    await waitFor('the continued Runtime stream settles after the manual retry', () =>
      q3bGroupChat.busIsQuiescent(uid, scoped.cid), 16000);
    return;
  }
  assert.equal(await run(`Boolean(${query('.primary-rail')})`), false);
  assert.equal(await run(`Boolean(${query('.task-subnav, #auto-btn, [data-rail-module="task"]')})`), false,
    'Assistant selection and its routine tab replace the two footer shortcuts');
  assert.equal(await run(`Boolean(${query('#bot-account-menu-trigger')})`), true);
  await run(`${query(button(timeline.assistantId))}.click()`);
  await waitFor('latest timeline page', () => run(`Boolean(${query('[data-thread-message-id="timeline-54"]')})`));
  assert.equal(await run(`${query('[data-thread-message-id="timeline-54"] > .message-body')}.textContent`), tableReply);
  assert.ok(await run(`(() => {
    const body = ${query('[data-thread-message-id="timeline-53"] > .message-body')};
    return body.textContent.startsWith('核对结果') && !/[<>|*]/.test(body.textContent)
      && !body.querySelector('img,script') && body.querySelectorAll('table').length === 2
      && body.querySelector('tbody tr:nth-child(2) td:nth-child(2)').textContent === '86.50'
      && body.textContent.split('A02').length === 2 && body.textContent.includes('合计 206.50 元。')
      && body.querySelector('td [data-thread-ontology-citation="md:pilot"]')
      && body.scrollWidth <= body.clientWidth + 1;
  })()`), 'history renders data tables with working citation controls and leaves user literals unchanged');
  const timelineRows = '.thread-history [data-thread-message-id]';
  const timelineIds = () => run(`Array.from(document.querySelectorAll('${timelineRows}'), row => row.dataset.threadMessageId)`);
  assert.deepEqual(await timelineIds(), Array.from({ length: 50 }, (_, i) => `timeline-${i + 5}`), 'the latest page reads oldest to newest');
  assert.equal(await run("document.querySelectorAll('.thread-history .thread-group:not(.sr-only)').length"), 1,
    'a continuous page of same-space messages has one visible time group');
  const anchorRow = query('[data-thread-message-id="timeline-20"]');
  const scrollPosition = () => run(`${anchorRow}.getBoundingClientRect().top - ${query('.thread-history')}.getBoundingClientRect().top`);
  await run(`${anchorRow}.scrollIntoView({ block: 'start' })`);
  const beforePaging = await scrollPosition();
  await run(`${query('[data-thread-load-more]')}.click()`);
  await waitFor('earlier messages are displayed', () => run(`Boolean(${query('[data-thread-message-id="timeline-0"]')})`));
  assert.ok(Math.abs(await scrollPosition() - beforePaging) <= 2, 'loading earlier messages preserves the visible message');

  fs.appendFileSync(timelineFile, JSON.stringify({ ...timeline.message, id: 'timeline-55',
    ts: '2026-12-01T00:00:55Z', from: timeline.assistantId, text: '后台回复' }) + '\n');
  win.webContents.send('conversations:updated', { uid, cid: timeline.cid, msgId: 'timeline-55', from: timeline.assistantId });
  await waitFor('background reply and jump to latest', () => run(`Boolean(${query('[data-thread-message-id="timeline-55"]')} && ${query('[data-thread-jump-latest]')})`));
  assert.deepEqual(await timelineIds(), Array.from({ length: 56 }, (_, i) => `timeline-${i}`), 'refresh preserves already loaded history');
  assert.ok(Math.abs(await scrollPosition() - beforePaging) <= 2, 'a reply preserves the reading position');
  await run(`${query('[data-thread-jump-latest]')}.click()`);
  await waitFor('jump reaches the bottom', () => run(`(() => {
    const history = ${query('.thread-history')};
    return history.scrollHeight - history.clientHeight - history.scrollTop <= 2;
  })()`));
  for (const width of [1280, 960, 680]) {
    win.setContentSize(width, 680);
    await waitFor(`resize timeline to ${width}px`, () => run(`window.innerWidth === ${width}`));
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const layout = await run(`(() => {
      const history = ${query('.thread-history')};
      const composer = ${query('.composer-card')}.getBoundingClientRect();
      const row = ${query('[data-thread-message-id="timeline-55"]')}.getBoundingClientRect();
      const send = ${query('[data-composer-send]')}.getBoundingClientRect();
      return {
        separateScroll: history.clientHeight > 0 && history.scrollHeight > history.clientHeight,
        aligned: Math.abs(row.left - composer.left) <= 2 && Math.abs(row.right - composer.right) <= 2,
        noHorizontalOverflow: history.scrollWidth <= history.clientWidth,
        sendVisible: send.width > 0 && send.bottom <= window.innerHeight,
        composerDocked: window.innerHeight - composer.bottom >= 0 && window.innerHeight - composer.bottom <= 24,
      };
    })()`);
    assert.equal(await run('window.scrollY'), 0, 'scrolling the timeline must not shift the desktop shell');
    if (!layout.composerDocked) {
      const state = await run(`({ gap: window.innerHeight - document.querySelector('.composer-card').getBoundingClientRect().bottom,
        draftStatus: !!document.querySelector('[data-composer-steer-status]') })`);
      console.error('Composer dock mismatch', state);
    }
    assert.deepEqual(layout, { separateScroll: true, aligned: true, noHorizontalOverflow: true, sendVisible: true, composerDocked: true },
      `history and input layout at ${width}px`);
  }
  win.setContentSize(980, 680);
  await waitFor('restore fixture width', () => run('window.innerWidth === 980'));
  await waitFor('resizing keeps a reader who was at the bottom following the latest reply', () => run(`(() => {
    const history = ${query('.thread-history')};
    return history.scrollHeight - history.clientHeight - history.scrollTop <= 2;
  })()`));
  fs.appendFileSync(timelineFile, JSON.stringify({ ...timeline.message, id: 'timeline-56',
    ts: '2026-12-01T00:00:56Z', from: timeline.assistantId, text: '实时跟随的回复' }) + '\n');
  win.webContents.send('conversations:updated', { uid, cid: timeline.cid, msgId: 'timeline-56', from: timeline.assistantId });
  await waitFor('reader at the bottom follows a reply without a jump control', () => run(`(() => {
    const history = ${query('.thread-history')};
    return ${query('[data-thread-message-id="timeline-56"]')} && !${query('[data-thread-jump-latest]')}
      && history.scrollHeight - history.clientHeight - history.scrollTop <= 2;
  })()`));
  await run(`${anchorRow}.scrollIntoView({ block: 'start' })`);
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const liveRoutine = await load('features/personal_bot.ts').createPersonalBotRoutineConversation(uid, {
    agentId: timeline.assistantId, spaceId: null, conversationId: 'routine-live', routineId: 'routine-test',
    title: '例程刷新', isCurrent: () => true,
  });
  const routineMessage = { ...timeline.message, id: 'routine-live-reply', ts: '2026-12-01T00:00:57Z', from: 'commander', text: '定时任务新回复' };
  fs.appendFileSync(load('util/project-layout.ts').conversationMessageFile(uid, liveRoutine.conversation_id), JSON.stringify(routineMessage) + '\n');
  win.webContents.send('conversations:updated', { uid, cid: liveRoutine.conversation_id, from: 'commander', msgId: routineMessage.id });
  await waitFor('new routine conversation refreshes the active scope', () => run(`Boolean(${query(messageRow(routineMessage))})`));
  assert.equal(await run(`Boolean(${query(messageRow(second.message))})`), false);
  const beforeSwitch = await scrollPosition();
  await run(`${query(button(second.assistantId))}.click()`);
  await waitFor('assistant switch clears the previous timeline', () => run(`!${anchorRow}
    && Boolean(${query(messageRow(second.message))})`));
  await run(`${query(button(timeline.assistantId))}.click()`);
  await waitFor('returning to an assistant restores the reading position', async () => await run(`Boolean(${anchorRow})`)
    && Math.abs(await scrollPosition() - beforeSwitch) <= 2);
  await run(`${query(button(first.assistantId))}.click()`);
  await waitFor('first production BOT read', () => reads.some(read => read.assistantId === first.assistantId));
  assert.equal(await run(`Boolean(${query(`[data-bot-space-id="${spaceId}"]`)})`), false);
  await run(`${query(button(second.assistantId))}.click()`);
  const row = messageRow(second.message);
  const scopedRow = query(messageRow(scoped.message));
  await waitFor('current persisted message', () => run(`Boolean(${query(row)}?.textContent.includes(${JSON.stringify(second.message.text)}))`));
  await waitFor('ordinary conversations aggregate readable history but send to the default space', () => run(`
    Boolean(${scopedRow} && ${query(row)}) && ${query('[data-composer-target-space]')}?.value === 'all'
    && ${query('[data-composer-target-space]')}.getAttribute('aria-description') === '本次发送到「默认空间」'`));
  await chooseBotSpace(run, waitFor, 'default');
  await waitFor('explicit default workspace excludes named spaces', () => run(`Boolean(${query(row)}) && !${scopedRow}`));
  await chooseBotSpace(run, waitFor, 'all');
  await waitFor('explicit history includes named spaces', () => run(`Boolean(${scopedRow})`));
  assert.ok(await run(`${query(messageRow(reply))}?.textContent.includes(${JSON.stringify(reply.text)})`));
  assert.equal(await run(`Boolean(${query(messageRow(summary))})`), false);
  assert.ok(reads.some(read => read.response.items.some(item => item.origin.messageId === summary.id)),
    'the original run summary stays readable from the host');
  assert.ok(reads.some(read => read.assistantId === second.assistantId && read.response.items.some(item =>
    item.origin.conversationId === second.cid && item.origin.messageId === second.message.id)));

  releaseAssistant();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.ok(await run(`Boolean(${query(row)})`));
  assert.equal(await run(`document.body.textContent.includes(${JSON.stringify(first.message.text)})`), false);

  const filter = query('[data-composer-target-space]');
  assert.equal(await run("document.querySelectorAll('.thread-header select').length"), 0);
  assert.equal(await run("document.querySelectorAll('.thread-header [data-thread-panel-toggle=search]').length"), 0);
  await waitFor('space list', () => run(`Boolean(${filter}?.querySelector(${JSON.stringify(`option[value="${spaceId}"]`)}))`));
  const select = async value => {
    await waitFor('restored workspace selection', () => run(`Boolean(${filter} && !${filter}.disabled)`));
    await run(`(() => { const select = ${filter}; select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  };
  await select(spaceId);
  await waitFor('explicit space filter', () => run(`Boolean(${scopedRow}) && !${query(row)}`));
  assert.ok(reads.some(read => read.assistantId === second.assistantId && read.filter.kind === 'current-space' && read.filter.spaceId === spaceId
    && read.response.items.some(item => item.origin.conversationId === scoped.cid && item.origin.spaceId === spaceId)));
  const releaseAllSpaces = holdResponse((channel, payload) => channel === 'personal_bot.thread_page'
    && payload.assistantId === second.assistantId && payload.filter.kind === 'all-readable-spaces');
  const priorReads = reads.length;
  await select('all');
  await waitFor('pending all-spaces response', () => reads.slice(priorReads).some(read => read.filter.kind === 'all-readable-spaces'));
  await select('default');
  await waitFor('default space filter', () => run(`Boolean(${query(row)}) && !${scopedRow}`));
  assert.ok(reads.some(read => read.assistantId === second.assistantId && read.filter.kind === 'current-space' && read.filter.spaceId === null));
  releaseAllSpaces();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`Boolean(${scopedRow})`), false);

  const setInput = (input, value) => run(`(() => {
    const field = ${input};
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  try {
    await verifyComposerVoice(run, query, setInput);
  } catch (cause) {
    const state = await run(`({hidden: document.hidden, locked: ${query('[data-composer-input]')}?.readOnly,
      focus: document.activeElement?.tagName, pressed: ${query('[data-composer-voice]')}?.getAttribute('aria-pressed'),
      feedback: ${query('[data-composer-voice-feedback]')}?.textContent, track: window.voiceTrack?.readyState,
      modal: Boolean(document.querySelector('dialog[open], :popover-open'))})`);
    throw new Error('Voice fixture failure: ' + cause.message + ' ' + JSON.stringify({ ...state,
      visible: win.isVisible(), minimized: win.isMinimized(), minimizable: win.isMinimizable(), focused: win.isFocused(),
      fullScreen: win.isFullScreen(), appHidden: app.isHidden?.() }), { cause });
  }
  await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'en' } }))`);
  await waitFor('English navigation', () => run(`${query('main[data-bot-module="task"]')}.getAttribute('aria-label') === ${JSON.stringify(en['rendererNext.assistants'])}`));
  assert.ok(await run(`Boolean(${query(row)})`));

  const searchForm = query('#react-thread-search-form');
  const searchInput = query('#react-thread-search-input');
  const results = '[data-react-thread-search-result]';
  if (process.env.COGSEED_VERIFY_RUNTIME_STEER_ONLY === '1') {
    const { createCogSeedRuntimeController } = load('features/cogseed_backend/runtime-controller.ts');
    const { createCogSeedIpcService } = load('features/cogseed_backend/ipc-service.ts');
    const received = [];
    let consume;
    let finish;
    const consumeGate = new Promise(resolve => { consume = resolve; });
    const finishGate = new Promise(resolve => { finish = resolve; });
    let launched = 0;
    const controller = createCogSeedRuntimeController({
      runtime: {
        async *run(_uid, input) {
          launched += 1;
          const envelope = { request_id: input.request_id, runtime_session_id: input.runtime_session_id };
          yield { type: 'event', ...envelope, status: 'started' };
          await consumeGate;
          if (received[0]) yield { type: 'event', ...envelope, status: 'running',
            metadata: { kernel_event: 'steer_consumed', steer_id: received[0].messageId } };
          await finishGate;
          yield { type: 'result', ...envelope, status: 'completed', text: 'Steered fixture complete.' };
        },
        steer(_uid, runId, messageId, content) { received.push({ runId, messageId, content }); return true; },
        async shutdown() { consume(); finish(); },
      },
    });
    steeringTestService = createCogSeedIpcService({ controller });
    try {
      const task = await controller.startCogSeedTask(uid, { requestId: 'req-steering-desktop',
        task: 'Isolated desktop steering', conversationId: scoped.cid, spaceId });
      await waitFor('native Runtime owns the task lease', async () => (await controller.runtimeStatus()).activeTaskIds.includes(task.taskId));
      await openBotModule(run, 'run-center');
      const card = query(`[data-run-center-task-id="${task.taskId}"]`);
      await waitFor('active task on the real Run Center page', () => run(`Boolean(${card})`));
      await run(`${card}.click()`);
      const field = query('[data-run-center-steer-input]');
      const submit = query('[data-run-center-steer-submit]');
      await waitFor('shared steering input shown for the active task', () => run(`Boolean(${field})`));
      const contents = 'Verify the totals before delivery.';
      await setInput(field, contents);
      await run(`${submit}.click(); ${submit}.click()`);
      const receipt = status => query(`[data-run-center-steer-status="${status}"]`);
      await waitFor('desktop shows accepted original instruction', () => run(`Boolean(${receipt('accepted')})`));
      assert.equal(received.length, 1);
      assert.equal(received[0].content, contents);
      consume();
      await waitFor('desktop only shows consumed after the kernel acknowledgement', () => run(`Boolean(${receipt('consumed')})`));
      await setInput(field, 'This last note must remain unconsumed.');
      await run(`${submit}.click()`);
      await waitFor('second instruction is accepted', () => run(`Boolean(${receipt('accepted')})`));
      finish();
      await controller.waitForTaskTurn(uid, task.taskId);
      await waitFor('desktop shows the terminal unconsumed receipt', () => run(`Boolean(${receipt('unconsumed')})`));
      assert.equal(launched, 1);
      assert.equal(received.length, 2);
      assert.equal(received[0].runId, received[1].runId);
    } finally {
      consume(); finish();
      await controller.shutdown();
      steeringTestService = undefined;
    }
    return;
  }
  if (process.env.COGSEED_VERIFY_CHECKPOINT_BRANCH_ONLY === '1') {
    await select(spaceId);
    const directory = await fs.promises.realpath(temporary);
    const workspace = path.join(directory, 'checkpoint-fixture-work');
    fs.mkdirSync(workspace);
    await load('features/group_chat/state.ts').setCodingProjectDir(uid, scoped.cid, workspace, { explicit: true });
    const report = path.join(workspace, 'report.txt');
    fs.writeFileSync(report, 'saved report\n');
    const inspector = query('[data-thread-panel-toggle="tasks"]');
    await run(`if (${inspector}.getAttribute('aria-expanded') !== 'true') ${inspector}.click()`);
    const task = query(`[data-thread-task-id="${scopedTaskId}"] .task-details > summary`);
    await waitFor('source task in the current assistant detail', () => run(`Boolean(${task})`));
    await run(`${task}.click(); ${query(`[data-task-checkpoints="${scoped.cid}"]`)}.click()`);
    const capture = query('[data-checkpoint-capture]');
    await waitFor('checkpoint actions load', () => run(`${capture} && !${capture}.disabled`));
    await run(`${capture}.click(); ${capture}.click()`);
    const receipt = query('[data-checkpoint-receipt]');
    const dialogError = query('[data-workspace-checkpoints] [role="alert"]');
    async function settled(label, condition) {
      await waitFor(label, async () => {
        const error = await run(`${dialogError}?.textContent`);
        if (error) throw new Error(`${label}: ${error}`);
        return condition();
      });
    }
    await settled('checkpoint saved once', () => run(`Boolean(${receipt}) && document.querySelectorAll('[data-checkpoint-id]').length === 1`));
    const checkpointId = await run(`${query('[data-checkpoint-id]')}.dataset.checkpointId`);
    const compare = query(`[data-checkpoint-compare="${checkpointId}"]`);
    const sourceMessages = load('util/project-layout.ts').conversationLayout(uid, scoped.cid).messageFile;
    const later = 'This source message came after the checkpoint.';
    await load('storage.ts').appendJsonlAtomic(sourceMessages, {
      id: 'checkpoint-after', ts: new Date().toISOString(), from: 'user', to: [scoped.assistantId], text: later,
    });
    fs.writeFileSync(report, 'changed report\n');
    await run(`${compare}.click()`);
    await settled('checkpoint preview reads changed bytes', () => run(`${query('.checkpoint-patch')}?.textContent.includes('changed report')`));
    await run(`${query('[data-checkpoint-restore]')}.click()`);
    await settled('restore creates a separate safety checkpoint', () => run(`Boolean(${receipt}) && document.querySelectorAll('[data-checkpoint-id]').length === 2`));
    assert.equal(fs.readFileSync(report, 'utf8'), 'saved report\n');
    fs.writeFileSync(report, 'source continues independently\n');
    await run(`${compare}.click()`);
    const fork = query('[data-checkpoint-fork]');
    await settled('branch action is available from checkpoint preview', () => run(`Boolean(${fork})`));
    await run(`${fork}.click(); ${fork}.click()`);
    const historySource = query('[data-thread-history-source]');
    await settled('branch opens in the original space', () => run(`Boolean(${historySource}?.dataset.threadHistorySource?.startsWith('branch-'))`));
    const branchCid = await run(`${historySource}.dataset.threadHistorySource`);
    await waitFor('branch history contains only the anchored prefix', () => run(
      `${query('.thread-history')}?.textContent.includes(${JSON.stringify(scoped.message.text)}) && !${query('.thread-history')}.textContent.includes(${JSON.stringify(later)})`,
    ));
    const forkWorkspace = await load('features/group_chat/conv_workspace.ts').getConversationWorkspacePath(uid, branchCid);
    assert.notEqual(forkWorkspace, workspace);
    assert.equal(fs.readFileSync(path.join(forkWorkspace, 'report.txt'), 'utf8'), 'saved report\n');
    assert.equal(fs.readFileSync(report, 'utf8'), 'source continues independently\n');
    const input = query('[data-composer-input]');
    const send = query('[data-composer-send]');
    const continuation = 'Continue from the verified branch.';
    await waitFor('branch composer is available', () => run(`Boolean(${input}?.getClientRects().length) && !${input}.disabled`));
    await setInput(input, continuation);
    await run(`${send}.click(); ${send}.click()`);
    await waitFor('single continuation accepted in the same branch', () => sends.length === 1 && sends[0].receipt.accepted === true);
    assert.equal(pins[0].payload.target.kind, 'checkpoint-branch');
    assert.equal(sends[0].payload.cid, branchCid);
    assert.equal((await load('features/chats.ts').getMessages(uid, branchCid)).at(-1).text, continuation);
    assert.equal((await load('features/chats.ts').getMessages(uid, scoped.cid)).at(-1).text, later);
    return;
  }
  if (process.env.COGSEED_VERIFY_SHELL_REPLAY_ONLY === '1') {
    await select(spaceId);
    const input = query('[data-composer-input]');
    const send = query('[data-composer-send]');
    await waitFor('selected composer', () => run(`${input} && !${input}.disabled`));
    await setInput(input, shellFixtureText);
    await run(`${send}.click()`);
    await waitFor('single original send', () => sends.length === 1 && sends[0].receipt.accepted === true);
    await verifyShellReplay(run, query, select, spaceId);
    return;
  }
  const setSearch = value => setInput(searchInput, value);
  const submit = () => run(`${searchForm}.requestSubmit()`);
  const task = id => query(`[data-thread-task-id="${id}"]`);
  const showThreadPanel = async name => {
    const details = query('[data-thread-panel-toggle="tasks"]');
    const search = query('[data-thread-panel-toggle="search"]');
    const close = query('[data-thread-panel-close]');
    if (await run(`${details}.getAttribute('aria-expanded') === 'false'`)) await run(`${details}.click()`);
    await waitFor('assistant detail panel opens', () => run(`${details}.getAttribute('aria-expanded') === 'true'`));
    if (name === 'search') await run(`${search}?.click()`);
    else if (!await run(`Boolean(${search})`)) await run(`${close}.click()`);
  };
  await showThreadPanel('tasks');
  await waitFor('default-space task projection', () => run(`Boolean(${task(globalTaskId)}) && !${task(scopedTaskId)}`));
  await run(`${task(globalTaskId)}.querySelector('summary').click()`);
  assert.ok(await run(`${task(globalTaskId)}.querySelector('details').open
    && ${task(globalTaskId)}.querySelector('[data-thread-open-run]')
    && !${task(globalTaskId)}.textContent.includes(${JSON.stringify(globalTaskSource.cid)})`));

  assert.deepEqual(await run(`[...${task(globalTaskId)}.querySelectorAll('.task-steps li')].map(row =>
    [...row.children].map(cell => cell.textContent))`), [['核对周报来源', 'running'], ['汇总周报正文', 'pending']]);
  assert.equal(await run("document.querySelectorAll('#plan-rail, #chat-plan-strip').length"), 0);
  await showThreadPanel('search');
  await setSearch('fixturesearch');
  await submit();
  await waitFor('default-space search hits', () => run(`document.querySelectorAll(${JSON.stringify(results)}).length === 2`));
  assert.deepEqual(searches.at(-1).response.results.map(item => item.cid).sort(), [second.cid, globalTaskSource.cid].sort());
  assert.equal(searches.at(-1).payload.spaceId, null);

  await select(spaceId);
  await waitFor('explicit-space task projection', () => run(`Boolean(${task(scopedTaskId)}) && !${task(globalTaskId)}`));
  assert.equal(await run(`${query('#assistant-thread-panel')}.textContent.includes('核对周报来源')`), false);
  await setSearch('fixturesearch');
  await submit();
  await waitFor('explicit-space search hit', () => run(`${query(results)}?.textContent.includes('独立空间的原消息')`));
  assert.equal(searches.at(-1).payload.spaceId, spaceId);
  assert.deepEqual(searches.at(-1).response.results.map(item => item.cid), [scoped.cid]);
  assert.deepEqual(await run(`(() => {
    const row = ${query(results)};
    return [row.dataset.searchConversationId, row.dataset.searchMessageId, row.dataset.searchSpaceId];
  })()`), [scoped.cid, scoped.message.id, spaceId]);

  await select('all');
  await waitFor('all-space task projection', () => run(`Boolean(${task(globalTaskId)} && ${task(scopedTaskId)})`));
  const taskHistory = query('[data-thread-task-history]');
  assert.ok(await run(`${taskHistory}.tagName === 'SECTION' && ${taskHistory}.contains(${task(scopedTaskId)})
    && !${taskHistory}.contains(${task(globalTaskId)})`), 'a newer request stays primary even if an older task was updated later');
  const held = holdResponse(channel => channel === 'personal_bot.thread_search');
  const priorSearches = searches.length;
  await setSearch('fixturesearch');
  await submit();
  await waitFor('pending all-space search', () => searches.length === priorSearches + 1);
  assert.equal(Object.hasOwn(searches.at(-1).payload, 'spaceId'), false);
  assert.deepEqual(searches.at(-1).response.results.map(item => item.cid).sort(), [second.cid, globalTaskSource.cid, scoped.cid].sort());
  await select('default');
  await waitFor('task scope after pending search', () => run(`Boolean(${task(globalTaskId)}) && !${task(scopedTaskId)}`));
  held();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`Boolean(${query(results)})`), false);

  const runtimeModule = load('features/cogseed_backend/runtime-controller.ts');
  const taskStore = load('features/cogseed_backend/task-store.ts');
  const originalScopedTask = await taskStore.readCogSeedTask(uid, scopedTaskId);
  assert.ok(originalScopedTask);
  const runtimeInputs = [];
  let formCid;
  let nextRuntimeText = 'Fixture continuation complete.';
  const controller = runtimeModule.createCogSeedRuntimeController({
    runtime: {
      async *run(_uid, input) {
        runtimeInputs.push(input);
        yield {
          type: 'result', status: 'completed', request_id: input.request_id,
          runtime_session_id: input.runtime_session_id, text: nextRuntimeText,
        };
      },
      async shutdown() {},
    },
    projectTaskEvent: async input => input.conversationId === formCid
      ? load('features/cogseed_backend/group-chat-projection.ts').cogseedGroupChatProjection.project(input) : 'dropped',
  });
  const originalResume = runtimeModule.cogseedRuntimeController.resumeCogSeedTask;
  const originalStart = runtimeModule.cogseedRuntimeController.startCogSeedTask;
  runtimeModule.cogseedRuntimeController.resumeCogSeedTask = (userId, taskId, input) =>
    controller.resumeCogSeedTask(userId, taskId, input);
  runtimeModule.cogseedRuntimeController.startCogSeedTask = (userId, input) =>
    controller.startCogSeedTask(userId, input);
  try {
    const scopedTaskIds = async () => (await taskStore.listCogSeedTasks(uid))
      .filter(record => record.conversationId === scoped.cid).map(record => record.taskId).sort();
    const existingTaskIds = await scopedTaskIds();
    await load('features/cogseed_backend/lifecycle.ts').markCogSeedTaskRecoverable(uid, scopedTaskId, 'fixture-recoverable');
    const projection = await load('features/personal_bot_thread_tasks.ts').readPersonalBotThreadTasks(uid, {
      assistantId: second.assistantId, filter: { kind: 'all-readable-spaces' },
    });
    const projected = projection.items.find(item => item.id === scopedTaskId);
    assert.equal(projected?.status, 'recoverable', JSON.stringify(projected));
    assert.equal(projected.executionKind, 'cogseed-native');
    await showThreadPanel('tasks');
    await select('all');
    await waitFor('old task appears with original continuation scope', () => run(`Boolean(${task(scopedTaskId)}?.querySelector('[data-task-continuation]'))`));
    assert.equal(await run(`Boolean(${task(scopedTaskId)}.closest('[data-thread-task-history]'))`), false,
      'recoverable older tasks stay visible next to the newest task');
    await run(`${task(scopedTaskId)}.querySelector('summary').click()`);
    const continueInput = query('[data-task-continuation-input]');
    const continueSubmit = query('[data-task-continuation-submit]');
    const continueQuery = query('[data-task-continuation-query]');
    const continuationText = 'Resume only the original scoped task.';
    await setInput(continueInput, continuationText);
    await run(`${continueSubmit}.click(); ${continueSubmit}.click()`);
    await waitFor('accepted continuation is written once', () => continuationWrites.length === 1);
    const continued = continuationWrites[0];
    assert.equal(continued.response.accepted, true, continued.response.reason);
    assert.equal(continued.payload.spaceId, spaceId);
    assert.equal(continued.payload.cid, scoped.cid);
    assert.equal(continued.payload.taskId, scopedTaskId);
    await controller.waitForTaskTurn(uid, scopedTaskId);
    assert.equal(runtimeInputs.length, 1);
    assert.equal(runtimeInputs[0].task, continuationText);
    assert.equal(runtimeInputs[0].runtime_session_id, originalScopedTask.runtimeSessionId);
    await waitFor('lost continuation response can be queried', () => run(`${continueQuery} && !${continueQuery}.disabled`));
    await openBotModule(run, 'run-center');
    await waitFor('task view unmounts', () => run(`!${continueQuery}`));
    await openBotModule(run, 'task', second.assistantId);
    // The persisted selection is the concrete send target. All-history
    // browsing is transient, so reopen it before querying the scoped task.
    await select('all');
    await showThreadPanel('tasks');
    await waitFor('same continuation receipt can be queried after re-entry', () => run(`Boolean(${continueQuery})`));
    await run(`${task(scopedTaskId)}.querySelector('summary').click()`);
    await run(`${continueQuery}.click()`);
    await waitFor('durable continuation replay', () => continuationLookups.some(item => item.response.replayed && item.response.accepted));
    assert.deepEqual(continuationLookups.at(-1).payload, continued.payload);
    assert.equal(continuationWrites.length, 1);
    assert.deepEqual(await scopedTaskIds(), existingTaskIds);

    const formSpace = await load('features/spaces.ts').createSpace(uid, { name: '表单隔离', extra_agents: [first.assistantId] });
    assert.ok(formSpace.ok);
    const openedForm = await load('features/personal_bot.ts').openPersonalBotConversation(uid, {
      agentId: first.assistantId, mode: 'new', spaceId: null,
    });
    formCid = openedForm.conversation_id;
    const formSourceText = 'Request a synthetic note.';
    const formRun = await load('features/group_chat/run_store.ts').createRun({
      uid, cid: formCid, submittedText: formSourceText,
      memberAgentIds: [first.assistantId], mentionAgentIds: [first.assistantId],
    });
    assert.ok(formRun);
    const state = load('features/group_chat/state.ts');
    await state.ensureAgentMember(uid, formCid, first.assistantId, '候选助手甲');
    await state.setActiveRecipient(uid, formCid, first.assistantId);
    nextRuntimeText = '<agent-input-form>\n{"fields":[{"id":"FixtureNote","label":"Fixture note","type":"text","required":true}]}\n</agent-input-form>';
    await load('features/group_chat/bus.ts').enqueue({
      uid, cid: formCid, fromActorId: 'user', text: formSourceText, runId: formRun.run_id,
    });
    const formTask = await taskStore.readLatestCogSeedTaskForAgent(uid, formCid, first.assistantId);
    assert.ok(formTask);
    await controller.waitForTaskTurn(uid, formTask.taskId);
    const waiting = await taskStore.readCogSeedTask(uid, formTask.taskId);
    assert.equal(waiting.status, 'waiting_user');
    assert.ok(waiting.nativeFormWait);
    nextRuntimeText = 'Fixture form handled.';
    await run(`${query(button(first.assistantId))}.click()`);
    const formInput = query('[data-task-form-input="FixtureNote"]');
    const formSubmit = query('[data-task-form-submit]');
    await waitFor('original native form projected to the card', () => run(`Boolean(${formInput})`));
    await run(`${task(formTask.taskId)}.querySelector('summary').click()`);
    await run(`${formSubmit}.click()`);
    assert.equal(continuationWrites.length, 1);
    await setInput(formInput, 'An isolated confirmed note.');
    await run(`${formSubmit}.click(); ${formSubmit}.click()`);
    await waitFor('form confirmation delivered once', () => continuationWrites.length === 2);
    const formWrite = continuationWrites[1];
    assert.equal(formWrite.response.action, 'direct-native-form', formWrite.response.reason);
    assert.deepEqual(formWrite.payload.confirmation, {
      messageId: waiting.nativeFormWait.messageId, formId: waiting.nativeFormWait.formId,
      values: { FixtureNote: 'An isolated confirmed note.' },
    });
    await controller.waitForTaskTurn(uid, formTask.taskId);
    assert.equal(runtimeInputs.length, 3);
    const queryForm = query('[data-task-form-query]');
    await waitFor('form receipt recovery control', () => run(`${queryForm} && !${queryForm}.disabled`));
    await run(`${queryForm}.click()`);
    await waitFor('confirmed native form replays original receipt', () => continuationLookups.some(item =>
      item.response.action === 'direct-native-form' && item.response.replayed));
    assert.equal(continuationWrites.length, 2);

    // W02-M: group-chat form through the original bus owner. Only the model
    // transport is synthetic; the run, form message, waiting child task,
    // submission and continuation all stay in the original owner/writer path.
    const groupWritesBefore = continuationWrites.length;
    groupFormActorId = first.assistantId;
    groupFormModel.enabled = true;
    groupFormModel.calls.length = 0;
    groupFormModel.replies = [
      `<agent-input-form>
${JSON.stringify({ fields: [
        { id: 'FixtureGroupNote', label: 'Group fixture note', type: 'text', required: true },
        { id: 'FixtureFile', label: 'Group files', type: 'file', required: true, multiple: true, accept: '.txt' },
        { id: 'FixtureSingle', label: 'Single file', type: 'file', required: false, accept: '.txt' },
        { id: 'FixtureDir', label: 'Group directory', type: 'directory', required: true, default: formDirectoryDefault },
      ] })}
</agent-input-form>`,
      'Group form completed. <agent-result status="success" />',
    ];
    let groupFormTask;
    try {
      const groupSent = await load('features/group_chat/index.ts').send({
        userId: uid, cid: formCid, text: 'Ask one group-scoped question.',
        submit_request_id: 'thread-group-form-source',
      });
      assert.ok(groupSent.ok, groupSent.error);
      await waitFor('group form waiting child task', async () => {
        groupFormTask = (await taskStore.listCogSeedTasks(uid)).find(record =>
          record.conversationId === formCid && record.parentTaskId
          && record.groupChatRunId === groupSent.msg?.run_id && record.status === 'waiting_user');
        return Boolean(groupFormTask);
      });
      let groupMessage;
      await waitFor('group form source message', async () => {
        groupMessage = (await load('features/group_chat/index.ts').readMessages(uid, formCid))
          .find(message => message.id === groupFormTask.groupChatMessageId && message.form);
        return Boolean(groupMessage);
      });
      assert.equal(groupFormTask.groupChatTurnId, groupMessage.turn_id);
      // Equal titles are common after template reuse. Neither projections nor
      // replies may use them as an identity across assistants and workspaces.
      await load('features/chats.ts').renameConversation(uid, formCid, scoped.title);
      const groupTaskIdsBefore = (await taskStore.listCogSeedTasks(uid)).map(record => record.taskId).sort();

      await run(`${query(button(second.assistantId))}.click()`);
      await run(`${query(button(first.assistantId))}.click()`);
      const groupParentTaskId = groupFormTask.parentTaskId;
      const readOriginalGroupProjection = filter => load('features/personal_bot_thread_tasks.ts').readPersonalBotThreadTasks(uid, {
        assistantId: first.assistantId, filter, includeConversationRuns: true, limit: 50,
      });
      try {
        await waitFor('group form parent task card', () => run(`Boolean(${task(groupParentTaskId)})`));
      } catch (error) {
        const { maskId } = load('util/log-redact.ts');
        const selected = await run(`document.querySelector('.assistant-item[aria-current="page"]')?.dataset.assistantShellId`);
        const scopedRead = taskReads.findLast(read => read.assistantId === first.assistantId);
        const filter = scopedRead?.filter ?? { kind: 'all-readable-spaces' };
        const root = await taskStore.readCogSeedTask(uid, groupParentTaskId);
        const runRecord = await load('features/group_chat/run_store.ts').readRun(uid, formCid, groupFormTask.groupChatRunId);
        const direct = await readOriginalGroupProjection(filter).then(response => ({ parent: response.items.some(item => item.id === groupParentTaskId),
          child: response.items.some(item => item.id === groupFormTask.taskId) }), failure => ({ error: failure.message }));
        throw new Error(`${error.message}: ${JSON.stringify({ selectedIsOwner: selected === first.assistantId,
          filter, rootId: maskId(groupParentTaskId), childId: maskId(groupFormTask.taskId), runId: maskId(groupFormTask.groupChatRunId),
          storedRoot: root && { status: root.status, actorKind: root.groupChatActorKind, sameOwner: root.ownerId === uid,
            sameConversation: root.conversationId === formCid, sameRun: root.groupChatRunId === groupFormTask.groupChatRunId,
            spaceId: root.spaceId, actorIsOwner: root.agentId === first.assistantId },
          storedChild: { status: groupFormTask.status, actorKind: groupFormTask.groupChatActorKind, spaceId: groupFormTask.spaceId },
          frozenOwnerMatches: runRecord?.input_snapshot.personal_bot_owner_id === first.assistantId,
          isFrozenMember: runRecord?.input_snapshot.member_agent_ids.includes(first.assistantId), direct,
          reads: taskReads.slice(-6).map(read => ({ selectedIsOwner: read.assistantId === first.assistantId, filter: read.filter,
            parent: read.ids?.includes(groupParentTaskId), child: read.ids?.includes(groupFormTask.taskId), error: read.error })),
        })}`);
      }
      const scopedRead = taskReads.findLast(read => read.assistantId === first.assistantId && read.ids?.includes(groupParentTaskId));
      assert.ok(scopedRead?.ids.includes(groupFormTask.taskId), 'IPC returns the original child with its parent card');
      const groupProjection = await readOriginalGroupProjection(scopedRead.filter);
      const projectedRoot = groupProjection.items.find(item => item.id === groupParentTaskId);
      const projectedChild = groupProjection.items.find(item => item.id === groupFormTask.taskId);
      assert.equal(projectedRoot?.cid, formCid);
      assert.equal(projectedRoot?.runId, groupFormTask.groupChatRunId);
      assert.equal(projectedChild?.parentTaskId, projectedRoot.id);
      assert.equal(projectedChild?.spaceId, projectedRoot.spaceId);
      assert.equal(projectedChild?.waitingFor?.messageId, groupMessage.id);
      await showThreadPanel('tasks');
      await run(`${task(groupParentTaskId)}.querySelector('summary').click()`);
      const groupInput = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-input="FixtureGroupNote"]`);
      const groupSubmit = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-submit]`);
      const groupFilePick = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-file="FixtureFile"] [data-task-form-file-pick]`);
      const groupSinglePick = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-file="FixtureSingle"] [data-task-form-file-pick]`);
      const groupDirectoryPick = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-directory="FixtureDir"] [data-task-form-directory-pick]`);
      const groupDirectoryValue = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-directory="FixtureDir"] [data-task-form-directory-value]`);
      try {
        await waitFor('group form projected to the card', () => run(`Boolean(${groupInput})`));
      } catch (error) {
        const state = await run(`({
          panel: ${query('[data-thread-panel-toggle="tasks"]')}?.getAttribute('aria-expanded'),
          visibleTab: document.querySelector('[data-bot-detail-tab][aria-selected="true"]')?.dataset.botDetailTab,
          card: ${task(groupParentTaskId)}?.textContent,
          form: ${query('[data-task-form="' + groupFormTask.taskId + '"]')}?.textContent,
        })`);
        throw new Error(`${error.message}; ${JSON.stringify(state)}`);
      }
      const staleFile = { name: 'fixture-w02n-stale.txt', dataBase64: 'c3RhbGU=', size: 5 };
      const releaseOldPicker = holdResponse(channel => channel === 'common.pickFiles');
      formPicker.files.push({ files: [staleFile] });
      await run(`${groupFilePick}.click()`);
      await waitFor('the old form opened the file chooser', () => formPicker.files.length === 0);
      // Hold the original assistant's next task projection while a picker
      // reply is already pending. Release the two in reverse request order.
      let projectionHeld = false;
      const releaseProjection = holdResponse((channel, payload) => {
        if (channel !== 'personal_bot.thread_tasks' || payload.assistantId !== first.assistantId) return false;
        projectionHeld = true;
        return true;
      });
      await select(await run(`${filter}.value === 'all'`) ? 'default' : 'all');
      await waitFor('original projection held', () => projectionHeld);
      await run(`${query(button(second.assistantId))}.click()`);
      await waitFor('other workspace available', () => run(`!${groupInput} &&
        Boolean(${filter}?.querySelector(${JSON.stringify(`option[value="${spaceId}"]`)}))`));
      await select(spaceId);
      const onlySecond = () => run(`Boolean(${task(scopedTaskId)}) && !${task(groupParentTaskId)}
        && !${groupInput} && !${task(globalTaskId)} && !document.body.textContent.includes(${JSON.stringify(staleFile.name)})`);
      await waitFor('second assistant sees only its own task', onlySecond);
      releaseProjection();
      releaseOldPicker();
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.ok(await onlySecond(), 'late task and attachment responses must not repopulate another workspace');
      assert.equal(continuationWrites.length, groupWritesBefore);
      assert.equal((await taskStore.readCogSeedTask(uid, groupFormTask.taskId)).status, 'waiting_user');
      // Reopen from durable state instead of relying on a retained React tree.
      await win.loadFile(rendererEntry);
      await waitFor('directory restored after reload', () => run(`Boolean(${query(button(first.assistantId))})`));
      await run(`${query(button(first.assistantId))}.click()`);
      try {
        await waitFor('group form parent task card after switching', () => run(`Boolean(${task(groupParentTaskId)})`));
      } catch (error) {
        const { maskId } = load('util/log-redact.ts');
        const selected = await run(`document.querySelector('.assistant-item[aria-current="page"]')?.dataset.assistantShellId`);
        throw new Error(`${error.message}: ${JSON.stringify({ selected: maskId(selected), expected: maskId(groupParentTaskId),
          reads: taskReads.slice(-6).map(read => ({ assistant: maskId(read.assistantId), filter: read.filter,
            parent: read.ids?.includes(groupParentTaskId), child: read.ids?.includes(groupFormTask.taskId), error: read.error })),
        })}`);
      }
      await showThreadPanel('tasks');
      await run(`if (!${task(groupParentTaskId)}.querySelector('details').open) ${task(groupParentTaskId)}.querySelector('summary').click()`);
      await waitFor('group form restored after switching', () => run(`Boolean(${groupInput})`));
      assert.ok(!formUploads.some(upload => upload.name === staleFile.name), 'late file chooser must never start an upload');
      await setInput(groupInput, 'An isolated group answer.');
      assert.equal(await run(`${groupSubmit}.disabled`), true, 'required file must block submit');
      const multiContent = 'Synthetic W02-N multi file.';
      const multiFile = { name: '培训资料-新员工入职操作手册-培训部修订与业务部门复核版本.txt', dataBase64: Buffer.from(multiContent).toString('base64'), size: Buffer.byteLength(multiContent) };
      formPicker.files.length = 0;
      formPicker.files.push({ files: [multiFile] });
      await run(`${groupFilePick}.click()`);
      await waitFor('multi file uploaded and selected', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(multiFile.name)} + '"]'))`));
      const multiUpload = formUploads.find(row => row.name === multiFile.name);
      assert.ok(multiUpload?.result?.ok, JSON.stringify(multiUpload));
      const uploadedName = multiUpload.result.info.name;
      const attachmentPath = path.join(load('paths.ts').chatAttachmentDir(uid, formCid), uploadedName);
      assert.equal(fs.readFileSync(attachmentPath, 'utf8'), multiContent);
      // Picker cancellation preserves the already selected file.
      formPicker.files.push({ cancel: true });
      await run(`${groupFilePick}.click()`);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(await run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(uploadedName)} + '"]'))`), true);
      // A failed upload keeps the prior selection and reports the error.
      formUploadFailures.add('fixture-w02n-rejected.txt');
      formPicker.files.push({ files: [{ name: 'fixture-w02n-rejected.txt', dataBase64: Buffer.from('reject').toString('base64'), size: 6 }] });
      await run(`${groupFilePick}.click()`);
      await waitFor('file upload failure shown', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-error]'))`));
      assert.equal(await run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(uploadedName)} + '"]'))`), true);
      formUploadFailures.delete('fixture-w02n-rejected.txt');
      formPicker.files.push({ cancel: true });
      await run(`${groupFilePick}.click()`);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(await run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-error]'))`), true, 'cancel must preserve the error');
      const retryContent = 'Synthetic W02-N retry.';
      const retryFile = { name: 'fixture-w02n-retry.txt', dataBase64: Buffer.from(retryContent).toString('base64'), size: Buffer.byteLength(retryContent) };
      formPicker.files.push({ files: [retryFile] });
      await run(`${groupFilePick}.click()`);
      await waitFor('file retry selected', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(retryFile.name)} + '"]'))`));
      // A delayed upload disables submit until the owner receives the file.
      const delayedContent = 'Synthetic W02-N delayed.';
      const delayedFile = { name: 'fixture-w02n-delayed.txt', dataBase64: Buffer.from(delayedContent).toString('base64'), size: Buffer.byteLength(delayedContent) };
      formUploadDelayMs = 250;
      formPicker.files.push({ files: [delayedFile] });
      await run(`${groupFilePick}.click()`);
      await waitFor('upload in progress visible', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-status="uploading"]'))`));
      await run(`${groupSubmit}.click()`);
      assert.equal(continuationWrites.length, groupWritesBefore, 'submit must be blocked while uploading');
      await waitFor('delayed upload selected', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(delayedFile.name)} + '"]'))`));
      // Remove the retry and delayed files, leaving the first multi file.
      await run(`document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-remove="' + ${JSON.stringify(retryFile.name)} + '"]').click()`);
      await run(`document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-remove="' + ${JSON.stringify(delayedFile.name)} + '"]').click()`);
      // Single file remains a string; directory comes only from picker/default.
      const singleContent = 'Synthetic W02-N single file.';
      const singleFile = { name: 'fixture-w02n-single.txt', dataBase64: Buffer.from(singleContent).toString('base64'), size: Buffer.byteLength(singleContent) };
      formPicker.files.push({ files: [singleFile] });
      await run(`${groupSinglePick}.click()`);
      await waitFor('single file selected', () => run(`Boolean(document.querySelector('[data-thread-task-id="' + ${JSON.stringify(groupParentTaskId)} + '"] [data-task-form-file-name="' + ${JSON.stringify(singleFile.name)} + '"]'))`));
      formPicker.directories.push({ path: formDirectoryPicked });
      await run(`${groupDirectoryPick}.click()`);
      await waitFor('directory picker value applied', () => run(`${groupDirectoryValue}?.textContent === ${JSON.stringify(formDirectoryPicked)}`));
      const releaseDirectory = holdResponse(channel => channel === 'common.pickDirectory');
      formPicker.directories.push({ cancel: true });
      await run(`${groupDirectoryPick}.click(); ${groupSubmit}.click()`);
      await waitFor('submission locked while the directory chooser is open', () => run(`${groupSubmit}.disabled`));
      assert.equal(continuationWrites.length, groupWritesBefore);
      releaseDirectory();
      await waitFor('directory chooser closed', () => run(`!${groupSubmit}.disabled`));
      assert.equal(await run(`${groupDirectoryValue}?.textContent`), formDirectoryPicked);

      await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'zh' } }))`);
      await waitFor('form controls retranslate with the entered values intact', () => run(
        `${groupDirectoryPick}.textContent.includes(${JSON.stringify(zh['input.dir.change'])})`
        + ` && ${groupDirectoryValue}?.textContent === ${JSON.stringify(formDirectoryPicked)}`
        + ` && ${groupInput}.value === 'An isolated group answer.' && !${groupSubmit}.disabled`,
      ));
      const formEvidence = process.env.COGSEED_FORM_EVIDENCE_DIR;
      if (formEvidence) {
        fs.mkdirSync(formEvidence, { recursive: true });
        for (const [width, height] of [[1280, 800], [760, 720]]) {
          win.setContentSize(width, height);
          await run(`${groupInput}.closest('.task-form').scrollIntoView({ block: 'center' });
            new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
          assert.ok(await run(`${groupInput}.closest('.task-form').getBoundingClientRect().right <= innerWidth`));
          const page = await win.webContents.capturePage();
          assert.ok(!page.isEmpty());
          fs.writeFileSync(path.join(formEvidence, `group-form-macos-${width}x${height}.png`), page.toPNG());
        }
        win.setContentSize(980, 680);
      }
      await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'en' } }))`);

      // A confirmation that names another source message must not reach the
      // bus or change the waiting task, even though the task/run tuple is real.
      const wrongSource = await load('features/personal_bot_thread_continuation.ts').continuePersonalBotThreadTask(uid, {
        requestId: 'thread-group-wrong-source',
        taskId: groupFormTask.taskId,
        runId: groupFormTask.groupChatRunId,
        cid: formCid,
        assistantId: first.assistantId,
        spaceId: null,
        projectId: null,
        confirmation: {
          messageId: 'not-the-group-form-message',
          formId: groupMessage.form.form_id,
          values: { FixtureGroupNote: 'must not dispatch' },
        },
      });
      assert.equal(wrongSource.action, 'unavailable');
      assert.equal(wrongSource.reason, 'confirmation_unavailable');
      assert.equal(groupFormModel.calls.length, 1);
      assert.equal((await taskStore.readCogSeedTask(uid, groupFormTask.taskId))?.status, 'waiting_user');
      await run(`${groupSubmit}.click(); ${groupSubmit}.click()`);
      await waitFor('group form delivered once', () => continuationWrites.length === groupWritesBefore + 1);
      const groupWrite = continuationWrites.at(-1);
      assert.equal(groupWrite.response.action, 'group-form', groupWrite.response.reason);
      assert.deepEqual(groupWrite.payload.confirmation, {
        messageId: groupMessage.id,
        formId: groupMessage.form.form_id,
        values: {
          FixtureGroupNote: 'An isolated group answer.',
          FixtureFile: [uploadedName],
          FixtureSingle: singleFile.name,
          FixtureDir: formDirectoryPicked,
        },
      });
      assert.equal(groupWrite.payload.cid, formCid);
      assert.equal(groupWrite.payload.taskId, groupFormTask.taskId);
      assert.equal(groupWrite.payload.runId, groupFormTask.groupChatRunId);
      assert.equal(groupWrite.payload.assistantId, first.assistantId);
      const groupQuery = query(`[data-thread-task-id="${groupParentTaskId}"] [data-task-form-query]`);
      await waitFor('group form task completes', async () =>
        (await taskStore.readCogSeedTask(uid, groupFormTask.taskId))?.status === 'completed');
      await waitFor('group form receipt query', () => run(`Boolean(${groupQuery}) && !${groupQuery}.disabled`));
      await run(`${groupQuery}.click()`);
      await waitFor('group form replayed original receipt', () => continuationLookups.some(item =>
        item.response.action === 'group-form' && item.response.replayed
        && item.payload.taskId === groupFormTask.taskId));
      assert.equal(continuationWrites.length, groupWritesBefore + 1);
      assert.equal((await taskStore.listCogSeedTasks(uid)).map(record => record.taskId).sort().join(','), groupTaskIdsBefore.join(','));
      assert.equal(runtimeInputs.length, 3, 'group form must not enter the native runtime');
      assert.equal(groupFormModel.calls.length, 2, 'one form response and one completion only');
    } finally {
      groupFormActorId = '';
      groupFormModel.enabled = false;
    }
    await run(`${query(button(second.assistantId))}.click()`);
  } finally {
    runtimeModule.cogseedRuntimeController.resumeCogSeedTask = originalResume;
    runtimeModule.cogseedRuntimeController.startCogSeedTask = originalStart;
    await controller.shutdown();
  }

  const composer = query('[data-composer-input]');
  const send = query('[data-composer-send]');
  const targetSpace = filter;
  const accepted = query('[data-composer-status="accepted"]');
  const attachment = query('[data-composer-attachment-id]');
  const addFile = query('[data-composer-attach-file]');
  const setTargetSpace = select;
  await select('default');
  await waitFor('default send target restored before browsing all history', () => run(`${filter}?.value === 'default' && !${filter}.disabled`));
  await select('all');
  fs.writeFileSync(localAttachmentSource, localAttachmentContent);
  await run(`${addFile}.click()`);
  await waitFor('default-space draft selected', () => run(`Boolean(${attachment})`));
  assert.equal(pickedDrafts[0].draft.spaceId, null);
  await select(spaceId);
  await waitFor('history and composer targets synchronize', () => run(`${targetSpace}?.value === ${JSON.stringify(spaceId)}`));
  await waitFor('new target clears old draft selection', () => run(`!${attachment}`));
  await run(`${addFile}.click()`);
  await waitFor('explicit-space draft selected', () => run(`Boolean(${attachment})`));
  const picked = pickedDrafts[1];
  assert.equal(picked.draft.spaceId, spaceId);
  assert.notEqual(picked.draft.draftCid, pickedDrafts[0].draft.draftCid);
  const scopedText = shellFixtureText;
  await setInput(composer, scopedText);
  await run(`${composer}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))`);
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(pins.length, 0);
  await run(`${send}.click(); ${send}.click()`);
  await waitFor('single scope-bound send receipt', () => sends.length === 1);
  assert.equal(sends[0].receipt.accepted, true, sends[0].receipt.error);
  assert.equal(pins.length, 1);
  assert.equal(pins[0].payload.target.spaceId, spaceId);
  assert.equal(pins[0].payload.target.assistantId, second.assistantId);
  assert.equal(pins[0].payload.draftAttachments.draftCid, picked.draft.draftCid);
  assert.deepEqual(pins[0].payload.draftAttachments.selected.map(({ attachmentId, revision }) => ({ attachmentId, revision })),
    [{ attachmentId: picked.info.attachmentId, revision: picked.info.revision }]);
  assert.deepEqual(sends[0].payload.attachments, pins[0].response.attachments);
  const sentMessageId = sends[0].receipt.msg.id;
  const sentRow = query(`[data-thread-message-id="${sentMessageId}"]`);
  await waitFor('accepted message rendered from stored history', () => run(`${composer}.value === ''
    && !${accepted} && ${sentRow}?.textContent.includes(${JSON.stringify(scopedText)})`));
  assert.equal(await run(`${sentRow}.dataset.spaceId`), spaceId);
  const attachmentName = sends[0].payload.attachments[0];
  const attachmentDirectory = load('util/project-layout.ts').chatAttachmentDirForConversation(uid, sends[0].payload.cid);
  assert.equal(fs.readFileSync(path.join(attachmentDirectory, attachmentName), 'utf8'), localAttachmentContent);
  assert.equal(fs.readFileSync(localAttachmentSource, 'utf8'), localAttachmentContent);

  const replyCid = sends[0].payload.cid;
  const replyId = 'fixture-persisted-workspace-reply';
  const replyText = '本空间的已保存回复';
  const replyFile = load('util/project-layout.ts').conversationMessageFile(uid, replyCid);
  fs.appendFileSync(replyFile, JSON.stringify({ id: replyId, ts: new Date().toISOString(),
    from: second.assistantId, to: ['user'], text: replyText, turn_end: true }) + '\n');
  win.webContents.send('conversations:updated', { uid, cid: replyCid, msgId: replyId, from: second.assistantId, turnEnd: true });
  const replyRow = query(`[data-thread-message-id="${replyId}"]`);
  await waitFor('persisted reply appears without leaving its workspace', () => run(`${replyRow}?.textContent.includes(${JSON.stringify(replyText)})`));
  assert.equal(await run(`${targetSpace}.value`), spaceId);

  const scratch = query('#scratch-draft');
  const scratchButton = name => query(`[data-scratch-${name}]`);
  const selectMessageText = async body => {
    await run(`(() => {
      const node = ${body};
      const selection = getSelection();
      selection.removeAllRanges();
      selection.selectAllChildren(node);
      node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    })()`);
    await waitFor('selection actions only for a message', () => run(`Boolean(${scratchButton('edit')})`));
    await run(`${scratchButton('edit')}.click()`);
    await waitFor('scoped editor opens', () => run(`Boolean(${scratch} && document.activeElement === ${scratch})`));
  };
  await setInput(composer, 'existing draft');
  await selectMessageText(`${replyRow}.querySelector('.message-body')`);
  assert.equal(await run(`${scratch}.value`), replyText);
  const edited = '**核对** <img onerror="alert(1)"> @未绑定';
  await setInput(scratch, edited);
  await run(`${scratchButton('preview')}.click()`);
  await waitFor('Markdown preview contains no executable markup', () => run(`
    document.querySelector('.scratch-preview strong')?.textContent === '核对'
    && !document.querySelector('.scratch-preview [onerror]')`));
  await run(`${scratchButton('cancel')}.click()`);
  await waitFor('discard defaults to keeping the draft', () => run(`Boolean(${scratchButton('keep')} && document.activeElement === ${scratchButton('keep')})`));
  await run(`${scratchButton('keep')}.click()`);
  await run(`${scratchButton('append')}.click()`);
  await waitFor('append does not send or replace existing text', () => run(`
    ${composer}.value === ${JSON.stringify('existing draft\n'+edited)}
    && document.activeElement === ${composer} && ${composer}.selectionStart === ${composer}.value.length`));
  assert.equal(sends.length, 1);
  await selectMessageText(`${sentRow}.querySelector('.message-body')`);
  await setInput(scratch, 'must not escape this space');
  await setTargetSpace('default');
  await waitFor('switch drops a stale selection without dropping the other draft attachment', () => run(`
    !${scratch} && !${scratchButton('append')} && Boolean(${attachment}) && !${composer}.value.includes('existing draft')`));
  await setTargetSpace(spaceId);
  await waitFor('original draft restored', () => run(`${composer}?.value === ${JSON.stringify('existing draft\n'+edited)}`));
  await setInput(composer, '');

  await verifyShellReplay(run, query, setTargetSpace, spaceId);
  dropAcceptance = true;
  await setTargetSpace('default');
  await waitFor('returning to the default workspace restores the draft attachment', () => run(`Boolean(${attachment}) && ${filter}.value === 'default'`));
  await run(`${query('[data-composer-attachment-remove]')}.click()`);
  await setInput(composer, 'Recover the persisted receipt of this isolated send.');
  await run(`${send}.click()`);
  await waitFor('missing stream receipt is recovered by query', async () => {
    const response = statusLookups.at(-1)?.response;
    if (response?.claim?.state !== 'accepted' || response.requestId !== pins[1]?.payload.requestId) return false;
    const recoveredRow = query(`[data-thread-message-id="${response.claim.messageId}"]`);
    return run(`${composer}.value === '' && !${accepted} && Boolean(${recoveredRow})`);
  });
  assert.equal(pins.length, 2);
  assert.equal(sends.length, 2);
  assert.equal(pins[1].payload.target.spaceId, null);
  assert.equal(pins[1].payload.draftAttachments, undefined);
  assert.equal(statusLookups.at(-1).payload.requestId, pins[1].payload.requestId);

  if (process.env.COGSEED_VERIFY_REACT_TIMELINE_ONLY === '1') return;

  preparePluginSource();
  load('features/hub_account/tokens.ts').saveHubSession(uid, {
    session_id: 'fixture-hub-session',
    access_token: 'synthetic-hub-access',
    refresh_token: 'synthetic-hub-refresh',
    access_expires_at: new Date(Date.now() + 3600000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 7200000).toISOString(),
  });
  const packagesFeature = load('features/packages.ts');
  const installedDirectory = load('paths.ts').userPackageDir(uid, packageName);
  const registryRow = () => packagesFeature.readPackagesRegistry(uid).packages.find(row => row.name === packageName);
  const pluginRow = query(`[data-plugin-name="${packageName}"]`);
  const toggle = query('.plugin-actions .primary-button');
  const remove = query('.plugin-actions .text-button');
  const openRemove = async () => {
    await run(`${remove}.focus(); ${remove}.click()`);
    await waitFor('plugin removal confirmation', () => run(`Boolean(${query('[role="alertdialog"]')})`));
  };
  await openBotModule(run, 'connections');
  await waitFor('original agent directory is the default capabilities section', () =>
    run(`Boolean(${query(`[data-connection-agent-id="${first.assistantId}"]`)})`));
  packageListGate = Promise.withResolvers();
  await run(`${query('[data-bot-connections-tab="plugins"]')}.click()`);
  const openInstall = query('[data-plugin-install-open]');
  const installSource = query('[data-plugin-install-source]');
  const installName = query('[data-plugin-install-name]');
  await waitFor('install is disabled before the directory is loaded', () => run(`${openInstall}?.disabled === true`));
  await run(`${openInstall}.click()`);
  assert.equal(await run(`Boolean(${installSource})`), false);
  packageListGate.resolve();
  packageListGate = undefined;
  await waitFor('plugin directory ready and installation enabled', () =>
    run(`Boolean(${query('.plugin-grid')}) && ${openInstall}?.disabled === false`));
  await run(`${openInstall}.click()`);
  await waitFor('plugin installation form opens', () => run(`Boolean(${installSource})`));
  await run(`${query('[data-plugin-install-cancel]')}.click()`);
  await waitFor('cancel closes installation form', () => run(`!${installSource}`));
  assert.equal(packageInstalls.length, 0);
  await run(`${openInstall}.click()`);
  await waitFor('plugin installation form reopens', () => run(`Boolean(${installSource})`));
  await run(`${query('[data-plugin-install-pick]')}.click()`);
  await waitFor('directory picker retains selected path', () => run(`${installSource}.value === ${JSON.stringify(localPluginSource)}`));
  await setInput(installName, packageName);
  const installPreview = query('[data-plugin-install-preview]');
  await waitFor('installation preview preserves source and name', () => run(`${installPreview}.textContent.includes(${JSON.stringify(localPluginSource)})
    && ${installPreview}.textContent.includes(${JSON.stringify(packageName)})`));
  const confirmInstall = query('[data-plugin-install-confirm]');
  await run(`${confirmInstall}.click(); ${confirmInstall}.click()`);
  await waitFor('installation is confirmed from registry', async () => Boolean(registryRow()) && fs.existsSync(installedDirectory)
    && await run(`Boolean(${query('[data-plugin-install-success]')})`));
  assert.equal(packageInstalls.length, 1);
  await waitFor('plugin listing from installed registry', () => run(`Boolean(${pluginRow})`));
  await run(`${pluginRow}.click()`);
  await waitFor('plugin details from manifest', () => run(`${query('[data-plugin-detail]')}?.textContent.includes('1.2.3')`));
  await waitFor('plugin configuration projection', () => run(`Boolean(${query('[data-plugin-info]')})`));
  await run(`${query('.plugin-config-form summary')}.click()`);
  const keyInput = query('[data-plugin-config-key]');
  await setInput(query('[data-plugin-config-server]'), platformOrigin);
  await setInput(keyInput, fixtureApiKey);
  await run(`${query('[data-plugin-config-save]')}.click()`);
  await waitFor('write-only configuration round-trip', async () => {
    const config = load('features/plugin_ui.ts').readPluginRuntimeConfig(uid, packageName);
    return config.student_id === 'fixture-person' && config.api_key === fixtureApiKey
      && await run(`${keyInput}?.value === '' && ${query('[data-plugin-info]')}?.textContent.includes('fixture-person')`);
  });
  assert.equal(await run(`document.body.textContent.includes(${JSON.stringify(fixtureApiKey)})`), false);
  assert.equal(packageInvocations.length, 0);
  await run(`${query('[data-plugin-health]')}.click()`);
  await waitFor('original skill runner receipt', () => packageInvocations.length === 1);
  assert.equal(packageInvocations[0].ok, true, packageInvocations[0].error);
  assert.deepEqual(packageInvocations[0].result, { result: 'fixture-health-ready', command: 'health' });
  await waitFor('plugin health runs original skill', () => run(`Boolean(${query('[data-plugin-health-result="ok"]')})`));

  const startAuth = query('[data-plugin-auth-start]');
  const disconnectAuth = query('[data-plugin-auth-disconnect]');
  const authInfo = query('[data-plugin-info]');
  const unsavedCourse = query('[data-plugin-config-course]');
  await waitFor('legacy-key upgrade action', () => run(`${authInfo}?.dataset.pluginAuthMethod === 'legacy'
    && Boolean(${startAuth}) && !${disconnectAuth}`));
  await setInput(unsavedCourse, 'unsaved fixture course');
  await run(`${startAuth}.click(); ${startAuth}.click()`);
  await waitFor('pending authorization state', () => run(`${authInfo}?.dataset.pluginAuthState === 'B'`));
  assert.deepEqual(authActions, ['start']);
  const oauthStore = load('features/plugin_oauth_store.ts');
  const wroteOauth = oauthStore.writePluginOAuth(uid, packageName, {
    server_url: platformOrigin,
    tokens: {
      access_token: fixtureOauthToken,
      refresh_token: 'synthetic-oauth-refresh',
      access_expires_at: new Date(Date.now() + 3600000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 7200000).toISOString(),
      binding: { role: 'student', person_id: 'fixture-oauth-person' },
    },
  });
  assert.equal(wroteOauth.ok, true, wroteOauth.error);
  win.webContents.send('packages:auth-changed', { name: 'unrelated-package', result: 'success' });
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`${authInfo}.dataset.pluginAuthState`), 'B');
  win.webContents.send('packages:auth-changed', { name: packageName, result: 'success' });
  await waitFor('package push refreshes only matching OAuth status', () => run(`${authInfo}?.dataset.pluginAuthMethod === 'oauth'
    && ${authInfo}.dataset.pluginAuthState === 'C' && Boolean(${disconnectAuth})`));
  assert.equal(await run(`${unsavedCourse}.value`), 'unsaved fixture course');
  assert.equal(await run(`document.body.textContent.includes(${JSON.stringify(fixtureOauthToken)})`), false);
  await run(`${disconnectAuth}.click()`);
  const confirmDisconnect = query('[data-plugin-auth-disconnect-confirm]');
  await waitFor('OAuth disconnection confirmation', () => run(`Boolean(${confirmDisconnect})`));
  await run(`${confirmDisconnect}.click()`);
  await waitFor('disconnect clears OAuth and restores legacy mode', async () => !oauthStore.readPluginOAuth(uid, packageName).record.tokens
    && await run(`${authInfo}?.dataset.pluginAuthMethod === 'legacy' && !${disconnectAuth}`));
  assert.deepEqual(authActions, ['start', 'disconnect']);

  await run(`${toggle}.click()`);
  await waitFor('plugin disabled in registry and UI', async () => registryRow()?.enabled === false
    && await run(`Boolean(${query('[data-plugin-detail-state="disabled"]')})`));
  await waitFor('disabled plugin omits health action', () => run(`!${query('[data-plugin-health]')}`));
  await run(`${toggle}.click()`);
  await waitFor('plugin enabled in registry and UI', async () => registryRow()?.enabled === true
    && await run(`Boolean(${query('[data-plugin-detail-state="enabled"]')})`));
  await openRemove();
  const cancel = query('[data-plugin-remove-cancel]');
  await waitFor('plugin confirmation focuses cancel', () => run(`document.activeElement === ${cancel}`));
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor('cancel returns focus to remove control', () => run(`!${cancel} && document.activeElement === ${remove}`));
  assert.ok(registryRow());
  assert.deepEqual(packageActions, ['disable', 'enable']);
  await openRemove();
  await run(`${query('[data-plugin-remove-confirm]')}.click()`);
  await waitFor('plugin removed from registry and UI', async () => !registryRow() && !fs.existsSync(installedDirectory)
    && await run(`!${pluginRow} && !${cancel}`));
  assert.deepEqual(packageActions, ['disable', 'enable', 'remove']);
  // Do not carry the plugin's synthetic Hub session into the account switch.
  // A consent refresh for that session can expire it and reset the workbench.
  load('features/hub_account/tokens.ts').clearHubSession(uid);

  const connectionTab = id => query(`[data-bot-connections-tab="${id}"]`);
  const connectorRow = query(`[data-connector-id="${connectorId}"]`);
  const skillRow = query(`[data-skill-id="${fixtureSkill.id}"]`);
  // Composing text must never navigate. React owns the same button across
  // updates and keeps the tab stop on the actual selected destination.
  assert.equal(await run(`(() => {
    const button = ${connectionTab('plugins')};
    button.focus();
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, isComposing: true }));
    return document.activeElement === button && button.tabIndex === 0 &&
      button.getAttribute('aria-selected') === 'true' &&
      button.closest('[role="tablist"]').querySelectorAll('button[tabindex="0"]').length === 1;
  })()`), true);
  await run(`${connectionTab('plugins')}.focus();
    ${connectionTab('plugins')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
  assert.equal(await run(`document.activeElement === ${connectionTab('mcp')}`), true);
  await waitFor('stored connector is displayed', () => run(`Boolean(${connectorRow})`));
  const connectorText = await run(`${connectorRow}.textContent`);
  assert.ok(connectorText.includes(connectorName));
  assert.match(connectorText, /Disabled/);
  assert.match(connectorText, /Recorded connection status.*Connected/);
  assert.doesNotMatch(connectorText, /fixture-connector\.invalid|synthetic-token/);
  await run(`${connectionTab('mcp')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  assert.equal(await run(`document.activeElement === ${connectionTab('touchpoints')}`), true);
  await run(`${connectionTab('touchpoints')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
  assert.equal(await run(`document.activeElement === ${connectionTab('skills')}`), true);
  await waitFor('stored skill is displayed', () => run(`Boolean(${skillRow})`));
  const skillText = await run(`${skillRow}.textContent`);
  assert.ok(skillText.includes(fixtureSkill.name));
  assert.match(skillText, /Disabled/);
  assert.match(skillText, /Custom/);
  assert.deepEqual([...new Set(connectionLibraryCalls)].sort(), ['connectors.catalog', 'connectors.list', 'skills.list']);

  await openBotModule(run, 'run-center');
  assert.equal(await run(`Boolean(${query('[data-p3394-executions]')})`), false);
  const centerTask = id => query(`[data-run-center-task-id="${id}"]`);
  await waitFor('original task board', () => run(`Boolean(${centerTask(scopedTaskId)} && ${centerTask(globalTaskId)})`));
  assert.ok(runCenterReads.some(read => read.channel === 'cogseed.task.list'
    && read.result.tasks.some(task => task.taskId === scopedTaskId)));
  await waitFor('real Runtime status', () => run(`Boolean(${query('[data-run-center-runtime]')}?.textContent.trim())`));
  await taskStore.updateCogSeedTask(uid, globalTaskId, task => ({ ...task, status: 'running' }));
  const releaseDetails = holdResponse((channel, payload) => channel === 'cogseed.task.read' && payload.taskId === scopedTaskId);
  await run(`${centerTask(scopedTaskId)}.click()`);
  await waitFor('first Run Center detail read is in flight', () => runCenterReads.some(read =>
    read.channel === 'cogseed.task.read' && read.payload.taskId === scopedTaskId));
  await run(`${centerTask(globalTaskId)}.click()`);
  const detail = query('[data-run-center-detail]');
  await waitFor('second task detail renders without board column', () => run(`${detail}?.getAttribute('data-detail-task-id') === ${JSON.stringify(globalTaskId)}`));
  releaseDetails();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`${detail}?.getAttribute('data-detail-task-id') === ${JSON.stringify(scopedTaskId)}`), false);
  const abortTask = query('[data-run-center-task-action="abort"]');
  await waitFor('eligible native task exposes abort', () => run(`Boolean(${abortTask})`));
  await run(`window.confirm = () => false; ${abortTask}.click()`);
  assert.equal(runCenterActions.length, 0);
  await run(`window.confirm = () => true; ${abortTask}.click(); ${abortTask}.click()`);
  await waitFor('original cancellation reflected on its detail and leaves the overview', () => run(`Boolean(
    ${detail}?.querySelector('.rc-status-pill')?.textContent === ${JSON.stringify(en['run_center.status_cancelled'])}
      && !${abortTask} && !${centerTask(globalTaskId)}
  )`));
  assert.deepEqual(runCenterActions, [{ taskId: globalTaskId, action: 'abort' }]);
  assert.equal((await taskStore.readCogSeedTask(uid, globalTaskId)).status, 'cancelled');
  assert.equal((await taskStore.readCogSeedTask(uid, scopedTaskId)).status, 'completed');
  const runStore = load('features/group_chat/run_store.ts');
  const groupRuns = [];
  for (const runId of ['fixture-run-selected', 'fixture-run-newer']) {
    const cid = globalTaskSource.cid;
    const run = await runStore.createRun({
      uid, cid, runId, submittedText: runId, memberAgentIds: [], mentionAgentIds: [],
    });
    assert.ok(run);
    const { task } = await taskStore.createCogSeedTask(uid, {
      requestId: `req-${runId}`, task: runId, conversationId: cid, executionKind: 'group-chat', groupChatRunId: runId,
    });
    groupRuns.push({ run, task });
  }
  const [selectedGroup, newerGroup] = groupRuns;
  for (const entry of groupRuns) await taskStore.updateCogSeedTask(uid, entry.task.taskId, task => ({ ...task, status: 'running' }));
  await run(`${query('[data-run-center-refresh]')}.click()`);
  await waitFor('both Group Chat runs appear', () => run(`Boolean(${centerTask(selectedGroup.task.taskId)} && ${centerTask(newerGroup.task.taskId)})`));
  await run(`${centerTask(selectedGroup.task.taskId)}.click()`);
  await waitFor('eligible Group Chat run exposes abort', () => run(`Boolean(${abortTask})`));
  await run(`${abortTask}.click()`);
  await waitFor('original Group Chat run stopped', () => run(`Boolean(
    ${detail}?.querySelector('.rc-status-pill')?.textContent === ${JSON.stringify(en['run_center.status_cancelled'])}
      && !${abortTask} && !${centerTask(selectedGroup.task.taskId)}
  )`));
  assert.equal(runCenterActions.length, 2);
  assert.deepEqual(runCenterActions[1], { taskId: selectedGroup.task.taskId, action: 'abort' });
  assert.equal((await runStore.readRun(uid, selectedGroup.run.cid, selectedGroup.run.run_id)).status, 'stopped');
  assert.deepEqual(await runStore.readRun(uid, newerGroup.run.cid, newerGroup.run.run_id), newerGroup.run);
  for (const [source, label] of [[scoped, 'scoped'], [globalTaskSource, 'global']]) {
    const file = load('util/project-layout.ts').conversationMessageFile(uid, source.cid);
    fs.appendFileSync(file, JSON.stringify({ id: `fixture-protocol-${label}`, from: source.assistantId,
      process: [{ type: 'event', event: { stream: 'p3394', data: {
        phase: 'normalized', ok: true, detail: 'never-render-fixture-raw',
      } } }],
    }) + '\n');
  }
  const binding = await load('features/personal_bot_delegation.ts').bindDelegation(uid, {
    parentTaskId: globalTaskId, peerId: 'fixture-remote-peer', protocolTaskId: 'fixture-protocol-task',
    purpose: 'Isolated verification',
    association: { conversationId: globalTaskSource.cid, ownerAgentId: globalTaskSource.assistantId,
      protocolSessionId: 'fixture-protocol-session', protocolMessageId: 'fixture-protocol-request',
      protocolSenderId: 'cogseed' },
  });
  assert.ok(binding.ok);
  const protocolOutbox = load('features/p3394_bridge/outbound-outbox.ts');
  const transportEnvelope = {
    spec_version: 'p3394/1.0', message_id: 'fixture-protocol-request', session_id: 'fixture-protocol-session',
    task_id: 'fixture-protocol-task', kind: 'task', performative: 'request', role: 'requester',
    sender: { agent_id: 'cogseed' }, recipients: [{ agent_id: 'fixture-remote-peer' }],
    payload: { parts: [{ type: 'text', text: 'never-render-fixture-outbound' }] }, idempotency_key: 'fixture-protocol-idempotency',
  };
  protocolOutbox.outboxRecordSubmitted(transportEnvelope, 'fixture-remote-peer', undefined, undefined, {
    uid: 'other-account', cid: globalTaskSource.cid, actorId: globalTaskSource.assistantId, parentTaskId: globalTaskId,
  });
  protocolOutbox.outboxMarkCompleted(transportEnvelope.message_id);
  // The latest develop Run Center redesign removed the old queue-mode switch,
  // raw P3394 protocol inspector, maintenance tab and execution list; those
  // surfaces are covered by the redesigned console and the separate Run Center fixture.

  const contrastSpace = await load('features/spaces.ts').createSpace(uid, {
    name: '另一候选空间', description: '隔离空间详情', projectDir: localPluginSource,
  });
  assert.ok(contrastSpace.ok);
  const contrastSpaceId = contrastSpace.space.space_id;
  await load('features/spaces.ts').writeSpaceOrigin(uid, contrastSpaceId, {
    template_id: 'fixture-space-template', template_name: '隔离空间模板', version: '1.2.3',
    created_at: '2026-12-01T00:00:00.000Z', request_id: 'fixture-space-template-request',
  });
  const contrastMessage = await seedConversation(second.assistantId, 'fixture-space-contrast',
    'Second space content', contrastSpaceId, '另一空间会话');
  const contrastTaskId = await seedTask(contrastMessage);
  const spaceButton = id => query(`button[data-space-id="${id}"]`);
  const taskRow = id => query(`[data-space-task-id="${id}"]`);
  await openBotModule(run, 'workspace');
  await waitFor('two actual workspace spaces', () => run(`Boolean(${spaceButton(spaceId)} && ${spaceButton(contrastSpaceId)})`));
  await run(`${spaceButton(spaceId)}.click()`);
  await waitFor('first workspace task index', () => run(`Boolean(${taskRow(scopedTaskId)})`));
  const spaceDetail = query('[data-space-detail]');
  assert.ok((await run(`${spaceDetail}.textContent`)).includes(en['rendererNext.spaces.projectLocal']));
  const releaseSpace = holdResponse((channel, payload) => channel === 'spaces.get' && payload.spaceId === spaceId);
  await run(`${spaceButton(contrastSpaceId)}.click()`);
  await waitFor('second workspace task index', () => run(`Boolean(${taskRow(contrastTaskId)}) && !${taskRow(scopedTaskId)}`));
  const beforeSpaceReads = spaceReads.length;
  await run(`${spaceButton(spaceId)}.click()`);
  await waitFor('first workspace detail request held', () => spaceReads.slice(beforeSpaceReads).some(read =>
    read.channel === 'spaces.get' && read.spaceId === spaceId));
  await run(`${spaceButton(contrastSpaceId)}.click()`);
  await waitFor('latest workspace selection', () => run(`Boolean(${taskRow(contrastTaskId)})`));
  releaseSpace();
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`Boolean(${taskRow(scopedTaskId)})`), false);
  const spaceText = await run(`${spaceDetail}.textContent`);
  assert.match(spaceText, /隔离空间详情/);
  assert.match(spaceText, /隔离空间模板 · 1\.2\.3/);
  assert.ok(spaceText.includes(en['rendererNext.spaces.projectLinked']));
  assert.ok(!spaceText.includes(fs.realpathSync(localPluginSource)));
  win.setContentSize(760, 720);
  await waitFor('space detail replaces the list at narrow width', () =>
    run(`${spaceButton(contrastSpaceId)}.getClientRects().length === 0`));
  await run(`${query('[data-space-back]')}.click()`);
  await waitFor('return restores the selected space row focus', () =>
    run(`document.activeElement === ${spaceButton(contrastSpaceId)}`));
  win.setContentSize(980, 680);

  const approvals = load('features/action_approval.ts');
  const approvalsSeen = [];
  approvals._setActionApprovalBroadcastForTest((channel, payload) => {
    assert.equal(channel, 'action-approval:request');
    approvalsSeen.push(payload);
  });
  const startApproval = (target, extras) => approvals.requestActionApproval({
    userId: uid,
    runtimeSessionId: 'mruntime-fixture-approval', runtimeRequestId: 'req-fixture-approval',
    actor: '资料整理助手', action: 'write_file', target, scope: '仅限当前工作区中的单个文件',
    auditTarget: 'Isolated file', auditScope: 'One isolated file', risk: 'high',
    reasons: ['file_write'], fingerprint: 'a'.repeat(64),
    ...extras,
  });
  const deliverApproval = info => win.webContents.send('action-approval:request', info);
  const dialog = query('[data-action-approval-dialog]');
  const approvalDeny = query('[data-action-approval-deny]');
  const approvalConfirm = query('[data-action-approval-approve]');
  const approvalClose = query('[data-action-approval-close]');
  // The recall review block this test used to traverse was retired; the focused
  // workspace row is the current visible control that opens the approval queue.
  const approvalOrigin = spaceButton(contrastSpaceId);
  assert.ok(await run(`${approvalOrigin}.focus(); document.activeElement === ${approvalOrigin}`),
    'the visible control must have focus before the approval queue opens');
  const approveOutcome = startApproval('资料/运行摘要甲.md');
  await waitFor('first real pending approval', () => approvalsSeen.length === 1);
  const denyOutcome = startApproval('资料/运行摘要乙.md');
  await waitFor('second real pending approval', () => approvalsSeen.length === 2);
  deliverApproval(approvalsSeen[0]);
  deliverApproval(approvalsSeen[0]);
  deliverApproval(approvalsSeen[1]);
  await waitFor('original first request in the modal', () => run(`${dialog}?.textContent.includes('资料/运行摘要甲.md')`));
  assert.equal(await run(`document.activeElement === ${approvalDeny} && ${dialog}.matches(':modal')`), true);
  await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'en' } }))`);
  await waitFor('approval rerenders in English', () => run(`${approvalConfirm}?.textContent === ${JSON.stringify(en['action_approval.approve_once'])}`));
  assert.equal(approvalDecisions.length, 0);
  await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'zh' } }))`);
  await waitFor('approval returns to Chinese', () => run(`${approvalConfirm}?.textContent === ${JSON.stringify(zh['action_approval.approve_once'])}`));
  const evidenceDir = process.env.COGSEED_APPROVAL_EVIDENCE_DIR;
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    for (const [name, width, height] of [['approval-desktop', 1280, 800], ['approval-narrow', 760, 720]]) {
      win.setContentSize(width, height);
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.ok(await run(`${dialog}.getBoundingClientRect().right <= innerWidth
        && !document.querySelector('.rail-items, .primary-rail')
        && !document.querySelector('.assistant-sidebar .bot-workspace-list')
        && ${approvalDeny}.getBoundingClientRect().height === ${approvalConfirm}.getBoundingClientRect().height`));
      const page = await win.webContents.capturePage();
      assert.ok(!page.isEmpty());
      fs.writeFileSync(path.join(evidenceDir, `${name}.png`), page.toPNG());
    }
  }
  const releaseApproval = holdResponse((channel, payload) => channel === 'actionApproval.respond' && payload.request_id === approvalsSeen[0].request_id);
  await run(`${approvalConfirm}.click(); ${approvalConfirm}.click()`);
  await waitFor('single original approval dispatch', () => approvalDecisions.length > 0);
  assert.equal(approvalDecisions.length, 1);
  assert.deepEqual(await approveOutcome, { approved: true, requestId: approvalsSeen[0].request_id });
  releaseApproval();
  await waitFor('next request opens after approval', () => run(`${dialog}?.textContent.includes('资料/运行摘要乙.md')`));
  await run(`${approvalDeny}.click()`);
  assert.deepEqual(await denyOutcome, { approved: false, code: 'E_ACTION_APPROVAL_DENIED' });
  await waitFor('approvals dismiss with focus back on the initiating page', () => run(`!${dialog} && document.activeElement === ${approvalOrigin}`));
  assert.deepEqual(approvalDecisions, [
    { request_id: approvalsSeen[0].request_id, decision: 'approve' },
    { request_id: approvalsSeen[1].request_id, decision: 'deny' },
  ]);

  // Exercise the existing preload and real pending registry, without calling a service.
  const permissions = load('features/local_agents/bridge_permissions.ts');
  const servicePrompt = query('[data-bridge-permission]');
  const remember = query('[data-bridge-allow-always]');
  const requests = [];
  permissions._setBroadcastForTest((channel, info) => {
    assert.equal(channel, 'bridge:permission');
    requests.push(info);
    win.webContents.send(channel, info);
    win.webContents.send(channel, info);
  });
  const requestService = toolName => permissions.requestPermission({
    uid, cid: second.cid, agentId: second.assistantId, agentName: '文档助手',
    connectorId: 'fixture-docs', connectorName: '样例文档', toolName,
  });
  try {
    const allowOnce = requestService('inspect_title');
    const refuse = requestService('change_title');
    await waitFor('one connector dialog with deny focused', () => run(`
      document.querySelectorAll('[data-bridge-permission]').length === 1
      && ${servicePrompt}.textContent.includes('inspect_title')
      && ${servicePrompt}.textContent.includes('样例文档')
      && document.activeElement === ${approvalDeny}
      && ${remember}?.textContent === ${JSON.stringify(zh['bridge.permission.allow_always'])}
      && !${servicePrompt}.textContent.includes('本任务内允许')`));
    await run(`${approvalConfirm}.click()`);
    await waitFor('FIFO advances once despite duplicate delivery', () => run(`${servicePrompt}?.textContent.includes('change_title')`));
    assert.equal(await allowOnce, true);
    assert.equal(permissions.hasAlwaysAllow(uid, second.assistantId, 'fixture-docs'), false);
    await run(`${servicePrompt}.dispatchEvent(new Event('cancel', { cancelable:true }))`);
    await waitFor('closing the dialog denies instead of granting', () => run(`!${dialog}`));
    assert.equal(await refuse, false);
    const stale = requestService('stale_request');
    await waitFor('third service request', () => run(`${servicePrompt}?.textContent.includes('stale_request')`));
    permissions.cancelForCid(uid, second.cid);
    assert.equal(await stale, false);
    await run(`${remember}.click()`);
    await waitFor('canceled decision cannot be persisted', () => run(`Boolean(${approvalClose} && !${remember} && !${approvalConfirm})`));
    assert.equal(permissions.hasAlwaysAllow(uid, second.assistantId, 'fixture-docs'), false);
    await run(`${approvalClose}.click()`);
    const persistent = requestService('remember_access');
    await waitFor('service-scoped approval', () => run(`${servicePrompt}?.textContent.includes('remember_access')`));
    await run(`${remember}.click()`);
    await waitFor('connector approvals drained', () => run(`!${dialog}`));
    assert.equal(await persistent, true);
    assert.deepEqual(serviceDecisions, [
      { request_id: requests[0].request_id, allow: true, always: false },
      { request_id: requests[1].request_id, allow: false, always: false },
      { request_id: requests[2].request_id, allow: true, always: true },
      { request_id: requests[3].request_id, allow: true, always: true },
    ]);
    assert.equal(permissions.hasAlwaysAllow(uid, second.assistantId, 'fixture-docs'), true);
    assert.equal(permissions.hasAlwaysAllow(uid, first.assistantId, 'fixture-docs'), false);
    assert.equal(await requestService('next_call'), true);
    assert.equal(requests.length, 4);
  } finally {
    permissions.cancelForCid(uid, second.cid);
    permissions._setBroadcastForTest(null);
  }

  const launch = load('features/local_agents/launch_confirm.ts');
  const launchRequests = [];
  launch._setBroadcastForTest((channel, info) => {
    assert.equal(channel, 'local-agents:launch-confirm');
    launchRequests.push(info);
    win.webContents.send(channel, info);
  });
  const requestLaunch = (cid, name, cli) => launch.requestLaunchConfirm({
    uid, cid, agentId: second.assistantId, agentName: name, cli,
  });
  try {
    const firstPrompt = requestLaunch(second.cid, 'Claude Code', 'claude');
    const nextPrompt = requestLaunch(scoped.cid, 'Codex', 'codex');
    await waitFor('first CLI launch needs explicit approval', () => run(`
      ${dialog}?.matches('[data-cli-launch]') && document.activeElement === ${approvalDeny}`));
    await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'en' } }))`);
    await waitFor('localized CLI scope', () => run(`${approvalConfirm}?.textContent === ${JSON.stringify(en['cli_launch_confirm.allow'])}`));
    const expectedMessage = en['cli_launch_confirm.message'].replace('{agent}', 'Claude Code').replace('{cli}', 'claude');
    assert.deepEqual(await run(`[${dialog}.querySelector('h2').textContent, ${dialog}.querySelector('p').textContent,
      ${approvalDeny}.textContent, ${dialog}.querySelectorAll('button').length, Boolean(${remember})]`),
      [en['cli_launch_confirm.title'], expectedMessage, en['cli_launch_confirm.deny'], 2, false]);
    await run(`${approvalConfirm}.click()`);
    await waitFor('second CLI launch follows in the same modal', () => run(`${dialog}?.textContent.includes('Codex')`));
    assert.equal(await firstPrompt, true);
    await run(`${approvalDeny}.click()`);
    await waitFor('denied CLI prompt closes', () => run(`!${dialog}`));
    assert.equal(await nextPrompt, false);
    assert.equal(launch.hasSessionAllow(uid, second.cid, second.assistantId, 'claude'), true);
    assert.equal(launch.hasSessionAllow(uid, scoped.cid, second.assistantId, 'claude'), false);
    assert.equal(launch.hasSessionAllow(uid, scoped.cid, second.assistantId, 'codex'), false);
    assert.equal(await requestLaunch(second.cid, 'Claude Code', 'claude'), true);
    assert.equal(launchRequests.length, 2);
    assert.deepEqual(cliDecisions, [
      { request_id: launchRequests[0].request_id, allow: true, always: false },
      { request_id: launchRequests[1].request_id, allow: false, always: false },
    ]);
    await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: 'zh' } }))`);
  } finally {
    launch.cancelForCid(uid, second.cid);
    launch.cancelForCid(uid, scoped.cid);
    launch._setBroadcastForTest(null);
  }

  const expireOutcome = startApproval('资料/已过期.md', { expiresAt: Date.now() + 1000 });
  await waitFor('third real pending approval', () => approvalsSeen.length === 3);
  deliverApproval(approvalsSeen[2]);
  await waitFor('third approval shows before expiry', () => run(`Boolean(${approvalConfirm})`));
  await waitFor('expired approval offers only Close', () => run(`Boolean(${approvalClose} && !${approvalConfirm} && !${approvalDeny})`));
  assert.deepEqual(await expireOutcome, { approved: false, code: 'E_ACTION_APPROVAL_EXPIRED' });
  assert.equal(approvalDecisions.length, 2);
  await run(`${approvalClose}.click()`);

  await openBotModule(run, 'task');
  await run(`${query(button(second.assistantId))}.click()`);
  const addWorkspace = query('[data-composer-target-space] option[value=":add-space"]');
  const detailToggle = query('[data-thread-panel-toggle="tasks"]');
  await run(`if (${detailToggle}.getAttribute('aria-expanded') !== 'true') ${detailToggle}.click()`);
  await waitFor('workspace controls visible for the selected assistant', () => run(`Boolean(
    ${addWorkspace} && ${query(button(second.assistantId))}?.getAttribute('aria-current') === 'page'
    && ${targetSpace}?.getClientRects().length && !${targetSpace}.disabled)`));
  await select(':add-space');
  await waitFor('workspace creation dialog', () => run(`Boolean(${query('[data-bot-workspace-name]')})`));
  await setInput(query('[data-bot-workspace-name]'), '产品工作室');
  await setInput(query('[data-workspace-outcome]'), '核对本周项目进度');
  await run(`${query('[data-workspace-advanced] > summary')}.click()`);
  await setInput(query('[data-workspace-instructions]'), '按任务号整理核验结果');
  await run(`(() => {
    const field = document.querySelector('[data-workspace-type]');
    field.value = 'recurring_routine';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await run(`${query('[data-bot-workspace-confirm]')}.click()`);
  const spacesFeature = load('features/spaces.ts');
  let collaborationSpace;
  await waitFor('new space is written and the composer enters it', async () => {
    collaborationSpace = (await spacesFeature.listSpaces(uid)).find(item => item.name === '产品工作室');
    return collaborationSpace && await run(`${targetSpace}?.value === ${JSON.stringify(collaborationSpace.space_id)}
      && ${query(button(second.assistantId))}?.getAttribute('aria-current') === 'page'`);
  });
  const collaborationSpaceId = collaborationSpace.space_id;
  await run(`if (${detailToggle}.getAttribute('aria-expanded') === 'true') ${detailToggle}.click()`);
  await seedConversation(second.assistantId, 'fixture-before-mention', '同空间已有消息', collaborationSpaceId, '协作范围');
  assert.ok(collaborationSpace.extra_agents.includes(second.assistantId));
  assert.equal(collaborationSpace.space_type, 'recurring_routine');
  assert.equal(collaborationSpace.instructions, '按任务号整理核验结果');
  assert.equal(collaborationSpace.sustained_outcome, '核对本周项目进度');
  const model = query('[data-bot-model-picker] select');
  await waitFor('configured model is available in the new scope', () => run(`Boolean(${model}?.options.length > 1)`));
  await run(`${model}.selectedIndex = 1; ${model}.dispatchEvent(new Event('change', { bubbles: true }));`);
  await run(`${query(button(first.assistantId))}.click()`);
  await waitFor('another assistant starts with its own model choice', () => run(`${model}?.value === '' && ${model}.options.length > 1`));
  await run(`${query(button(second.assistantId))}.click()`);
  await waitFor('directory return does not send to the last project', () => run(`${targetSpace}?.value === 'all'`));
  await chooseBotSpace(run, waitFor, collaborationSpaceId);
  await waitFor('returning to the project restores its model', () =>
    run(`Boolean(${model}?.value.includes('fixture-model') && ${targetSpace}?.value === ${JSON.stringify(collaborationSpaceId)})`));
  await run(`${model}.value = ''; ${model}.dispatchEvent(new Event('change', { bubbles: true }));`);
  const openTeam = query('[data-bot-team-open]');
  const recipient = query('[data-composer-recipient]');
  const popover = query('[data-composer-recipient-menu]');
  const showTeam = async () => {
    await waitFor('workspace member management ready', () => run(`Boolean(${recipient} && !${recipient}.disabled)`));
    await run(`${recipient}.click()`);
    await waitFor('member menu is open', () => run(`${popover}.matches(':popover-open')`));
    await run(`${openTeam}.click()`);
  };
  await showTeam();
  const teamAgent = query('[data-bot-team-agent]');
  await waitFor('unlinked assistant can be invited into the selected workspace', () =>
    run(`Array.from(${teamAgent}?.options ?? []).some(option => option.value === ${JSON.stringify(first.assistantId)})`));
  await run(`${teamAgent}.value = ${JSON.stringify(first.assistantId)}; ${teamAgent}.dispatchEvent(new Event('change', { bubbles: true }));`);
  await run(`${query('[data-bot-team-confirm]')}.click()`);
  await waitFor('workspace member is written and read back', async () =>
    (await spacesFeature.getSpace(uid, collaborationSpaceId))?.extra_agents.includes(first.assistantId)
    && await run(`Boolean(${query(`[data-bot-team-member="${first.assistantId}"]`)})`));

  const teamMode = query('[data-bot-team-mode]');
  const chooseTeamMode = value => run(`${teamMode}.value = ${JSON.stringify(value)}; ${teamMode}.dispatchEvent(new Event('change', { bubbles: true }));`);
  await waitFor('the member form is ready for another addition', () => run(`${teamMode}?.disabled === false`));
  await chooseTeamMode('new');
  await setInput(query('[data-bot-team-name]'), '新增专用协作助手');
  await run(`${query('[data-bot-team-confirm]')}.click()`);
  const agentFeature = load('features/agents.ts');
  let newMember;
  await waitFor('a new native assistant joins the workspace and appears in the sidebar', async () => {
    newMember = (await agentFeature.listAgentAvailabilitySpecsForUser(uid)).find(row => row.agent.name === '新增专用协作助手')?.agent;
    return newMember && (await spacesFeature.getSpace(uid, collaborationSpaceId))?.extra_agents.includes(newMember.agent_id)
      && await run(`Boolean(${query(button(newMember.agent_id))}) && ${teamMode}?.disabled === false`);
  });

  const gatewayId = 'fixture-workbench-gateway';
  const gatewayDir = load('paths.ts').agentDir(uid, gatewayId);
  fs.mkdirSync(gatewayDir, { recursive: true });
  fs.writeFileSync(path.join(gatewayDir, 'agent.json'), JSON.stringify({
    agent_id: gatewayId, name: 'Fixture Workbench Gateway', description: 'Registered gateway fixture',
    runtime: { kind: 'p3394-gateway', cli: 'codex' },
  }));
  await run(`document.querySelector('[data-contacts-dialog]')?.dispatchEvent(new Event('cancel', {cancelable: true}));`);
  await waitFor('workspace invite dialog closes', () => run(`!${teamMode}`));
  await showTeam();
  await waitFor('workspace invite dialog reopens', () => run(`Boolean(${teamMode})`));
  await chooseTeamMode('external');
  await waitFor('registered external agent can be associated with the space', () =>
    run(`Array.from(${teamAgent}?.options ?? []).some(option => option.value === ${JSON.stringify(gatewayId)})`));
  await run(`${teamAgent}.value = ${JSON.stringify(gatewayId)}; ${teamAgent}.dispatchEvent(new Event('change', { bubbles: true }));`);
  await run(`${query('[data-bot-team-confirm]')}.click()`);
  await waitFor('external agent membership is saved and shown', async () =>
    (await spacesFeature.getSpace(uid, collaborationSpaceId))?.extra_agents.includes(gatewayId)
    && await run(`Boolean(${query(`[data-bot-team-member="${gatewayId}"]`)}) && ${teamMode}?.disabled === false`));
  await run(`document.querySelector('[data-contacts-dialog]')?.dispatchEvent(new Event('cancel', {cancelable: true}));`);
  await waitFor('the member dialog closed before typing into the composer', () => run(`!${teamMode}`));
  const nativeOption = query(`[data-composer-recipient-option="${first.assistantId}"]`);
  const externalOption = query(`[data-composer-recipient-option="${gatewayId}"]`);
  const workbenchEvidenceDir = process.env.COGSEED_WORKBENCH_PREVIEW_DIR;
  if (workbenchEvidenceDir) fs.mkdirSync(workbenchEvidenceDir, { recursive: true });
  const beforeSelection = sends.length;
  await run(`${recipient}.click()`);
  await waitFor('invited assistants are projected into the workspace composer', () =>
    run(`Boolean(${nativeOption} && !${nativeOption}.disabled && ${externalOption}?.disabled)`));
  await run(`${externalOption}.click()`);
  assert.equal(sends.length, beforeSelection, 'disabled gateway cannot submit');
  assert.equal(await run(`${composer}.value.includes('@')`), false, 'unavailable member is not inserted');
  await run(`${query('[data-composer-members-done]')}.click()`);
  await run(`${composer}.focus()`);
  await setInput(composer, '@候选助手甲');
  await waitFor('typing @ opens the filtered recipient menu', () =>
    run(`${popover}.matches(':popover-open') && Boolean(${nativeOption}) && !${externalOption}`));
  assert.equal(await run(`(() => {
    const menu = ${popover}.getBoundingClientRect();
    const chip = ${recipient}.getBoundingClientRect();
    return menu.width === 250 && menu.left >= 0 && menu.right <= innerWidth && Math.abs(menu.bottom - chip.top + 8) < 2;
  })()`), true, 'The original picker anchors just above the recipient button');
  if (workbenchEvidenceDir) {
    await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    const mentionPage = await win.webContents.capturePage();
    fs.writeFileSync(path.join(workbenchEvidenceDir, 'cogseed-workbench-mention.png'), mentionPage.toPNG());
  }
  await run(`${composer}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor('Enter chooses a collaborator instead of sending', () =>
    run(`${recipient}.textContent.includes('+1') && ${composer}.value === '@候选助手甲 ' && ${popover}.matches(':popover-open')`));
  assert.equal(sends.length, beforeSelection, 'selecting a mention must not submit');
  await run(`${query('[data-composer-members-done]')}.click()`);
  const existingBody = query('[data-thread-message-id="fixture-before-mention"] .message-body');
  await waitFor('selected message belongs to the new space', () => run(`Boolean(${existingBody})`));
  await selectMessageText(existingBody);
  await setInput(scratch, '校验绑定');
  await run(`${scratchButton('append')}.click()`);
  await waitFor('append preserves the exact mention binding', () =>
    run(`${recipient}.textContent.includes('+1') && ${composer}.value === '@候选助手甲 \\n校验绑定'`));
  assert.equal(sends.length, beforeSelection);
  await setInput(composer, '@候选助手甲 验证指定协作助手和空间在发送时保持绑定。');
  const sendsBeforeInvite = sends.length;
  await run(`${send}.click()`);
  await waitFor('the real send path accepted the scoped collaboration request', () => sends.length === sendsBeforeInvite + 1);
  assert.equal(sends.at(-1).receipt.accepted, true);
  assert.deepEqual(sends.at(-1).payload.mention_agent_ids, [first.assistantId]);
  assert.deepEqual(pins.at(-1).payload.mentionAgentIds, [first.assistantId]);
  assert.equal(pins.at(-1).payload.target.assistantId, second.assistantId);
  assert.equal(pins.at(-1).payload.target.spaceId, collaborationSpaceId);
  await run(`${query(button(first.assistantId))}.click()`);
  await waitFor('the invited assistant sees its linked workspace but not the other workspace', () =>
    run(`Boolean(${targetSpace}?.querySelector('option[value="${collaborationSpaceId}"]')) && !${targetSpace}.querySelector('option[value="${spaceId}"]')`));
  await run(`${query(button(second.assistantId))}.click()`);
  await waitFor('switching back does not silently target a project', () => run(`${targetSpace}?.value === 'all'
    && ${targetSpace}.getAttribute('aria-description') === '本次发送到「默认空间」'`));
  await chooseBotSpace(run, waitFor, collaborationSpaceId);
  await waitFor('timeline uses the workspace name from the verified directory', () =>
    run(`${query(`[data-space-id="${collaborationSpaceId}"] .message-origin`)}?.textContent === '产品工作室'`));

  if (workbenchEvidenceDir) {
    win.setContentSize(1360, 810);
    await waitFor('wide workbench and scoped member button', () => run(`innerWidth === 1360 && Boolean(${query('[data-thread-team-open]')})`));
    const details = query('[data-thread-panel-toggle="tasks"]');
    await run(`if (${details}.getAttribute('aria-expanded') !== 'true') ${details}.click()`);
    const rulesTab = query('[data-bot-detail-tab="rules"]');
    await waitFor('assistant detail tabs visible', () => run(`Boolean(${rulesTab}?.getClientRects().length)`));
    await run(`${rulesTab}.click()`);
    await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    const workbenchPage = await win.webContents.capturePage();
    fs.writeFileSync(path.join(workbenchEvidenceDir, 'cogseed-workbench-desktop.png'), workbenchPage.toPNG());
    await showTeam();
    await waitFor('workspace membership preview', () => run(`Boolean(${query(`[data-bot-team-member="${gatewayId}"]`)})`));
    await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    const teamPage = await win.webContents.capturePage();
    fs.writeFileSync(path.join(workbenchEvidenceDir, 'cogseed-workbench-members.png'), teamPage.toPNG());
    await run(`document.querySelector('[data-contacts-dialog]')?.dispatchEvent(new Event('cancel', {cancelable: true}));`);
    win.setContentSize(980, 680);
  }

  const staleOutcome = startApproval('资料/旧账户.md');
  await waitFor('fourth real pending approval', () => approvalsSeen.length === 4);
  deliverApproval(approvalsSeen[3]);
  await waitFor('old account approval is shown', () => run(`Boolean(${approvalConfirm})`));
  const users = load('features/users.ts');
  users.activateUser('react-desktop-second-account');
  win.webContents.send('hub-account:state-changed', { reason: 'signed_out' });
  await waitFor('account reset removes old approval', () => run(`!${dialog}`));
  assert.deepEqual(await approvals.respondActionApproval('react-desktop-second-account', approvalsSeen[3].request_id, 'approve'), { handled: false });
  users.activateUser(uid);
  assert.deepEqual(await approvals.respondActionApproval(uid, approvalsSeen[3].request_id, 'approve'), { handled: false });
  assert.deepEqual(await staleOutcome, { approved: false, code: 'E_ACTION_APPROVAL_CANCELLED' });
  assert.equal(approvalDecisions.length, 2);

  const auditFile = load('paths.ts').actionApprovalAuditFile(uid);
  const records = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.event), [
    'requested', 'requested', 'approved', 'denied', 'requested', 'expired', 'requested', 'cancelled',
  ]);

  // The old shell may have an assistant with the same ID. Wait for the keyed
  // workbench to remount before attempting to select it in the new account.
  await run(`${query('#bot-account-menu-trigger')}?.setAttribute('data-before-login', '')`);
  win.webContents.send('hub-account:login-result', { result: 'success' });
  await waitFor('assistant workbench restored', () => run(`Boolean(!document.querySelector('[data-before-login]') && ${query(button(second.assistantId))})`));
  await run(`${query(button(second.assistantId))}.click()`);
  await waitFor('space access reloaded after account switch', () =>
    run(`Boolean(${filter}?.querySelector(${JSON.stringify(`option[value="${spaceId}"]`)}))`));
  await select(spaceId);
  await waitFor('space ready before opening its details', () =>
    run(`${targetSpace}?.value === ${JSON.stringify(spaceId)} && Boolean(${scopedRow})`));
  const inspector = query('[data-thread-panel-toggle="tasks"]');
  await run(`if (${inspector}.getAttribute('aria-expanded') !== 'true') ${inspector}.click()`);
  const detailTab = value => query(`[data-bot-detail-tab="${value}"]`);
  await waitFor('details are mounted', () => run(`Boolean(${detailTab('history')}?.getClientRects().length)`));

  await run(`${detailTab('history')}.click()`);
  const historyLink = query(`[data-bot-detail-history-open="${scoped.cid}"]`);
  await waitFor('scoped history link rendered', () => run(`Boolean(${historyLink})`));
  function inspectorFailure(error) {
    return run(`({
      sameAssistant: Boolean(${query(button(second.assistantId))}?.matches('.is-selected')),
      inHistory: Boolean(document.querySelector('[data-thread-history-source]')),
      rows: document.querySelectorAll('.thread-history [data-conversation-id]').length,
      sourceMatches: Array.from(document.querySelectorAll('.thread-history [data-conversation-id]')).every(m=>m.dataset.conversationId===${JSON.stringify(scoped.cid)}),
      composer: ${composer}?.getClientRects().length,
      selectedPanel: document.querySelector('[data-bot-detail-tab][aria-selected=true]')?.dataset.botDetailTab,
      inspector: ${inspector}?.getAttribute('aria-expanded'),
      ruleCount: document.querySelectorAll('[data-bot-detail-revoke-rule]').length
    })`).then(state => { throw new Error(error.message + JSON.stringify(state)); });
  }
  await run(`${historyLink}.click()`);
  await waitFor('only selected history is visible and composer hides', () => run(`(() => {
    const messages = [...document.querySelectorAll('.thread-history [data-conversation-id]')];
    return ${query(`[data-thread-history-source="${scoped.cid}"]`)} && messages.length > 0
      && messages.every(row => row.dataset.conversationId === ${JSON.stringify(scoped.cid)})
      && ${composer}.getClientRects().length === 0;
  })()`)).catch(inspectorFailure);
  await run(`${query('[data-thread-history-close]')}.click()`);
  await waitFor('history closes back into the same workspace', () => run(`${targetSpace}?.value === ${JSON.stringify(spaceId)}`));

  const ruleId = 'fixture-inspector-rule';
  const ruleFile = load('paths.ts').userPersonalBotRulesFile(uid, second.assistantId);
  await load('storage.ts').writeJson(ruleFile, { version: 1, agentId: second.assistantId, rules: [{
    ruleId, assetId: 'fixture-legacy-asset', assetVersion: 'v1', purpose: 'Fixture control rule', confirmedAt: new Date().toISOString(),
  }] });
  await waitFor('history returned focus to the restored inspector', () => run(
    `Boolean(${detailTab('rules')}?.getClientRects().length && ${historyLink}?.getClientRects().length)`));
  await run(`${detailTab('rules')}.click()`);
  const revoke = query(`[data-bot-detail-revoke-rule="${ruleId}"]`);
  await waitFor('stored rule has a revoke action', () => run(`Boolean(${revoke})`)).catch(inspectorFailure);
  await run(`${revoke}.click()`);
  await waitFor('rule revoke requires confirmation', () => run(`Boolean(${query('dialog[open] [data-settings-confirm-cancel]')})`));
  await run(`${query('dialog[open] [data-settings-confirm-submit]')}.click()`);
  await waitFor('revoked rule is read back and the action disappears', async () => !await run(`Boolean(${revoke})`)
    && (await load('features/personal_bot_rules.ts').listPersonalBotRules(uid, second.assistantId))[0]?.revokedAt);

  const resultDirectory = await load('features/group_chat/conv_workspace.ts').getConversationWorkspacePath(uid, scoped.cid);
  const reportPath = path.join(resultDirectory, 'inspector-fixture.md');
  const reportBody = 'The inspector previews the original report.';
  fs.mkdirSync(resultDirectory, { recursive: true });
  fs.writeFileSync(reportPath, reportBody);
  const originalMessages = load('util/project-layout.ts').conversationLayout(uid, scoped.cid).messageFile;
  fs.appendFileSync(originalMessages, JSON.stringify({ id: 'fixture-inspector-output', ts: new Date().toISOString(),
    from: second.assistantId, to: ['user'], text: 'Fixture report', produced: [reportPath] }) + '\n');
  await run(`${detailTab('artifacts')}.click()`);
  const artifactAction = action => query(`[data-bot-artifact-action="${action}"]`);
  await waitFor('original scoped output is listed', () => run(`${query('[data-bot-artifacts]')}?.textContent.includes('inspector-fixture.md')`));
  await run(`${artifactAction('preview')}.click()`);
  await waitFor('artifact preview reads original report', () => run(`${query('[data-bot-artifact-preview] pre')}?.textContent === ${JSON.stringify(reportBody)}`));
  await run(`${query('[data-bot-artifact-close]')}.click()`);
  const originalOpenPath = shell.openPath;
  const originalSaveDialog = nativeDialog.showSaveDialog;
  const openedOutputs = [];
  const exportedReport = path.join(temporary, 'exported-inspector-report.md');
  try {
    shell.openPath = async absolute => { openedOutputs.push(absolute); return ''; };
    const saveFixture = async () => ({ canceled: false, filePath: exportedReport });
    nativeDialog.showSaveDialog = saveFixture;
    await run(`${artifactAction('open')}.click()`);
    await waitFor('open action forwards the exact scoped report', () => openedOutputs.includes(reportPath) && artifactActions.includes('open'));
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await waitFor('artifact can download after native open', () => run(`${artifactAction('download')}.disabled === false`));
    await run(`${artifactAction('download')}.click()`);
    await waitFor('artifact download exports the original bytes', async () => {
      const error = await run(`${query('[data-bot-artifacts] [role="alert"]')}?.textContent`);
      assert.ok(!error, error);
      return fs.existsSync(exportedReport) && fs.readFileSync(exportedReport, 'utf8') === reportBody;
    });
  } finally {
    shell.openPath = originalOpenPath;
    nativeDialog.showSaveDialog = originalSaveDialog;
  }

  // A foreground one-way return has no worker to own the visible output.
  // Exercise the real Main projection and the production artifact inspector.
  const peerDelegation = load('features/personal_bot_delegation.ts');
  const peerBinding = await peerDelegation.bindDelegation(uid, {
    parentTaskId: scopedTaskId, peerId: 'codex', protocolTaskId: 'fixture-audit-task',
    association: { conversationId: scoped.cid, ownerAgentId: scoped.assistantId,
      protocolSessionId: 'fixture-audit-session', protocolMessageId: 'fixture-audit-request',
      protocolSenderId: 'cogseed' },
  });
  assert.ok(peerBinding.ok);
  const peerReport = Buffer.from('Invoice check 568.00');
  assert.ok(await peerDelegation.consumePersonalBotDelegationEnvelope(uid, {
    spec_version: 'p3394/1.0', message_id: 'fixture-audit-result', session_id: 'fixture-audit-session',
    task_id: 'fixture-audit-task', kind: 'message', performative: 'inform', reply_to: 'fixture-audit-request',
    sender: { agent_id: 'codex' }, recipients: [{ agent_id: 'cogseed' }], idempotency_key: 'fixture-audit-result',
    payload: { parts: [{ type: 'text', text: 'Verified original invoices' }, {
      type: 'resource', name: 'peer-audit.md', uri: 'data:text/markdown;base64,' + peerReport.toString('base64'),
      digest: require('node:crypto').createHash('sha256').update(peerReport).digest('hex'),
    }] },
  }));

  const imagePath = path.join(resultDirectory, 'scoped image #1.png');
  fs.writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  await load('features/chat_attachments.ts').warmConversationSpace(uid, scoped.cid);
  const web = load('features/chat_artifacts.ts').createArtifact(uid, scoped.cid, second.assistantId, {
    title: 'Inspector miniature', files: [{ path: 'index.html', content: '<p>Verified interactive document</p>' }],
  });
  assert.ok(web.ok);
  assert.ok(load('features/chat_artifacts.ts').resolveArtifactFilePath(uid, scoped.cid, web.artifactId, 'index.html').ok);
  fs.appendFileSync(originalMessages, JSON.stringify({ id: 'inspector-media', ts: new Date().toISOString(),
    from: second.assistantId, to: ['user'], text: 'Media', produced: [imagePath],
    artifacts: [{ id: web.artifactId, title: web.title, agent_id: second.assistantId }] }) + '\n');
  await run(`window.previewViolations = []; document.addEventListener('securitypolicyviolation',
    e => window.previewViolations.push(e.effectiveDirective)); ${detailTab('tasks')}.click()`);
  await waitFor('previous artifact panel closed', () => run(`!${query('[data-bot-artifacts]')}`));
  await run(`${detailTab('artifacts')}.click()`);
  const previewNamed = async name => {
    const item = `Array.from(document.querySelectorAll('[data-bot-artifact-id]')).find(li => li.textContent.includes(${JSON.stringify(name)}))`;
    await waitFor('visible ' + name, () => run(`Boolean(${item})`));
    await run(`${item}.querySelector('[data-bot-artifact-action="preview"]').click()`);
    await waitFor('render preview ' + name, () => run(`Boolean(${query('[data-bot-artifact-preview]')})`));
  };
  await previewNamed('peer-audit.md');
  await waitFor('peer report uses the retained original bytes', () => run(
    `${query('[data-bot-artifact-preview] pre')}?.textContent === ${JSON.stringify(peerReport.toString())}`));
  assert.equal(await run(`${query('[data-artifact-executor="Codex"]')}?.closest('[data-bot-artifact-id]')?.textContent.includes('peer-audit.md')`), true);
  await run(`${query('[data-bot-artifact-close]')}.click()`);
  await previewNamed(path.basename(imagePath));
  await waitFor('image loaded or blocked', () => run(`window.previewViolations.length ||
    ${query('[data-bot-artifact-preview] img')}?.naturalWidth || Boolean(${query('[data-bot-artifact-preview] [role=alert]')})`));
  assert.deepEqual(await run('window.previewViolations'), []);
  assert.equal(resolvedImage, imagePath, JSON.stringify(failures));
  assert.equal(await run(`${query('[data-bot-artifact-preview] img')}?.naturalWidth`), 1, JSON.stringify(failures));
  await run(`${query('[data-bot-artifact-close]')}.click()`);
  await previewNamed(web.title);
  await waitFor('web frame loaded or blocked', async () => await run('window.previewViolations.length')
    || win.webContents.mainFrame.frames.some(f => f.url.startsWith('chat-app://cid/')));
  assert.deepEqual(await run('window.previewViolations'), []);
  const frame = win.webContents.mainFrame.frames.find(f => f.url.startsWith('chat-app://cid/'));
  assert.equal(frame.url, `chat-app://cid/${scoped.cid}/${web.artifactId}/index.html`);
  assert.equal(await frame.executeJavaScript('typeof window.cogseed'), 'undefined');
  assert.equal(await frame.executeJavaScript('document.body.textContent.trim()'), 'Verified interactive document');
  assert.equal(await run(`${query('[data-bot-artifact-preview] iframe')}.sandbox.value`), 'allow-scripts');
  await run(`${query('[data-bot-artifact-close]')}.click()`);

  await run(`${detailTab('tasks')}.click()`);
  const scopedRun = query(`[data-thread-task-id="${scopedTaskId}"] .task-details > summary`);
  await waitFor('scoped work task card', () => run(`Boolean(${scopedRun})`));
  await run(`${scopedRun}.click()`);
  await run(`${query(`[data-thread-open-run="${scopedTaskId}"]`)}.click()`);
  await waitFor('the same task opens in Run Center', () => run(`${query('[data-run-center-detail]')}?.getAttribute('data-detail-task-id') === ${JSON.stringify(scopedTaskId)}`));

  const routine = await load('features/auto_tasks.ts').createTask(uid, {
    enabled: false, title: 'Inspector fixture routine', content: 'Inspect the old ledger.',
    schedule: { type: 'daily', hour: 9, minute: 0 },
    recipient: { kind: 'agent', id: second.assistantId, name: '候选助手乙' },
    personal_bot: { agentId: second.assistantId, timezone: 'Asia/Shanghai', missed_run_policy: 'run_once' },
  });
  assert.ok(routine.ok, routine.error);
  await openBotModule(run, 'task');
  await run(`${detailTab('routines')}.click()`);
  const routineLink = query(`[data-auto-task-id="${routine.task.id}"]`);
  await waitFor('stored routine is listed inside assistant details', () => run(`Boolean(${routineLink}?.closest('#assistant-thread-panel'))`));
  await run(`${routineLink}.click()`);
  await waitFor('automation opens that exact routine without changing modules', () => run(`${query('#assistant-thread-panel [data-auto-detail-title]')}?.textContent === 'Inspector fixture routine'
    && ${query('main[data-bot-module="task"]')}`));
  await run(`${query('[data-auto-back]')}.click()`);
  await waitFor('return restores the routine row', () => run(`document.activeElement === ${routineLink}`));
}).then(() => finish(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  finish(1);
});

function finish(code) {
  delayedRead?.release();
  if (secondWindow && !secondWindow.isDestroyed()) secondWindow.destroy();
  if (win && !win.isDestroyed()) win.destroy();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}

// Crash once after committing the shared space, then during recovery just
// before the roster commit. All three processes use the same account files.
async function verifyGroupCreationRestart() {
  const groups = load('features/group_chat/create-group.ts');
  const chats = load('features/chats.ts');
  const { conversationMessageFile } = load('util/project-layout.ts');
  const seedFile = path.join(process.env.COGSEED_RESTART_DIR, 'ids.json');
  if (restartPhase === 'space') {
    const original = await seed('原助手', 'private-message', '私聊原文');
    const other = await seed('参与者', 'other-message', '其他内容');
    fs.writeFileSync(seedFile, JSON.stringify({
      requestId: 'convert-once', title: '显式转群', sourceCid: original.cid,
      memberAgentIds: [original.assistantId, other.assistantId],
    }));
  }
  const request = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  if (restartPhase !== 'replay') {
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (restartPhase === 'roster' && path.basename(to) === 'members.json'
        && path.basename(path.dirname(to)).startsWith('group-')) return interruptTransport();
      await rename(from, to);
      if (restartPhase === 'space' && /^sp_group_.*\.json$/.test(path.basename(to))) return interruptTransport();
    };
    if (restartPhase === 'space') await groups.createGroup(uid, request);
    else await groups.recoverPendingGroups(uid);
    assert.fail('creation did not reach ' + restartPhase);
  }
  // Test mode disables background work. Run the same activation callback
  // explicitly and prove the roster exists before any manual resubmission.
  await groups.recoverPendingGroups(uid);
  const activeGroups = async () => (await chats.listActiveConversationIds(uid)).filter(id => id.startsWith('group-'));
  const ids = await activeGroups();
  assert.equal(ids.length, 1);
  const [cid] = ids;
  const members = async () => (await load('features/group_chat/state.ts').readMembers(uid, cid))
    .actors.filter(actor => actor.kind === 'agent').map(actor => actor.id).sort();
  assert.deepEqual(await members(), request.memberAgentIds.slice().sort());
  const results = await Promise.all([groups.createGroup(uid, request), groups.createGroup(uid, request)]);
  assert.deepEqual(results.map(group => group.conversation_id), [cid, cid]);
  assert.deepEqual(await activeGroups(), ids);
  assert.deepEqual(await members(), request.memberAgentIds.slice().sort());
  assert.equal(chats.readConversationSourceSync(uid, request.sourceCid).personal_bot_agent_id, request.memberAgentIds[0]);
  assert.match(fs.readFileSync(conversationMessageFile(uid, request.sourceCid), 'utf8'), /私聊原文/);
  const groupFile = conversationMessageFile(uid, cid);
  if (fs.existsSync(groupFile)) assert.doesNotMatch(fs.readFileSync(groupFile, 'utf8'), /私聊原文/);
}

async function verifyGroupBoundaries() {
  const agents = load('features/agents.ts');
  const users = load('features/users.ts');
  const bots = load('features/personal_bot.ts');
  const chat = load('features/group_chat/index.ts');
  const board = load('features/group_chat/group-board.ts');
  const add = async (account, name) => {
    const actor = await agents.createPersonalAssistantForUser(account, { name, description: name });
    await bots.addPersonalBotToShelf(account, actor.agent_id);
    return actor.agent_id;
  };
  const seedFile = restartPhase && path.join(process.env.COGSEED_RESTART_DIR, 'ids.json');
  async function seedGroup() {
    const writer = await add(uid, '协作甲');
    const reviewer = await add(uid, '协作乙');
    const { conversation_id: cid } = await load('features/group_chat/create-group.ts').createGroup(uid, {
      requestId: 'group-boundaries', title: '联合核验', memberAgentIds: [writer, reviewer],
    });
    return { writer, reviewer, cid };
  }
  const seed = restartPhase === 'selecting' || restartPhase === 'pending';
  const { writer, reviewer, cid } = seedFile && !seed
    ? JSON.parse(fs.readFileSync(seedFile, 'utf8')) : await seedGroup();
  if (seed) fs.writeFileSync(seedFile, JSON.stringify({ writer, reviewer, cid }));
  const prior = steerRestart && { taken: 'pending', consumed: 'taken' }[restartPhase];
  if (prior) {
    const recovered = load('features/group_chat/steering-receipts.ts').steeringDraft(uid, cid);
    assert.equal(recovered?.state, prior, 'receipt before creating windows');
  }
  groupFormActorId = [writer, reviewer];
  groupFormModel.enabled = true;
  const windowOptions = { show: false, width: 940, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } };
  win = new BrowserWindow(windowOptions);
  secondWindow = new BrowserWindow(windowOptions);
  const windows = [win, secondWindow];
  const field = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const run = (page, js) => page.webContents.executeJavaScript(js, true);
  async function click(page, selector) {
    await waitFor(selector, () => run(page, `Boolean(${field(selector)} && !${field(selector)}.disabled)`));
    await run(page, `${field(selector)}.click()`);
  }
  const type = (page, selector, value) => run(page, `(() => {
    const input = ${field(selector)};
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await Promise.all(windows.map(async page => {
    await page.loadFile(rendererEntry);
    await waitFor('both production preloads and account directories', () => run(page, `typeof window.cogseed?.invoke === 'function'
      && ${field(`[data-assistant-shell-id="${writer}"]`)}?.getClientRects().length
      && ${field(`[data-assistant-shell-id="${reviewer}"]`)}?.getClientRects().length`));
  }));
  // Routing is a two-window IPC scenario. Only the interactive cases need
  // the group editor, which must remain a real user-visible entry point.
  const openEditors = () => Promise.all(windows.map(async page => {
    await click(page, '[data-bot-nav="groups"]');
    await waitFor('group ready', () => run(page, `${field('#group-switch')}?.value === '${cid}' && !${field('#group-input')}?.disabled`));
  }));

  if (steerRestart) {
    await openEditors();
    const input = field('#group-input');
    if (prior) {
      const recovered = load('features/group_chat/steering-receipts.ts').steeringDraft(uid, cid);
      assert.equal(recovered?.state, prior, 'receipt after creating windows');
      const response = await run(win, `window.cogseed.invoke('groupChat.steer', { cid: '${cid}', action: 'draft' })`);
      assert.equal(response.draft?.content, `补充-${prior}`, response.error);
      assert.equal(response.draft.uncertain, true);
      await waitFor('recover the unconfirmed draft', () => run(win, `${input}.value === '补充-${prior}'`));
      assert.ok((await run(win, `${field('[data-group-thread]')}.innerText`)).includes(zh['groups.steerUncertain']));
    }
    assert.equal(groupFormModel.calls.length, 0);
    const messages = await chat.readMessages(uid, cid);
    assert.equal(messages.filter(row => row.from === 'user').length, ['pending', 'taken', 'consumed', 'replay'].indexOf(restartPhase));
    if (restartPhase === 'replay') {
      assert.equal(load('features/group_chat/steering-receipts.ts').steeringDraft(uid, cid), undefined);
      assert.equal(await run(win, `${input}.value`), '');
      return;
    }
    const steer = `补充-${restartPhase}`;
    groupFormModel.replies.push({ text: '中断前不应交付', steer });
    await click(win, `[data-group-mention="${writer}"]`);
    await type(win, '#group-input', `原任务-${restartPhase}`);
    await click(win, '[data-group-send]');
    await waitFor('worker ready for interruption', () => run(win, `Boolean(${field('[data-group-steer]')} && !${input}.disabled)`));
    await type(win, '#group-input', steer);
    await click(win, '[data-group-steer]');
    await waitFor('exit at receipt boundary', () => false);
    return;
  }
  // W01-03. Hold the first routing decision until the second renderer is in Main.
  const request = { cid, submit_request_id: 'double-window', content: '请处理一下', semantic_route: true };
  const submit = (page, changes = {}) => run(page, `window.cogseed.invoke('groupChat.send', ${JSON.stringify({ ...request, ...changes })})`);
  if (restartPhase) {
    const uncertain = { submit_request_id: 'unknown-route' };
    if (restartPhase === 'selecting') {
      await submit(win, uncertain);
      assert.fail('selection was not reached');
    }
    const original = await chat._readSubmitClaim(uid, cid, uncertain.submit_request_id);
    assert.equal(original.route_decision.state, 'started');
    assert.ok((await submit(secondWindow, uncertain)).error);
    assert.equal(groupFormModel.routes, 0);
    assert.equal(groupFormModel.calls.length, 0);
    if (restartPhase === 'decided') {
      chat._setSubmitPersistenceHooksForTest({ beforeRunWrite() {
        assert.equal(groupFormModel.routes, 1);
        process.exit(73);
      } });
      await submit(win);
      assert.fail('route commit was not reached');
    }
    const decided = await chat._readSubmitClaim(uid, cid, request.submit_request_id);
    assert.equal(decided.route_decision.state, 'decided');
    groupFormModel.replies.push('重启后原人交付 <agent-result status="success" />');
    const [one, two] = await Promise.all(windows.map(page => submit(page)));
    assert.ok(one.accepted && two.accepted, one.error ?? two.error);
    assert.equal(one.msg.id, two.msg.id);
    assert.deepEqual(one.msg.to, decided.route_decision.recipients);
    await waitFor('original delivery after restart', async () =>
      (await chat.readMessages(uid, cid)).some(row => row.turn_end && row.from === one.msg.to[0]));
    assert.equal(groupFormModel.routes, 0);
    assert.equal(groupFormModel.calls.length, 1);
    assert.equal((await chat.readMessages(uid, cid)).filter(row => row.from === 'user').length, 1);
    return;
  }
  groupFormModel.replies.push('双窗核验完毕 <agent-result status="success" />');
  const [first, second] = await Promise.all(windows.map(page => submit(page)));
  assert.ok(first.accepted && second.accepted && first.msg?.id && first.msg.run_id, first.error ?? second.error);
  assert.equal(first.msg.id, second.msg.id);
  assert.equal(first.msg.run_id, second.msg.run_id);
  await waitFor('single delivery', async () => (await chat.readMessages(uid, cid)).some(row => row.turn_end));
  assert.equal((await submit(secondWindow)).msg.id, first.msg.id);
  for (const changes of [{ content: '更换正文' }, { semantic_route: false }]) {
    assert.equal((await submit(win, changes)).error, 'submit request ID payload conflict');
  }
  assert.equal((await submit(win)).msg.id, first.msg.id);
  assert.equal(groupFormModel.routes, 1);
  assert.equal(groupFormModel.calls.length, 1);
  assert.equal((await chat.readMessages(uid, cid)).filter(row => row.from === 'user').length, 1);

  // W04-03. Both editors start on v0. Only the loser may merge its own draft with v1.
  await openEditors();
  const openBoard = async page => {
    await click(page, '[data-group-board]');
    await waitFor('board editor loaded', () => run(page, `${field('#group-board-text')}?.disabled === false`));
    return run(page, `${field('#group-board-text')}.value`);
  };
  const drafts = ['试用20家', '预算3万'];
  await Promise.all(windows.map(async (page, i) => {
    assert.equal(await openBoard(page), '');
    await type(page, '#group-board-text', drafts[i]);
  }));
  await Promise.all(windows.map(page => click(page, '[data-save-board]')));
  const conflict = `Boolean(${field('dialog[open] pre')} && ${field('[data-save-board]')}?.disabled)`;
  await waitFor('board conflict and successful save', async () => {
    const states = await Promise.all(windows.map(page => run(page, `!${field('#group-board-text')} ? 'saved' : ${conflict} ? 'conflict' : 'pending'`)));
    return states.includes('saved') && states.includes('conflict');
  });
  const loser = await run(win, conflict) ? 0 : 1;
  const page = windows[loser];
  const readBoard = async () => (await board.accessGroupBoard(uid, { cid })).board;
  const winner = await readBoard();
  assert.equal(winner.revision, 1);
  assert.equal(winner.text, drafts[1 - loser]);
  assert.equal(await run(page, `${field('dialog[open] pre')}.textContent`), winner.text);
  assert.equal(await run(page, `${field('#group-board-text')}.value`), drafts[loser]);
  const merged = drafts.join('，');
  await type(page, '#group-board-text', merged);
  await click(page, '[data-save-board]');
  await waitFor('merge confirmed', () => run(page, `!${field('#group-board-text')}`));
  assert.equal((await readBoard()).revision, 2);
  assert.equal(await openBoard(secondWindow), merged);
  secondWindow.destroy();
  secondWindow = undefined;

  // W06-02. Keep the worker alive without draining until the real host expiry.
  const wait = Promise.withResolvers();
  const invalid = { kind: 'assistant', name: '非法助手', description: '核对资料', instructions: '按行业归档' };
  const invalidDrafts = [{ projectDir: formDirectoryDefault }, { members: [writer] }, { skill_list: ['summary'] },
    { config: { grants: ['write'] } }, { name: '超'.repeat(500) }].map(item => ({ ...invalid, ...item }));
  groupFormModel.replies.push({ text: '超时核验完毕 <agent-result status="success" />', operation: 'read_file',
    invalidDrafts, finish: wait.promise, expired: true });
  const send = async text => {
    await click(win, `[data-group-mention="${writer}"]`);
    await type(win, '#group-input', text);
    await click(win, '[data-group-send]');
  };
  await send('核验资料');
  await waitFor('worker in progress', () => run(win, `Boolean(${field('[data-group-steer]')} && !${field('#group-input')}.disabled)`));
  const supplement = '只核对本月';
  await type(win, '#group-input', supplement);
  const start = Date.now();
  await click(win, '[data-group-steer]');
  await waitFor('15 second expiry preserves draft', () => run(win, `${field('[data-group-thread]')}.innerText.includes(${JSON.stringify(zh['groups.steerMissed'])})
    && ${field('#group-input')}.value === '${supplement}' && !${field('#group-input')}.disabled`), 19000);
  assert.ok(Date.now() - start >= 14950);
  wait.resolve();
  await waitFor('late drain is empty', () => run(win, `${field('[data-group-thread]')}.innerText.includes('超时核验完毕')`));
  assert.equal(await run(win, `${field('#group-input')}.value`), supplement);
  assert.equal(await run(win, `Boolean(${field('[data-review-creation]')})`), false);
  assert.deepEqual(creationWrites, []);

  // W05-04. The first account's write settles after the second account has mounted.
  const name = '研究协助';
  groupFormModel.replies.push({ text: '请检查助手配置。 <agent-result status="success" />',
    creation: { kind: 'assistant', name, description: '整理项目', instructions: '核查项目来源' } });
  await send('请建立研究协助助手');
  await click(win, '[data-review-creation="assistant"]');
  await waitFor('draft editable', () => run(win, `${field('#new-bot-name')}?.value === '${name}'`));
  creationGate = Promise.withResolvers();
  await click(win, '[data-bot-create-submit]');
  await waitFor('first account write complete', () => createdBotCount === 1);
  const original = (await agents.listAgentSummariesForUser(uid)).find(row => row.name === name);
  assert.ok(original?.agent_id);
  const other = 'second-desktop-fixture';
  users.activateUser(other);
  const namesake = await add(other, name);
  const active = await add(other, '乙方日常');
  assert.notEqual(namesake, original.agent_id);
  win.webContents.send('hub-account:login-result', { result: 'success' });
  await click(win, `[data-assistant-shell-id="${active}"]`);
  const stillActive = `${field('#assistant-thread-title')}?.textContent === '乙方日常' && !${field('#new-bot-name')}
    && !${field('[data-review-creation]')} && !${field(`[data-assistant-shell-id="${original.agent_id}"]`)}`;
  await waitFor('account owns only its own assistants', () => run(win, stillActive));
  creationGate.resolve();
  creationGate = undefined;
  await run(win, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  assert.ok(await run(win, stillActive));
  assert.deepEqual(creationWrites.map(row => [row.uid, row.channel]), [[uid, 'agents.create_personal_assistant']]);
  assert.equal((await bots.listPersonalBotBots(other)).filter(row => row.name === name).length, 1);
  users.activateUser(uid);
  const creator = load('features/personal_bot_creation.ts');
  await creator.recoverPendingPersonalAssistantCreations(uid);
  const recovered = await agents.getAgentForChatDispatch(uid, original.agent_id);
  assert.equal(recovered.name, name);
  assert.equal(recovered.workflow, '核查项目来源');

  // Close the actual renderer after persistence but before the create response.
  // The new renderer must recover by catalog identity without submitting again.
  secondWindow = new BrowserWindow(windowOptions);
  await secondWindow.loadFile(rendererEntry);
  await click(secondWindow, '[data-bot-nav="groups"]');
  await click(secondWindow, '[data-review-creation="assistant"]');
  const renamed = '关窗恢复助手';
  await waitFor('prior proposal available after switch back', () => run(secondWindow, `${field('#new-bot-name')}?.value === '${name}'`));
  await type(secondWindow, '#new-bot-name', renamed);
  creationGate = Promise.withResolvers();
  await click(secondWindow, '[data-bot-create-submit]');
  await waitFor('second write before renderer closes', () => createdBotCount === 2);
  const stored = (await agents.listAgentSummariesForUser(uid)).find(row => row.name === renamed);
  assert.ok(stored?.agent_id && stored.agent_id !== original.agent_id);
  secondWindow.destroy();
  secondWindow = undefined;
  creationGate.resolve();
  creationGate = undefined;
  await creator.recoverPendingPersonalAssistantCreations(uid);
  await win.loadFile(rendererEntry);
  const readCatalog = () => run(win, `window.cogseed.invoke('agents.list', { summary: true })`);
  const { agents: catalog } = await readCatalog();
  for (const actor of [original, stored]) {
    const id = actor.agent_id;
    assert.deepEqual(catalog.filter(item => item.name === actor.name).map(item => item.agent_id), [id]);
    const shelf = await run(win, "window.cogseed.invoke('personal_bot.list_bots', {})");
    assert.deepEqual(shelf.bots.filter(item => item.name === actor.name).map(item => item.agent_id), [id]);
  }
  await win.loadFile(rendererEntry);
  await click(win, `[data-assistant-shell-id="${stored.agent_id}"]`);
  await waitFor('recovered same ID and name', () => run(win, `${field('#assistant-thread-title')}?.textContent === '${renamed}'`));
  assert.equal(createdBotCount, 2);
  assert.equal(creationWrites.filter(write => write.channel === 'agents.create_personal_assistant').length, 2);
  assert.equal(creationWrites.filter(write => write.channel === 'personal_bot.add_to_shelf').length, 0);
}

async function verifyCollaboration() {
  const agent = async (name, icon) => {
    const row = await load('features/agents.ts').createPersonalAssistantForUser(uid, { name, icon, description: name });
    await load('features/personal_bot.ts').addPersonalBotToShelf(uid, row.agent_id);
    return row.agent_id;
  };
  const owner = await agent('项目助手', 'squirrel-beret');
  const research = await agent('研究助手', 'squirrel-magnifier');
  const finance = await agent('财务助手', 'squirrel-round-glasses');
  for (const [cli, name] of [['claude', 'Claude Code'], ['codex', '技术助手']]) {
    const agent_id = 'gateway-' + cli;
    const dir = load('paths.ts').agentDir(uid, agent_id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id, name, description: name,
      runtime: { kind: 'p3394-gateway', cli } }));
  }
  const create = async (name, team) => (await load('features/spaces.ts').createSpace(uid, { name, extra_agents: [owner, ...team] })).space.space_id;
  const spaceId = await create('产品工作室', [research, finance, 'gateway-claude', 'gateway-codex']);
  const other = await create('客户交互', []);
  const store = load('features/cognition/ontology-md/store.ts');
  await store.createOntologyMd(uid, { id: 'manual', title: 'Policy', scope: 'workspace', scopeId: spaceId, access: 'task' });
  const policy = await store.mutateOntologyMd(uid, 'manual', { kind: 'upsertRule', title: 'Release', body: 'Check approvals.' });
  policyId = 'md-rule:manual:' + policy.parsed.rules[0].anchorId;
  const source = await seedConversation(owner, 'budget-source', '核对预算', spaceId, '预算明细');
  const sourceDir = load('paths.ts').chatAttachmentDir(uid, source.cid);
  const budget = path.join(sourceDir, '预算表.xlsx');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(budget, 'isolated budget');
  fs.writeFileSync(load('util/project-layout.ts').conversationMessageFile(uid, source.cid),
    JSON.stringify({ ...source.message, attachments: ['预算表.xlsx'] }) + '\n');
  const demo = await seedConversation(owner, 'demo', '', spaceId, '试用计划');
  const file = load('util/project-layout.ts').conversationMessageFile(uid, demo.cid);
  const rows = [
    ['user', '首批给 20 家客户试用，预算 3 万元，周五前能上线吗？'],
    [owner, '我请研究助手核对试用名单，财务助手算费用，再核实上线进度。'],
    [research, '20 家都确认参加了，其中 6 家需要批量导入客户资料。'],
    [finance, '预计花费 2.6 万元，预算还剩 4,000 元，可以覆盖导入服务费。'],
    ['gateway-claude', '批量导入已通过测试，周四完成权限核对，周五可以上线。'],
  ];
  fs.writeFileSync(file, rows.map(([from, text], i) => JSON.stringify({ ...demo.message, id: 'demo-' + i, from, text,
    ts: new Date(Date.UTC(2026, 11, 16, 2, 26, i)).toISOString() })).join('\n') + '\n');
  win = new BrowserWindow({ show: false, width: 912, height: 886, useContentSize: true, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  await win.loadFile(rendererEntry);
  const run = async code => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (cause) {
      throw new Error(`Renderer script failed: ${code}`, { cause });
    }
  };
  const el = sel => 'document.querySelector(' + JSON.stringify(sel) + ')';
  const click = async sel => {
    await waitFor(sel, () => run('Boolean(' + el(sel) + ')'));
    await run(el(sel) + '.click()');
  };
  const input = el('[data-composer-input]');
  const chip = el('[data-composer-recipient]');
  const menu = el('[data-composer-recipient-menu]');
  const option = id => '[data-composer-recipient-option="' + id + '"]';
  const type = (text, target = input) => run(`(() => {
    const field = ${target};
    field.focus();
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const capture = async name => {
    const out = process.env.COGSEED_BOT_SCREENSHOTS_DIR;
    if (!out) return;
    await run('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
  };
  const changeSpace = async id => {
    await chooseBotSpace(run, waitFor, id);
    await waitFor('composer mounted in the selected workspace', () => run(`Boolean(${input} && ${chip}
      && ${el('[data-composer-target-space]')}?.value === ${JSON.stringify(id)})`));
  };
  await click('[data-assistant-shell-id="' + owner + '"]');
  await changeSpace(spaceId);
  await waitFor('original companion identities', () => run(`document.querySelectorAll('[data-team-avatar] img').length === 4
    && document.querySelectorAll('.collaboration-kind[data-external=true]').length === 1`));
  for (const cli of ['claude', 'codex']) {
    const url = await run(el('[data-team-avatar="gateway-' + cli + '"] img') + '.src');
    assert.ok(url.includes('/assets/' + cli + '-') && url.endsWith('.webp'), url);
  }
  await click('[data-thread-team-open]');
  await waitFor('invite panel shares the original identity', () => run(
    `${el('[data-bot-team-member="gateway-claude"] img')}?.src === ${el('[data-team-avatar="gateway-claude"] img')}.src`));
  await click('[data-contacts-dialog] [data-bot-workspace-cancel]');
  const beforeChoosing = { pins: pins.length, sends: sends.length };
  await type('@');
  await waitFor('picker opens', () => run(`${menu}.matches(':popover-open') && ${el(option(research))}` + ' !== null'));
  await capture('collab-open');
  assert.equal(await run(el(option('gateway-claude')) + '.disabled'), true);
  assert.equal(await run(`${menu}.getBoundingClientRect().width`), 250);
  await type('@研究');
  await waitFor('filtered', () => run(`!!${el(option(research))} && !${el(option(finance))}`));
  await run(`${input}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))`);
  assert.equal(await run(input + '.value'), '@研究');
  await run(`${input}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await click(option(finance));
  await click('[data-composer-members-done]');
  const prefix = '@研究助手 @财务助手 ';
  await waitFor('two stable mentions', () => run(input + '.value === ' + JSON.stringify(prefix)));
  assert.equal(await run(el('[data-composer-send]') + '.disabled'), true);
  await type(prefix + '请把试用名单和预算汇总成一张表。');
  assert.deepEqual({ pins: pins.length, sends: sends.length }, beforeChoosing,
    'keyboard selection, pointer selection and editing must not dispatch');
  await capture('collab-selected');
  win.setContentSize(550, 720);
  await waitFor('narrow composer', () => run('innerWidth === 550'));
  await click('[data-composer-recipient]');
  await waitFor('narrow picker stays within viewport', () => run(`(() => {
    const rect = ${menu}.getBoundingClientRect();
    return rect.width === 250 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0
      && rect.bottom <= ${chip}.getBoundingClientRect().top && document.activeElement.matches('[data-picker-search]');
  })()`));
  await run("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))");
  await waitFor('restore focus after escape', () => run(`document.activeElement === ${chip} && !${menu}.matches(':popover-open')`));
  win.setContentSize(912, 886);
  await waitFor('restore wide composer', () => run('innerWidth === 912'));
  await changeSpace(other);
  await waitFor('separate workspace draft', () => run(`Boolean(${input} && ${chip}) && ${input}.value === '' && !${chip}.textContent.includes('+2')`));
  await changeSpace(spaceId);
  await waitFor('restore draft', () => run(`Boolean(${chip}) && ${chip}.textContent.includes('+2') && document.querySelectorAll('.composer-mention-text').length === 2`));
  await run(`${input}.setSelectionRange(5,5); ${input}.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true}))`);
  await waitFor('atomic delete', () => run(`Boolean(${input} && ${chip}) && !${input}.value.includes('研究') && ${chip}.textContent.includes('+1')`));
  await click('[data-composer-recipient]');
  await waitFor('owner pinned', () => run(`${el(option(owner))}?.disabled && ${el(option(owner))}.checked`));
  await click(option(research));
  await click('[data-picker-tab="assets"]');
  await waitFor('paused asset disabled', () => run(`${menu}.textContent.includes('试用流程') && ${menu}.querySelector('[data-picker-choice]').disabled`));
  await click('[data-picker-tab="artifacts"]');
  await waitFor('workspace artifact', () => run(`${menu}.textContent.includes('预算表.xlsx')`));
  await click('[data-picker-tab="skills"]');
  await waitFor('workspace skill', () => run(`${menu}.textContent.includes('汇总清单')`));
  await click('[data-picker-tab="assets"]');
  await click('[data-picker-choice*="md-rule"]');
  await waitFor('asset added to draft', () => run(`${el('.composer-refs')}?.textContent.includes('发布规则') && !${menu}.matches(':popover-open')`));
  await click('[data-composer-recipient]');
  await click('[data-picker-tab="artifacts"]');
  await click('[data-picker-choice*="预算表"]');
  const draft = await run(input + '.value');
  const send = el('[data-composer-send]');
  const alert = el('[data-composer-status="error"]');
  const expected = [{ kind: 'asset', source: policyId }, { kind: 'artifact', source: source.cid, name: '预算表.xlsx' }];
  const resumeDraft = () => waitFor('draft and both references are editable', () => run(
    `${input}?.value === ${JSON.stringify(draft)} && !${send}.disabled && document.querySelectorAll('.composer-refs button:enabled').length === 2`));
  await resumeDraft();
  // A late pin must stay stale even after returning to the very same editor.
  for (const target of ['module', 'workspace']) {
    let waiting = false;
    const release = holdResponse(name => {
      if (name !== 'personal_bot.thread_pin') return false;
      waiting = true;
      return true;
    });
    await run(`${input}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('multi-reference pin', () => waiting || run(`Boolean(${alert})`));
    assert.equal(waiting, true, await run(`${alert}?.textContent`));
    assert.deepEqual(pins.at(-1).payload.composerReferences, expected);
    if (target === 'module') {
      await openBotModule(run, 'run-center');
      await waitFor('composer hidden', () => run(`${el('#react-composer-form')}?.hidden`));
      await click('[data-bot-settings-back]');
      await waitFor('back restores the original project', () => run(
        `${el('[data-composer-target-space]')}?.value === ${JSON.stringify(spaceId)}`));
    } else {
      await changeSpace(other);
      await waitFor('new workspace has its own draft', () => run(`Boolean(${input}) && ${input}.value === '' && !${el('.composer-refs')}`));
      await changeSpace(spaceId);
    }
    await resumeDraft();
    release();
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    assert.deepEqual(referenceWrites, []);
    assert.equal(sends.length, 0);
  }

  // Assets and outputs share a single twenty-item budget. The user can
  // always undo a selection, including on the smallest composer layout.
  win.setContentSize(550, 720);
  await waitFor('narrow references', () => run('innerWidth === 550'));
  const openAssets = async () => {
    await click('[data-composer-recipient]');
    await click('[data-picker-tab="assets"]');
    await waitFor('more assets loaded', () => run(`!!${el('[data-picker-choice*="extra-rule-28"]')}`));
  };
  for (let i = 10; i < 28; i++) {
    await openAssets();
    await click('[data-picker-choice*="extra-rule-' + i + '"]');
    await waitFor('extra reference added', () => run(`document.querySelectorAll('.composer-refs button').length === ${i - 7}
      && !${menu}.matches(':popover-open')`));
  }
  await openAssets();
  assert.equal(await run(el('[data-picker-choice*="extra-rule-28"]') + '.disabled'), true);
  assert.equal(await run(el('[data-picker-choice*="extra-rule-27"]') + '.disabled'), false);
  assert.equal(await run(`${menu}.textContent.includes(${JSON.stringify(zh['agent_picker.ref_too_many'])})`), true);
  assert.equal(await run(`(() => {
    const refs = ${el('.composer-refs')};
    return refs.scrollHeight > refs.clientHeight && refs.getBoundingClientRect().top >= 0 && ${send}.getBoundingClientRect().bottom <= innerHeight;
  })()`), true);
  await click('[data-picker-choice*="extra-rule-27"]');
  await waitFor('limit released', () => run(`document.querySelectorAll('.composer-refs button').length === 19 && !${menu}.matches(':popover-open')`));
  await run(`document.querySelectorAll('.composer-refs [aria-label*="测试用的额外引用材料"]').forEach(button => button.click())`);
  await resumeDraft();
  win.setContentSize(912, 886);
  await waitFor('wide references', () => run('innerWidth === 912'));

  // The artifact disappears after selection. A rejected batch neither pins the
  // first item nor strands the draft in an unknown-acceptance state.
  const pinned = load('features/cognition/pinned-context.ts');
  fs.unlinkSync(budget);
  await click('[data-composer-send]');
  await waitFor('invalid reference rejected', () => sends.length === 1);
  assert.equal(sends[0].receipt.error, 'E_COMPOSER_REFERENCE_INVALID');
  await waitFor('actionable rejection', () => run(`${alert}?.textContent === ${JSON.stringify(zh['rendererNext.collab.referenceInvalid'])} && !!${alert}`));
  await resumeDraft();
  assert.deepEqual(await pinned.listConversationPinnedAssets(uid, pins.at(-1).response.cid), []);
  fs.writeFileSync(budget, 'isolated budget');

  for (const count of [1, 2]) {
    await click('[data-composer-attach-file]');
    await waitFor('keep selected files', () => run(`document.querySelectorAll('[data-composer-attachment-id]').length === ${count} && !${send}.disabled`));
  }
  dropAcceptance = true;
  await click('[data-composer-send]');
  await waitFor('group send', () => sends.length === 2);
  const sent = sends[1];
  assert.equal(sent.payload.attachments.length, 2);
  assert.deepEqual(referenceWrites, []);
  assert.deepEqual(sent.payload.composer_references, expected);
  assert.deepEqual(pins.at(-1).payload.composerReferences, expected);
  assert.equal(sent.receipt.accepted, true, sent.receipt.error);
  assert.ok(sent.receipt.msg.references.some(ref => ref.source_cid === source.cid && ref.source_msg_id === source.message.id
    && ref.attachments?.length === 1));
  assert.deepEqual(pins.at(-1).payload.mentionAgentIds, [finance, research]);
  assert.deepEqual(sent.payload.mention_agent_ids, [finance, research]);
  assert.deepEqual(sent.payload.member_agent_ids, [finance, research]);
  assert.equal(pins.at(-1).payload.target.spaceId, spaceId);
  assert.deepEqual(sent.receipt.msg.to, [finance, research]);
  await waitFor('accepted clears task-only members and references', () => run(
    `${input}.value === '' && !${chip}.textContent.includes('+2') && !${el('.composer-refs')}`));
  assert.equal(statusLookups.at(-1).payload.requestId, pins.at(-1).payload.requestId);
  assert.equal(sent.payload.mention_agent_ids.some(id => id.startsWith('gateway-') || id.startsWith('cs_')), false);
  const prior = await pinned.listConversationPinnedAssets(uid, pins.at(-1).response.cid);
  assert.equal(prior[0].assetId, policyId);

  dropStatusReceipt = true;
  await type('另一个草稿');
  await click('[data-composer-recipient]');
  await click('[data-picker-tab="assets"]');
  await click('[data-picker-choice*="md-rule"]');
  await click('[data-composer-send]');
  const unknown = el('[data-composer-status="unconfirmed"]');
  await waitFor('draft locked pending receipt', () => run(`!!${unknown} && ${input}.disabled && ${send}.disabled`));
  const original = pins.at(-1);
  assert.equal(sends.length, 3);
  assert.equal(original.response.cid, sent.receipt.cid, 'a follow-up after @ stays with the original assistant');
  assert.equal(sends[2].receipt.accepted, true, sends[2].receipt.error);
  assert.deepEqual(sends[2].receipt.msg.to, [owner]);
  assert.equal(sends[2].payload.member_agent_ids, undefined);
  // Dispatch has started. Its target stays locked even if the user leaves
  // the editor via the directory and opens another project.
  assert.equal(await run(`${el('[data-composer-target-space]')}.disabled`), true);
  await click('[data-assistant-shell-id="' + owner + '"]');
  await waitFor('ordinary conversation has no pending project draft', () => run(
    `${el('[data-composer-target-space]')}?.value === 'all' && !${unknown} && ${input}?.value === ''`));
  await changeSpace(other);
  await waitFor('switch away from pending draft', () => run(`Boolean(${input}) && ${input}.value === ''`));
  await changeSpace(spaceId);
  await click('[data-composer-query]');
  await waitFor('query the original pin only', () => statusLookups.at(-1)?.payload.requestId === original.payload.requestId);
  assert.equal(statusLookups.at(-1).response.cid, original.response.cid);
  assert.equal(statusLookups.at(-1).response.claim.state, 'accepted');
  await waitFor('receipt recovery clears the draft', () => run(`Boolean(${input}) && !${input}.disabled && ${input}.value === '' && !${el('.composer-refs')}`));
  assert.equal(sends.length, 3);
  assert.deepEqual(referenceWrites, []);
  assert.ok((await pinned.listConversationPinnedAssets(uid, pins.at(-2).response.cid)).some(row => row.projectionId === prior[0].projectionId));

  // A new request in a different workspace cannot inherit the previous
  // mentions, attachments or citations, even if the user reuses the same text.
  await changeSpace(other);
  await waitFor('local composer restored', () => run(`Boolean(${input}) && ${input}.value === '' && !${input}.disabled && !${el('.composer-refs')}`));
  await type('另一个草稿  ');
  await waitFor('local follow-up enabled', () => run(`!${send}.disabled`));
  await click('[data-composer-send]');
  await waitFor('local follow-up accepted', () => sends.length === 4);
  const followUp = sends.at(-1);
  assert.equal(followUp.receipt.accepted, true, followUp.receipt.error);
  assert.equal(pins.at(-1).payload.target.assistantId, owner);
  assert.equal(pins.at(-1).payload.target.spaceId, other);
  assert.notEqual(pins.at(-1).response.cid, original.response.cid);
  for (const field of ['mention_agent_ids', 'member_agent_ids', 'attachments', 'composer_references']) {
    assert.equal(followUp.payload[field]?.length ?? 0, 0, field + ' leaked to the follow-up');
  }
  const chat = load('features/group_chat/index.ts');
  const groups = async () => (await load('features/chats.ts').listConversations(uid)).filter(row => row.kind === 'group');
  assert.equal((await groups()).length, 0);
  const csvCase = async (conversationId, personal) => {
    const before = groupFormModel.calls.length;
    groupFormActorId = [research, personal ? finance : owner];
    groupFormModel.enabled = true;
    const verified = personal ? '已核验个人导出版本' : '已核验话题导出版本';
    const supplement = '只处理 CSV';
    groupFormModel.replies.push({ csv: conversationId, steer: supplement, text: '已发布文件 <agent-result status="success" />' },
      verified + ' <agent-result status="success" />');
    const task = `先让研究助手导出文件，再让${personal ? '财务' : '项目'}助手验证`;
    if (personal) {
      await type('@');
      await waitFor('personal recipient list', () => run(`${menu}.matches(':popover-open') && !!${el(option(research))}`));
      await click(option(research));
      await click(option(finance));
      await click('[data-composer-members-done]');
      await waitFor('both CSV actors selected', () => run(`${input}.value === ${JSON.stringify(prefix)}`));
      await type(prefix + task);
      await click('[data-composer-send]');
      await waitFor('personal collaborator can take a supplement', () => run(
        `Boolean(${el('[data-composer-steer]')} && !${input}.disabled && !${input}.value)`));
      const pinsBefore = pins.length;
      const sendsBefore = sends.length;
      const active = executionFixtureFrames.findLast(row => row.turnId && row.run && row.actor === research);
      assert.ok(active);
      const bus = load('features/group_chat/bus.ts');
      for (const personalScope of [undefined, { assistantId: finance, spaceId }, { assistantId: owner, spaceId: other }]) {
        const rejected = await bus.steerGroupTurn(uid, { cid: conversationId, runId: active.run, turnId: active.turnId,
          requestId: require('node:crypto').randomUUID(), content: 'wrong scope', personal: personalScope });
        assert.equal(rejected.consumed, false);
      }
      await type(supplement);
      await capture('csv-personal-steer');
      await click('[data-composer-steer]');
      await waitFor('personal supplement acknowledged', () => run(`${input}.value === '' && !${input}.disabled`));
      assert.equal(pins.length, pinsBefore);
      assert.equal(sends.length, sendsBefore);
    } else {
      await click('[data-group-mention="' + owner + '"]');
      await click('[data-group-mention="' + research + '"]');
      await type(task, el('#group-input'));
      await click('[data-group-send]');
      await waitFor('opening CSV turn', () => run(`Boolean(${el('[data-group-steer]')} && !${el('#group-input')}.disabled)`));
      await type(supplement, el('#group-input'));
      await click('[data-group-steer]');
    }
    await waitFor('CSV direct result', async () =>
      (await chat.readMessages(uid, conversationId)).some(row => row.text?.includes(verified)));
    const rows = await chat.readMessages(uid, conversationId);
    const result = rows.find(row => row.text?.includes(verified));
    assert.equal(result.from, groupFormActorId[1]);
    const record = await load('features/group_chat/run_store.ts').readRun(uid, conversationId, result.run_id);
    assert.equal(record.input_snapshot.personal_bot_owner_id, personal ? owner : undefined);
    assert.deepEqual(record.input_snapshot.mention_order, groupFormActorId);
    const calls = groupFormModel.calls.slice(before);
    assert.equal(calls.length, 2);
    assert.equal(rows.filter(row => row.from === 'user' && row.run_id === result.run_id).length, 1);
    if (!personal) assert.equal(rows.filter(row => row.from === 'user').length, 1);
    assert.ok(!calls[0].message.includes(supplement));
    assert.equal(calls[1].message.split(supplement).length, 2);
    assert.match(calls[1].message, /A,stable_V2/);
    assert.doesNotMatch(calls[1].message, /B,changed_V3/);
    const hash = require('node:crypto').createHash('sha256').update('item,version\nA,stable_V2').digest('hex');
    assert.ok(calls[1].message.includes(hash));
    await waitFor('CSV result visible', () => run(`document.body.innerText.includes(${JSON.stringify(verified)})`));
    await capture(personal ? 'csv-personal' : 'csv-topic');
  };
  dropAcceptance = false;
  await changeSpace(spaceId);
  await waitFor('CSV composer restored', () => run(`${input}.value === '' && !${input}.disabled`));
  await csvCase(original.response.cid, true);
  assert.equal((await groups()).length, 0);
  await changeSpace(other);
  await click('[data-convert-group]');
  await waitFor('the original assistant is included', () => run(`Boolean(${el('#group-member-' + owner)}?.checked)`));
  await type('项目协作', el('#group-name'));
  await click('#group-member-' + research);
  await click('[data-create-group]');
  await waitFor('independent group is ready', () => run(`Boolean(${el('[data-group-mention="' + research + '"]')})`));
  const [group] = await groups();
  assert.notEqual(group.space_id, other);
  assert.equal((await chat.readMessages(uid, group.conversation_id)).length, 0);
  const groupInput = el('#group-input');
  groupFormActorId = research;
  groupFormModel.enabled = true;
  groupFormModel.replies.push('资料已初核 <agent-result status="success" />', '已提供依据 <agent-result status="success" />');
  await type('请处理一下', groupInput);
  await click('[data-group-send]');
  await waitFor('ambiguous group asks before dispatch', () => run(`Boolean(${el('[data-group-thread] [role=alert]')})`));
  assert.equal(groupFormModel.routes, 0);
  await click('[data-group-auto]');
  await click('[data-group-send]');
  await waitFor('low confidence restores input for explicit selection', async () => groupFormModel.routes === 1
    && await run(`Boolean(${el('[data-group-thread] [role=alert]')} && !${groupInput}.disabled && ${groupInput}.value === '请处理一下')`));
  assert.equal((await chat.readMessages(uid, group.conversation_id)).length, 0);
  await click('[data-group-mention="' + research + '"]');
  await click('[data-group-send]');
  await waitFor('direct reply visible in group', () => run(`Boolean(${el('[data-group-quote]')})`));
  await click('[data-group-quote]');
  await type('依据呢', groupInput);
  await click('[data-group-send]');
  await waitFor('quoted message reaches original actor', () => run(`document.querySelectorAll('[data-group-quote]').length === 2`));
  const messages = await chat.readMessages(uid, group.conversation_id);
  assert.deepEqual(messages.map(m => m.from), ['user', research, 'user', research]);
  assert.equal(messages[2].references[0].source_msg_id, messages[1].id);
  await click('[data-assistant-shell-id="' + owner + '"]');
  await click('[data-bot-nav="groups"]');
  await waitFor('reopened group history', () => run(`document.querySelectorAll('[data-group-quote]').length === 2`));
  groupFormModel.replies.push('<agent-input-form>\n{"fields":[{"id":"month","label":"月份","type":"text","required":true}]}\n</agent-input-form>',
    '已核对月份 <agent-result status="success" />');
  await click('[data-group-mention="' + research + '"]');
  await type('确认月份', groupInput);
  await click('[data-group-send]');
  await waitFor('original group form', () => run(`Boolean(${el('[data-task-form-input=month]')})`));
  await type('12月', el('[data-task-form-input=month]'));
  await click('[data-group-form-submit]');
  await waitFor('group form resumes without protocol text', () => run(`(() => {
    const text = ${el('[data-group-thread]')}.innerText;
    return text.includes('已核对月份') && !text.includes('<agent-input');
  })()`));
  const after = await chat.readMessages(uid, group.conversation_id);
  assert.equal(groupFormModel.routes, 1, 'mentions, quotes and form responses bypass semantic routing');
  const originalForm = after.find(row => row.form);
  assert.equal(after.find(row => row.text?.includes('已核对月份')).run_id, originalForm.run_id);
  groupFormActorId = [research, owner];
  groupFormModel.replies.push('需重新运行 <agent-result status="failure" />', '交付第二版 <agent-result status="success" />',
    '已核验第二版 <agent-result status="success" />');
  const callsBeforeFailure = groupFormModel.calls.length;
  await click('[data-group-mention="' + research + '"]');
  await click('[data-group-mention="' + owner + '"]');
  await type('先起草再核验', groupInput);
  await click('[data-group-send]');
  await waitFor('blocked relay saved', async () => (await chat.readMessages(uid, group.conversation_id)).some(row =>
    row.run_summary?.missing.some(item => item.reason === 'group_dependency_failed')));
  await waitFor('resume action appears', () => run(`Boolean(${el('[data-group-resume]')})`));
  await waitFor('failed prerequisite leaves the second member idle', () => run(`${el('[data-group-resume]')}?.disabled === false`));
  assert.equal(groupFormModel.calls.length, callsBeforeFailure + 1);
  await click('[data-group-resume]');
  await waitFor('retry closes the original chain', () => run(`!${el('[data-group-resume]')} && ${el('[data-group-thread]')}.innerText.includes('已核验第二版')`));
  assert.equal(groupFormModel.calls.length, callsBeforeFailure + 3);
  const chain = await chat.readMessages(uid, group.conversation_id);
  assert.equal(chain.find(row => row.text?.includes('已核验第二版')).run_id, chain.find(row => row.text === '先起草再核验').run_id);
  await click('[data-new-topic]');
  await type('CSV 接力', el('#group-name'));
  await click('[data-create-group]');
  await waitFor('CSV topic ready', () => run(`!!${el('#group-topic')} && !${el('[data-group-message]')}`));
  const csvTopic = (await groups()).find(row => row.group_parent_id === group.conversation_id);
  await csvCase(csvTopic.conversation_id, false);
  await click('[data-new-group]');
  await type('新群', el('#group-name'));
  await click('#group-member-' + finance);
  await click('[data-create-group]');
  await waitFor('new group uses independent thread', () => run(`Boolean(${el('[data-group-mention="' + finance + '"]')} && !${el('[data-group-message]')})`));
  assert.equal((await groups()).filter(row => !row.group_parent_id).length, 2);
  await click('[data-new-topic]');
  await type('试用评审', el('#group-name'));
  await click('[data-create-group]');
  await waitFor('topic with an independent timeline', () => run(`Boolean(${el('#group-topic')} && ${el('[data-group-mention="' + finance + '"]')})`));
  const topic = (await groups()).find(row => row.group_parent_id && row.group_parent_id !== group.conversation_id);
  assert.ok(topic);
  await click('[data-group-board]');
  await waitFor('board loaded', () => run(`${el('#group-board-text')}?.disabled === false`));
  await type('首批试用 20 家', el('#group-board-text'));
  await click('[data-save-board]');
  await waitFor('board saved', () => run(`!${el('#group-board-text')}`));
  const board = load('features/group_chat/group-board.ts');
  assert.equal((await board.accessGroupBoard(uid, { cid: topic.conversation_id })).board.text, '首批试用 20 家');
  assert.equal((await board.accessGroupBoard(uid, { cid: topic.group_parent_id })).board.text, '');
  groupFormActorId = finance;
  const creationInventory = async () => {
    const [agents, skills, spaces] = await Promise.all([
      load('features/agents.ts').listAgentSummariesForUser(uid),
      load('features/skills.ts').listSkillsForLibrary(uid),
      load('features/spaces.ts').listSpaces(uid),
    ]);
    return { assistants: agents.length, skills: skills.length, spaces: spaces.length, writes: creationWrites.length };
  };
  const initialInventory = await creationInventory();
  const creation = { kind: 'workspace', name: '试用项目', description: '核对客户试用', instructions: '按行业分组' };
  groupFormModel.replies.push({ text: '请检查空间配置。 <agent-result status="success" />', creation });
  await type('创建试用项目空间', groupInput);
  await click('[data-group-send]');
  await waitFor('workspace reply on disk', async () => (await chat.readMessages(uid, topic.conversation_id)).some(row => row.from === finance && row.turn_end));
  const draftReply = (await chat.readMessages(uid, topic.conversation_id)).find(row => row.from === finance && row.turn_end);
  assert.deepEqual(draftReply.creation_draft, creation, JSON.stringify({ fields: Object.keys(draftReply), status: draftReply.terminal_status }));
  await waitFor('workspace draft text', () => run(`${el('[data-group-thread]')}.innerText.includes('请检查空间配置')`));
  await click('[data-review-creation="workspace"]');
  await waitFor('pre-filled workspace', () => run(`${el('[data-bot-workspace-name]')}?.value === '试用项目' && ${el('[data-workspace-instructions]')}.value === '按行业分组'`));
  await run(`document.querySelector('dialog[open]').dispatchEvent(new Event('cancel', { cancelable: true }))`);
  await waitFor('cancel workspace draft', () => run(`!${el('[data-bot-workspace-name]')}`));
  assert.equal((await load('features/spaces.ts').listSpaces(uid)).some(space => space.name === creation.name), false);
  assert.deepEqual(await creationInventory(), initialInventory);
  const steer = '只核对本月';
  groupFormModel.replies.push({ text: '已核对本月。 <agent-result status="success" />', steer });
  await type('检查费用', groupInput);
  await click('[data-group-send]');
  await waitFor('current actor accepts a supplement', () => run(`Boolean(${el('[data-group-steer]')} && !${groupInput}.disabled)`));
  await type(steer, groupInput);
  await click('[data-group-steer]');
  await waitFor('supplement consumed', () => run(`${el('[data-group-thread]')}.innerText.includes('已核对本月') && ${groupInput}.value === ''`));
  const topicMessages = await chat.readMessages(uid, topic.conversation_id);
  assert.equal(topicMessages.filter(row => row.from === 'user').length, 2);
  const steered = topicMessages.find(row => row.from === finance && row.text?.includes('已核对本月'));
  assert.ok(steered?.run_id);
  assert.equal(steered.run_id, topicMessages.find(row => row.from === 'user' && row.text === '检查费用').run_id);
  const material = 'topic-sample.txt';
  formPicker.files.push({ files: [{ name: material, dataBase64: Buffer.from('topic').toString('base64'), size: 5 }] });
  await click('[data-group-attach]');
  await waitFor('attachment bound to the topic', () => run(`${el('[data-group-thread]')}.innerText.includes('${material}') && !${groupInput}.disabled`));
  assert.equal(formUploads.find(row => row.name === material)?.cid, topic.conversation_id);
  groupFormModel.replies.push('已收到材料。 <agent-result status="success" />');
  await type('核对附件', groupInput);
  await click('[data-group-send]');
  await waitFor('topic file message persisted', () => run(`${el('[data-thread-attachments]')}?.innerText.includes('${material}') && ${el('[data-group-thread]')}.innerText.includes('已收到材料')`));
  const uploadMessage = (await chat.readMessages(uid, topic.conversation_id)).find(row => row.from === 'user' && row.attachments?.length);
  assert.ok(uploadMessage?.run_id && uploadMessage.run_id !== steered.run_id);
  assert.equal((await chat.readMessages(uid, topic.group_parent_id)).length, 0);
  groupFormModel.replies.push({ text: '请检查助手草稿。 <agent-result status="success" />',
    creation: { ...creation, kind: 'assistant', name: '试用核验助手' } });
  await type('创建试用核验助手', groupInput);
  await click('[data-group-send]');
  await click('[data-review-creation="assistant"]');
  await waitFor('reviewable assistant', () => run(`${el('#new-bot-name')}?.value === '试用核验助手' && ${el('#new-bot-instructions')}.value === '按行业分组'`));
  await type('取消这次修改', el('#new-bot-name'));
  await type('修改说明', el('#new-bot-intro'));
  await click('[data-ui-form-cancel]');
  await waitFor('assistant draft cancelled', () => run(`!${el('#new-bot-name')}`));
  assert.deepEqual(await creationInventory(), initialInventory);
  await click('[data-review-creation="assistant"]');
  await waitFor('assistant draft restored', () => run(`${el('#new-bot-name')}?.value === '试用核验助手'`));
  const count = createdBotCount;
  await type('修改后的试用核验助手', el('#new-bot-name'));
  await run(`${el('[data-bot-create-submit]')}.click(); ${el('[data-bot-create-submit]')}?.click()`);
  await waitFor('assistant saved and opened', () => createdBotCount === count + 1 && run(`!${el('#new-bot-name')} && Boolean(${input})`));
  assert.equal(createdBotCount, count + 1);
  const created = (await load('features/personal_bot.ts').listPersonalBotBots(uid)).filter(bot => bot.name === '修改后的试用核验助手');
  assert.equal(created.length, 1);
  const openMain = () => run(`window.cogseed.invoke('personal_bot.open', {agentId: '${created[0].agent_id}', mode: 'latest'})`);
  const main = await openMain();
  assert.ok(main.ok && main.conversation_id);
  await click('[data-bot-nav="groups"]');
  await waitFor('reopened group list', () => run(`Boolean(${el('#group-switch')})`));
  await run(`${el('#group-switch')}.value = '${topic.group_parent_id}'; ${el('#group-switch')}.dispatchEvent(new Event('change', { bubbles: true }))`);
  await waitFor('topic selector restored', () => run(`Boolean(${el('#group-topic')})`));
  await run(`${el('#group-topic')}.value = '${topic.conversation_id}'; ${el('#group-topic')}.dispatchEvent(new Event('change', { bubbles: true }))`);
  await click('[data-review-creation="workspace"]');
  await waitFor('workspace draft reopened', () => run(`${el('[data-bot-workspace-name]')}?.value === '试用项目'`));
  await type('试用核对空间', el('[data-bot-workspace-name]'));
  await run(`${el('[data-workspace-advanced]')}.open = true`);
  formPicker.directories.push({ path: formDirectoryDefault }, { path: formDirectoryPicked });
  await click('[data-workspace-action="pick-directory"]');
  await click('[data-settings-confirm-cancel]');
  assert.equal(await run(`Boolean(${el('input[name=projectDir]')})`), false);
  await click('[data-workspace-action="pick-directory"]');
  await click('[data-settings-confirm-cancel] + .primary-button');
  await waitFor('directory explicitly confirmed', () => run(`${el('input[name=projectDir]')}?.value === ${JSON.stringify(formDirectoryPicked)}`));
  await run(`${el('[data-bot-workspace-confirm]')}.click(); ${el('[data-bot-workspace-confirm]')}?.click()`);
  await waitFor('edited workspace opened', () => run(`!${el('[data-bot-workspace-confirm]')} && Boolean(${input})`));
  const saved = (await load('features/spaces.ts').listSpaces(uid)).filter(space => space.name === '试用核对空间');
  assert.equal(saved.length, 1);
  assert.ok(saved[0].extra_agents.includes(finance));
  assert.equal(saved[0].instructions, creation.instructions);
  assert.equal(saved[0].project_dir, fs.realpathSync(formDirectoryPicked));
  assert.equal(creationWrites.filter(write => write.channel === 'personal_bot.workspace_create').length, 1);
  assert.equal(creationWrites.filter(write => write.channel === 'agents.create_personal_assistant').length, 1);
  await click(`[data-assistant-shell-id="${created[0].agent_id}"]`);
  const reopened = await openMain();
  assert.equal(reopened.conversation_id, main.conversation_id);
  assert.equal(reopened.created, false);
  groupFormModel.enabled = false;

}
