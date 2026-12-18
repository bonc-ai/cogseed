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
const completedCid = 'completed-assistant-fixture';
const completedTurn = 'cogseed-exec-fixture';
const completedReopen = process.argv.includes('--completed-reopen');
const assistant = 'assistant-fixture';
const tool = { id: 'write-call', name: 'write_file', arguments: { path: 'todos.md' } };
const writeStarted = { type: 'event', event: { stream: 'tool', data: { ...tool, phase: 'start' } } };
const messageTerminal = process.argv.includes('--message-terminal');
const nativeProcess = process.argv.includes('--native-process') || messageTerminal;
const currentStatus = process.argv.includes('--current-status');
const nativeReads = new Map();
const nativeCases = [1280, 600].flatMap(width => ['completed', 'failed', 'waiting_user', 'cancelled'].map(status => {
  const cid = `native-process-${width}-${status}`;
  const turnId = `cogseed-exec-${width}-${status}`;
  const runtime = (kind, data = {}) => ({ type: 'event', event: { stream: 'runtime', data: { ...data, kind } } });
  const process = [runtime('task.started')];
  if (status !== 'completed') process.push(writeStarted,
    { type: 'event', event: { stream: 'tool', data: { ...tool, phase: 'end', isError: status === 'failed', error: 'fixture file error' } } });
  if (status !== 'completed') process.push(runtime(`task.${status}`, status === 'failed' ? { error: 'fixture task failure' } : {}));
  if (messageTerminal) {
    process.splice(0, process.length, ...(width === 1280 ? [
      {type:'turn',turn:{type:'chat.turn.started',turnId}},
      {type:'chatItem',item:{type:'chat.item',turnId,itemId:'write-call',kind:'toolExecution',status:'completed',payload:{toolName:'write_file',argsSummary:'todos.md'}}},
      {type:'turn',turn:{type:'chat.turn.completed',turnId,status:'completed'}},
    ] : [writeStarted,{type:'event',event:{stream:'tool',data:{...tool,phase:'end'}}}]));
  }
  return { width, status, cid, turnId, messageTerminal, reply: { id: `reply-${cid}`, from: 'assistant-fixture', text: '验收1128：42',
    ts: '2026-11-28T00:00:00Z', turn_id: turnId, turn_end: true,
    terminal_status: status === 'waiting_user' ? 'waiting_input' : status, process } };
}));

if(messageTerminal) for(const width of [1280,600]) for(const variant of ['legacy-kind','legacy-code','unknown-status','cancelled-failure']) {
  const base=nativeCases.find(row=>row.width===width&&row.status==='failed');
  const cid=`native-process-${width}-${variant}`;
  const reply={...base.reply,id:`reply-${cid}`,terminal_status:variant==='unknown-status'?'unknown':variant==='cancelled-failure'?'cancelled':undefined,
    ...(variant==='legacy-kind'?{failure_kind:'runtime'}:{failure_code:'fixture_failure'})};
  nativeCases.push({...base,cid,variant,status:variant==='cancelled-failure'?'cancelled':'failed',reply});
}
const retryRequests=[];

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
// Routine streams belong to the mounted routine page only.
const observerChannels = new Set(['sessionImport.events', 'cogseed.dashboard.watch']);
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
  if(messageTerminal && channel==='groupChat.retryRun'){retryRequests.push(payload);return {ok:true};}
  if (currentStatus && channel === 'conversations.list') return {ok:true,conversations:[{conversation_id:'status-fixture',title:'运行状态展示',kind:'normal'}]};
  if (channel === 'conversations.history' && nativeProcess) {
    const scenario = nativeCases.find(row => row.cid === payload.cid);
    if (scenario) {
      const count = nativeReads.get(scenario.cid) || 0;
      nativeReads.set(scenario.cid, count + 1);
      return { ok: true, conversation: { cid: scenario.cid, processing: false, backend_active: false, in_flight: [], active_turns: [] },
        history: count ? [scenario.reply] : [], next_cursor: null };
    }
  }
  if (channel === 'conversations.history' && payload.cid === completedCid) return { ok: true,
    conversation: { cid: completedCid, processing: false, backend_active: false, in_flight: [], active_turns: [] },
    history: [{ id: 'completed-reply', from: assistant, text: 'Saved final answer.', ts: '2026-11-06T10:00:10.000Z',
      turn_id: completedTurn, turn_end: true, terminal_status: 'completed',
      process: [writeStarted, { type: 'event', event: { stream: 'tool', data: { ...tool, phase: 'end' } } }] }],
    next_cursor: null };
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

