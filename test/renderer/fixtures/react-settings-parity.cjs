const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const renderer = path.resolve(process.argv[2]);
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-settings-parity-')));
const tables = { zh: JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) };

const calls = { legacyMeta: 0, autoRetry: 0, getState: 0, reverify: [], probes: [], modelComplete: [] };
let autoInstallPending = { version: '1.3.0' };
let rechecked = false;
let notificationsEnabled = true;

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
    case 'auth.listProviders': return { providers: [{
      id: 'fixture', label: 'Fixture Provider', providerKind: 'builtin', supportsApiKey: true, manualModel: false,
    }] };
    case 'auth.listModels': return { models: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ] };
    case 'modelAuthorizations.list': return { authorizations: [] };
    case 'auth.listEntries': return { entries: [
      { entryId: 'first', provider: 'fixture', profileId: 'p1', providerLabel: 'Provider', model: 'alpha', profileLabel: 'A' },
      { entryId: 'second', provider: 'cp:local', profileId: 'p2', providerLabel: 'Local', model: 'beta', profileLabel: 'B' },
    ] };
    case 'auth.testConnection':
      calls.probes.push(payload);
      return calls.probes.length === 1 ? { ok: false, error: '401 do-not-display' } : { ok: true, durationMs: 25 };
    case 'modelAuthorizations.complete':
      calls.modelComplete.push(payload);
      return { ok: true };
    case 'customProviders.model.test':
      calls.probes.push(payload);
      return { ok: false, error: 'ECONNREFUSED do-not-display' };
    case 'prefs.getThinkingLevel': return { level: 'auto' };
    case 'prefs.getTaskNotifications': return { enabled: notificationsEnabled };
    case 'prefs.setTaskNotifications':
      notificationsEnabled = payload.enabled;
      return { enabled: notificationsEnabled };
    case 'prefs.getCloseToTray': return { enabled: true };
    case 'prefs.getMetacognition':
    case 'prefs.setMetacognition': calls.legacyMeta++; return { ok: false };
    case 'prefs.getA2A': return { discoverable: false, assistantQuestions: false };
    case 'permissions.getLocalExec': return { mode: 'workspace_approval' };
    case 'app.dataRootPath': return { path: '/tmp/cogseed-settings-fixture' };
    case 'recycle.list': return { batches: [{
      id: 'batch-1', label: 'Deleted item', created_at_ms: Date.parse('2026-12-15T00:00:00.000Z'),
      paths_preview: ['/tmp/deleted.txt'],
    }] };
    case 'model.hasConfigured': return { configured: true };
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
    case 'hub-account.status': return { status: { signed_in: true, release_enabled: true, hub_reachable: true } };
    case 'hub-account.me':
      return { me: { account: {
        community_profile: { display_name: '测试用户' },
        login_id: 'cs_abc123',
        phone: { masked: '+86 138****0000' },
      } } };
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
        }, {
          skillId: 'claude:external', decision: 'blocked', verdict: { key: 'blocked', loadable: false },
        }, {
          skillId: 'skill-pending', decision: 'unknown', verdict: { key: 'unchecked', loadable: false },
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
        }, {
          id: 'skill-pending', name: '待判定', source: 'custom', enabled: true,
        }, {
          id: 'skill-new', name: '新技能', source: 'custom', enabled: true,
        }],
      };
    case 'skills.trust.reverify':
      calls.reverify.push(payload);
      await new Promise(resolve => setTimeout(resolve, 150));
      rechecked = true;
      return { result: { skillId: 'skill-a', decision: 'pass', rescanned: true } };
    case 'skills.trust.cancel': return { canceled: false };
    case 'skills.security.report':
      return {
        ok: true,
        verdict: { key: 'pass', loadable: true },
        evidence: {
          skillId: 'skill-a',
          scannedAt: '2026-12-15T00:00:00.000Z',
          outcome: 'pass',
          score: 100,
          findings: [{
            fingerprint: 'fp-1',
            ruleId: 'network_outbound',
            severity: 'medium',
            category: 'network',
            file: 'index.js',
            line: 10,
            description: 'Review outbound network call',
            remediation: 'Keep the endpoint allow-listed',
            suppressed: false,
          }],
        },
      };
    case 'skills.security.acceptances': return { acceptances: [] };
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
  const set = (selector, value) => run(`(() => {
    const element = ${q(selector)};
    if (!element) throw new Error('Missing control: ' + ${JSON.stringify(selector)});
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
    for (const type of ['input', 'change']) element.dispatchEvent(new Event(type, { bubbles: true }));
  })()`);
  const text = selector => run(`(${q(selector)}?.textContent || '').trim()`);
  const capture = async name => {
    const dir = process.env.COGSEED_SETTINGS_EVIDENCE;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 130));
    fs.writeFileSync(path.join(dir, name + '.png'), (await window.webContents.capturePage()).toPNG());
  };
  async function until(label, condition, timeout = 4000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(label + ' did not become ready');
  }
  async function assertSharedControls(label, rootSelector = '[data-bot-settings-panel]') {
    const result = await run(`(() => {
      const root = document.querySelector(${JSON.stringify(rootSelector)});
      if (!root) return { ok: false, reason: 'missing root' };
      const rawButtons = [...root.querySelectorAll('button')].filter(button =>
        !button.matches('.ui-button, .ui-icon-button, .ui-switch, .ui-segmented-control > button, .ui-tab'));
      const rawFields = [...root.querySelectorAll('select, input:not([type="radio"]), textarea')].filter(field =>
        !field.matches('.ui-native-select, .ui-input, .ui-textarea'));
      return {
        ok: rawButtons.length === 0 && rawFields.length === 0,
        rawButtons: rawButtons.map(button => button.outerHTML.slice(0, 160)),
        rawFields: rawFields.map(field => field.outerHTML.slice(0, 160)),
      };
    })()`);
    assert.equal(result.ok, true, label + ': ' + JSON.stringify(result));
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
    await assertSharedControls('general');
    await assertSharedControls('settings navigation', '.settings-group-nav');
    assert.ok(await run(`(() => {
      const current = document.querySelector('.settings-group-nav [aria-current="page"]');
      const panel = document.getElementById(current.getAttribute('aria-controls'));
      current.focus();
      return current.matches('button.ui-button[data-bot-settings-tab="general"]')
        && current === document.activeElement && panel.getAttribute('aria-labelledby') === current.id;
    })()`));
    const notifySwitch = `[role="switch"][aria-label="${tables.zh['settings.task_notifications.title']}"]`;
    await click(notifySwitch);
    await until('notification switch off', async () =>
      notificationsEnabled === false && await run(`${q(notifySwitch)}.getAttribute('aria-checked') === 'false'`));
    await click(notifySwitch);
    await until('notification switch on', async () =>
      notificationsEnabled === true && await run(`${q(notifySwitch)}.getAttribute('aria-checked') === 'true'`));
    await capture('settings-general');

    await click('[data-bot-settings-tab="configuration"]');
    await until('saved model', () => visible('[data-model-test]'));
    assert.equal(calls.probes.length, 0);
    await click('[data-model-test]');
    await until('credential guidance', () => visible('[data-model-test-result="auth"]'));
    await click('[data-model-test]');
    await until('successful retry', () => visible('[data-model-test-result="ok"]'));
    assert.match(await text('[data-model-test-result="ok"]'), /25 ms/);
    await click('.desktop-settings-row:last-child [data-model-test]');
    await until('endpoint guidance', () => visible('[data-model-test-result="network"]'));
    assert.deepEqual(calls.probes[0], { provider: 'fixture', model: 'alpha', profileId: 'p1' });
    assert.deepEqual(calls.probes[2], { providerId: 'local', modelId: 'beta' });
    assert.equal((await text('[data-bot-settings-panel]')).includes('do-not-display'), false);
    await set('#model-provider', 'fixture');
    await until('provider model options', () => run(
      `Boolean(${q('#model-choice option[value="beta"]')}) && !${q('#model-choice')}.disabled`));
    await set('#model-choice', 'beta');
    await set('#model-api-key', 'fixture-api-key');
    await until('model form submit enabled', () => visible('#model-authorization-form button[type="submit"]:not(:disabled)'));
    await click('#model-authorization-form button[type="submit"]');
    await until('model authorization submitted', () => calls.modelComplete.length === 1);
    assert.equal(calls.modelComplete[0].providerId, 'fixture');
    assert.equal(calls.modelComplete[0].defaultModel, 'beta');
    await until('saved models reloaded', () => visible('[data-model-test]'));
    await assertSharedControls('configuration');
    await capture('settings-configuration');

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
    await assertSharedControls('about');
    await capture('settings-about');

    // F22: manual re-check entry shows in-progress state and the new result.
    // Settings owns the full workspace. Its shared navigation remains
    // visible while the account rail is hidden.
    await click('[data-bot-settings-tab="security"]');
    await until('Skill receipt row', () => visible('[data-skill="skill-a"]'));
    // The catalog has three skills, but the list also includes an external block.
    const filterCount = key => text(`[data-security-filter="${key}"] .ui-segmented-control__count`);
    const visibleSkills = () => run(`Array.from(document.querySelectorAll('.security-row[data-skill]'), el => el.dataset.skill)`);
    assert.equal(await filterCount('all'), '4');
    assert.equal(await filterCount('blocked'), '2');
    assert.equal(await filterCount('unchecked'), '2');
    await click('[data-security-filter="unchecked"]');
    await until('Unchecked filter', () => run(`!${q('[data-skill="skill-a"]')}`));
    assert.deepEqual(await visibleSkills(), ['skill-pending', 'skill-new']);
    await click('[data-security-filter="blocked"]');
    await until('Blocked filter', () => visible('[data-skill="claude:external"]'));
    assert.deepEqual(await visibleSkills(), ['skill-a', 'claude:external']);
    await click('[data-security-filter="all"]');
    await until('All security rows', async () => (await visibleSkills()).length === 4);
    await until('Manual re-check button', () => visible('[data-security-recheck="skill-a"]'));
    await click('[data-security-recheck="skill-a"]');
    await until('Re-check running indicator', () => visible('[data-security-recheck-status="running"]'), 1500);
    await until('Re-check result notice', async () =>
      (await text('[data-security-notice]')).includes('已重新检查'), 4000);
    assert.deepEqual(calls.reverify, [{ skillId: 'skill-a', force: true }]);
    await until('Updated verdict in row', async () => (await text('[data-skill="skill-a"]')).includes('通过'));
    assert.equal(await filterCount('all'), '4');
    assert.equal(await filterCount('pass'), '1');
    assert.equal(await filterCount('blocked'), '1');
    await assertSharedControls('security');
    await capture('settings-security');
    assert.ok(await visible('[data-skill="skill-a"] .ui-status-pill--success'));
    assert.ok(await visible('[data-skill="claude:external"] .ui-status-pill--critical'));
    const desktop = window.getContentSize();
    window.setContentSize(720, desktop[1]);
    await until('Compact security panel', () => run('window.innerWidth === 720'));
    assert.ok(await run(`Array.from(document.querySelectorAll('[data-bot-settings-panel], .security-row, .security-filter-row [role=group]'))
      .every(el => el.scrollWidth <= el.clientWidth + 1)`));
    await capture('settings-security-narrow');
    window.setContentSize(...desktop);
    await click('[data-security-detail="skill-a"]');
    await until('Security detail dialog', () => visible('.contacts-dialog [data-security-detail-close]'));
    await assertSharedControls('security detail', '.contacts-dialog');
    await click('.contacts-dialog .security-finding-actions .ui-button--secondary');
    await until('accept-risk form', () => visible('#security-accept-reason') && visible('#security-accept-days'));
    await assertSharedControls('security accept form', '.contacts-dialog');
    await capture('settings-security-detail');
    await click('[data-security-accept-cancel]');
    await click('[data-security-detail-close]');
    await until('Security detail closed', async () => !(await visible('.contacts-dialog')));

    await click('[data-bot-settings-tab="account"]');
    await until('Signed-in account info', () => visible('.desktop-settings-account-info dd'));
    assert.equal(await run("document.querySelectorAll('.desktop-settings-account-info > div').length"), 3);
    const accountInfo = await text('.desktop-settings-account-info');
    assert.match(accountInfo, /测试用户/);
    assert.match(accountInfo, /cs_abc123/);
    assert.match(accountInfo, /\+86 138\*\*\*\*0000/);
    assert.equal(await run(`(() => {
      const dt = document.querySelector('.desktop-settings-account-info dt');
      const link = document.querySelector('.desktop-settings-group > .bot-legal-links .ui-button');
      return Boolean(dt && link) && Math.abs(dt.getBoundingClientRect().left - link.getBoundingClientRect().left) <= 1;
    })()`), true, 'account info and legal links share the same left edge');
    await assertSharedControls('account');
    await capture('account-signed-in');
    for (const [tab, ready] of [
      ['data', '[data-bot-settings-panel="data"] .desktop-settings-path'],
      ['usage', '[data-bot-settings-panel="usage"] .desktop-settings-actions .ui-button'],
      ['appearance', '#bot-appearance-theme'],
    ]) {
      await click(`[data-bot-settings-tab="${tab}"]`);
      await until(tab + ' settings controls', () => visible(ready));
      await assertSharedControls(tab);
      await capture('settings-' + tab);
    }
    console.log('Settings parity verified: shared controls, auto-update retry, and manual security re-check.');
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    window.destroy();
    app.exit(1);
  }
}).catch(error => { console.error(error); app.exit(1); });
