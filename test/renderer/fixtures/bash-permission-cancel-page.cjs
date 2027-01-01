// Production page/preload/modal + real permission gate, isolated data, no model or command execution.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-permission-cancel-'));
process.env.COGSEED_WORKSPACE_ROOT = temporary;
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
const gate = require(path.join(root, 'src/main/model/core-agent/bash-permissions.ts'));
const tables = Object.fromEntries(['en', 'zh'].map(lang => [lang, JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const pushed = [];
const responses = [];
let modeWrites = 0;
const uid = 'permission-page-test';
const permissions = require(path.join(root, 'src/main/features/permissions.ts'));
const { invokeHandlers } = require(path.join(root, 'src/main/ipc/local_agents.ts'));
let holdMode;
let releaseMode;
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'permissions.getLocalExec') {
    if (holdMode) {
      holdMode = false;
      await new Promise(resolve => { releaseMode = resolve; });
    }
    return { ok: true, ...permissions.getLocalExecState() };
  }
  if (channel === 'permissions.setLocalExecMode') { modeWrites++; return { ok: true, mode: payload.mode }; }
  if (channel === 'bash.permission_response') {
    responses.push(payload);
    return invokeHandlers[channel](payload);
  }
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'user.init') return { ok: true, user_id: 'permission-page-test' };
  if (channel === 'config.getLanguage') return { ok: true, language: 'zh' };
  if (channel === 'log.record') return { ok: true };
  return { ok: false, error: 'unavailable in isolated permission fixture' };
});
function ask(cid, command) {
  return gate.requestBashDecision({ uid: 'permission-page-test', cid, agentId: 'commander',
    agentName: 'Commander', command, reasons: ['destructive'] });
}
app.whenReady().then(async () => {
  let window;
  try {
    window = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
    } });
    require(path.join(root, 'src/main/features/users.ts')).activateUser(uid);
    permissions.setLocalExecMode('all_files_approval');
    await window.loadFile(path.join(root, 'src/renderer-next/dist/index.html'));
    const js = source => window.webContents.executeJavaScript(source);
    const wait = condition => js(`(async () => {
      // Electron can take longer to commit the modal/queue transition on a
      // loaded Windows gate run. Keep polling the actual DOM condition instead
      // of making the page test depend on a short wall-clock budget.
      for (let i = 0; i < 1500; i++) {
        if (${condition}) return true;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error(${JSON.stringify('Timed out: ' + condition)});
    })()`);
    const key = (keyCode, modifiers = []) => {
      for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode, modifiers });
    };
    const modal = 'document.querySelector("[data-local-permission]")';
    const mode = 'document.querySelector("#local-operation-mode")';
    const choose = value => js(`${mode}.value = '${value}'; ${mode}.dispatchEvent(new Event('change', {bubbles:true}))`);
    await wait('document.querySelector("#root")?.childElementCount > 0');
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await js(`{
      const anchor = document.createElement('button'); anchor.id = 'fixture-focus';
      anchor.textContent = 'fixture focus'; document.body.appendChild(anchor); anchor.focus();
      true;
    }`);
    gate._setBroadcastForTest((channel, payload) => {
      pushed.push({ channel, payload }); window.webContents.send(channel, payload);
    });
    const waitDialog = command => wait(`${modal}?.textContent.includes(${JSON.stringify(command)}) && Boolean(${mode})`);
    for (const width of [1280, 600]) {
      window.setSize(width, 900);
      const cid = `cancel-${width}`;
      const otherCid = `other-${width}`;
      const first = ask(cid, 'fixture-active');
      const firstId = pushed.at(-1).payload.request_id;
      const queued = ask(cid, 'fixture-queued-cancelled');
      const other = ask(otherCid, 'fixture-other');
      await waitDialog('fixture-active');
      assert.equal(await js(`document.activeElement === ${modal}.querySelector('[data-action-approval-deny]')`), true);
      await js(`${mode}.focus()`);
      key('Tab', ['shift']);
      await wait(`document.activeElement === ${modal}.querySelector('[data-local-run]')`);
      await js(`${mode}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true}));
        window.__fixtureOldAllow = ${modal}.querySelector('[data-local-run]'); true`);
      assert.ok(await js(`${modal}.matches(':modal') && ${modal}.getBoundingClientRect().width <= innerWidth
        && ${modal}.scrollWidth <= ${modal}.clientWidth + 1 && ${modal}.textContent.includes(${JSON.stringify(tables.zh['bash.permission.mode_hint'])})`));
      assert.deepEqual(await js(`Array.from(${mode}.options, option => option.value)`),
        ['workspace_approval','all_files_approval','all_files_auto']);
      await choose('all_files_auto');
      gate.cancelForCid(cid);
      assert.equal(await first, 'deny'); assert.equal(await queued, 'deny');
      await waitDialog('fixture-other');
      const cancelledUi = await js(`({one: document.querySelectorAll('[data-local-permission]').length === 1,
        staleHidden: !document.querySelector('[data-local-permission]').textContent.includes('fixture-queued-cancelled'),
        dismissed: !window.__fixtureOldAllow.isConnected})`);
      assert.ok(Object.values(cancelledUi).every(Boolean), JSON.stringify(cancelledUi));
      await js('window.__fixtureOldAllow.click()');
      assert.equal(gate.respond(firstId, 'allow_run'), false);
      await js(`document.querySelector('[data-local-permission] [data-local-once]').click()`);
      assert.equal(await other, 'allow_once');
      // A late click must not create a run grant: this conversation must prompt again.
      const fresh = ask(cid, 'fixture-fresh');
      await waitDialog('fixture-fresh');
      await choose('all_files_auto');
      key('Escape');
      assert.equal(await fresh, 'deny');
      const closed = await js(`(async () => {
        for(let i=0;i<100 && document.querySelector('[data-local-permission]');i++) await new Promise(r=>setTimeout(r,10));
        return {gone: !document.querySelector('[data-local-permission]'), focusReturned: document.activeElement.id === 'fixture-focus'};
      })()`);
      assert.ok(closed.gone && closed.focusReturned, JSON.stringify(closed));
      assert.equal(responses.some(row => row.request_id === firstId), false);
      gate.cancelForCid(otherCid);
    }
    assert.equal(permissions.getLocalExecMode(), 'all_files_approval');
    const longCommand = 'fixture review ' + 'a'.repeat(200) + '\n<tag>';
    const review = gate.requestBashDecision({ uid, cid: 'long', agentId: 'reviewer', agentName: 'Reviewer',
      command: longCommand, reasons: ['network_egress', 'unmapped_code'] });
    const request = pushed.at(-1).payload;
    await waitDialog(longCommand);
    window.webContents.send('bash:permission', request);
    window.webContents.send('bash:permission-closed', { request_id: request.request_id, cid: 'other' });
    for (const lang of ['zh', 'en', 'zh']) {
      await js(`window.dispatchEvent(new CustomEvent('i18n-change', {detail:{lang:'${lang}'}}))`);
      const table = tables[lang];
      await wait(`${modal}?.textContent.includes(${JSON.stringify(table['bash.permission.reason.network_egress'])})`);
      assert.equal(await js(`${modal}.querySelector('pre').textContent`), longCommand);
      assert.equal(await js(`${modal}.querySelector('.local-operation-summary').textContent`),
        'Reviewer · ' + longCommand.slice(0, 80) + '…');
      assert.ok(await js(`${modal}.textContent.includes('unmapped_code') && !${modal}.querySelector('tag')
        && ${modal}.scrollWidth <= ${modal}.clientWidth + 1 && ${modal}.querySelectorAll('button').length === 3`));
      assert.equal(await js(`${mode}.labels[0].textContent`), table['bash.permission.mode_title']);
      assert.equal(await js(`${mode}.value`), 'all_files_approval');
      assert.deepEqual(await js(`Array.from(${mode}.options,option => option.text)`),
        ['workspace_approval','all_files_approval','all_files_auto'].map(m => table['settings.localexec.mode.' + m]));
    }
    await js(`${modal}.querySelector('[data-local-run]').click()`);
    assert.equal(await review, 'allow_run');
    await wait(`!${modal}`);
    gate.cancelForCid('long');
    holdMode = true;
    const delayed = ask('slow', 'blocked-lookup');
    await wait(`${modal}?.textContent.includes('blocked-lookup') && !${mode}`);
    const later = ask('live', 'new-prompt');
    gate.cancelForCid('slow');
    assert.equal(await delayed, 'deny');
    await waitDialog('new-prompt');
    releaseMode();
    await choose('workspace_approval');
    await js(`${modal}.querySelector('[data-local-once]').click()`);
    assert.equal(await later, 'allow_once');
    assert.equal(permissions.getLocalExecMode(), 'workspace_approval');
    const file = gate.requestBashDecision({ uid, cid: 'file', agentId: 'a1', agentName: '文档',
      operation: 'read_file', subject: 'fixture <tag>', command: '', reasons: ['sensitive_path'] });
    await waitDialog('fixture <tag>');
    assert.ok(await js(`!${modal}.querySelector('tag')`));
    await choose('all_files_auto');
    await js(`${modal}.querySelector('[data-local-once]').click()`);
    assert.equal(await file, 'allow_once');
    assert.equal(permissions.getLocalExecMode(), 'all_files_auto');
    const denied = ask('compare', 'mode-conflict');
    await waitDialog('mode-conflict');
    await choose('workspace_approval');
    permissions.setLocalExecMode('all_files_approval');
    await js(`${modal}.querySelector('[data-local-run]').click()`);
    assert.equal(await denied, 'deny');
    assert.equal(permissions.getLocalExecMode(), 'all_files_approval');
    await wait('!!document.querySelector("[data-action-approval-close]")');
    await js('document.querySelector("[data-action-approval-close]").click()');
    assert.deepEqual(responses.map(r => r.decision), ['allow_once','deny','allow_once','deny','allow_run','allow_once','allow_once','allow_run']);
    // Simulate a real failed atomic write, without touching any user profile.
    const tempFile = require(path.join(root,'src/main/paths.ts')).userPermissionsFile(uid) + '.tmp';
    fs.mkdirSync(tempFile);
    const blocked = ask('blocked','write-failure');
    await waitDialog('write-failure');
    await choose('all_files_auto');
    await js(`${modal}.querySelector('[data-local-run]').click()`);
    assert.equal(await blocked,'deny');
    assert.equal(permissions.getLocalExecMode(),'all_files_approval');
    fs.rmdirSync(tempFile);
    await wait('!!document.querySelector("[data-action-approval-close]")');
    await js('document.querySelector("[data-action-approval-close]").click()');
    const retry = ask('blocked','no-grant');
    await waitDialog('no-grant');
    require(path.join(root,'src/main/features/users.ts')).activateUser('other');
    assert.equal(await retry,'deny');
    await wait(`!${modal}`);
    assert.equal(modeWrites, 0);
    process.stdout.write(JSON.stringify({ ok: true, widths: [1280, 600], cancelledDenied: true,
      queueRecovered: true, staleAllowIgnored: true, keyboard: true, focusReturned: true, modeWrites })+'\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack })+'\n');
    process.exitCode = 1;
  } finally {
    gate._resetForTest(); gate._setBroadcastForTest(null);
    window?.destroy(); fs.rmSync(temporary, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
});