// Receives the UI DTO shape covered by the Main compatibility tests. Live
// events use the same native process envelopes as the production projection.
async function exerciseMessageTerminal({cid,reply,status}) {
  currentCid=cid;
  document.querySelectorAll('.panel').forEach(panel=>panel.classList.remove('active'));
  document.getElementById('panel-conversation').classList.add('active');
  chatStreamReset();
  await loadConversationHistory(cid);
  await loadConversationHistory(cid);
  const history=document.getElementById('chat-history');
  const flow=history.querySelector('.cs-flow');
  const expected=status==='completed'?'done':status==='waiting_user'?'waiting_input':status;
  if(!flow?.classList.contains(expected))throw new Error(cid+': authoritative message terminal lost: '+flow?.className);
  const label=flow._csBadge?.querySelector('.cs-badge-label')?.textContent || '';
  if(status!=='completed'&&!label.includes(t(status==='waiting_user'?'chat.stream_waiting_input':'chat.stream.current_'+(status==='cancelled'?'cancelled':status))))throw new Error(cid+': incorrect badge '+label);
  if(!flow.textContent.includes('todos.md'))throw new Error(cid+': original tool evidence lost');
  if(status!=='cancelled') return;
  const host=document.createElement('div');host.innerHTML=_renderRunSummaryHtml({missing:[{agent_id:'form',terminal:'blocked',reason:'waiting_user'}]},'summary');history.appendChild(host);
  if(host.querySelector('.is-missing,[data-run-summary-retry]'))throw new Error(cid+': waiting summary is failure/retry');
  if(!host.textContent.includes(t('chat.stream_waiting_input')))throw new Error(cid+': waiting summary status missing');
  const mixed={missing:[{agent_id:'form',terminal:'blocked',reason:'waiting_user'},{agent_id:'failed',terminal:'failed',reason:'runtime'}]};
  host.innerHTML=_renderRunSummaryHtml(mixed,'summary');
  _hydrateRunSummary(host,cid,'summary',mixed);
  const button=host.querySelector('[data-run-summary-retry]');
  if(!button || !host.querySelector('.is-missing'))throw new Error(cid+': failure retry lost in mixed summary');
  button.click();await new Promise(resolve=>setTimeout(resolve,0));
}

async function exerciseNativeProcess({ cid, turnId, reply, status }) {
  const check = (ok, message) => { if (!ok) throw new Error(`${cid}: ${message}`); };
  const history = document.getElementById('chat-history');
  currentCid = cid;
  document.querySelectorAll('.panel').forEach(panel => panel.classList.remove('active'));
  document.getElementById('panel-conversation').classList.add('active');
  window.chatStreamReset();
  await loadConversationHistory(cid);
  // Use the original observer's account/lifecycle provenance, now mandatory.
  const slowSwitchScope = _captureSlowSwitchEventScope();
  const process = data => _handleGroupBusEvent(cid, null, { type: 'process', actor: reply.from, turn_id: turnId, data }, {slowSwitchScope});
  process(reply.process[0]);
  for (const text of ['验收', '1128', '：', '4', '2']) process({ type: 'delta', text });
  const finalUntil = Date.now() + 2000;
  while (history.querySelector('[data-role="final"]')?.textContent !== reply.text && Date.now() < finalUntil) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  check(history.querySelector('[data-role="final"]')?.textContent === reply.text, 'live fragments must form one reply: '+JSON.stringify({actual:history.querySelector('[data-role="final"]')?.textContent,expected:reply.text}));
  check(!Array.from(history.querySelectorAll('.stream-process-line')).some(row => /task\.|[{}]|验收|1128/.test(row.textContent)), 'live operation rows must not contain JSON or tokens');
  for (const item of reply.process.slice(1)) process(item);
  _handleGroupBusEvent(cid, null, { type: 'message', turn_end: true, msg: reply }, {slowSwitchScope});
  check(history.querySelectorAll('.chat-message.assistant').length === 1, 'terminal reply replaces its live placeholder');
  check((history.textContent.match(/验收1128：42/g) || []).length === 1, 'terminal reply body appears once');
  if (status !== 'completed') check(history.textContent.includes('todos.md'), 'terminal tool evidence remains');
  if (status === 'failed') check(history.textContent.includes('fixture task failure'), 'live failure detail remains');
  // Off-screen events must not modify the current conversation's DOM.
  currentCid = 'other-native-conversation';
  const before = history.innerHTML;
  process({ type: 'delta', text: 'FOREIGN-CID-OUTPUT' });
  check(history.innerHTML === before, 'another cid must not receive native output');
  currentCid = cid;
  await loadConversationHistory(cid);
  check(history.querySelectorAll('.chat-message.assistant').length === 1, 'reopen retains one final message');
  check((history.textContent.match(/验收1128：42/g) || []).length === 1, 'reopened body appears once');
  check(!Array.from(history.querySelectorAll('.stream-process-line, .cs-row-think')).some(row => /task\.|[{}]|验收|1128/.test(row.textContent)), 'reopen has no raw lifecycle JSON or token rows');
  if (status !== 'completed') {
    const expected = status === 'waiting_user' ? 'waiting_input' : status;
    const flow = history.querySelector(`.cs-flow.${expected}`);
    check(flow && flow.querySelector('.cs-toolExecution')?.textContent.includes('todos.md'), 'tool-bearing terminal status survives replay');
    check(flow._csBadge?.getBoundingClientRect().width > 0, 'terminal badge remains visible');
    if (flow.dataset.csCollapsed === '1') flow._csBadge?.click();
    if (status === 'failed') check(flow.textContent.includes('fixture task failure') && flow.textContent.includes('fixture file error'), 'replay preserves task and tool errors');
  }
}

