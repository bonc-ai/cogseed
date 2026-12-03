// Real production page/history renderer, preload and CSS. Only history IPC is
// synthetic; live events enter the production stream dispatcher. No model,
// command execution, normal account storage, or running-app restart.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-stream-replay-'));
process.env.COGSEED_WORKSPACE_ROOT = temporary;
app.setPath('userData', path.join(temporary, 'electron'));
const tables = Object.fromEntries(['en', 'zh'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const cid = 'chat-stream-replay-fixture';
const started = { type: 'chat.turn.started', turnId: 'replayed-turn', startedAt: '2026-11-06T10:00:00.000Z' };
const processItems = [
  { type: 'turn', turn: started },
  { type: 'chatItem', item: { type: 'chat.item', turnId: started.turnId, itemId: 'read-minutes',
    kind: 'toolExecution', status: 'completed', payload: { toolName: 'read_file', argsSummary: '{"path":"minutes.md"}' } } },
];
let streamRequests = 0;
const streamChannels = [];
// Observed during production boot in review-green.log. Any other stream is an
// execution request for this fixture and must fail, even if no handler runs it.
// `autoTasks.events` is a passive event sink that boot.js subscribes to on a
// deferred 2.5 s timer (Stage C); whether it lands inside the observation
// window depends on machine speed, so it is an observer channel, not an
// execution request. Anything else still fails below.
const observerChannels = new Set(['sessionImport.events', 'cogseed.dashboard.watch', 'autoTasks.events']);
const forbidden = [];
let completeBoot;
const bootReady = new Promise(resolve => { completeBoot = resolve; });
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.on('cogseed.streamStart', (_event, envelope) => {
  streamRequests++;
  const channel = String(envelope?.channel || '<missing>');
  streamChannels.push(channel);
  if (!observerChannels.has(channel)) forbidden.push(channel);
});
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'conversations.history') return { ok: true,
    conversation: { cid, title: 'Replayed reply fixture', processing: false, in_flight: [], active_turns: [] },
    history: [{ id: 'replayed-message', from: 'commander', text: 'Previous context.',
      ts: started.startedAt, turn_id: started.turnId, process: processItems }], next_cursor: null };
  if (channel === 'groupChat.listMembers') return { ok: true, members: [] };
  if (channel === 'groupChat.runtimeStatus') return { ok: true, processing: false,
    backend_active: false, in_flight: [], active_turns: [] };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'user.init') return { ok: true, user_id: 'chat-stream-page-test' };
  if (channel === 'config.getLanguage') return { ok: true, language: 'zh' };
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(payload.message)) completeBoot();
    return { ok: true };
  }
  return { ok: false, error: 'unavailable in isolated chat stream fixture' };
});

