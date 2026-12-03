// Production page, controls, event delegation and preload; synthetic nightly IPC only.
// No KSTAR service, user data or model is loaded by this fixture.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cognition-scan-now-'));
app.setPath('userData', path.join(temporary, 'electron'));
const table = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8'));
let completeBoot;
let runCalls = 0, stopCalls = 0, readRunCalls = 0, updateCalls = [];
let settings = { enabled: true, nightlyStart: '01:00', nightlyEnd: '05:00',
  modelCandidates: [{ provider: 'synthetic-one', model: 'glm-5.2' }, { provider: 'synthetic-two', model: 'gpt-5.1' }] };
const modelSelection = { configured: [
  { provider: 'synthetic-one', model: 'glm-5.2', label: '智谱 · glm-5.2', available: true, configured: true },
  { provider: 'synthetic-two', model: 'gpt-5.1', label: 'OpenAI · gpt-5.1', available: true, configured: true },
] };
const counts = (o = {}) => ({ scanned: 0, evaluated: 0, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0,
  conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0, ...o });
let runtime = { running: false, total: 0, done: 0, stopRequested: false };
let fastRunNext = false;
let lastRun = null;
let recentRuns = [];
const historicalRun = {
  id: 'run-history', runId: 'run-history', trigger: 'nightly', startedAt: '2026-01-01T01:00:00.000Z',
  finishedAt: '2026-01-01T01:10:00.000Z', counts: counts({ scanned: 3, evaluated: 1, awaiting: 1 }),
  items: [{ requirementId: 'r-history', title: '历史轮任务', outcome: 'awaiting_confirmation', reasons: [], targets: [{ kind: 'ontology', candidateId: 'c-history', status: 'awaiting_confirmation' }], at: '2026-01-01T01:01:00.000Z' }],
};
const windowStatus = () => ({ state: runtime.running ? 'running' : 'scheduled', withinWindow: false, nextRunAt: '2026-01-02T01:00:00.000Z' });
const bootReady = new Promise(resolve => { completeBoot = resolve; });
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables: { zh: table } }; });
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'user.init') return { ok: true, user_id: 'synthetic-scan-user' };
  if (channel === 'prefs.getOnboarding' || channel === 'prefs.getTourCompleted') return { ok: true, completed: true };
  if (channel === 'config.getLanguage' || channel === 'config.getUiLanguage') return { ok: true, language: 'zh' };
  if (channel === 'log.record') {
    if (payload?.module === 'boot' && /^boot total/.test(payload.message)) completeBoot();
    return { ok: true };
  }
  if (channel === 'kstar.nightly.status') return {
    ok: true, now: new Date().toISOString(), settings, window: windowStatus(), runtime, lastRun, recentRuns,
    modelSelection, model: { configured: true, channel: 'api', apiConfigured: true },
  };
  if (channel === 'kstar.nightly.settings.update') {
    updateCalls.push(payload); settings = { ...settings, ...payload }; return { ok: true, settings, modelSelection };
  }
  if (channel === 'kstar.nightly.run') {
    runCalls++;
    if (fastRunNext) {
      fastRunNext = false;
      lastRun = { runId: 'run-manual-fast', trigger: 'manual', status: 'completed',
        startedAt: '2026-01-01T02:00:00.000Z', finishedAt: '2026-01-01T02:00:00.300Z', counts: counts({}), items: [] };
      runtime = { running: false, total: 0, done: 0, stopRequested: false };
      return { ok: true, accepted: true, runId: 'run-manual-fast' };
    }
    runtime = { running: true, total: 2, done: 0, stopRequested: false, phase: 'conversations', startedAt: new Date().toISOString(), currentTitle: '第一个任务' };
    return { ok: true, accepted: true, runId: 'run-manual' };
  }
  if (channel === 'kstar.nightly.stop') {
    stopCalls++;
    runtime = { ...runtime, stopRequested: true };
    return { ok: true, stopping: true, runId: 'run-manual' };
  }
  if (channel === 'kstar.nightly.run.read') {
    readRunCalls++;
    return { ok: true, run: payload?.runId === 'run-history' ? historicalRun : null };
  }
  return { ok: false, error: 'Unrelated channel unavailable in isolated scan fixture' };
});