async function exerciseCompletedReopen({ completedCid, completedTurn, assistant, writeStarted }) {
  currentCid = 'another-conversation';
  // The observer can buffer work while this conversation is off-screen.
  _handleGroupBusEvent(completedCid, null, {
    type: 'process', actor: assistant, turn_id: completedTurn, data: writeStarted,
  });
  currentCid = completedCid;
  await loadConversationHistory(completedCid);
  const history = document.getElementById('chat-history');
  const saved = history.querySelector('[data-msg-id="completed-reply"]');
  if (!saved?.querySelector('.chat-bubble')?.textContent.includes('Saved final answer.')) {
    throw new Error('reopen must render the saved final answer');
  }
  if (history.querySelectorAll('.chat-message.assistant').length !== 1 || isConvPending(completedCid)) {
    throw new Error('buffered process must not recreate a running assistant after idle history loads');
  }
  const sendChatEvent = data => _handleStreamEvent(completedCid, null, {
    type: 'event', event: { stream: 'chat', data },
  }, { actorIdentity: true });
  const sendTool = turnId => {
    sendChatEvent({ type: 'chat.turn.started', turnId, actorId: assistant });
    sendChatEvent({ type: 'chat.item', turnId, itemId: 'write-call', kind: 'toolExecution',
      status: 'inProgress', payload: { toolName: 'write_file', argsSummary: '{"path":"todos.md"}' } });
  };
  _handleGroupBusEvent(completedCid, null, {
    type: 'state_changed', state: { status: 'running', in_flight: [assistant] },
    active_turns: [{ actor: assistant, turn_id: completedTurn }],
  });
  sendTool(completedTurn);
  if (history.querySelectorAll('.chat-message.assistant').length !== 1 || history.querySelector('.cs-flow.running')
      || !saved.querySelector('.cs-flow.done .cs-toolExecution')?.textContent.includes('todos.md')) {
    throw new Error('a delayed write_file must leave only the saved reply and completed tool history');
  }
  sendTool('new-turn');
  if (history.querySelectorAll('.chat-message.assistant').length !== 2 || !history.querySelector('.cs-flow.running')) {
    throw new Error('a new turn by the same assistant must still render its running tool');
  }
}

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
  const body = flow.querySelector('.cs-flow-body');
  const badge = message.querySelector('.cs-badge');
  const tool = body.querySelector('.cs-toolExecution');
  check(getComputedStyle(body).display === 'none', 'history starts collapsed');
  check(tool?.textContent.includes('minutes.md'), 'production tool summary is rendered');
  const dispatch = data => _handleStreamEvent(cid, message, { type: 'event', event: { stream: 'chat', data } });
  if (state === 'expanded' || state === 'collapsed') {
    badge.focus();
    badge.click();
    if (state === 'collapsed') badge.click();
  }
  if (state === 'started') dispatch(started);
  if (state === 'terminal') dispatch({ type: 'chat.turn.completed', turnId: started.turnId, status: 'completed' });
  dispatch({ type: 'chat.item', turnId: started.turnId, itemId: 'reply', kind: 'text', status: 'inProgress',
    payload: { delta: 'The **minutes** are ready for confirmation.' } });
  await new Promise(requestAnimationFrame);
  const text = body.querySelector('.cs-text');
  check(text?.textContent.includes('The minutes are ready for confirmation.'), 'live reply must reach the same history flow');
  check(message.querySelectorAll('.cs-flow').length === 1, 'live event must reuse the replayed flow');
  if (state === 'terminal') {
    check(!visible(text) && !flow.classList.contains('running'), 'late event must not revive or expand a terminal flow');
    check(!badge.querySelector('.cs-badge-live'), 'terminal badge stays settled');
    return;
  }
  check(flow.classList.contains('running'), 'live event restores running state');
  check(visible(text) === (state !== 'collapsed'), 'reply visibility must follow default or explicit user disclosure');
  check(badge.getAttribute('aria-expanded') === String(state !== 'collapsed'), 'disclosure accessibility state matches the visible body');
  if (state === 'expanded' || state === 'collapsed') {
    check(document.activeElement === badge, 'streaming must not steal disclosure focus');
  }
  if (state === 'default' || state === 'started') {
    check(visible(tool), 'default live upgrade exposes the complete process');
    badge.click();
    check(!visible(tool) && !visible(text), 'badge collapses both tools and reply');
    badge.click();
    check(visible(tool) && visible(text), 'badge reopens the complete process');
    badge.click();
    dispatch({ type: 'chat.item', turnId: started.turnId, itemId: 'reply', kind: 'text', status: 'inProgress', payload: { delta: ' More detail.' } });
    check(!visible(text), 'subsequent events preserve explicit collapse');
  } else if (state === 'expanded') {
    check(visible(tool), 'explicit expansion keeps tool details visible');
  }
}

