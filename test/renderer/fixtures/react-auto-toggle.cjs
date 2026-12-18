// E2-only automation enable/disable fixture. Real autoTasks list/device/setEnabled
// owner and isolated temp tasks; no scheduler, run-now, create, delete, or platform.
const { openBotRoutines, selectAutoTask } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-auto-toggle-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-auto-toggle-fixture';
const otherUid = 'react-auto-toggle-other';
const table = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const ids = {};
const calls = { list: 0, device: 0, toggle: [], create: 0, remove: 0, run: 0 };
let window;
let delayToggleMs = 0;
let forceStaleListFor = '';
let settledToggles = 0;

async function seed() {
  const auto = load('features/auto_tasks.ts');
  const deviceOwner = load('util/device.ts');
  const localDevice = { id: '02:00:00:00:00:10', name: 'Fixture desktop' };
  const remoteDevice = { id: '02:00:00:00:00:11', name: 'Fixture remote desktop' };
  deviceOwner._setDeviceFingerprintForTests(localDevice);
  const agent = await load('features/agents.ts').createPersonalAssistantForUser(uid, {
    name: 'Toggle fixture assistant', instructions: 'Check synthetic routines.',
  });
  if (!agent) throw new Error('fixture assistant failed');
  const make = async (key, title, extra = {}) => {
    const result = await auto.createTask(uid, {
      enabled: false, title, content: `${title} synthetic routine.`,
      schedule: { type: 'daily', hour: 9, minute: 0 },
      ...extra,
    });
    if (!result.ok) throw new Error(`${key}: ${result.error}`);
    ids[key] = result.task.id;
  };
  await make('plain', 'Routine toggle task', {
    recipient: { kind: 'agent', id: agent.agent_id, name: agent.name },
    personal_bot: { agentId: agent.agent_id, timezone: 'Asia/Shanghai' },
  });
  deviceOwner._setDeviceFingerprintForTests(remoteDevice);
  await make('unconfirmed', 'Remote unconfirmed', {
    recipient: { kind: 'agent', id: agent.agent_id, name: agent.name },
    personal_bot: { agentId: agent.agent_id, timezone: 'Asia/Shanghai' },
  });
  await make('remote', 'Remote toggle task');
  deviceOwner._setDeviceFingerprintForTests(localDevice);
  await make('reject', 'Requirements blocked', {
    template_origin: { template_id: 'fixture-template', version: '1.0.0', request_id: 'fixture-toggle-template' },
    requirements: { skills: [{ source: 'hub', kind: 'skill', id: 'aaaaaaaaaaa1' }], connector_types: [] },
  });
  await make('mismatch', 'Readback mismatch task');
  await make('stale', 'Changed plan');
}
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables: table }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [{ agent_id: 'fixture-assistant', name: 'Fixture assistant', description: '', enabled: true }], hidden_agent_ids: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'autoTasks.list') {
    calls.list += 1;
    const tasks = await load('features/auto_tasks.ts').listTasksForDisplay(uid);
    if (forceStaleListFor) {
      const stale = load('features/auto_tasks.ts').getTask ? await load('features/auto_tasks.ts').getTask(uid, forceStaleListFor) : null;
      if (stale) return { tasks: tasks.map(task => task.id === forceStaleListFor ? { ...task, enabled: false } : task) };
    }
    return { tasks };
  }
  if (channel === 'autoTasks.currentDevice') {
    calls.device += 1;
    const d = load('features/auto_tasks.ts').getCurrentDevice();
    return { device: { id: d.id, name: d.name } };
  }
  if (channel === 'personal_bot.routine_runs') {
    return load('features/personal_bot.ts').readPersonalBotRoutineRuns(uid, payload.routineId, payload.limit);
  }
  if (channel === 'autoTasks.setEnabled') {
    calls.toggle.push({ ...payload });
    try {
      if (delayToggleMs > 0) {
        const wait = delayToggleMs;
        delayToggleMs = 0;
        await new Promise(resolve => setTimeout(resolve, wait));
      }
      return await load('ipc/auto-task-toggle.ts').setAutoTaskEnabled(payload, { userId: uid });
    } catch (error) {
      return { ok: false, error: error.message };
    } finally { settledToggles += 1; }
  }
  if (channel === 'autoTasks.create') { calls.create += 1; throw new Error('E2 must not create'); }
  if (channel === 'autoTasks.delete') { calls.remove += 1; throw new Error('E2 must not delete'); }
  if (channel === 'autoTasks.runNow') { calls.run += 1; throw new Error('E2 must not run'); }
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  await seed();
  window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => window.webContents.executeJavaScript(code, true);
  const waitFor = async (label, condition, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`${label} did not settle`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const report = { failed: [], passes: [], calls };
  const pass = (label, condition) => { if (condition) report.passes.push(label); else report.failed.push({ label }); };
  try {
    await window.loadFile(rendererEntry);
    await waitFor('assistant list', () => run(`Boolean(${query('[data-assistant-shell-id]')})`));
    await openBotRoutines(run, 'fixture-assistant');
    await waitFor('routine panel', () => run(`Boolean(${query('#assistant-thread-panel [data-auto]')})`));
    await click('[data-auto-scope]');
    await waitFor('toggle tasks', () => run(`Boolean(${query(`[data-auto-task-id="${ids.plain}"]`)}) && Boolean(${query(`[data-auto-task-id="${ids.remote}"]`)})`));
    await selectAutoTask(run, ids.plain);
    await waitFor('plain detail', () => run(`Boolean(${query('[data-auto-toggle="enable"]')})`));
    await click('[data-auto-toggle="enable"]');
    await waitFor('enable confirmation', () => run(`Boolean(${query('[data-auto-toggle-dialog="enable"]')})`));
    pass('activation requires explicit confirmation for a legacy plan', await run(
      `${query('[data-auto-toggle-confirm]')}.disabled && !${query('[data-auto-background]')}.checked`));
    await click('[data-auto-background]');
    await click('[data-auto-toggle-cancel]');
    pass('cancelling does not grant background execution', !calls.toggle.length &&
      !(await load('features/auto_tasks.ts').getTask(uid, ids.plain)).personal_bot.background_confirmed);
    await click('[data-auto-toggle="enable"]');
    await waitFor('fresh unconfirmed dialog', () => run(`${query('[data-auto-background]')}?.checked === false`));
    await click('[data-auto-background]');
    await run(`${query('[data-auto-policy]')}.value = 'ask'; ${query('[data-auto-policy]')}.dispatchEvent(new Event('change',{bubbles:true}))`);
    await click('[data-auto-toggle-confirm]');
    await waitFor('enable readback receipt', () => run(`Boolean(${query('[data-auto-toggle-receipt]')})`));
    const enabled = await load('features/auto_tasks.ts').getTask(uid, ids.plain);
    pass('confirmed policy and generation persisted with the enabled plan', enabled.personal_bot.background_confirmed === true &&
      enabled.personal_bot.missed_run_policy === 'ask' && enabled.personal_bot.control.generation === 2);
    pass('enable uses the original setEnabled owner and reads back enabled', calls.toggle.at(-1)?.taskId === ids.plain && calls.toggle.at(-1)?.enabled === true && enabled?.enabled === true);
    pass('enable confirmation and success receipt are visible', await run(`${query('[data-auto-toggle-receipt]')}?.textContent.includes('已启用')`));

    await click('[data-auto-toggle="disable"]');
    await waitFor('disable confirmation', () => run(`Boolean(${query('[data-auto-toggle-dialog="disable"]')})`));
    await click('[data-auto-toggle-confirm]');
    await waitFor('disable readback receipt', () => run(`Boolean(${query('[data-auto-toggle-receipt]')})`));
    const paused = await load('features/auto_tasks.ts').getTask(uid, ids.plain);
    const expected = { updatedAt: paused.updated_at, enabled: false, deviceId: paused.device_id };
    const assertCurrent = load('model/core-agent/session-store.ts').captureSessionAccountGuard(uid);
    for (const override of [{ agentId: 'wrong' }, { generation: 1 }, { background: false }, { missed: 'invalid' }]) {
      const result = await load('features/auto_tasks.ts').setTaskEnabled(uid, ids.plain, true, {
        assertCurrent, expected, consent: { ...calls.toggle[0].consent, generation: paused.personal_bot.control.generation, ...override },
      });
      pass('reject stale or invalid consent: ' + Object.keys(override)[0], !result.ok &&
        (await load('features/auto_tasks.ts').getTask(uid, ids.plain)).enabled === false);
    }
    pass('disable reads back paused', (await load('features/auto_tasks.ts').getTask(uid, ids.plain))?.enabled === false);

    await selectAutoTask(run, ids.unconfirmed);
    await click('[data-auto-toggle="enable"]');
    await waitFor('remote unconfirmed blocked', () => run(`Boolean(${query('[data-auto-toggle-error]')})`));
    pass('cannot authorize background on another device', await run(
      `${query('[data-auto-toggle-confirm]')}.disabled && !${query('[data-auto-background]')}`));
    await click('[data-auto-toggle-cancel]');
    await selectAutoTask(run, ids.remote);
    await waitFor('remote enable button', () => run(`Boolean(${query('[data-auto-toggle="enable"]')})`));
    await click('[data-auto-toggle="enable"]');
    await waitFor('remote warning', () => run(`Boolean(${query('[data-auto-toggle-device-warning]')})`));
    await waitFor('remote enable dialog', () => run(`Boolean(${query('[data-auto-toggle-dialog="enable"]')})`));
    await click('[data-auto-toggle-confirm]');
    await waitFor('remote enable receipt', () => run(`Boolean(${query('[data-auto-toggle-receipt]')})`));
    const remote = await load('features/auto_tasks.ts').getTask(uid, ids.remote);
    pass('remote task remains bound to its original device after enable', remote?.device_id === '02:00:00:00:00:11');

    await selectAutoTask(run, ids.reject);
    await waitFor('reject detail', () => run(`Boolean(${query('[data-auto-toggle="enable"]')})`));
    await click('[data-auto-toggle="enable"]');
    await waitFor('reject dialog', () => run(`Boolean(${query('[data-auto-toggle-confirm]')})`));
    await click('[data-auto-toggle-confirm]');
    await waitFor('reject result', () => run(`Boolean(${query('[data-auto-toggle-error]')})`));
    pass('owner rejection shows dependency details and no success', await run(`Boolean(${query('[data-auto-toggle-requirements]')}) && !${query('[data-auto-toggle-receipt]')}`));

    forceStaleListFor = ids.mismatch;
    await click('[data-auto-toggle-cancel]');
    await selectAutoTask(run, ids.mismatch);
    await waitFor('mismatch detail', () => run(`Boolean(${query('[data-auto-toggle="enable"]')})`));
    await click('[data-auto-toggle="enable"]');
    await waitFor('mismatch dialog', () => run(`Boolean(${query('[data-auto-toggle-confirm]')})`));
    await click('[data-auto-toggle-confirm]');
    await waitFor('readback mismatch', () => run(`Boolean(${query('[data-auto-toggle-error]')})`));
    forceStaleListFor = '';
    pass('mutation acceptance without owner readback is not success', await run(`!${query('[data-auto-toggle-receipt]')}`));

    await click('[data-auto-toggle-cancel]');
    await selectAutoTask(run, ids.stale);
    await click('[data-auto-toggle="enable"]');
    await waitFor('stale plan dialog', () => run(`Boolean(${query('[data-auto-toggle-confirm]')})`));
    await load('features/auto_tasks.ts').setTaskEnabled(uid, ids.stale, true);
    await click('[data-auto-toggle-confirm]');
    await waitFor('stale plan failure', () => run(`Boolean(${query('[data-auto-toggle-error]')})`));
    pass('changed original plan rejects the stale confirmation', await run(`!${query('[data-auto-toggle-receipt]')}`));

    delayToggleMs = 250;
    await click('[data-auto-toggle-cancel]');
    await selectAutoTask(run, ids.plain);
    await waitFor('delay detail', () => run(`Boolean(${query('[data-auto-toggle="enable"]')})`));
    await click('[data-auto-toggle="enable"]');
    await waitFor('delay dialog', () => run(`Boolean(${query('[data-auto-toggle-confirm]')})`));
    await run(`(() => { const button = ${query('[data-auto-toggle-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('duplicate toggle settlement', () => run(`Boolean(${query('[data-auto-toggle-receipt]')})`));
    pass('duplicate confirmation performs one accepted toggle', calls.toggle.filter(call => call.taskId === ids.plain).length === 3);

    pass('E2 never calls create, delete or runNow', calls.create === 0 && calls.remove === 0 && calls.run === 0);

    delayToggleMs = 800;
    await click('[data-auto-toggle="disable"]');
    await waitFor('pending toggle dialog', () => run(`Boolean(${query('[data-auto-toggle-confirm]')})`));
    const beforeSwitch = settledToggles;
    await click('[data-auto-toggle-confirm]');
    await waitFor('original account received toggle', () => calls.toggle.length === beforeSwitch + 1);
    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset during toggle', () => run(`!${query('[data-auto]')}`));
    await waitFor('pending toggle rejected at the write boundary', () => settledToggles > beforeSwitch);
    pass('account switch rejects the old write and clears its view',
      (await load('features/auto_tasks.ts').getTask(uid, ids.plain))?.enabled === true);

    window.destroy();
    console.log(JSON.stringify(report));
    process.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    report.failed.push({ label: 'fixture exception', detail: String(error?.stack || error) });
    console.log(JSON.stringify(report));
    window?.destroy();
    process.exit(1);
  }
}).catch(error => { console.error(error); process.exit(1); });