app.whenReady().then(async () => {
  let window, failed = false;
  try {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
    window = new BrowserWindow({ show: false, width: 1440, height: 960,
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js') } });
    await window.loadFile(path.join(root, 'src/renderer/index.html'));
    await Promise.race([bootReady, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Renderer boot did not finish')), 10_000); timer.unref();
    })]);
    const js = code => window.webContents.executeJavaScript(code);
    const until = code => js(`(async () => {
      const end = performance.now() + 3000;
      while (!(${code})) {
        if (performance.now() > end) throw new Error(${JSON.stringify('Timed out: ' + code)});
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })()`);
    const check = async (name, code) => { if (!(await js(code))) throw new Error(name); };
    const settled = () => js(`(async () => {
      const end = performance.now() + 5000;
      const idle = () => !CogAssets.store.loading
        && !Object.values(CogAssets.store.blockStatus || {}).some(row => row && row.loading);
      for (;;) {
        if (idle()) {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          if (idle()) return;
        }
        if (performance.now() > end) throw new Error('UI did not settle before the scan action');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })()`);
    const runButton = `document.querySelector('[data-act="nightly-run-now"]')`;
    const stopButton = `document.querySelector('[data-act="nightly-run-stop"]')`;
    const switchButton = `document.querySelector('[data-act="nightly-toggle"]')`;
    const visibleDialog = `Array.from(document.querySelectorAll('[role="dialog"]')).find(node => node.getClientRects().length > 0)`;
    const screenshot = async name => {
      if (!process.env.COGSEED_SCAN_SCREENSHOTS) return;
      fs.mkdirSync(process.env.COGSEED_SCAN_SCREENSHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.COGSEED_SCAN_SCREENSHOTS, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    let generation = 0;
    const push = () => { window.webContents.send('cognition:changed', { collection: 'evolution-nightly', generation: ++generation }); };
    await js(`(async () => { await loadRendererFeature('recall'); CogAssets.router.go({ name: 'settings' }); setView('recall'); await CogAssets.loadRoute(); })()`);
    await until(`${runButton} && !${runButton}.disabled`);
    await check('three cards render', `['ca-settings-organize','ca-settings-recent-run','ca-settings-run'].every(id => document.getElementById(id))`);
    await check('nightly copy describes the sub-chain', `document.querySelector('.ca-settings-page').textContent.includes('查看近期会话')`);
    await check('old capture copy is gone', `!document.querySelector('.ca-settings-page').textContent.includes('检查新对话与新增消息')`);
    await js(`${switchButton}.click()`);
    await until(`${switchButton}.getAttribute('aria-checked') === 'false' && ${runButton} && !${runButton}.disabled`);
    if (settings.enabled !== false) throw new Error('Switch off did not persist');
    await js(`${switchButton}.click()`);
    await until(`(${visibleDialog})?.textContent.includes('开启自动运行')`);
    await js(`Array.from((${visibleDialog}).querySelectorAll('button')).find(node => node.textContent.trim() === '确认').click()`);
    await until(`${switchButton}.getAttribute('aria-checked') === 'true' && ${runButton} && !${runButton}.disabled`);
    if (settings.enabled !== true) throw new Error('Switch on did not persist');
    await settled();
    await screenshot('scan-settings-desktop');
    await js(`${runButton}.click()`);
    await until(`${runButton}.textContent.includes('运行中') && ${runButton}.disabled`);
    await check('run opens no confirmation', `!(${visibleDialog})`);
    if (runCalls !== 1) throw new Error('One click must issue one run request');
    await js(`${runButton}.click()`);
    if (runCalls !== 1) throw new Error('Running button allowed duplicate run');
    await until(`${stopButton}`);
    runtime = { running: true, total: 2, done: 1, stopRequested: false, phase: 'conversations', startedAt: runtime.startedAt, currentTitle: '第二个任务' };
    push();
    await until(`document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') === '1'`);
    await check('progress shows current task', `document.querySelector('.ca-run-progress').textContent.includes('第二个任务')`);
    await screenshot('scan-running-desktop');
    await js(`${stopButton}.click()`);
    await until(`${stopButton}.textContent.includes('正在停止') || ${stopButton}.disabled`);
    if (stopCalls !== 1) throw new Error('Stop did not reach the nightly channel');
    runtime = { running: false, total: 2, done: 1, stopRequested: false };
    lastRun = { runId: 'run-manual', trigger: 'manual', startedAt: runtime.startedAt || '2026-01-01T01:00:00.000Z', lastRunAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T01:05:00.000Z', aborted: true,
      counts: counts({ scanned: 4, awaiting: 3, blocked: 1, skipped: 0, conversations: 2, candidates: 1,
        inspected: 5, findings: 1, pendingBefore: 2 }),
      items: [
        { stage: 'conversation', conversationId: 'conv-a', title: '待确认的会话', outcome: 'awaiting_confirmation', reasons: [], candidateIds: ['c-1'], targets: [], at: '2026-01-01T01:00:30.000Z' },
        { stage: 'conversation', conversationId: 'conv-b', title: '闲聊', outcome: 'no_change', reasons: [], targets: [], at: '2026-01-01T01:00:40.000Z' },
        { stage: 'inspection', findingKey: 'duplicate:a+b', title: '两份规则重复', outcome: 'awaiting_confirmation', reasons: [], assetIds: ['a', 'b'], at: '2026-01-01T01:00:50.000Z' },
        { requirementId: 'r2', title: '阻塞的任务', outcome: 'blocked', reasons: ['retry_exhausted', 'invalid_ontology_proposal'], targets: [], at: '2026-01-01T01:02:00.000Z' },
      ] };
    recentRuns = [
      { runId: 'run-manual', trigger: 'manual', startedAt: lastRun.startedAt, finishedAt: lastRun.finishedAt, aborted: true, counts: lastRun.counts },
      { runId: 'run-history', trigger: 'nightly', startedAt: historicalRun.startedAt, finishedAt: historicalRun.finishedAt, counts: historicalRun.counts },
    ];
    push();
    await until(`document.querySelector('.ca-settings-page').textContent.includes('待确认的会话')`);
    await check('completed run shows staged items and reasons', `document.querySelector('.ca-run-metrics') && document.querySelector('.ca-settings-page').textContent.includes('两份规则重复') && document.querySelector('.ca-settings-page').textContent.includes('已达重试上限') && document.querySelector('.ca-settings-page').textContent.includes('此前已有 2 条待确认建议')`);
    await check('run toast summarizes the result', `document.querySelector('.ui-toast-host')?.textContent.includes('夜间整理完成')`);
    await screenshot('scan-completed-desktop');
    await until(`document.querySelector('[data-nightly-run-select]')`);
    await js(`(() => { const select = document.querySelector('[data-nightly-run-select]'); select.value = 'run-history'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(`CogAssets.store.nightlyRuns?.['run-history']?.loaded`);
    if (readRunCalls !== 1) throw new Error('History selection did not read the run receipt');
    await until(`document.querySelector('.ca-settings-page').textContent.includes('历史轮任务')`);
    await js(`(() => { const select = document.querySelector('[data-nightly-run-select]'); select.value = 'run-manual'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(`document.querySelector('.ca-settings-page').textContent.includes('阻塞的任务')`);
    await js(`(() => {
      for (const [field, value] of [['start', '22:00'], ['end', '06:00']]) {
        const input = document.querySelector('[data-window-field="' + field + '"]');
        input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      document.querySelector('[data-act="nightly-window-save"]').click();
    })()`);
    await until(`document.querySelector('[data-window-field="start"]').value === '22:00'`);
    if (settings.nightlyStart !== '22:00' || settings.nightlyEnd !== '06:00') throw new Error('Window edit was not saved');
    await js(`document.querySelectorAll('[data-act="nightly-model-remove"]')[1].click()`);
    await until(`document.querySelectorAll('[data-act="nightly-model-remove"]').length === 1`);
    if (settings.modelCandidates.length !== 1) throw new Error('Model order edit was not saved');
    if (!updateCalls.some(call => call.modelCandidates?.length === 1)) throw new Error('Model order update did not reach settings channel');
    await js(`document.querySelector('[data-act="go-run-review"]').click()`);
    await until(`CogAssets.store.route.name === 'activity'`);
    await check('view run preserves run identity', `CogAssets.store.route.activityRunId === 'run-manual'`);
    await until(`document.querySelector('.ca-activity-page [data-act="go-review"]')`);
    await screenshot('scan-run-results-narrow');
    await js(`document.querySelector('.ca-activity-page [data-act="go-review"]').click()`);
    await check('view all clears run filter', `!CogAssets.store.route.activityRunId`);
    await js(`CogAssets.router.go({ name: 'settings' });`);
    await until(`${runButton} && !${runButton}.disabled`);
    fastRunNext = true;
    await js(`${runButton}.click()`);
    await until(`document.querySelector('.ui-toast-host')?.textContent.includes('本轮没有新的会话')`);
    console.log('@@SCAN_NOW_PASSED@@');
  } catch (error) {
    failed = true; console.error(error.stack || error);
  } finally {
    window?.destroy(); app.exit(failed ? 1 : 0);
  }
});