async function exercise({ cid, started, state }) {
  const check = (ok, message) => { if (!ok) throw new Error(`${state}: ${message}`); };
  const visible = el => !!el && el.getBoundingClientRect().width > 0
    && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  currentCid = cid;
  document.querySelectorAll('.panel').forEach(panel => panel.classList.remove('active'));
  document.getElementById('panel-conversation').classList.add('active');
  window.chatStreamReset();
  await loadConversationHistory(cid);
  const message = document.querySelector('#chat-history .chat-message[data-msg-id="replayed-message"]');
  const flow = message?.querySelector('.cs-flow');
  check(flow, 'history must mount the process flow');
  const header = message.querySelector('.chat-msg-header');
  const summary = message.querySelector('.cs-flow-summary');
  const headerKids = header ? Array.from(header.children) : [];
  const nameEl = header ? header.querySelector('.chat-msg-from') : null;
  check(nameEl && summary && headerKids.indexOf(summary) === headerKids.indexOf(nameEl) + 1,
    'completion summary follows the agent name in the header');
  const flowBody = flow.querySelector('.cs-flow-body');
  const segment = flow.querySelector('.cs-segment');
  const segmentRows = segment?.querySelector('.cs-segment-body');
  const segHead = segment?.querySelector('.cs-segment-head');
  const tool = segmentRows?.querySelector('.cs-toolExecution');
  check(summary && summary.querySelector('.cs-summary-label')?.textContent === '已完成',
    'history mounts a completed summary');
  check(summary.textContent.trim() === '已完成', 'history summary has no fabricated duration');
  check(flow.dataset.csSummaryCollapsed === '1', 'history starts with the whole process collapsed');
  check(getComputedStyle(flowBody).display === 'none', 'collapsed summary hides the timeline');
  check(tool?.textContent.includes('minutes.md'), 'production tool summary is rendered');
  check(!header.querySelector('.chat-msg-time'), 'assistant header carries no wall-clock timestamp');
  check(!header.querySelector('[data-role="msg-timer"]'), 'history assistant header carries no live clock');
  const metaLine = message.querySelector('.chat-msg-meta');
  check(metaLine && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(metaLine.textContent),
    `assistant meta line carries the message timestamp (${metaLine?.textContent || 'missing'})`);

  if (state === 'default') {
    summary.click();
    check(flow.dataset.csSummaryCollapsed === '0', 'summary expands the timeline');
    check(!visible(tool), 'expanded timeline keeps per-segment rows folded');
    segHead.click();
    check(visible(tool), 'segment summary expands its rows');
    segHead.click();
    check(!visible(tool), 'segment summary collapses its rows');
    summary.click();
    check(!visible(tool), 'summary collapses the whole timeline');

    const livePh = _createStreamingAssistantMessage(document.getElementById('chat-history'), {});
    const liveTimer = livePh.querySelector('[data-role="msg-timer"]');
    check(liveTimer && !liveTimer.hidden, 'live placeholder header mounts a turn clock');
    pendingConvs.set('fixture-timer', { startedAtMs: Date.now() - 65000 });
    livePh.dataset.cid = 'fixture-timer';
    delete livePh.dataset.msgTimerStart;
    _streamingPaintHeaderTimer(livePh);
    check(/^1:0[4-6]$/.test(liveTimer.textContent),
      `turn clock counts from the local send (got ${liveTimer.textContent})`);
    pendingConvs.delete('fixture-timer');
    _streamingStopHeaderTimer(livePh);
    livePh.remove();
  }
  if (state === 'expanded' || state === 'collapsed') {
    summary.click();
    if (state === 'collapsed') summary.click();
  }
  const dispatch = data => _handleStreamEvent(cid, message, { type: 'event', event: { stream: 'chat', data } });
  if (state === 'started') dispatch(started);
  if (state === 'terminal') dispatch({ type: 'chat.turn.completed', turnId: started.turnId, status: 'completed' });
  dispatch({ type: 'chat.item', turnId: started.turnId, itemId: 'reply', kind: 'text', status: 'inProgress',
    payload: { delta: 'The **minutes** are ready for confirmation.' } });
  await new Promise(requestAnimationFrame);
  const text = flow.querySelector('.cs-text');
  check(text?.textContent.includes('The minutes are ready for confirmation.'), 'live reply must reach the same history flow');
  check(message.querySelectorAll('.cs-flow').length === 1, 'live event must reuse the replayed flow');
  if (state === 'terminal') {
    check(!flow.classList.contains('running'), 'late event must not revive a terminal flow');
    check(message.querySelector('.cs-flow-summary') === summary, 'terminal turn keeps its completion summary');
    check(flow.dataset.csSummaryCollapsed === '1', 'terminal summary stays collapsed');
    check(!visible(text), 'late text stays inside the collapsed summary');
    check(flow.querySelector('.cs-seg-live') === null, 'terminal segment stays settled');
    return;
  }
  check(!message.querySelector('.cs-flow-summary'), 'live events dissolve the completion summary');
  check(flow.classList.contains('running'), 'live event restores running state');
  check(visible(text), 'reply text stays visible after resuming');
  check(!visible(tool), 'previous process segment folds behind the reply');
  check(visible(segHead), 'segment summary stays readable while running');
  segHead.click();
  check(visible(tool), 'segment head expands the individual rows');
  segHead.focus();
  dispatch({ type: 'chat.item', turnId: started.turnId, itemId: 'reply', kind: 'text', status: 'inProgress', payload: { delta: ' More detail.' } });
  check(visible(tool), 'user-opened segment survives further speech');
  check(document.activeElement === segHead, 'streaming must not steal disclosure focus');
  segHead.click();
  check(!visible(tool), 'segment head collapses rows again');
  check(visible(text), 'reply text remains visible after collapse');
}

app.whenReady().then(async () => {
  let window;
  const scenarios = [];
  try {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
    window = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
    } });
    await window.loadFile(path.join(root, 'src/renderer/index.html'));
    await Promise.race([bootReady, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Renderer boot timeout')), 10000); timer.unref();
    })]);
    for (const width of [1280, 600]) {
      window.setSize(width, 900);
      for (const state of ['default', 'started', 'expanded', 'collapsed', 'terminal']) {
        await window.webContents.executeJavaScript(`(${exercise.toString()})(${JSON.stringify({ cid, started, state })})`);
        scenarios.push({ width, state });
      }
    }
    assert.deepEqual(forbidden, [], `Forbidden execution streams: ${JSON.stringify(forbidden)}`);
    process.stdout.write(JSON.stringify({ ok: true, widths: [1280, 600], scenarios,
      streamRequests, streamChannels, executionRequests: forbidden.length, forbidden }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack, scenarios,
      streamRequests, streamChannels, executionRequests: forbidden.length, forbidden }) + '\n');
    process.exitCode = 1;
  } finally {
    window?.destroy();
    fs.rmSync(temporary, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
});
