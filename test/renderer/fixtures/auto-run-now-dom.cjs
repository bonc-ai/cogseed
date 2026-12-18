// Real automation cards and shared controls in Electron/Chromium. IPC is
// controlled here; dispatch/schedule invariants are covered by main tests.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'a4-auto-dom-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900 });
  const root = path.resolve(__dirname, '../../../src/renderer');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  await win.loadURL('data:text/html,<html><body></body></html>');
  for (const file of ['tokens.css', 'style.css', 'ui-components.css']) await win.webContents.insertCSS(read(file));
  await win.webContents.executeJavaScript(`
    window.__locales = ${JSON.stringify({ zh: JSON.parse(read('locales/zh.json')), en: JSON.parse(read('locales/en.json')) })};
    window.__lang = 'zh';
    window.getLang = () => __lang;
    window.t = (key, vars = {}) => {
      let text = __locales[__lang][key] || key;
      for (const [name, value] of Object.entries(vars)) text = text.replaceAll('{' + name + '}', value);
      return text;
    };
    window.createLogger = () => ({ warn() {}, info() {}, error() {} });
    window.escapeHtml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    window.__calls = [];
    window.__navigation = [];
    window.__toasts = [];
    window.cogseed = { invoke: async (channel, payload) => {
      __calls.push({channel, payload});
      return new Promise(resolve => { window.__resolve = resolve; });
    } };
    window.loadConversations = async () => {};
    window.setView = (...args) => __navigation.push(args);
    window.uiToast = (...args) => __toasts.push(args);
    window.uiConfirm = async () => true;
    window.uiAlert = async (...args) => __toasts.push(args);
    true;
  `);
  for (const file of ['modules/icons.js', 'modules/ui-button.js', 'modules/ui-status.js', 'modules/ui-card.js', 'modules/context-menu.js', 'modules/auto.js']) {
    await win.webContents.executeJavaScript(read(file) + ";true;");
  }
  const outcome = await win.webContents.executeJavaScript(`(async () => {
    const checks = [];
    const check = (name, ok) => checks.push({ name, ok: !!ok });
    _autoCurrentDevice = { id: 'local', name: 'This device' };
    const task = { id: 'at_1234abcd', title: '科技早报', enabled: false, content: '完整任务内容与技能配置不出现在卡片上', device_id: 'local', schedule: { type: 'daily', hour: 10, minute: 0 } };
    let edits = 0, changes = 0;
    const row = _autoRenderRow(task, { onEdit: () => edits++, afterChange: () => changes++ });
    document.body.style.padding = '24px';
    document.body.append(row);
    const trigger = row.querySelector('[data-act="more"]');
    const meta = () => row.querySelector('.ui-resource-card__description');
    const menu = () => document.querySelector('[role="menu"]');
    const run = () => menu().querySelector('[data-act="run-now"]');
    const key = (target, value, options = {}) => target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, ...options }));
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    check('shared compact card renders title and one metadata line', row.classList.contains('ui-resource-card--compact-row') && row.querySelector('h3').textContent === task.title && meta().textContent.includes('已暂停'));
    check('card has only the menu action, without details or content chips', row.querySelectorAll('button').length === 1 && !row.querySelector('.auto-row-convs, .auto-row-chips') && !row.textContent.includes(task.content));
    row.click();
    check('card body does not expand or open details', !menu() && row.querySelectorAll('button').length === 1);
    trigger.click();
    check('dropdown announces expansion and ordered operations', trigger.getAttribute('aria-expanded') === 'true' && [...menu().querySelectorAll('[role="menuitem"]')].map(b => b.textContent).join('|') === '立即运行|编辑|启用|删除');
    check('delete is destructive and separated from regular operations', menu().querySelector('[data-action="delete"]').classList.contains('ui-button--danger') && menu().querySelector('[role="separator"]'));
    check('paused tasks remain manually runnable', !run().disabled);
    run().click();
    check('run dispatches saved id once and dismisses menu', !menu() && __calls.length === 1 && __calls[0].channel === 'autoTasks.runNow' && __calls[0].payload.taskId === task.id);
    check('pending progress is visible on the card', meta().textContent.includes('正在启动…') && meta().getAttribute('aria-live') === 'polite');
    trigger.click();
    check('pending run is disabled with accessible loading state', run().disabled && run().getAttribute('aria-busy') === 'true');
    run().click();
    check('pending run cannot dispatch twice', __calls.length === 1);
    check('disabled run is skipped on initial focus', document.activeElement.dataset.action === 'edit');
    key(document.activeElement, 'End');
    check('End focuses last enabled item', document.activeElement.dataset.action === 'delete');
    key(document.activeElement, 'Home');
    check('Home skips disabled first action', document.activeElement.dataset.action === 'edit');
    key(document.activeElement, 'ArrowUp');
    check('arrow navigation wraps past disabled actions', document.activeElement.dataset.action === 'delete');
    key(document.activeElement, 'Escape', { isComposing: true });
    check('IME composition does not dismiss dropdown', !!menu());
    key(document.activeElement, 'Escape');
    check('Escape closes menu and returns focus', !menu() && document.activeElement === trigger && trigger.getAttribute('aria-expanded') === 'false');
    key(trigger, 'ArrowUp');
    check('ArrowUp opens dropdown at last item', document.activeElement.dataset.action === 'delete');
    key(document.activeElement, 'Tab');
    check('Tab dismisses menu before continuing native focus order', !menu() && document.activeElement === trigger);
    const duplicate = _autoRenderRow({ ...task }, {});
    document.body.append(duplicate);
    duplicate.querySelector('[data-act="more"]').click();
    check('both page scopes retain pending task state', run().disabled && duplicate.querySelector('.ui-resource-card__description').textContent.includes('正在启动…'));
    __lang = 'en'; _autoRepaintLabels();
    window.dispatchEvent(new Event('i18n-change'));
    check('language changes repaint metadata and dismiss stale menu', !menu() && meta().textContent.includes('Starting…'));
    duplicate._autoTask.title = 'edited while starting';
    __resolve({ ok: true, cid: 'result-conversation' }); await tick();
    check('dispatch completion preserves newer edits on other page copies', duplicate.querySelector('h3').textContent === 'edited while starting');
    check('successful run opens result and refreshes both cards', __navigation.at(-1)[1] === 'result-conversation' && changes === 1 && !meta().textContent.includes('Starting…') && !duplicate.querySelector('.ui-resource-card__description').textContent.includes('Starting…'));
    trigger.click(); run().click(); __resolve({ ok: false, error: 'send_not_ok' }); await tick();
    check('failed start shows feedback and card state', __toasts.at(-1)[1].variant === 'error' && row.dataset.state === 'error' && meta().textContent.includes('Failed to start'));
    trigger.click();
    check('failed start remains retryable', !run().disabled);
    const otherCards = Array.from({ length: 4 }, (_, i) => _autoRenderRow(
      { ...task, id: 'at_1234abc' + i, title: 'Other ' + i }, { onEdit() {}, afterChange() {} },
    ));
    document.body.append(...otherCards);
    check('only the failing card shows an error while the menu is open across five compact cards',
      [row, ...otherCards].every(card => card.matches('.ui-resource-card--compact-row'))
      && row.matches('[data-state="error"]') && otherCards.every(card => !card.matches('[data-state="error"]'))
      && menu() && trigger.getAttribute('aria-expanded') === 'true');
    otherCards.forEach(card => card.remove());
    run().click(); __resolve({ ok: true }); await tick();
    check('successful retry clears failure and shows delivery feedback', row.dataset.state === 'idle' && __toasts.at(-1)[0] === t('auto.run_delivered'));
    trigger.click(); menu().querySelector('[data-action="edit"]').click(); await tick();
    check('edit runs from dropdown with focus return', edits === 1 && !menu() && document.activeElement === trigger);
    trigger.click(); menu().querySelector('[data-action="toggle-enabled"]').click();
    check('enable sends existing mutation contract', __calls.at(-1).channel === 'autoTasks.setEnabled' && __calls.at(-1).payload.enabled === true);
    __resolve({ ok: true, task: { ...task, enabled: true } }); await tick();
    check('enable clears paused hint in both page scopes', !meta().textContent.includes('Paused') && changes === 3);
    trigger.click(); menu().querySelector('[data-action="delete"]').click(); await tick();
    check('delete preserves confirmation and existing IPC', __calls.at(-1).channel === 'autoTasks.delete');
    __resolve({ deleted: true }); await tick();
    const remote = _autoRenderRow({ ...task, id: 'at_1234abce', device_id: 'remote', device_name: 'Office PC' }, {});
    document.body.append(remote);
    remote.querySelector('[data-act="more"]').click();
    check('remote execution is visible with disabled explanatory run action', run().disabled && run().title === t('auto.run_device_mismatch') && remote.querySelector('.ui-resource-card__description').textContent.includes('Office PC') && !menu().querySelector('[data-action="edit"]').disabled);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    check('outside pointer dismisses dropdown', !menu());
    __lang = 'zh'; _autoRepaintLabels();
    const long = _autoRenderRow({ ...task, id: 'at_1234abcf', title: '', content: '汇总最近一天的邮件并整理问题和下一步行动'.repeat(12) }, {});
    document.body.append(long);
    for (const width of [900, 360]) {
      long.style.width = width + 'px';
      const button = long.querySelector('[data-act="more"]');
      const rect = long.getBoundingClientRect();
      check('long titles preserve two-line height and visible menu at ' + width + 'px', rect.height < 90 && button.getBoundingClientRect().right <= rect.right && getComputedStyle(long.querySelector('h3')).whiteSpace === 'nowrap');
    }
    // Cursor callers share the runtime and retain positioning/action semantics.
    let contextActions = 0;
    showContextMenu({ clientX: innerWidth - 1, clientY: innerHeight - 1 }, [
      { label: 'disabled', disabled: true, onClick() {} },
      { label: 'rename', onClick: () => contextActions++ },
    ]);
    const bounds = menu().getBoundingClientRect();
    check('cursor menus flip within the viewport', bounds.right <= innerWidth && bounds.bottom <= innerHeight);
    key(document.body, 'ArrowDown'); key(document.activeElement, 'Enter');
    check('cursor keyboard activation skips disabled item and closes menu', contextActions === 1 && !menu());
    const captureEscapes = [];
    const modalEscape = event => { if (event.key === 'Escape') captureEscapes.push(event.key); };
    document.addEventListener('keydown', modalEscape, true);
    trigger.click(); key(document.activeElement, 'Escape');
    check('menu Escape does not also close a parent dialog', !menu() && captureEscapes.length === 0);
    document.removeEventListener('keydown', modalEscape, true);
    trigger.click(); key(document.activeElement, 'ArrowDown'); key(document.activeElement, ' '); await tick();
    check('Space activates the focused edit action', edits === 2 && !menu());
    trigger.click(); key(document.activeElement, 'Tab', { shiftKey: true });
    check('Shift Tab closes menu and restores its focus origin', !menu() && document.activeElement === trigger);
    const callCount = __calls.length;
    uiConfirm = async () => false;
    trigger.click(); menu().querySelector('[data-action="delete"]').click(); await tick();
    check('cancelled deletion dispatches no mutation', __calls.length === callCount);
    // Real global/project page loaders both use the compact shared card.
    const globalList = document.createElement('div'); globalList.id = 'auto-list';
    const projectList = document.createElement('div'); projectList.id = 'project-auto-list';
    document.body.append(globalList, projectList);
    const originalInvoke = window.cogseed.invoke;
    window.cogseed.invoke = async (channel, payload) => {
      __calls.push({ channel, payload });
      if (channel === 'autoTasks.list') return { tasks: [{ ...task, project_id: 'p1' }] };
      throw new Error('unexpected list dependency: ' + channel);
    };
    await loadAutoList(true); await loadProjectAutoList('p1');
    check('global and project page integration uses the same two-line component', globalList.querySelector('.ui-resource-card--compact-row') && projectList.querySelector('.ui-resource-card--compact-row') && !globalList.querySelector('[data-act="run-now"]'));
    const globalTrigger = globalList.querySelector('[data-act="more"]'); globalTrigger.click();
    await loadAutoList(true);
    check('reloading page destroys its open menu and stale anchor', !menu() && globalTrigger.getAttribute('aria-expanded') === 'false');
    check('hidden task history is not fetched by page loaders', !__calls.slice(callCount).some(call => call.channel.includes('Conversation')));
    window.cogseed.invoke = originalInvoke;
    globalList.remove(); projectList.remove();
    row.style.width = '900px'; duplicate.remove(); remote.style.width = '900px';
    long.style.width = '900px';
    document.querySelectorAll('.auto-row').forEach(card => card.style.marginBottom = '12px');
    trigger.click();
    return { total: checks.length, failed: checks.filter(item => !item.ok) };
  })()`);
  // Chromium's native key defaults (synthetic DOM events cannot verify Tab).
  await win.webContents.executeJavaScript(`closeContextMenu(); document.querySelector('.auto-row [data-act="more"]').focus(); true;`);
  const inputKey = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await new Promise(resolve => setTimeout(resolve, 30));
  };
  await inputKey('Enter');
  const enterOpened = await win.webContents.executeJavaScript(`!!document.querySelector('[role="menu"]')`);
  await inputKey('Tab');
  const tabAdvanced = await win.webContents.executeJavaScript(`!document.querySelector('[role="menu"]') && document.activeElement === document.querySelectorAll('.auto-row [data-act="more"]')[1]`);
  await inputKey('Enter'); await inputKey('Tab', ['shift']);
  const shiftTabReturned = await win.webContents.executeJavaScript(`!document.querySelector('[role="menu"]') && document.activeElement === document.querySelector('.auto-row [data-act="more"]')`);
  if (!enterOpened || !tabAdvanced || !shiftTabReturned) outcome.failed.push({ name: 'native Enter and Tab/Shift Tab focus order', enterOpened, tabAdvanced, shiftTabReturned });
  outcome.total++;
  await win.webContents.executeJavaScript(`document.querySelector('.auto-row [data-act="more"]').click(); true;`);
  fs.writeFileSync('/tmp/cogseed-auto-cards.png', (await win.webContents.capturePage({ x: 0, y: 0, width: 1100, height: 330 })).toPNG());
  for (const file of ['modules/utils.js','modules/ui-form.js','modules/ui-modal.js','modules/ui-structure.js','modules/ui-empty.js','modules/ui-tabs.js','modules/personal-bot.js']) {
    await win.webContents.executeJavaScript(read(file) + ';true;');
  }
  const indexSource=read('index.html');
  const overlay=indexSource.slice(indexSource.indexOf('  <div class="modal-overlay ui-dialog-overlay ui-modal-overlay" id="auto-task-dialog-overlay"'),indexSource.indexOf('  <!-- Library "new directory" modal.'));
  await win.webContents.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', '<div id="panel-auto"></div>'+${JSON.stringify(overlay)});true;`);
  const a4 = await win.webContents.executeJavaScript(`(async()=>{
    const checks=[];const check=(name,ok)=>checks.push({name,ok:!!ok});const tick=()=>new Promise(r=>setTimeout(r,0));
    window.currentUserId='a4-account';window.currentView='auto';
    let assistant={agent_id:'a4-owner',name:'Owner'};window.getAutomationAssistant=()=>assistant;
    const calls=[];let finishSave;let failSave=false;
    window.cogseed.invoke=async(channel,payload)=>{
      calls.push({channel,payload});
      if(channel==='spaces.list')return {spaces:[{space_id:'space-a',name:'Space A'}]};
      if(channel==='autoTasks.create'||channel==='autoTasks.update')return new Promise(r=>finishSave=r);
      if(channel==='autoTasks.list')return {tasks:[]};
      throw new Error('unexpected A4 form channel '+channel);
    };
    openAutoTaskDialog();await tick();
    check('A4 new personal form paused with explicit null space and no background consent',!document.getElementById('auto-enabled-input').checked&&!document.getElementById('auto-personal-background').checked&&document.getElementById('auto-personal-space').value==='');
    check('A4 personal controls use production shared primitives',document.getElementById('auto-personal-policy').classList.contains('ui-native-select')&&document.getElementById('auto-personal-background').classList.contains('ui-checkbox'));
    assistant={agent_id:'changed-owner',name:'Changed'};
    document.getElementById('auto-task-input').value='bounded personal fixture';
    document.getElementById('auto-submit-btn').click();document.getElementById('auto-submit-btn').click();await tick();
    check('A4 save double click is blocked before the asynchronous template gate',calls.filter(c=>c.channel==='autoTasks.create').length===1);
    const personalCreatePayload=calls.find(c=>c.channel==='autoTasks.create')?.payload;
    check('A4 create retains captured stable assistant and timezone',personalCreatePayload?.enabled===false&&personalCreatePayload?.recipient.id==='a4-owner'&&personalCreatePayload?.personal_bot.agentId==='a4-owner'&&personalCreatePayload?.personal_bot.timezone===Intl.DateTimeFormat().resolvedOptions().timeZone&&!personalCreatePayload?.personal_bot.space_id);
    check('A4 save exposes busy state',document.getElementById('auto-submit-btn').disabled);
    finishSave({ok:false,error:'routine_grants_unsupported'});await tick();
    check('A4 main save error remains in actual form',!document.getElementById('auto-dialog-error').hidden&&!document.getElementById('auto-submit-btn').disabled);
    const edited={id:'at_a4000001',enabled:true,content:'edit fixture',schedule:{type:'daily',hour:9,minute:0},recipient:{kind:'agent',id:'a4-owner',name:'Owner'},personal_bot:{agentId:'a4-owner',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,space_id:'space-a',missed_run_policy:'ask',background_confirmed:true,grant_refs:['unknown-kept']}};
    openAutoTaskDialog({task:edited});await tick();
    check('A4 edit restores ask/background/space',document.getElementById('auto-personal-policy').value==='ask'&&document.getElementById('auto-personal-background').checked&&document.getElementById('auto-personal-space').value==='space-a');
    document.getElementById('auto-personal-policy').value='run_once';document.getElementById('auto-personal-policy').dispatchEvent(new Event('change'));
    document.getElementById('auto-personal-background').click();document.getElementById('auto-personal-space').value='';document.getElementById('auto-personal-space').dispatchEvent(new Event('change'));
    __lang='en';window.dispatchEvent(new Event('i18n-change'));
    check('A4 locale rerender keeps draft selections',document.getElementById('auto-personal-policy').value==='run_once'&&!document.getElementById('auto-personal-background').checked&&document.getElementById('auto-personal-space').value==='');
    document.getElementById('auto-submit-btn').click();await tick();const update=calls.findLast(c=>c.channel==='autoTasks.update')?.payload.updates;
    check('A4 off roundtrip keeps unknown grants for Main validation',update?.personal_bot.missed_run_policy==='run_once'&&update?.personal_bot.background_confirmed===false&&!update?.personal_bot.space_id&&update?.personal_bot.grant_refs[0]==='unknown-kept');
    finishSave({ok:false,error:'routine_grants_unsupported'});await tick();
    document.getElementById('auto-personal-background').click();document.getElementById('auto-personal-space').value='space-a';document.getElementById('auto-personal-space').dispatchEvent(new Event('change'));
    document.getElementById('auto-submit-btn').click();await tick();const on=calls.findLast(c=>c.channel==='autoTasks.update')?.payload.updates;
    check('A4 on roundtrip is explicit',on?.personal_bot.background_confirmed===true&&on?.personal_bot.space_id==='space-a');finishSave({ok:false,error:'synthetic'});await tick();_hideAutoDialog();
    openAutoTaskDialog({spaceId:'not-a-member'});await tick();check('A4 rejects unvalidated host space preselection',document.getElementById('auto-personal-space').value==='');_hideAutoDialog();
    // Stable trial intent survives an uncertain response; a second click only reconciles.
    const trial={...edited,id:'at_a4000002',personal_bot:{...edited.personal_bot,grant_refs:[]},device_id:'local'};
    const row=_autoRenderRow(trial,{});document.body.append(row);let finishTrial;const trialCalls=[];
    window.cogseed.invoke=async(channel,payload)=>{trialCalls.push({channel,payload});if(channel==='autoTasks.runNow')return new Promise(r=>finishTrial=r);if(channel==='personal_bot.reconcile_routine')return {checked:1,awaiting:1,resolved:0};if(channel==='personal_bot.routine_runs')return {runs:[{runKey:JSON.stringify(['trial',trialCalls[0].payload.requestId]),trigger:{kind:'trial',requestId:trialCalls[0].payload.requestId},phase:'awaiting_reconciliation'}],issues:[]};throw new Error(channel);};
    const pending=_autoRunNow(trial,{});check('A4 trial intent adds a bounded request id',typeof trialCalls[0]?.payload.requestId==='string'&&trialCalls[0].payload.requestId.length<=64);
    finishTrial({ok:false,error:'awaiting_reconciliation'});await pending;await _autoRunNow(trial,{});
    check('A4 uncertain retry only reconciles the same intent',trialCalls.filter(c=>c.channel==='autoTasks.runNow').length===1&&trialCalls.some(c=>c.channel==='personal_bot.reconcile_routine'));
    check('A4 unknown admission is never rendered completed',row.textContent.includes(t('personal_bot.routine_awaiting'))&&!row.textContent.includes(t('personal_bot.status.completed')));
    // Ordinary and messaging-style tasks retain their exact payload.
    window.cogseed.invoke=async(channel,payload)=>{trialCalls.push({channel,payload});return {ok:true};};
    await _autoRunNow({id:'at_a4000003',device_id:'local',recipient:{kind:'commander'}},{});
    await _autoRunNow({id:'at_a4000004',device_id:'local',recipient:{kind:'agent',id:'im-agent'}},{});
    check('A4 ordinary and messaging payloads have only saved task id',trialCalls.filter(c=>c.channel==='autoTasks.runNow').slice(-2).every(c=>Object.keys(c.payload).join()==='taskId'));
    // Actual production workbench controls: ask busy/refusal and exact root stop.
    currentView='conversation';_personalBotPane.cid='a4-cid';_personalBotPane.binding={agentId:'a4-owner'};
    _personalBotPane.routines=[{routineId:'at_a4000001',enabled:true,missedRunPolicy:'ask',decision:{runKey:'["time","2026-11-23T01:00:00.000Z"]',plannedAtUtc:'2026-11-23T01:00:00.000Z',generation:3},latestRun:{phase:'dispatched',executionStatus:'waiting_user',rootTaskId:'exact-root',conversationId:'a4-cid'}}];
    _personalBotPane.tasks=[{taskId:'wrong-root',conversationId:'a4-cid',status:'running'},{taskId:'exact-root',conversationId:'a4-cid',status:'waiting_user'}];
    const pane=document.createElement('div');pane.id='chat-side-workbench-body';document.body.append(pane);
    _personalBotPane.section='routines';_pbRenderPane();let confirm;uiConfirm=()=>new Promise(r=>confirm=r);
    const clicks=[];let finishStop;window.cogseed.invoke=async(channel,payload)=>{clicks.push({channel,payload});if(channel==='cogseed.task.action')return new Promise(r=>finishStop=r);if(channel==='personal_bot.routines')return {routines:_personalBotPane.routines};return {ok:true};};
    pane.querySelector('[data-personal-bot-replay-routine]').click();await tick();
    check('A4 production ask shows plan/generation and disables pending button',pane.textContent.includes('2026-11-23')&&pane.textContent.includes('3')&&pane.querySelector('[data-personal-bot-replay-routine]').disabled);
    confirm(false);await tick();check('A4 refused ask sends nothing',!clicks.some(c=>c.channel==='personal_bot.replay_routine'));
    uiConfirm=async()=>true;pane.querySelector('[data-personal-bot-task-action="abort"]').click();await tick();
    check('A4 production stop uses exact root among same-CID tasks',clicks.find(c=>c.channel==='cogseed.task.action')?.payload.taskId==='exact-root');
    check('A4 pending cancellation stays busy without optimistic terminal status',pane.querySelector('[data-personal-bot-task-action="abort"]').disabled&&pane.querySelector('[data-personal-bot-task-action="abort"]').getAttribute('aria-busy')==='true'&&!pane.textContent.includes(t('personal_bot.status.cancelled')));
    finishStop({ok:true});await tick();
    let late;window.cogseed.invoke=()=>new Promise(r=>late=r);const read=refreshPersonalBotRoutines();currentUserId='another-account';late({routines:[{routineId:'late'}]});await read;
    check('A4 production late account read discarded',_personalBotPane.routines[0]?.routineId!=='late');
    pane.remove();row.remove();_hideAutoDialog();return {total:checks.length,failed:checks.filter(c=>!c.ok)};
  })()`);
  outcome.total+=a4.total;outcome.failed.push(...a4.failed);
  const routineEvidence = await win.webContents.executeJavaScript(`(async()=>{
    const checks=[];const check=(name,ok)=>checks.push({name,ok:!!ok});const tick=()=>new Promise(r=>setTimeout(r,0));
    _pbDisposeWatch();window.currentUserId='evidence-account';window.currentView='conversation';window.currentCid='evidence-a';
    Object.assign(_personalBotPane,{cid:'evidence-a',version:_personalBotPane.version+1,section:'routines',binding:{agentId:'evidence-assistant'},tasks:[],roots:[],evidence:{},routinesError:'',error:'',loading:false});
    const routine=(rootTaskId,conversationId,generation)=>({routineId:'evidence-routine',generation,latestRun:{rootTaskId,conversationId,runKey:'routine-run-'+generation,generation,phase:'completed',executionStatus:'completed'}});
    let routines=[routine('exact-b','evidence-b',3)];_personalBotPane.routines=routines;
    const pane=document.createElement('div');pane.id='chat-side-workbench-body';document.body.append(pane);
    const pending=[];const evidenceCalls=[];
    window.cogseed.invoke=async(channel,payload)=>{
      if(channel==='cogseed.task.evidence'){evidenceCalls.push(payload);return new Promise(resolve=>pending.push({payload,resolve}));}
      if(channel==='personal_bot.routines')return {routines};
      if(channel==='cogseed.task.conversation')return {conversationId:'evidence-a',roots:[],tasks:[{taskId:'different-a',conversationId:'evidence-a',status:'running'}]};
      if(channel==='personal_bot.list_rules')return {rules:[]};
      if(channel==='personal_bot.binding')return {binding:{agentId:'evidence-assistant'}};
      throw new Error('unexpected routine evidence channel: '+channel);
    };
    const button=root=>pane.querySelector('[data-personal-bot-evidence="'+root+'"]');
    const body=root=>pane.querySelector('[data-personal-bot-evidence-body="'+root+'"]');
    const text=root=>body(root)?.textContent||'';
    const resolveEvidence=data=>{const next=pending.shift();if(!next)throw new Error('routine evidence click did not request a receipt');next.resolve(data);};
    _pbRenderPane();button('exact-b')?.click();await tick();
    check('A4 evidence real cross-CID button shows visible loading body',text('exact-b').includes(t('personal_bot.evidence_loading'))&&evidenceCalls[0]?.taskId==='exact-b');
    resolveEvidence({ok:false,error:'synthetic receipt read failure'});await tick();
    check('A4 evidence cross-CID failure is visible and retryable',text('exact-b').includes(t('personal_bot.evidence_failed'))&&!button('exact-b')?.disabled);
    button('exact-b')?.click();await tick();
    check('A4 evidence retry shows loading in the same routine body',text('exact-b').includes(t('personal_bot.evidence_loading'))&&pending[0]?.payload.taskId==='exact-b');
    resolveEvidence({ok:true,pages:[{url:'https://example.com/ROUTINE-CROSS-CID-SENTINEL'}]});await tick();
    check('A4 evidence success renders original evidence body in routine card',text('exact-b').includes('ROUTINE-CROSS-CID-SENTINEL')&&body('exact-b')?.closest('.chat-side-workbench-rule')&&button('exact-b')?.getAttribute('aria-expanded')==='true');
    await refreshPersonalBotWorkbench({refreshBinding:false});
    check('A4 evidence cross-CID body survives current-CID task refresh without borrowing another task',text('exact-b').includes('ROUTINE-CROSS-CID-SENTINEL')&&!pane.textContent.includes('DIFFERENT-A-SENTINEL')&&evidenceCalls.every(call=>call.taskId==='exact-b'));
    // Same-CID evidence uses the exact same original button/body/RPC path.
    routines=[routine('exact-a','evidence-a',4)];await refreshPersonalBotRoutines();
    check('A4 evidence obsolete cross-CID cache is removed when verified root changes',!_personalBotPane.evidence['exact-b']&&!body('exact-b'));
    button('exact-a')?.click();await tick();resolveEvidence({ok:true,pages:[{url:'https://example.com/ROUTINE-SAME-CID-SENTINEL'}]});await tick();
    check('A4 evidence same-CID body is visible',text('exact-a').includes('ROUTINE-SAME-CID-SENTINEL'));
    // Collapse, reopen, then withdraw the owning proof while the response waits.
    button('exact-a')?.click();await tick();button('exact-a')?.click();await tick();
    routines=[{routineId:'evidence-routine',generation:4,latestRun:{runKey:'routine-run-4',generation:4,phase:'awaiting_reconciliation'}}];await refreshPersonalBotRoutines();
    resolveEvidence({ok:true,pages:[{url:'https://example.com/UNKNOWN-STALE-SENTINEL'}]});await tick();
    check('A4 evidence unknown proof destroys expansion and rejects pending old-root response',!_personalBotPane.evidence['exact-a']&&!body('exact-a')&&!pane.textContent.includes('UNKNOWN-STALE-SENTINEL'));
    routines=[routine('exact-a','evidence-a',4)];await refreshPersonalBotRoutines();button('exact-a')?.click();await tick();
    routines=[routine('replacement-b','evidence-b',5)];await refreshPersonalBotRoutines();
    resolveEvidence({ok:true,pages:[{url:'https://example.com/REPLACED-STALE-SENTINEL'}]});await tick();
    check('A4 evidence replaced root cannot display previous pending response',!_personalBotPane.evidence['exact-a']&&!pane.textContent.includes('REPLACED-STALE-SENTINEL'));
    button('replacement-b')?.click();await tick();resolveEvidence({ok:true,pages:[{url:'https://example.com/REPLACEMENT-EXACT-SENTINEL'}]});await tick();
    check('A4 evidence replacement opens only its exact current body',text('replacement-b').includes('REPLACEMENT-EXACT-SENTINEL')&&evidenceCalls.at(-1).taskId==='replacement-b');
    pane.remove();_pbDisposeWatch();return {total:checks.length,failed:checks.filter(c=>!c.ok)};
  })()`);
  outcome.total+=routineEvidence.total;outcome.failed.push(...routineEvidence.failed);
  const routineSnapshots = await win.webContents.executeJavaScript(`(async()=>{
    const checks=[];const check=(name,ok)=>checks.push({name,ok:!!ok});const tick=()=>new Promise(r=>setTimeout(r,0));
    _pbDisposeWatch();window.currentUserId='snapshot-account';window.currentView='conversation';window.currentCid='snapshot-a';
    Object.assign(_personalBotPane,{cid:'snapshot-a',version:_personalBotPane.version+1,section:'routines',binding:{agentId:'snapshot-assistant'},tasks:[],roots:[],evidence:{},routinesError:'',error:'',loading:false});
    const bPath='/synthetic/routine-b-only/screenshot.png',aPath='/synthetic/ordinary-a-only/screenshot.png';
    let routines=[{routineId:'snapshot-routine',generation:3,latestRun:{rootTaskId:'snapshot-root',conversationId:'snapshot-b',runKey:'snapshot-run',generation:3,phase:'completed',executionStatus:'completed'}}];_personalBotPane.routines=routines;
    const pane=document.createElement('div');pane.id='chat-side-workbench-body';document.body.append(pane);
    const stats=[],previews=[],toasts=[];let deferStat=false,finishStat;
    window.openSideBrowser=(...args)=>{previews.push(args);return true;};window.uiToast=(...args)=>toasts.push(args);
    window.cogseed.invoke=async(channel,payload)=>{
      if(channel==='cogseed.task.evidence')return {ok:true,snapshots:[{kind:'screenshot',path:payload.taskId==='plain-a'?aPath:bPath,exists:true}]};
      if(channel==='workspace.statPath'){
        stats.push(payload);if(deferStat)return new Promise(r=>finishStat=r);
        const allowed=payload.cid==='snapshot-b'&&payload.path===bPath||payload.cid==='snapshot-a'&&payload.path===aPath;
        return allowed?{exists:true,isFile:true,path:payload.path}:{exists:false};
      }
      if(channel==='personal_bot.routines')return {routines};
      throw new Error('unexpected snapshot fixture channel '+channel);
    };
    _pbRenderPane();pane.querySelector('[data-personal-bot-evidence="snapshot-root"]').click();await tick();
    const shot=()=>pane.querySelector('[data-personal-bot-snapshot]');
    check('A4 snapshot actual routine evidence contains original screenshot button',!!shot()&&shot().textContent.includes('screenshot.png'));
    shot()?.click();await tick();
    check('A4 snapshot cross-CID stat uses exact verified B context',stats.at(-1)?.cid==='snapshot-b'&&stats.at(-1)?.path===bPath);
    check('A4 snapshot cross-CID preview receives B while current pane remains A',previews.at(-1)?.[0]===bPath&&previews.at(-1)?.[1]===''&&previews.at(-1)?.[2]?.cid==='snapshot-b'&&_personalBotPane.cid==='snapshot-a');
    deferStat=true;const previewBefore=previews.length,toastBefore=toasts.length;
    shot()?.click();await tick();routines=[{routineId:'snapshot-routine',latestRun:{phase:'awaiting_reconciliation'}}];await refreshPersonalBotRoutines();
    if(!finishStat)throw new Error('snapshot button must start deferred stat before owner withdrawal');
    finishStat({exists:true,isFile:true,path:bPath});await tick();
    check('A4 snapshot withdrawn proof suppresses a late preview and feedback',previews.length===previewBefore&&toasts.length===toastBefore);
    deferStat=false;_personalBotPane.section='tasks';_personalBotPane.tasks=[{taskId:'plain-a',conversationId:'snapshot-a',status:'completed'}];_personalBotPane.roots=null;_pbRenderPane();
    pane.querySelector('[data-personal-bot-evidence="plain-a"]').click();await tick();shot()?.click();await tick();
    check('A4 snapshot ordinary task keeps its current legal A stat and preview context',stats.at(-1)?.cid==='snapshot-a'&&stats.at(-1)?.path===aPath&&previews.at(-1)?.[0]===aPath&&previews.at(-1)?.[2]?.cid==='snapshot-a'&&_personalBotPane.cid==='snapshot-a');
    pane.remove();_pbDisposeWatch();return {total:checks.length,failed:checks.filter(c=>!c.ok)};
  })()`);
  outcome.total+=routineSnapshots.total;outcome.failed.push(...routineSnapshots.failed);
  console.log(JSON.stringify(outcome));
  win.destroy();fs.rmSync(profile,{recursive:true,force:true});
  app.exit(outcome.failed.length ? 1 : 0);
}).catch(error => { console.error(error); fs.rmSync(profile,{recursive:true,force:true});app.exit(1); });