async function exerciseCurrentStatus() {
  const check=(ok,message)=>{if(!ok)throw new Error(message);};
  setView('conversation','status-fixture',{skipLoad:true});
  chatStreamReset();
  const history=document.querySelector('#chat-history');history.replaceChildren();
  const message=document.createElement('div');message.className='chat-message assistant';
  const header=document.createElement('div');header.className='chat-msg-header';
  const name=document.createElement('span');name.className='chat-msg-from';name.textContent='社区助手';
  const time=document.createElement('span');time.className='chat-msg-time';time.textContent='2026-12-02 17:06';
  header.append(name,time);const bubble=document.createElement('div');bubble.className='chat-bubble';message.append(header,bubble);history.append(message);
  const event=(value)=>chatStreamHandleEvent('status-fixture',message,{turnId:'status-turn',...value},{actorId:'community',actorName:'社区助手',collapseByDefault:true});
  event({type:'chat.turn.started'});
  const flow=message.querySelector('.cs-flow');
  const row=()=>flow.querySelector('.cs-current-status');const text=()=>row().textContent;
  for(let i=0;i<8;i++)event({type:'chat.item',itemId:'done-'+i,kind:'toolExecution',status:'completed',payload:{toolName:'read_file'}});
  event({type:'chat.item',itemId:'active',kind:'toolExecution',status:'inProgress',payload:{toolName:'read_file',argsSummary:'SECRET_INPUT_DO_NOT_COPY'}});
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  check(currentView==='conversation'&&document.getElementById('panel-conversation').classList.contains('active'),'status conversation remains visible after pending navigation');
  check(flow.dataset.csCollapsed==='1','worker process remains collapsed');
  check(row().parentNode===flow&&row().getBoundingClientRect().height>0,'current work remains visible outside details');
  check(text().includes(t('chat.stream.current_read')),'actual running read action');
  check(!text().includes('SECRET_INPUT'),'arguments are not copied');
  check(message.querySelector('.cs-badge-tools').textContent===t('chat.activity_tools',{n:9}),'count remains visible');
  const bounds=message.querySelector('.cs-badge').getBoundingClientRect();
  const statusBounds=row().getBoundingClientRect();
  check(statusBounds.top>=bounds.bottom-1,'current work is below summary');
  check(statusBounds.right<=innerWidth+1&&document.documentElement.scrollWidth<=innerWidth+1,'status fits viewport');
  const badge=message.querySelector('.cs-badge');
  const labels=['.cs-badge-label','.cs-badge-elapsed','.cs-badge-tools'].map(selector=>{const e=badge.querySelector(selector);return {selector,width:e.clientWidth,scroll:e.scrollWidth};});
  check(labels.every(x=>x.scroll<=x.width+1),'badge status, time and count fit without clipping: '+JSON.stringify(labels));
  return {width:innerWidth,status:text(),labels,belowSummary:true,collapsed:true};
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
    if (currentStatus) {
      window.webContents.debugger.attach();
      for (const width of [1280,600]) {
        await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
        const report=await window.webContents.executeJavaScript(`(${exerciseCurrentStatus.toString()})()`);
        scenarios.push(report);
        const shot=await window.webContents.debugger.sendCommand('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
        fs.writeFileSync(path.join(temporary, 'status-'+width+'.png'),Buffer.from(shot.data,'base64'));
        await window.webContents.executeJavaScript(`(()=>{
          const message=document.querySelector('#chat-history .chat-message');const flow=message.querySelector('.cs-flow');
          const event=value=>chatStreamHandleEvent('status-fixture',message,{turnId:'status-turn',...value});
          const text=()=>flow.querySelector('.cs-current-status').textContent;
          event({type:'chat.item',itemId:'parallel',kind:'toolExecution',status:'inProgress',payload:{toolName:'bash'}});
          if(!text().includes('2'))throw new Error('parallel active count');
          event({type:'chat.item',itemId:'parallel',kind:'toolExecution',status:'completed',payload:{toolName:'bash'}});
          if(!text().includes(t('chat.stream.current_read')))throw new Error('remaining read stays active');
          event({type:'chat.item',itemId:'active',kind:'toolExecution',status:'completed',payload:{toolName:'read_file'}});
          if(!text().includes(t('chat.stream.current_continuing')))throw new Error('tool ended is not still running');
          event({type:'chat.turn.completed',status:'waiting_input'});
          if(!text().includes(t('chat.stream.current_waiting')))throw new Error('waiting status');
          event({type:'chat.item',itemId:'late',kind:'toolExecution',status:'inProgress',payload:{toolName:'bash'}});
          if(!text().includes(t('chat.stream.current_waiting')))throw new Error('late tool revives waiting terminal');
        })()`);
      }
    } else if (nativeProcess) {
      for (const scenario of nativeCases) {
        window.setSize(scenario.width, 900);
        await window.webContents.executeJavaScript(`(${(messageTerminal ? exerciseMessageTerminal : exerciseNativeProcess).toString()})(${JSON.stringify(scenario)})`);
        scenarios.push({ width: scenario.width, state: scenario.status, ...(scenario.variant ? {variant:scenario.variant}:{}) });
      }
    } else if (completedReopen) {
      await window.webContents.executeJavaScript(`(${exerciseCompletedReopen.toString()})(${JSON.stringify({
        completedCid, completedTurn, assistant, writeStarted,
      })})`);
    } else {
      for (const width of [1280, 600]) {
        window.setSize(width, 900);
        for (const state of ['default', 'started', 'expanded', 'collapsed', 'terminal']) {
          await window.webContents.executeJavaScript(`(${exercise.toString()})(${JSON.stringify({ cid, started, state })})`);
          scenarios.push({ width, state });
        }
      }
    }
    assert.deepEqual(forbidden, [], `Forbidden execution streams: ${JSON.stringify(forbidden)}`);
    process.stdout.write(JSON.stringify({ ok: true, completedReopen, nativeProcess, messageTerminal, currentStatus, widths: [1280, 600], scenarios,
      streamRequests, streamChannels, retryRequests, executionRequests: forbidden.length, forbidden }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack, scenarios,
      streamRequests, streamChannels, retryRequests, executionRequests: forbidden.length, forbidden }) + '\n');
    process.exitCode = 1;
  } finally {
    window?.destroy();
    fs.rmSync(temporary, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
});
