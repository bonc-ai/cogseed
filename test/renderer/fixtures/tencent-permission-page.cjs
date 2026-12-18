// Real production page/preload/modal and main approval gate; isolated account, fixture CLI only.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'tencent-permission-page-'));
process.env.COGSEED_WORKSPACE_ROOT = temporary;
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
const gate = require(path.join(root, 'src/main/features/action_approval.ts'));
const { callApprovedTencentMeetingChange } = require(path.join(root, 'src/main/features/connectors/tencent-meeting-approval.ts'));
const adapter = require(path.join(root, 'bin/tencent-meeting-mcp-server.cjs'));
const tables = Object.fromEntries(['en', 'zh', 'ja', 'pt'].map(lang => [lang, JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const args = { meeting_id: '123', meeting_record_id: 'record_fixture' };
const preview = { meeting_record_id: args.meeting_record_id, approval_name: '查看录制', subject: '<img src=x onerror=alert(1)> 项目评审', file_owner: '所有者甲', applicant: '申请人乙', apply_note: '用于整理会议纪要' };
let commits = 0;
let lastDecision;
const decisions = [];
adapter._setExecForTest(async argv => {
  if (argv[0] === 'meeting') return { data: { meeting_info_list: [{ meeting_id: args.meeting_id, records: [{ meeting_record_id: args.meeting_record_id, permission_status: 'can_apply', state: '转码完成' }] }] } };
  if (argv[1] === 'permission-apply-prepare') return { data: { preview, expires_in: 120 } };
  assert.equal(argv[1], 'permission-apply-commit');
  commits += 1;
  return { data: { status: 'pending', approval_url: 'https://meeting.tencent.com/approval/fixture' } };
});
const connection = { callTool: async (name, input) => ({ content: [{ type: 'text', text: JSON.stringify(await adapter.callTool(name, input)) }] }) };
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  if (channel === 'actionApproval.respond') {
    assert.equal(typeof payload.request_id, 'string');
    assert.ok(['approve', 'deny'].includes(payload.decision));
    decisions.push(payload);
    lastDecision = payload;
    return { ok: true, ...await gate.respondActionApproval('permission-page-test', payload.request_id, payload.decision) };
  }
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'user.init') return { ok: true, user_id: 'permission-page-test' };
  if (channel === 'config.getLanguage') return { ok: true, language: 'zh' };
  if (channel === 'log.record') {
    return { ok: true };
  }
  return { ok: false, error: 'unavailable in isolated permission fixture' };
});
app.whenReady().then(async () => {
  let window;
  try {
    window = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
    } });
    await window.loadFile(path.join(root, 'src/renderer-next/dist/index.html'));
    const run = js => window.webContents.executeJavaScript(js);
    async function waitFor(condition) {
      await run(`(async () => {
        for (let i = 0; i < 200; i++) {
          if (${condition}) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error(${JSON.stringify('timeout: ' + condition)});
      })()`);
    }
    const dialog = 'document.querySelector("[data-action-approval-dialog]")';
    await waitFor('document.querySelector("#root")?.childElementCount > 0');
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const pushes = [];
    gate._setActionApprovalBroadcastForTest((channel, payload) => {
      assert.equal(channel, 'action-approval:request');
      pushes.push(payload);
      window.webContents.send(channel, payload);
      window.webContents.send(channel, payload);
    });
    const exact = '  echo <tag> # comment\nmkdir after-comment  ';
    const outcome = gate.requestActionApproval({
      userId: 'permission-page-test', runtimeSessionId: 'mruntime-fixture-shell', runtimeRequestId: 'req-shell',
      actor: '审批测试', action: 'bash', target: exact, verbatimTarget: true, scope: 'fixture only',
      auditTarget: 'isolated command', auditScope: 'fixture only', risk: 'high',
      reasons: ['a2a_reception_shell'], fingerprint: 'a'.repeat(64),
    });
    await waitFor(`${dialog}?.open`);
    for (const lang of ['en', 'pt', 'ja', 'zh']) {
      const reason = tables[lang]['action_approval.reason.a2a_reception_shell'];
      assert.ok(reason);
      await run(`window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: '${lang}' } }))`);
      await waitFor(`${dialog}?.textContent.includes(${JSON.stringify(reason)})`);
      assert.deepEqual(await run(`[document.querySelectorAll('dialog[open][data-action-approval-dialog]').length,
        ${dialog}.querySelector('.approval-target').textContent, !!${dialog}.querySelector('tag'),
        ${dialog}.textContent.includes('a2a_reception_shell')]`), [1, exact, false, false]);
    }
    assert.equal(decisions.length, 0);
    await run(`${dialog}.querySelector('[data-action-approval-deny]').click()`);
    assert.deepEqual(await outcome, { approved: false, code: 'E_ACTION_APPROVAL_DENIED' });
    await waitFor(`!${dialog}`);
    window.webContents.send('action-approval:request', pushes[0]);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`Boolean(${dialog})`), false);
    assert.deepEqual(decisions, [{ request_id: pushes[0].request_id, decision: 'deny' }]);
    const key = (keyCode, modifiers = []) => {
      for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode, modifiers });
    };
    for (const [width, decision] of [[1280, 'deny'], [600, 'approve']]) {
      window.setSize(width, 900);
      const pending = callApprovedTencentMeetingChange('permission-page-test', connection, 'apply_record_permission', args).then(value => ({ value }), error => ({ error: error.message }));
      await waitFor(`${dialog}?.open && document.activeElement === ${dialog}.querySelector('[data-action-approval-deny]')`);
      key('Tab', ['shift']);
      await waitFor(`document.activeElement === ${dialog}.querySelector('[data-action-approval-approve]')`);
      key('Escape');
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const info = await run(`(() => {
        const modal = ${dialog};
        const body = modal.querySelector('.approval-details');
        return {text:body.textContent, escaped: !body.querySelector('img'),
          trapped: document.activeElement === modal.querySelector('[data-action-approval-approve]'),
          escapeKept: modal.open && modal.matches(':modal'),
          fits: modal.getBoundingClientRect().width <= innerWidth && modal.scrollWidth <= modal.clientWidth + 1};
      })()`);
      for (const value of Object.values(preview).filter(Boolean)) assert.ok(info.text.includes(value), 'Official preview field must be visible');
      assert.ok(info.escaped && info.trapped && info.escapeKept && info.fits, JSON.stringify(info));
      assert.equal(commits, 0, 'No CLI commit before user click');
      await window.webContents.executeJavaScript(`document.querySelector('[data-action-approval-${decision}]').click()`);
      const settled = await pending;
      await waitFor(`!${dialog}`);
      assert.deepEqual(lastDecision, { request_id: pushes.at(-1).request_id, decision });
      assert.deepEqual(Object.keys(lastDecision).sort(), ['decision', 'request_id']);
      if (decision === 'deny') assert.match(settled.error, /DENIED/);
      else assert.equal(JSON.parse(settled.value.content[0].text).data.status, 'pending');
    }
    assert.equal(commits, 1);
    assert.equal(pushes.length, 3);
    assert.equal(decisions.length, 3);
    process.stdout.write(JSON.stringify({ ok: true, widths: [1280, 600], previewEscaped: true, keyboard: true, denialBlocked: true, confirmedFixtureCommits: commits, provider: 'fixture only; no external application submitted' })+'\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack })+'\n');
    process.exitCode = 1;
  } finally {
    gate._resetActionApprovalForTest();
    window?.destroy();
    fs.rmSync(temporary, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
});
