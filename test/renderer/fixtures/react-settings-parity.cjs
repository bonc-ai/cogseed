const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const renderer = path.resolve(process.argv[2]);
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-settings-parity-')));
const tables = { zh: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) };

const calls = { legacyMeta: 0, autoRetry: 0, getState: 0, reverify: [] };
let autoInstallPending = { version: '1.3.0' };
let rechecked = false;

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (_event, { channel, payload }) => {
  switch (channel) {
    case 'personal_bot.list_bots': return { bots: [], hidden_agent_ids: [] };
    case 'spaces.list': return { spaces: [] };
    case 'agents.list': return { agents: [] };
    case 'config.getUiLanguage': return { uiLanguage: 'zh' };
    case 'prefs.getOnboarding': return { completed: true };
    case 'prefs.getThinkingLevel': return { level: 'auto' };
    case 'prefs.getTaskNotifications':
    case 'prefs.getCloseToTray': return { enabled: true };
    case 'prefs.getMetacognition':
    case 'prefs.setMetacognition': calls.legacyMeta++; return { ok: false };
    case 'prefs.getA2A': return { discoverable: false, assistantQuestions: false };
    case 'permissions.getLocalExec': return { mode: 'workspace_approval' };
    case 'updates.getState':
      calls.getState += 1;
      return {
        current_version: '1.2.0', has_update: false, install_ready: false, state: {},
        auto_install: autoInstallPending,
        boot_guard: { unstable: false, installMissed: false },
        download: { phase: 'idle', received: 0, total: 0, percent: 0 },
      };
    case 'updates.autoStatus': return { status: { state: 'idle' } };
    case 'updates.autoRetry':
      calls.autoRetry += 1;
      autoInstallPending = null;
      return { status: { state: 'checking' } };
    case 'updates.autoInstall': return { status: { state: 'downloaded', version: '1.3.0' } };
    case 'skills.security.status':
      return {
        status: {
          scanner: 'present', scannerIntegrity: 'verified',
          sentryEngineVersion: '2.4.3', sentryRulesetVersion: '2026.12',
          declarationEngineVersion: '1.0.0', declarationIntegrity: 'verified',
          rules: { total: 3, groups: ['prompt'], hardBlock: 1, versioned: true },
          capabilities: [{ id: 'scan', status: 'implemented' }],
          externalTools: [], signaturePacks: { yaraRules: 0 }, interpreter: 'python3',
        },
      };
    case 'skills.trust.list':
      return {
        receipts: [{
          skillId: 'skill-a', decision: rechecked ? 'pass' : 'blocked', securityNotable: true,
          verdict: {
            key: rechecked ? 'pass' : 'blocked', rule: 'no_credential_path_read',
            level: rechecked ? undefined : 'EXTREME', loadable: rechecked,
          },
          scannedAt: '2026-12-15T00:00:00.000Z', securityScore: rechecked ? 100 : 20,
          violationCount: rechecked ? 0 : 1,
        }],
      };
    case 'skills.list':
      return {
        skills: [{
          id: 'skill-a', name: '审计技能', source: 'marketplace', enabled: true,
          security: {
            status: rechecked ? 'verified' : 'withheld',
            verdict: {
              key: rechecked ? 'pass' : 'blocked', rule: 'no_credential_path_read',
              level: rechecked ? undefined : 'EXTREME', loadable: rechecked,
            },
            reason: rechecked ? undefined : 'blocked_by_findings',
            securityScore: rechecked ? 100 : 20,
          },
        }],
      };
    case 'skills.trust.reverify':
      calls.reverify.push(payload);
      await new Promise(resolve => setTimeout(resolve, 150));
      rechecked = true;
      return { result: { skillId: 'skill-a', decision: 'pass', rescanned: true } };
    case 'skills.trust.cancel': return { canceled: false };
    default: return { ok: false, error: 'Channel unavailable in settings parity fixture' };
  }
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  const window = new BrowserWindow({
    show: false, width: 1280, height: 800,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false,
      preload: path.join(root, 'src/main/preload.js'),
    },
  });
  const run = code => window.webContents.executeJavaScript(code, true);
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const visible = selector => run(`Boolean(${q(selector)}?.getClientRects().length)`);
  const click = selector => run(`(() => {
    const element = ${q(selector)};
    if (!element?.getClientRects().length) throw new Error('Target is not visible: ' + ${JSON.stringify(selector)});
    element.click();
  })()`);
  const text = selector => run(`(${q(selector)}?.textContent || '').trim()`);
  async function until(label, condition, timeout = 4000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(label + ' did not become ready');
  }
  async function openSettings(tab) {
    await until('Account menu trigger', () => visible('#bot-account-menu-trigger'));
    await click('#bot-account-menu-trigger');
    await click('.bot-account-panel:not([hidden]) [data-chip-action="settings"]');
    await until('Settings tab ' + tab, () => visible(`[data-bot-settings-tab="${tab}"]`));
    await click(`[data-bot-settings-tab="${tab}"]`);
  }
  try {
    await window.loadFile(renderer);
    await openSettings('general');
    await until('General preferences without legacy IPC', () =>
      visible(`[role="switch"][aria-label="${tables.zh['settings.close_to_tray.title']}"]`));
    assert.equal(await run(`document.body.innerText.includes(${JSON.stringify(tables.zh['settings.metacognition.title'])})`), false);
    assert.equal(calls.legacyMeta, 0);

    // F29: retry entry for an auto-update install that did not take effect.
    await click('[data-bot-settings-tab="about"]');
    await until('Auto-update pending notice', () => visible('[data-update-notice="auto_retry"]'));
    const noticeText = await text('[data-update-notice="auto_retry"]');
    assert.match(noticeText, /上次安装没有生效/);
    assert.match(noticeText, /1\.3\.0/);
    await click('[data-update-retry]');
    await until('Auto retry sent', () => calls.autoRetry === 1);
    await until('Auto-update status row after retry', async () =>
      await visible('[data-update-auto="settings.updates.auto.checking"]'));
    await until('Pending notice cleared after retry', async () =>
      !(await visible('[data-update-notice="auto_retry"]')));
    assert.ok(calls.getState > 1, 'retry must re-read the authoritative updater state');
    const autoText = await text('[data-update-auto="settings.updates.auto.checking"]');
    assert.match(autoText, /正在检查新版本/);

    // F22: manual re-check entry shows in-progress state and the new result.
    await openSettings('security');
    await until('Skill receipt row', () => visible('[data-skill="skill-a"]'));
    await until('Manual re-check button', () => visible('[data-security-recheck="skill-a"]'));
    await click('[data-security-recheck="skill-a"]');
    await until('Re-check running indicator', () => visible('[data-security-recheck-status="running"]'), 1500);
    await until('Re-check result notice', async () =>
      (await text('[data-security-notice]')).includes('已重新检查'), 4000);
    assert.deepEqual(calls.reverify, [{ skillId: 'skill-a', force: true }]);
    await until('Updated verdict in row', async () => (await text('[data-skill="skill-a"]')).includes('通过'));
    console.log('Settings parity verified: auto-update retry and manual security re-check.');
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    window.destroy();
    app.exit(1);
  }
}).catch(error => { console.error(error); app.exit(1); });
